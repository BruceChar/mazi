import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { ToolConfig } from '../src/config.js';
import { defaultGuardConfig } from '../src/guard/config.js';
import { matchPathPattern, matchWildcard } from '../src/guard/glob.js';
import { classifyOperation, decideByConfig } from '../src/guard/rules.js';

function tool(partial: Partial<ToolConfig> & Pick<ToolConfig, 'name'>): ToolConfig {
    return {
        description: partial.name,
        parameters: {},
        minPermission: 'read-only',
        sideEffects: [],
        ...partial,
    };
}

function workspace(): string {
    return mkdtempSync(join(tmpdir(), 'mazi-guard-rules-'));
}

function configFor(root: string) {
    const config = defaultGuardConfig({ home: mkdtempSync(join(tmpdir(), 'mazi-home-')), workspaceRoot: root });
    config.fs.deny.push(`${root}/secret/**`);
    return config;
}

function classify(
    config: ReturnType<typeof configFor>,
    root: string,
    toolConfig: ToolConfig,
    args: Record<string, unknown>,
) {
    return classifyOperation({
        tool: toolConfig,
        args,
        workspaceRoot: root,
        maxPreviewChars: config.limits.maxPreviewChars,
    });
}

describe('guard glob', () => {
    it('path glob: ** crosses separators, * does not', () => {
        expect(matchPathPattern('/a/**/b', '/a/b')).toBe(true);
        expect(matchPathPattern('/a/**/b', '/a/x/y/b')).toBe(true);
        expect(matchPathPattern('/a/*/b', '/a/x/y/b')).toBe(false);
        expect(matchPathPattern('**/.env', '/home/u/app/.env')).toBe(true);
    });

    it('command glob: * matches spaces and slashes', () => {
        expect(matchWildcard('sudo *', 'sudo rm -rf /')).toBe(true);
        expect(matchWildcard('rm -rf /*', 'rm -rf /tmp/x')).toBe(true);
        expect(matchWildcard('rm -rf /*', 'rm -rf ./tmp/x')).toBe(false);
    });
});

describe('guard rules', () => {
    it('classifies shell/git as exec with the full command', () => {
        const root = workspace();
        const config = configFor(root);
        const op = classify(config, root, tool({ name: 'shell.run', sideEffects: ['fs', 'net'], irreversible: true }), {
            command: 'pnpm test',
        });
        expect(op.action).toBe('exec');
        expect(op.target).toBe('pnpm test');
        expect(op.targetKind).toBe('command');
    });

    it('allows ordinary writes inside the write root', () => {
        const root = workspace();
        const config = configFor(root);
        const op = classify(config, root, tool({ name: 'fs.write', sideEffects: ['fs'] }), {
            path: 'src/a.ts',
        });
        expect(decideByConfig(op, config)).toMatchObject({
            mode: 'allow',
            basis: 'config-allow',
        });
    });

    it('denies writes outside the write root', () => {
        const root = workspace();
        const config = configFor(root);
        const op = classify(config, root, tool({ name: 'fs.write', sideEffects: ['fs'] }), {
            path: '/tmp/other/a.ts',
        });
        expect(decideByConfig(op, config)).toMatchObject({ mode: 'deny', basis: 'config-deny' });
    });

    it('asks for reads outside allowed roots', () => {
        const root = workspace();
        const config = configFor(root);
        const op = classify(config, root, tool({ name: 'fs.read' }), {
            path: '/var/log/system.log',
        });
        expect(decideByConfig(op, config)).toMatchObject({ mode: 'ask' });
    });

    it('deny list wins over everything', () => {
        const root = workspace();
        const config = configFor(root);
        const op = classify(config, root, tool({ name: 'fs.read' }), {
            path: join(root, 'secret', 'k.txt'),
        });
        expect(decideByConfig(op, config)).toMatchObject({ mode: 'deny' });
    });

    it('denies destructive commands from config', () => {
        const root = workspace();
        const config = configFor(root);
        const op = classify(config, root, tool({ name: 'shell.run', sideEffects: ['fs'], irreversible: true }), {
            command: 'sudo ls',
        });
        expect(decideByConfig(op, config)).toMatchObject({
            mode: 'deny',
            matched: ['commands.deny[0]'],
        });
    });

    it('routes ordinary commands to the judge', () => {
        const root = workspace();
        const config = configFor(root);
        const op = classify(config, root, tool({ name: 'shell.run', sideEffects: ['fs'], irreversible: true }), {
            command: 'pnpm build',
        });
        expect(decideByConfig(op, config)).toMatchObject({ mode: 'judge', allowIsSafe: true });
    });

    it('never auto-allows delete', () => {
        const root = workspace();
        const config = configFor(root);
        const op = classify(config, root, tool({ name: 'delete', irreversible: true, sideEffects: ['fs'] }), {
            path: join(root, 'tmp.txt'),
        });
        expect(decideByConfig(op, config)).toMatchObject({ mode: 'ask', allowIsSafe: false });
    });

    it('allows allowlisted hosts and judges unknown ones', () => {
        const root = workspace();
        const config = configFor(root);
        config.network.allow.push('*.github.com');
        const allowed = classify(config, root, tool({ name: 'xh', sideEffects: ['net'] }), {
            url: 'https://api.github.com/repos',
        });
        expect(decideByConfig(allowed, config)).toMatchObject({ mode: 'allow' });

        const unknown = classify(config, root, tool({ name: 'xh', sideEffects: ['net'] }), {
            url: 'https://example.com/upload',
        });
        expect(decideByConfig(unknown, config)).toMatchObject({ mode: 'judge' });
    });

    it('routes envelope writes (CI hooks) to the judge', () => {
        const root = workspace();
        const config = configFor(root);
        mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
        writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), '');
        const op = classify(config, root, tool({ name: 'fs.write', sideEffects: ['fs'] }), {
            path: join(root, '.github', 'workflows', 'ci.yml'),
        });
        expect(decideByConfig(op, config)).toMatchObject({
            mode: 'judge',
            matched: ['envelope:**/.github/workflows/**'],
        });
    });
});
