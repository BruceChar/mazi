/**
 * memory/v2/pglite/client.ts —— PGlite 单实例、迁移与串行事务。
 *
 * 纪律：
 * - 一个进程只开一个实例（多进程并发写需求 = 迁移服务端 PG 的触发条件）；
 * - 所有公开查询/事务共用一条串行队列，绝不并发 BEGIN；
 * - 事务回调内只暴露 query/exec，拿不到裸 connection，也不允许嵌套事务。
 */

import { mkdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { SCHEMA_SQL } from '../schema.js';

export const SCHEMA_VERSION = 1;

export interface MemoryDatabaseOptions {
    /** null/undefined = 进程内数据库（测试与轻量运行）。 */
    readonly dataDir?: string | null;
    /** 注入时钟，便于测试迁移记录时间。 */
    readonly now?: () => Date;
}

/** 事务句柄：repository 只能经由它执行 SQL。 */
export class MemoryDbTx {
    constructor(private readonly db: PGlite) {}

    async exec(sql: string): Promise<void> {
        await this.db.exec(sql);
    }

    async query<T>(sql: string, params: readonly unknown[] = []): Promise<readonly T[]> {
        const result = await this.db.query<T>(sql, [...params]);
        return result.rows;
    }
}

export class MemoryDatabase {
    private readonly tailState = { tail: Promise.resolve() };
    private closed = false;
    private inTransaction = false;

    private constructor(private readonly db: PGlite) {}

    static async open(options: MemoryDatabaseOptions = {}): Promise<MemoryDatabase> {
        const extensions = { vector };
        const dataDir = options.dataDir;
        if (dataDir !== undefined && dataDir !== null) mkdirSync(dataDir, { recursive: true });
        const db =
            dataDir === undefined || dataDir === null
                ? new PGlite({ extensions })
                : new PGlite(dataDir, { extensions });
        await db.waitReady;

        const database = new MemoryDatabase(db);
        await database.exec('CREATE EXTENSION IF NOT EXISTS vector;');
        await database.exec(SCHEMA_SQL);
        const now = options.now?.() ?? new Date();
        await database.query(
            `INSERT INTO memory_schema_migrations (version, applied_at)
             VALUES ($1, $2) ON CONFLICT (version) DO NOTHING`,
            [SCHEMA_VERSION, now.toISOString()],
        );
        return database;
    }

    /** 串行队列：每个公开操作排队，避免与事务交错。 */
    private async enqueue<T>(fn: () => Promise<T>): Promise<T> {
        if (this.closed) throw new Error('memory database is closed');
        const previous = this.tailState.tail;
        let release: () => void = () => {};
        this.tailState.tail = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await fn();
        } finally {
            release();
        }
    }

    async exec(sql: string): Promise<void> {
        if (this.inTransaction) throw new Error('use the tx handle inside a transaction');
        await this.enqueue(async () => {
            await this.db.exec(sql);
        });
    }

    async query<T>(sql: string, params: readonly unknown[] = []): Promise<readonly T[]> {
        if (this.inTransaction) throw new Error('use the tx handle inside a transaction');
        return this.enqueue(async () => {
            const result = await this.db.query<T>(sql, [...params]);
            return result.rows;
        });
    }

    /**
     * 单事务。回调抛错 → ROLLBACK；禁止嵌套（嵌套会让 COMMIT 语义错乱）。
     * 事务内所有 SQL 必须走 tx 句柄。
     */
    async transaction<T>(fn: (tx: MemoryDbTx) => Promise<T>): Promise<T> {
        if (this.inTransaction) throw new Error('nested memory v2 transactions are not supported');
        return this.enqueue(async () => {
            this.inTransaction = true;
            await this.db.exec('BEGIN');
            try {
                const result = await fn(new MemoryDbTx(this.db));
                await this.db.exec('COMMIT');
                return result;
            } catch (error) {
                await this.db.exec('ROLLBACK');
                throw error;
            } finally {
                this.inTransaction = false;
            }
        });
    }

    async close(): Promise<void> {
        if (this.closed) return;
        await this.tailState.tail;
        this.closed = true;
        await this.db.close();
    }
}
