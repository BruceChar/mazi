import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    loadRuntimeConfig,
    loadRuntimeSettings,
    resolveScopedPermission,
    resolveVendorPricingSource,
    saveRuntimeSettings,
} from '../src/configs/index.js';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mazi-settings-'));
    dirs.push(dir);
    return dir;
}

describe('system settings (settings.json)', () => {
    it('persists and reloads the system permission grant', () => {
        const dir = tmp();
        expect(loadRuntimeConfig(dir).goal).toBeUndefined();
        saveRuntimeSettings({ goal: { permissionCeiling: 'workspace-write' } }, dir);
        expect(loadRuntimeConfig(dir).goal?.permissionCeiling).toBe('workspace-write');
    });

    it('merges fields without dropping existing settings', () => {
        const dir = tmp();
        saveRuntimeSettings({ goal: { permissionCeiling: 'read-only', allowedTools: ['fs.read'] } }, dir);
        saveRuntimeSettings({ goal: { permissionCeiling: 'autonomous' } }, dir);
        const config = loadRuntimeConfig(dir);
        expect(config.goal?.permissionCeiling).toBe('autonomous');
        expect(config.goal?.allowedTools).toEqual(['fs.read']);
    });

    it('loads an independent web-search provider config', () => {
        const dir = tmp();
        saveRuntimeSettings(
            {
                webSearch: {
                    provider: 'exa',
                    exa: { baseUrl: 'https://exa.example', searchType: 'keyword' },
                },
            },
            dir,
        );
        expect(loadRuntimeConfig(dir).webSearch).toEqual({
            provider: 'exa',
            exa: { baseUrl: 'https://exa.example', searchType: 'keyword' },
        });
        saveRuntimeSettings({ webSearch: { exa: { searchType: 'neural' } } }, dir);
        expect(loadRuntimeSettings(dir).webSearch).toEqual({
            provider: 'exa',
            exa: { baseUrl: 'https://exa.example', searchType: 'neural' },
        });
    });

    it('keeps workspace and conversation overrides independent', () => {
        const dir = tmp();
        saveRuntimeSettings({ permissions: { 'workspace:/p/a': 'read-only' } }, dir);
        saveRuntimeSettings({ permissions: { 'conversation:c1': 'autonomous' } }, dir);
        // Adding a conversation override must not drop the workspace one.
        saveRuntimeSettings({ goal: { permissionCeiling: 'workspace-write' } }, dir);
        expect(loadRuntimeSettings(dir).permissions).toEqual({
            'workspace:/p/a': 'read-only',
            'conversation:c1': 'autonomous',
        });
    });
});

describe('per-vendor pricing sources', () => {
    it('persists vendor sources independently and merges status without dropping the URL', () => {
        const dir = tmp();
        saveRuntimeSettings({ pricing: { vendors: { deepseek: { sourceUrl: 'https://a' } } } }, dir);
        saveRuntimeSettings({ pricing: { vendors: { deepseek: { lastSyncedAt: 123 } } } }, dir);
        saveRuntimeSettings({ pricing: { vendors: { openai: { sourceUrl: 'https://b' } } } }, dir);
        expect(loadRuntimeSettings(dir).pricing?.vendors).toEqual({
            deepseek: { sourceUrl: 'https://a', lastSyncedAt: 123 },
            openai: { sourceUrl: 'https://b' },
        });
    });

    it('resolves the vendor source with legacy fallback and default', () => {
        expect(
            resolveVendorPricingSource(
                { pricing: { vendors: { deepseek: { sourceUrl: ' https://v ' } } } },
                'deepseek',
                'def',
            ),
        ).toBe('https://v');
        expect(
            resolveVendorPricingSource({ pricing: { sourceUrl: 'https://legacy' } }, 'deepseek', 'def'),
        ).toBe('https://legacy');
        expect(resolveVendorPricingSource({}, 'deepseek', 'def')).toBe('def');
        // 旧全局 sourceUrl 只视为 deepseek，不影响其他 vendor。
        expect(
            resolveVendorPricingSource({ pricing: { sourceUrl: 'https://legacy' } }, 'openai', 'def'),
        ).toBe('def');
    });
});

describe('resolveScopedPermission', () => {
    const permissions = {
        'workspace:/p/a': 'read-only',
        'workspace:/p/b': 'workspace-write',
        'conversation:c1': 'autonomous',
    };

    it('prefers the conversation override over the workspace override', () => {
        expect(
            resolveScopedPermission(permissions, {
                workspace: '/p/a',
                conversationId: 'c1',
                fallback: 'read-only',
            }),
        ).toBe('autonomous');
    });

    it('falls back from workspace to the system default independently', () => {
        expect(
            resolveScopedPermission(permissions, { workspace: '/p/b', fallback: 'read-only' }),
        ).toBe('workspace-write');
        expect(
            resolveScopedPermission(permissions, { workspace: '/p/c', fallback: 'read-only' }),
        ).toBe('read-only');
    });

    it('uses the free-chat key when there is no workspace', () => {
        expect(
            resolveScopedPermission(
                { 'workspace:__free__': 'workspace-write' },
                { fallback: 'read-only' },
            ),
        ).toBe('workspace-write');
    });
});

describe('memory v2 settings', () => {
    it('reads the memory section from settings.json', () => {
        const dir = tmp();
        saveRuntimeSettings(
            {
                memory: {
                    mode: 'v2',
                    dataDir: '/tmp/mazi-pg',
                    archiveDir: '/tmp/mazi-cold',
                    distiller: 'fake',
                },
            },
            dir,
        );
        expect(loadRuntimeConfig(dir).memory).toEqual({
            mode: 'v2',
            dataDir: '/tmp/mazi-pg',
            archiveDir: '/tmp/mazi-cold',
            distiller: 'fake',
        });
    });
});
