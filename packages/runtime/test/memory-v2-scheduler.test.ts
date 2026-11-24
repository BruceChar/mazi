import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ColdArchive } from '../src/memory/v2/archive.js';
import { MEMORY_V2_BASELINE } from '../src/memory/v2/config.js';
import type {
    ArchiveTurn,
    DistillerPort,
    EmbeddingPort,
    NewMemoryRow,
} from '../src/memory/v2/contract.js';
import { MemoryDynamicsRunner } from '../src/memory/v2/dynamics-runner.js';
import { FakeDistiller } from '../src/memory/v2/distill/fake.js';
import { DistillPipeline } from '../src/memory/v2/distill/pipeline.js';
import { JobRegistry } from '../src/memory/v2/ingest/jobs.js';
import { MemoryIngestor } from '../src/memory/v2/ingest/writer.js';
import { MemoryDatabase } from '../src/memory/v2/pglite/client.js';
import { PgliteMemoryRepository } from '../src/memory/v2/pglite/repository.js';
import { MemoryScheduler, type SchedulerMetrics } from '../src/memory/v2/scheduler.js';

const dirs: string[] = [];
const databases: MemoryDatabase[] = [];

function tmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mazi-memory-v2-scheduler-'));
    dirs.push(dir);
    return dir;
}

afterEach(async () => {
    for (const db of databases.splice(0)) await db.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function uuid(n: number): string {
    return `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
}

function vector(seed: number): number[] {
    return Array.from({ length: 768 }, (_, index) => (index === seed ? 1 : 0));
}

function seedOf(text: string): number {
    let sum = 0;
    for (const char of text) sum = (sum * 31 + (char.codePointAt(0) ?? 0)) % 768;
    return sum;
}

class FakeEmbedding implements EmbeddingPort {
    readonly modelVersion = 'fake@768';
    readonly dimensions = 768 as const;

    async embed(text: string): Promise<readonly number[]> {
        return vector(seedOf(text));
    }
}

function turn(over: Partial<ArchiveTurn> = {}): ArchiveTurn {
    return {
        turnId: 't1',
        sessionId: 's1',
        role: 'user',
        at: new Date('2026-11-25T06:00:00.000Z'),
        text: '我下周三入职，做后端',
        ...over,
    };
}

interface Harness {
    readonly archive: ColdArchive;
    readonly repo: PgliteMemoryRepository;
    readonly registry: JobRegistry;
    readonly scheduler: MemoryScheduler;
    readonly now: { value: Date };
    readonly metrics: SchedulerMetrics[];
}

async function harness(
    turns: ArchiveTurn[] = [turn()],
    distiller?: DistillerPort,
): Promise<Harness> {
    const now = { value: new Date('2026-11-25T06:00:00.000Z') };
    const archive = new ColdArchive({ dir: tmpDir(), now: () => now.value });
    await archive.open();
    const db = await MemoryDatabase.open({ dataDir: null });
    databases.push(db);
    const repo = new PgliteMemoryRepository(db);
    const registry = new JobRegistry(repo, archive, { now: () => now.value });
    if (turns.length > 0) {
        const appended = await archive.append(turns);
        await registry.registerSegment(appended.segments[0]!);
    }
    const pipeline = new DistillPipeline(
        repo,
        archive,
        distiller ?? new FakeDistiller(),
        { now: () => now.value },
    );
    const embedding = new FakeEmbedding();
    const ingestor = new MemoryIngestor(repo, pipeline, embedding, { now: () => now.value });
    const dynamics = new MemoryDynamicsRunner(repo, { now: () => now.value });
    const metrics: SchedulerMetrics[] = [];
    const scheduler = new MemoryScheduler(repo, archive, ingestor, dynamics, embedding, {
        now: () => now.value,
        onMetrics: (value) => metrics.push(value),
    });
    return { archive, repo, registry, scheduler, now, metrics };
}

async function seed(repo: PgliteMemoryRepository, row: Partial<NewMemoryRow>): Promise<string> {
    const id = row.id ?? uuid(1);
    await repo.withTx(async (tx) => {
        await tx.insertMemory({
            id,
            type: 'fact_state',
            content: '用户初始化',
            observedAt: new Date('2026-11-25T05:00:00.000Z'),
            capturedAt: new Date('2026-11-25T05:00:00.000Z'),
            confidence: 0.9,
            confidencePrior: 0.9,
            embedding: vector(1),
            embeddingModelVersion: 'fake@768',
            ...row,
        });
    });
    return id;
}

describe('M8 调度器', () => {
    it('静默 10min 后合并 deferred；immediate 逐条先跑', async () => {
        const h = await harness();
        await h.scheduler.tick();
        expect(h.metrics[0]?.immediateJobs).toBe(1);
        expect((await h.repo.listPendingJobs('episodic_deferred')).length).toBe(1);
        expect((await h.repo.listActive()).map((memory) => memory.type)).toEqual(['fact_state']);

        h.now.value = new Date('2026-11-25T06:11:00.000Z');
        const metrics = await h.scheduler.tick();
        expect(metrics.episodicMerges).toBe(1);
        expect(await h.repo.listPendingJobs()).toEqual([]);
        expect((await h.repo.listActive()).filter((memory) => memory.type === 'episodic')).toHaveLength(1);
    });

    it('24h 强制：无静默也合并已积累 turns', async () => {
        const h = await harness();
        h.now.value = new Date('2026-11-26T07:00:00.000Z');
        const second = await h.archive.append([
            turn({ turnId: 't2', text: '我负责订单模块', at: h.now.value }),
        ]);
        await h.registry.registerSegment(second.segments[0]!);

        const metrics = await h.scheduler.tick();
        expect(metrics.episodicMerges).toBe(1);
        expect(await h.repo.listPendingJobs()).toEqual([]);
        const episodic = (await h.repo.listActive()).filter((memory) => memory.type === 'episodic');
        expect(episodic).toHaveLength(1);
        expect(episodic[0]?.sourceRef?.refs.map((ref) => ref.turnId).sort()).toEqual(['t1', 't2']);
    });

    it('过期扫描：写 state_transition 版本并迁出 active', async () => {
        const h = await harness([]);
        const id = await seed(h.repo, {
            expiresAt: new Date('2026-11-25T05:30:00.000Z'),
        });
        const metrics = await h.scheduler.tick();
        expect(metrics.expired).toBe(1);
        expect((await h.repo.findById(id))?.status).toBe('expired');
        expect((await h.repo.latestVersion(id))?.changeReason).toBe('state_transition');
        expect((await h.repo.listActive()).some((memory) => memory.id === id)).toBe(false);
    });

    it('embedding backfill：缺失向量补齐并修复孤儿指针', async () => {
        const h = await harness([]);
        const id = await seed(h.repo, { embedding: null, embeddingModelVersion: null });
        const metrics = await h.scheduler.tick();
        expect(metrics.backfilled).toBe(1);
        expect((await h.repo.findById(id))?.embedding).toHaveLength(768);
    });

    it('衰减每日一次：同 UTC 日重复 tick 不二次衰减', async () => {
        const h = await harness([]);
        const id = await seed(h.repo, {
            capturedAt: new Date('2026-08-01T00:00:00.000Z'),
            observedAt: new Date('2026-08-01T00:00:00.000Z'),
        });
        expect((await h.scheduler.tick()).decayed).toBe(1);
        expect((await h.repo.findById(id))?.confidence).toBeCloseTo(0.81, 6);
        expect((await h.scheduler.tick()).decayed).toBe(0);
    });

    it('单飞：并发 tick 只有一个真正执行', async () => {
        let releases = 0;
        const slow: DistillerPort = {
            promptVersion: 'slow@1',
            distill: async () => {
                releases += 1;
                await new Promise((resolve) => setTimeout(resolve, 20));
                return { memories: [], model: 'slow@1', promptVersion: 'slow@1' };
            },
        };
        const h = await harness([turn()], slow);
        const [first, second] = await Promise.all([h.scheduler.tick(), h.scheduler.tick()]);
        expect(first.lastTickAt).not.toBeNull();
        expect(second).toEqual({
            episodicMerges: 0,
            immediateJobs: 0,
            backfilled: 0,
            expired: 0,
            decayed: 0,
            failures: 0,
            lastTickAt: null,
        });
        expect(releases).toBeGreaterThanOrEqual(1);
    });
});

describe('M8 常量', () => {
    it('tick 基线与配置一致', () => {
        expect(MEMORY_V2_BASELINE.tickMs).toBe(300_000);
    });
});
