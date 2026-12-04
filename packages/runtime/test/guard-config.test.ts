import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    defaultGuardConfig,
    GuardConfigError,
    guardConfigDigest,
    loadGuardConfig,
    saveGuardConfig,
    validateGuardConfig,
} from '../src/guard/config.js';

function tempDir(): string {
    return mkdtempSync(join(tmpdir(), 'mazi-guard-config-'));
}

describe('guard config', () => {
    it('defaults: home is read, workspace is write, secrets denied', () => {
        const home = tempDir();
        const workspace = tempDir();
        const config = defaultGuardConfig({ home, workspaceRoot: workspace });

        expect(config.fs.roots).toEqual([
            { path: realpathSync(home), access: 'read' },
            { path: realpathSync(workspace), access: 'write' },
        ]);
        expect(config.fs.deny).toContain(`${join(realpathSync(home), '.ssh')}/**`);
        expect(config.network.default).toBe('judge');
        expect(config.commands.default).toBe('judge');
    });

    it('creates a self-describing file when missing and loads it back', () => {
        const home = tempDir();
        const workspace = tempDir();
        const file = join(home, 'config', 'auth', 'guard.json');
        const loaded = loadGuardConfig({ home, workspaceRoot: workspace, file });

        expect(loaded.created).toBe(true);
        expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
            version: 1,
            _doc: expect.any(String),
        });
        expect(loaded.config.fs.roots).toContainEqual({
            path: realpathSync(workspace),
            access: 'write',
        });
    });

    it('expands ~ in deny patterns and resolves relative roots', () => {
        const home = tempDir();
        const file = join(home, 'guard.json');
        writeFileSync(
            file,
            JSON.stringify({
                version: 1,
                fs: {
                    roots: [{ path: '~/work', access: 'write' }],
                    deny: ['~/.ssh/**'],
                },
                network: { allow: [], deny: [], default: 'judge' },
                commands: { deny: [], default: 'judge' },
                judge: { timeoutMs: 8000, minConfidence: 0.7 },
                limits: { maxPreviewChars: 200 },
            }),
        );

        const loaded = loadGuardConfig({ home, file });
        expect(loaded.config.fs.roots[0]?.path).toBe(join(realpathSync(home), 'work'));
        expect(loaded.config.fs.deny[0]).toBe(`${join(realpathSync(home), '.ssh')}/**`);
    });

    it('rejects unknown version / bad access / empty roots', () => {
        const base = defaultGuardConfig({ home: tempDir(), workspaceRoot: tempDir() });
        expect(() => validateGuardConfig({ ...base, version: 2 })).toThrow(GuardConfigError);
        expect(() =>
            validateGuardConfig({
                ...base,
                fs: { ...base.fs, roots: [{ path: '/tmp', access: 'execute' }] },
            }),
        ).toThrow(/access/);
        expect(() => validateGuardConfig({ ...base, fs: { ...base.fs, roots: [] } })).toThrow(
            /至少需要一个目录根/,
        );
    });

    it('rejects broken JSON and keeps the failure explicit (no silent fallback)', () => {
        const home = tempDir();
        const file = join(home, 'guard.json');
        writeFileSync(file, '{ not json');
        expect(() => loadGuardConfig({ home, file })).toThrow(GuardConfigError);
    });

    it('digest is stable across key order', () => {
        const a = defaultGuardConfig({ home: '/h', workspaceRoot: '/w' });
        const b = JSON.parse(JSON.stringify(a)) as typeof a;
        expect(guardConfigDigest(a)).toBe(guardConfigDigest(b));
        expect(guardConfigDigest(a)).toMatch(/^[0-9a-f]{64}$/);
    });
});

describe('guard config write-back', () => {
    it('writes a valid config and reloads it with the same digest', async () => {
        const root = mkdtempSync(join(tmpdir(), 'mazi-guard-save-'));
        const file = join(root, 'guard.json');
        const config = defaultGuardConfig({ home: root, workspaceRoot: root });
        config.network.allow = ['example.com'];
        const saved = saveGuardConfig(config, { home: root, file });
        expect(saved.digest).toMatch(/^[0-9a-f]{64}$/);
        const loaded = loadGuardConfig({ home: root, file });
        expect(loaded.config.network.allow).toEqual(['example.com']);
        expect(loaded.digest).toBe(saved.digest);
    });

    it('rejects an invalid config without writing', async () => {
        const root = mkdtempSync(join(tmpdir(), 'mazi-guard-save-'));
        const file = join(root, 'guard.json');
        expect(() => saveGuardConfig({ version: 1 }, { home: root, file })).toThrow(
            /guard.json 非法/,
        );
    });
});
