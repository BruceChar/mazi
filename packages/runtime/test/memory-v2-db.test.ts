import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryDatabase } from '../src/memory/v2/pglite/client.js';
import { SCHEMA_SQL } from '../src/memory/v2/schema.js';

const dirs: string[] = [];
function tmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mazi-memory-v2-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function tableNames(db: MemoryDatabase): Promise<string[]> {
    const rows = await db.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name",
    );
    return rows.map((row) => row.table_name);
}

describe('M0 存储底座', () => {
    it('建库：五表 + 迁移表、pgvector 扩展、schema 版本落库', async () => {
        const db = await MemoryDatabase.open({ dataDir: null });
        expect(await tableNames(db)).toEqual([
            'deletion_log',
            'ingestion_jobs',
            'memories',
            'memory_schema_migrations',
            'memory_usage',
            'memory_versions',
        ]);
        const ext = await db.query<{ extversion: string }>(
            "SELECT extversion FROM pg_extension WHERE extname='vector'",
        );
        expect(ext).toHaveLength(1);
        const migrations = await db.query<{ version: number }>(
            'SELECT version FROM memory_schema_migrations',
        );
        expect(migrations.map((row) => row.version)).toEqual([1]);
        await db.close();
    });

    it('持久目录重复打开幂等：不重复建表、不重复插迁移记录', async () => {
        const dataDir = tmpDir();
        const first = await MemoryDatabase.open({ dataDir });
        await first.close();

        const second = await MemoryDatabase.open({ dataDir });
        expect((await tableNames(second)).length).toBe(6);
        const migrations = await second.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM memory_schema_migrations',
        );
        expect(migrations[0]?.count).toBe(1);
        await second.close();
    });

    it('schema.ts 与设计源 docs/runtime/memory-v2/schema.sql 完全一致', () => {
        const source = readFileSync(
            new URL('../../../docs/runtime/memory-v2/schema.sql', import.meta.url),
            'utf8',
        );
        expect(SCHEMA_SQL.trim()).toBe(source.trim());
    });

    it('事务失败回滚，不留下半条记录', async () => {
        const db = await MemoryDatabase.open({ dataDir: null });
        await expect(
            db.transaction(async (tx) => {
                await tx.query(
                    'INSERT INTO memory_schema_migrations (version, applied_at) VALUES ($1, now())',
                    [99],
                );
                throw new Error('boom');
            }),
        ).rejects.toThrow('boom');
        const rows = await db.query<{ version: number }>(
            'SELECT version FROM memory_schema_migrations WHERE version=99',
        );
        expect(rows).toEqual([]);
        await db.close();
    });

    it('禁止嵌套事务（防 COMMIT 语义错乱）', async () => {
        const db = await MemoryDatabase.open({ dataDir: null });
        await expect(
            db.transaction(async () => {
                await db.transaction(async () => undefined);
            }),
        ).rejects.toThrow(/nested/i);
        await db.close();
    });
});
