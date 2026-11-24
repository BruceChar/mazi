import { describe, expect, it, afterEach } from 'vitest';
import type { NewMemoryRow, NewVersionRow, SourceRef } from '../src/memory/v2/contract.js';
import { MemoryDatabase } from '../src/memory/v2/pglite/client.js';
import { PgliteMemoryRepository } from '../src/memory/v2/pglite/repository.js';

const NOW = new Date('2026-11-25T04:00:00.000Z');
const databases: MemoryDatabase[] = [];

async function repo(): Promise<PgliteMemoryRepository> {
    const db = await MemoryDatabase.open({ dataDir: null, now: () => NOW });
    databases.push(db);
    return new PgliteMemoryRepository(db, () => NOW);
}

afterEach(async () => {
    for (const db of databases.splice(0)) await db.close();
});

function id(n: number): string {
    return `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
}

function ref(quoteHash: string, lineNo = 1): SourceRef {
    return {
        archivePath: 'cold/2026-11/2026-11-25.jsonl',
        lineNo,
        turnId: `t${lineNo}`,
        charRange: [0, 5],
        quoteHash,
    };
}

function memory(over: Partial<NewMemoryRow> = {}): NewMemoryRow {
    return {
        id: id(1),
        type: 'fact_durable',
        content: '用户为后端工程师',
        confidence: 0.9,
        confidencePrior: 0.9,
        importance: 0.7,
        observedAt: NOW,
        ttlHint: 'durable',
        sourceSessionId: 's1',
        sourceRef: { refs: [ref('sha256:a')], distill: { model: 'fake', promptVersion: 'v1' } },
        dedupKey: 'q:sha256:key-a',
        ...over,
    };
}

function version(memoryId: string, over: Partial<NewVersionRow> = {}): NewVersionRow {
    return {
        id: id(2),
        memoryId,
        version: 1,
        content: '用户为后端工程师',
        confidence: 0.9,
        snapshot: { content: '用户为后端工程师', confidence: 0.9 },
        changeReason: 'distill',
        createdAt: NOW,
        ...over,
    };
}

function vector(seed: number): number[] {
    return Array.from({ length: 768 }, (_, index) => (index === seed ? 1 : 0));
}

describe('M1 仓储', () => {
    it('写入：主表 + 版本 + 指针 + source_ref 往返', async () => {
        const r = await repo();
        await r.withTx(async (tx) => {
            await tx.insertMemory(memory());
            await tx.insertVersion(version(id(1)));
            await tx.updatePointer(id(1), id(2), { content: '用户为后端工程师' });
        });
        const row = await r.findById(id(1));
        expect(row?.sourceRef?.refs[0]).toMatchObject({
            archivePath: 'cold/2026-11/2026-11-25.jsonl',
            lineNo: 1,
            turnId: 't1',
            charRange: [0, 5],
            quoteHash: 'sha256:a',
        });
        expect(row?.sourceRef?.distill).toEqual({ model: 'fake', promptVersion: 'v1' });
        expect(row?.currentVersionId).toBe(id(2));
        expect(row?.lastDecayCheckpoint).toBeNull();
        const latest = await r.latestVersion(id(1));
        expect(latest?.changeReason).toBe('distill');
        expect(latest?.version).toBe(1);
    });

    it('活跃精确键查询只返回 active 同 type 同键', async () => {
        const r = await repo();
        await r.withTx(async (tx) => {
            await tx.insertMemory(memory());
            await tx.insertVersion(version(id(1)));
            await tx.updatePointer(id(1), id(2), {});
        });
        expect((await r.findActiveByKey('fact_durable', 'q:sha256:key-a')).map((row) => row.id)).toEqual([
            id(1),
        ]);
        expect(await r.findActiveByKey('fact_state', 'q:sha256:key-a')).toEqual([]);
        await r.withTx(async (tx) => {
            await tx.updateStatus(id(1), 'superseded', { needsReview: false });
        });
        expect(await r.findActiveByKey('fact_durable', 'q:sha256:key-a')).toEqual([]);
    });

    it('沉默衰减每 UTC 日只生效一次（条件更新幂等）', async () => {
        const r = await repo();
        await r.withTx(async (tx) => {
            await tx.insertMemory(memory());
            await tx.insertVersion(version(id(1)));
            await tx.updatePointer(id(1), id(2), {});
        });
        expect(await r.recordDecay(id(1), '2026-11-25', 0.81)).toBe(true);
        expect(await r.recordDecay(id(1), '2026-11-25', 0.729)).toBe(false);
        expect(await r.recordDecay(id(1), '2026-11-26', 0.729)).toBe(true);
        expect((await r.findById(id(1)))?.confidence).toBeCloseTo(0.729, 6);
    });

    it('近邻查询：余弦有序，返回候选分数', async () => {
        const r = await repo();
        await r.withTx(async (tx) => {
            await tx.insertMemory(memory({ id: id(10), dedupKey: 'k10', content: '近' }));
            await tx.insertVersion(version(id(10), { id: id(11), memoryId: id(10) }));
            await tx.updatePointer(id(10), id(11), {});
            await tx.insertMemory(memory({ id: id(20), dedupKey: 'k20', content: '远' }));
            await tx.insertVersion(version(id(20), { id: id(21), memoryId: id(20) }));
            await tx.updatePointer(id(20), id(21), {});
        });
        await r.updateEmbedding(id(10), vector(0), 'fake@768');
        await r.updateEmbedding(id(20), vector(1), 'fake@768');
        const rows = await r.listNearest(vector(0), 50);
        expect(rows.map((row) => row.id)).toEqual([id(10), id(20)]);
        expect(rows[0]?.cosine).toBeCloseTo(1, 6);
        expect(rows[1]?.cosine).toBeCloseTo(0, 6);
    });

    it('job 登记、更新、按类型扫描', async () => {
        const r = await repo();
        await r.withTx(async (tx) => {
            await tx.insertJob({
                id: id(30),
                sessionId: 's1',
                archivePath: 'a.jsonl',
                lineStart: 1,
                lineEnd: 3,
                turnIds: ['t1', 't2'],
                distillKind: 'immediate',
                createdAt: NOW,
            });
            await tx.insertJob({
                id: id(31),
                sessionId: 's1',
                archivePath: 'a.jsonl',
                lineStart: 1,
                lineEnd: 3,
                turnIds: ['t1', 't2'],
                distillKind: 'episodic_deferred',
                createdAt: NOW,
            });
        });
        expect((await r.listPendingJobs('immediate')).map((job) => job.id)).toEqual([id(30)]);
        expect((await r.listPendingJobs()).length).toBe(2);
        await r.withTx(async (tx) => {
            await tx.updateJob(id(30), { status: 'distilled', distilledAt: NOW, attemptCount: 1 });
        });
        expect((await r.listPendingJobs()).map((job) => job.id)).toEqual([id(31)]);
        const job = (await r.listJobsBySession('s1'))[0];
        expect(job?.turnIds).toEqual(['t1', 't2']);
        expect(job?.distilledAt?.toISOString()).toBe(NOW.toISOString());
    });

    it('孤儿指针修复：有版本但 current_version_id 为空', async () => {
        const r = await repo();
        await r.withTx(async (tx) => {
            await tx.insertMemory(memory());
            await tx.insertVersion(version(id(1)));
        });
        expect(await r.repairOrphanPointers()).toBe(1);
        expect((await r.findById(id(1)))?.currentVersionId).toBe(id(2));
        expect(await r.repairOrphanPointers()).toBe(0);
    });

    it('共享 source 扫描与墓碑判定', async () => {
        const r = await repo();
        await r.withTx(async (tx) => {
            await tx.insertMemory(memory({ id: id(40), dedupKey: 'k40' }));
            await tx.insertVersion(version(id(40), { id: id(41), memoryId: id(40) }));
            await tx.updatePointer(id(40), id(41), {});
            await tx.insertMemory(
                memory({
                    id: id(42),
                    type: 'episodic',
                    dedupKey: 'k42',
                    ttlHint: 'until_event',
                    sourceRef: { refs: [ref('sha256:a', 1)] },
                }),
            );
            await tx.insertVersion(version(id(42), { id: id(43), memoryId: id(42) }));
            await tx.updatePointer(id(42), id(43), {});
        });
        const shared = await r.scanSharedSource([ref('sha256:a', 1)], [id(40)]);
        expect(shared.map((row) => row.id)).toEqual([id(42)]);
        expect(await r.isTombstoned([ref('sha256:a', 1)])).toBe(false);
        await r.withTx(async (tx) => {
            await tx.insertDeletionLog({
                id: id(44),
                scopeType: 'memory',
                scopeValue: id(40),
                sources: [{ quote_hash: 'sha256:a' }],
                requestedAt: NOW,
            });
        });
        expect(await r.isTombstoned([ref('sha256:a', 1)])).toBe(true);
        expect(await r.isTombstoned([ref('sha256:other', 2)])).toBe(false);
    });

    it('物理删除级联 versions/usage，superseded_by 置空', async () => {
        const r = await repo();
        await r.withTx(async (tx) => {
            await tx.insertMemory(memory({ id: id(50), dedupKey: 'k50' }));
            await tx.insertVersion(version(id(50), { id: id(51), memoryId: id(50) }));
            await tx.updatePointer(id(50), id(51), {});
            await tx.recordUsage({
                id: id(52),
                memoryId: id(50),
                sessionId: 's1',
                event: 'hit',
                createdAt: NOW,
            });
            await tx.insertMemory(memory({ id: id(53), dedupKey: 'k53' }));
            await tx.insertVersion(version(id(53), { id: id(54), memoryId: id(53) }));
            await tx.updatePointer(id(53), id(54), {});
            await tx.updateStatus(id(53), 'superseded', { supersededBy: id(50) });
        });
        expect(await r.deleteMemories([id(50)])).toBe(1);
        expect(await r.findById(id(50))).toBeUndefined();
        expect(await r.listVersions(id(50))).toEqual([]);
        expect(await r.listUsage(id(50))).toEqual([]);
        expect((await r.findById(id(53)))?.supersededBy).toBeNull();
    });
});
