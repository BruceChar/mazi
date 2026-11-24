/**
 * V1 → V2 导入：映射口径、过滤、幂等与迁移标记。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryMemoryStore, type MemoryItem } from '../src/memory/store.js';
import { LocalHashingEmbedding } from '../src/memory/v2/embedding.js';
import { importV1Memory, previewV1Migration } from '../src/memory/v2/migrate.js';
import { MemoryDatabase } from '../src/memory/v2/pglite/client.js';
import { PgliteMemoryRepository } from '../src/memory/v2/pglite/repository.js';

const dirs: string[] = [];

function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mazi-memory-migrate-'));
    dirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): MemoryItem[] {
    return [
        {
            id: 'v1-fact',
            kind: 'fact',
            text: '我今年34岁',
            createdAt: 100,
            userId: 'u1',
            provenance: { source: 'user_explicit', confidence: 'confirmed', trustTier: 'T1' },
            status: 'active',
        },
        {
            id: 'v1-pref',
            kind: 'preference',
            text: '称呼：Bruce',
            createdAt: 200,
            userId: 'u1',
            tags: ['preference', 'displayName'],
            importance: 0.95,
            provenance: { source: 'user_explicit', confidence: 'confirmed', trustTier: 'T1' },
            status: 'active',
        },
        {
            id: 'v1-inferred',
            kind: 'fact',
            text: '我可能养猫',
            createdAt: 300,
            provenance: { source: 'model_inferred', confidence: 'inferred', trustTier: 'T2' },
            status: 'active',
        },
        {
            id: 'v1-summary',
            kind: 'summary',
            text: '之前聊过天气',
            createdAt: 400,
            status: 'active',
        },
        {
            id: 'v1-turn',
            kind: 'turn',
            role: 'user',
            text: '你好',
            createdAt: 500,
            status: 'active',
        },
        {
            id: 'v1-old',
            kind: 'fact',
            text: '旧事实',
            createdAt: 600,
            status: 'deprecated',
        },
        {
            id: 'v1-tool',
            kind: 'fact',
            text: '已执行工具 shell.run({"command":"date"}) → 2026-11-25',
            createdAt: 700,
            provenance: { source: 'tool', confidence: 'confirmed', trustTier: 'T2' },
            status: 'active',
        },
        {
            id: 'v1-decision',
            kind: 'decision',
            text: '决定用 A 方案',
            createdAt: 800,
            status: 'active',
        },
    ];
}

describe('memory v1 → v2 import', () => {
    it('按设计映射类型、跳过 turn/工具/非 active，并可重复执行', async () => {
        const base = tempDir();
        const source = new InMemoryMemoryStore();
        await source.append(fixture());
        const markerFile = join(base, 'migrations.json');
        const database = await MemoryDatabase.open({ dataDir: join(base, 'pg') });
        const repository = new PgliteMemoryRepository(database);

        const first = await importV1Memory({
            source,
            repository,
            embedding: new LocalHashingEmbedding('hashing-768@v1'),
            markerFile,
            sourceLabel: 'test-db',
        });
        expect(first).toMatchObject({
            total: 8,
            imported: 4,
            alreadyImported: 0,
            skippedTurn: 1,
            skippedTool: 1,
            skippedStatus: 1,
            skippedUnsupported: 1,
        });

        const rows = await repository.listAllMemories();
        expect(rows.map((row) => row.type).sort()).toEqual([
            'episodic',
            'fact_durable',
            'fact_durable',
            'fact_state',
        ]);
        expect(rows.filter((row) => row.needsReview).map((row) => row.content)).toEqual(['我可能养猫']);
        expect(rows.find((row) => row.content === '之前聊过天气')?.ttlHint).toBe('until_event');
        for (const row of rows) {
            expect(row.sourceRef?.refs).toEqual([]);
            expect(row.sourceRef?.legacy?.store).toBe('v1');
        }

        const second = await importV1Memory({
            source,
            repository,
            embedding: new LocalHashingEmbedding('hashing-768@v1'),
            markerFile,
            sourceLabel: 'test-db',
        });
        expect(second).toMatchObject({ imported: 0, alreadyImported: 4 });
        expect((await repository.listAllMemories()).length).toBe(4);

        const marker = JSON.parse(readFileSync(markerFile, 'utf8')) as {
            v1Import: { source: string; imported: number; importedCount: number };
        };
        expect(marker.v1Import.source).toBe('test-db');
        expect(marker.v1Import.imported).toBe(4);
        await repository.close();
    });

    it('dry-run 预览与导入使用同一口径；显式允许时才纳入工具事实', () => {
        const preview = previewV1Migration(fixture());
        expect(preview.candidates.map((item) => item.type).sort()).toEqual([
            'episodic',
            'fact_durable',
            'fact_durable',
            'fact_state',
        ]);
        const withTools = previewV1Migration(fixture(), { includeToolFacts: true });
        expect(withTools.candidates).toHaveLength(5);
        expect(withTools.skippedTool).toBe(0);
    });
});
