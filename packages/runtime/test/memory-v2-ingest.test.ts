import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ColdArchive } from '../src/memory/v2/archive.js';
import type {
    ArchiveTurn,
    DistilledMemoryDraft,
    DistillerPort,
    EmbeddingPort,
    JobRow,
    NewMemoryRow,
} from '../src/memory/v2/contract.js';
import { MemoryCorrection, NoVersionChange } from '../src/memory/v2/correction.js';
import { quoteSetKey } from '../src/memory/v2/dedup.js';
import { quoteHash } from '../src/memory/v2/distill/evidence.js';
import { FakeDistiller } from '../src/memory/v2/distill/fake.js';
import { DistillPipeline } from '../src/memory/v2/distill/pipeline.js';
import { JobRegistry } from '../src/memory/v2/ingest/jobs.js';
import { MemoryIngestor } from '../src/memory/v2/ingest/writer.js';
import { MemoryDatabase } from '../src/memory/v2/pglite/client.js';
import { PgliteMemoryRepository } from '../src/memory/v2/pglite/repository.js';

const dirs: string[] = [];
const databases: MemoryDatabase[] = [];

function tmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mazi-memory-v2-ingest-'));
    dirs.push(dir);
    return dir;
}

afterEach(async () => {
    for (const db of databases.splice(0)) await db.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lineEndOf(run: { readonly lineStart: number; readonly lineEnd: number }): number {
    return Math.max(run.lineStart, run.lineEnd);
}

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
    readonly modelVersion = 'fake-embedding@768';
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

function draft(over: Partial<DistilledMemoryDraft> = {}): DistilledMemoryDraft {
    return {
        type: 'fact_state',
        content: '用户将在下周三入职',
        ttlHint: 'weeks',
        observedAt: new Date('2026-11-25T06:00:00.000Z'),
        evidenceLevel: 'user_explicit',
        evidence: [{ turnId: 't1', quote: '我下周三入职，做后端' }],
        classificationReason: '用户陈述',
        importance: 0.6,
        ...over,
    };
}

class ScriptedDistiller implements DistillerPort {
    readonly promptVersion = 'scripted@1';

    constructor(private readonly drafts: readonly DistilledMemoryDraft[]) {}

    async distill() {
        return { memories: this.drafts, model: 'scripted@1', promptVersion: this.promptVersion };
    }
}

interface Harness {
    readonly archive: ColdArchive;
    readonly repo: PgliteMemoryRepository;
    readonly pipeline: DistillPipeline;
    readonly ingestor: MemoryIngestor;
    readonly correction: MemoryCorrection;
    readonly now: { value: Date };
}

async function harness(
    options: { turns?: ArchiveTurn[]; drafts?: DistilledMemoryDraft[] } = {},
): Promise<Harness> {
    const now = { value: new Date('2026-11-25T07:00:00.000Z') };
    const archive = new ColdArchive({ dir: tmpDir(), now: () => now.value });
    await archive.open();
    const db = await MemoryDatabase.open({ dataDir: null });
    databases.push(db);
    const repo = new PgliteMemoryRepository(db);
    const registry = new JobRegistry(repo, archive, { now: () => now.value });
    await registry.registerSegment((await archive.append(options.turns ?? [turn()])).segments[0]!);
    const distiller =
        options.drafts === undefined ? new FakeDistiller() : new ScriptedDistiller(options.drafts);
    const pipeline = new DistillPipeline(repo, archive, distiller, { now: () => now.value });
    const ingestor = new MemoryIngestor(repo, pipeline, new FakeEmbedding(), {
        now: () => now.value,
    });
    const correction = new MemoryCorrection(repo, ingestor, { now: () => now.value });
    return { archive, repo, pipeline, ingestor, correction, now };
}

async function immediateJob(repo: PgliteMemoryRepository): Promise<JobRow> {
    return (await repo.listPendingJobs('immediate'))[0]!;
}

async function insertRaw(
    repo: PgliteMemoryRepository,
    row: Partial<NewMemoryRow> & { readonly dedupKey: string },
): Promise<string> {
    const id = row.id ?? uuid(777);
    const full: NewMemoryRow = {
        id,
        type: 'fact_state',
        content: '用户将在下周三入职',
        observedAt: new Date('2026-11-25T06:00:00.000Z'),
        confidence: 0.9,
        confidencePrior: 0.9,
        importance: 0.6,
        ttlHint: 'weeks',
        embedding: null,
        ...row,
    };
    await repo.withTx(async (tx) => {
        await tx.insertMemory(full);
    });
    return id;
}

describe('M4 查重入库', () => {
    it('新事实：主表 + v1 + 指针 + 向量 + 过期时间', async () => {
        const { repo, ingestor } = await harness();
        const outcome = await ingestor.ingestJob(await immediateJob(repo));
        expect(outcome.status).toBe('distilled');
        expect(outcome.results[0]?.path).toBe('insert');

        const id = outcome.results[0]!.memoryId;
        const memory = await repo.findById(id);
        expect(memory?.status).toBe('active');
        expect(memory?.confidence).toBe(0.9);
        expect(memory?.dedupKey).toMatch(/^q:/);
        expect(memory?.embedding).toHaveLength(768);
        expect(memory?.expiresAt?.toISOString()).toBe('2026-12-23T06:00:00.000Z');

        const version = await repo.latestVersion(id);
        expect(version?.version).toBe(1);
        expect(memory?.currentVersionId).toBe(version?.id);
    });

    it('同源重蒸：余弦 ≥ τ 时跳过，不追加版本', async () => {
        const { archive, repo, ingestor } = await harness();
        await ingestor.ingestJob(await immediateJob(repo));
        const second = await archive.append([turn({ turnId: 't2' })]);
        const registry = new JobRegistry(repo, archive);
        await registry.registerSegment(second.segments[0]!);

        const outcome = await ingestor.ingestJob(await immediateJob(repo));
        expect(outcome.results[0]?.path).toBe('skip');
        const memory = await repo.findById(outcome.results[0]!.memoryId);
        expect((await repo.listVersions(memory!.id)).length).toBe(1);
    });

    it('同键不同表述：余弦 < τ 时版本切换为 v2，identity 不变', async () => {
        const { archive, repo, now, ingestor } = await harness({
            drafts: [draft({ content: '用户将在下周三入职' })],
        });
        const first = await ingestor.ingestJob(await immediateJob(repo));
        const memoryId = first.results[0]!.memoryId;

        await archive.append([turn({ turnId: 't2' })]);
        const registry = new JobRegistry(repo, archive, { now: () => now.value });
        await registry.registerSegment(
            (await archive.listRuns()).at(-1)!,
        );
        const changed = await new MemoryIngestor(
            repo,
            new DistillPipeline(
                repo,
                archive,
                new ScriptedDistiller([
                    draft({
                        content: '用户将在下周三入职后端岗',
                        evidence: [{ turnId: 't2', quote: '我下周三入职，做后端' }],
                    }),
                ]),
                { now: () => now.value },
            ),
            new FakeEmbedding(),
            { now: () => now.value },
        ).ingestJob(await immediateJob(repo));

        expect(changed.results[0]?.path).toBe('version');
        expect(changed.results[0]?.memoryId).toBe(memoryId);
        const memory = await repo.findById(memoryId);
        expect(memory?.content).toBe('用户将在下周三入职后端岗');
        expect((await repo.listVersions(memoryId)).length).toBe(2);
        expect((await repo.listVersions(memoryId))[1]?.changeReason).toBe('backfill');
    });

    it('既有记忆无向量：等待不消耗 attempt；超保险丝后切换并置 review', async () => {
        const { repo, ingestor, now } = await harness();
        const text = turn().text;
        const key = quoteSetKey([
            { archivePath: '', lineNo: 0, turnId: 't1', quoteHash: quoteHash(text) },
        ]);
        const id = await insertRaw(repo, { dedupKey: key });

        const first = await ingestor.ingestJob(await immediateJob(repo));
        expect(first.status).toBe('waiting');
        const waitingJob = (await repo.listPendingJobs('immediate'))[0]!;
        expect(waitingJob.attemptCount).toBe(0);
        expect(waitingJob.firstPendingAt).not.toBeNull();

        now.value = new Date('2026-11-25T07:30:00.000Z');
        expect((await ingestor.ingestJob(waitingJob)).status).toBe('waiting');

        now.value = new Date('2026-11-25T09:00:00.000Z');
        const fused = await ingestor.ingestJob(waitingJob);
        expect(fused.results[0]?.path).toBe('version');
        const memory = await repo.findById(id);
        expect(memory?.needsReview).toBe(true);
        expect(memory?.embedding).toHaveLength(768);
    });
});

describe('M4 episodic 四支', () => {
    async function ingestEpisodic(h: Harness): Promise<string> {
        await h.ingestor.ingestPending();
        return (await h.repo.listActive()).find((memory) => memory.type === 'episodic')!.id;
    }

    it('新 ⊇ 旧：取代旧摘要并回填 superseded_by', async () => {
        const h = await harness();
        const oldId = await ingestEpisodic(h);
        await h.archive.append([turn({ turnId: 't2', text: '我负责订单模块' })]);
        const run = (await h.archive.listRuns())[0]!;
        await new JobRegistry(h.repo, h.archive).registerSegment({
            ...run,
            lineStart: 1,
            lineEnd: 2,
            turnIds: ['t1', 't2'],
        });
        const outcomes = await h.ingestor.ingestPending();
        const superseded = outcomes.flatMap((o) => o.results).find((r) => r.path === 'supersede');
        expect(superseded).toBeDefined();

        const old = await h.repo.findById(oldId);
        expect(old?.status).toBe('superseded');
        expect(old?.supersededBy).toBe(superseded?.memoryId);
        expect((await h.repo.listActive()).filter((m) => m.type === 'episodic')).toHaveLength(1);
    });

    it('新 ⊂ 旧且差集未命中墓碑：跳过并给旧记忆置 review', async () => {
        const h = await harness();
        await h.archive.append([turn({ turnId: 't2', text: '我负责订单模块' })]);
        const run = (await h.archive.listRuns())[0]!;
        await new JobRegistry(h.repo, h.archive).registerSegment({
            ...run,
            lineStart: 1,
            lineEnd: 2,
            turnIds: ['t1', 't2'],
        });
        await h.ingestor.ingestPending();
        const activeId = (await h.repo.listActive()).find((m) => m.type === 'episodic')!.id;

        await h.repo.withTx(async (tx) => {
            await tx.insertJob({
                id: uuid(31),
                sessionId: 's1',
                archivePath: run.archivePath,
                lineStart: lineEndOf(run),
                lineEnd: run.lineEnd,
                turnIds: ['t2'],
                distillKind: 'episodic_deferred',
                createdAt: new Date('2026-11-25T07:00:00.000Z'),
            });
        });
        const outcome = await h.ingestor.ingestJob(
            (await h.repo.listPendingJobs('episodic_deferred'))[0]!,
        );
        expect(outcome.results[0]?.path).toBe('review');
        expect((await h.repo.findById(activeId))?.needsReview).toBe(true);
    });

    it('新 ⊂ 旧且差集命中墓碑：取代为干净摘要', async () => {
        const h = await harness();
        await h.archive.append([turn({ turnId: 't2', text: '我负责订单模块' })]);
        const run = (await h.archive.listRuns())[0]!;
        await new JobRegistry(h.repo, h.archive).registerSegment({
            ...run,
            lineStart: 1,
            lineEnd: 2,
            turnIds: ['t1', 't2'],
        });
        await h.ingestor.ingestPending();
        const oldId = (await h.repo.listActive()).find((m) => m.type === 'episodic')!.id;
        await h.repo.withTx(async (tx) => {
            await tx.insertDeletionLog({
                id: uuid(41),
                scopeType: 'memory',
                scopeValue: null,
                sources: [{ archive_path: run.archivePath, line_no: 1 }],
                requestedAt: new Date(),
            });
            await tx.insertJob({
                id: uuid(42),
                sessionId: 's1',
                archivePath: run.archivePath,
                lineStart: 2,
                lineEnd: 2,
                turnIds: ['t2'],
                distillKind: 'episodic_deferred',
                createdAt: new Date('2026-11-25T07:00:00.000Z'),
            });
        });
        const outcome = await h.ingestor.ingestJob(
            (await h.repo.listPendingJobs('episodic_deferred'))[0]!,
        );
        expect(outcome.results[0]?.path).toBe('supersede');
        expect((await h.repo.findById(oldId))?.status).toBe('superseded');
    });
});

describe('M4 纠正面', () => {
    async function inserted(): Promise<{ h: Harness; id: string }> {
        const h = await harness();
        const outcome = await h.ingestor.ingestJob(await immediateJob(h.repo));
        return { h, id: outcome.results[0]!.memoryId };
    }

    it('switchVersion：内容变更写新版本；无变更拒绝', async () => {
        const { h, id } = await inserted();
        const result = await h.correction.switchVersion(id, { content: '用户下周三入职后端岗' });
        expect(result).toMatchObject({ path: 'version', memoryId: id, version: 2 });
        expect((await h.repo.findById(id))?.content).toBe('用户下周三入职后端岗');

        await expect(
            h.correction.switchVersion(id, { content: '用户下周三入职后端岗' }),
        ).rejects.toBeInstanceOf(NoVersionChange);
        expect((await h.repo.listVersions(id)).length).toBe(2);
    });

    it('resetConfidence：回先验、记 usage、不产版本', async () => {
        const { h, id } = await inserted();
        await h.repo.withTx(async (tx) => {
            await tx.updateDynamics(id, { confidence: 0.3 });
        });
        const result = await h.correction.resetConfidence(id, 's1');
        expect(result.path).toBe('confidence');
        expect((await h.repo.findById(id))?.confidence).toBe(0.9);
        expect((await h.repo.listVersions(id)).length).toBe(1);
        expect((await h.repo.listUsage(id)).map((row) => row.event)).toContain('corrected');
    });

    it('supersede：旧记忆转历史，新草稿成为 active', async () => {
        const { h, id } = await inserted();
        const result = await h.correction.supersede(
            id,
            draft({ content: '用户改口：下月入职', evidence: [{ turnId: 't1', quote: '我下周三入职，做后端' }] }),
        );
        expect(result.path).toBe('supersede');
        expect((await h.repo.findById(id))?.status).toBe('superseded');
        expect((await h.repo.findById(result.memoryId))?.status).toBe('active');
    });

    it('reject：仅 needs_review 可用，清标志并留 manual 版本', async () => {
        const { h, id } = await inserted();
        await h.repo.withTx(async (tx) => {
            await tx.updateDynamics(id, { needsReview: true });
        });
        const result = await h.correction.reject(id);
        expect(result.path).toBe('version');
        expect((await h.repo.findById(id))?.needsReview).toBe(false);
        expect((await h.repo.listVersions(id))[1]?.changeReason).toBe('manual');
    });
});

describe('M4 端到端', () => {
    it('immediate + deferred 双 job 都入库，重跑幂等', async () => {
        const { repo, ingestor } = await harness();
        const outcomes = await ingestor.ingestPending();
        expect(outcomes.map((item) => item.status)).toEqual(['distilled', 'distilled']);
        expect(await repo.listActive()).toHaveLength(2);

        const again = await ingestor.ingestPending();
        expect(again).toEqual([]);
        expect(await repo.listActive()).toHaveLength(2);
    });

    it('墓碑导致空段：job 正常 distilled，不写记忆', async () => {
        const { archive, repo, ingestor } = await harness();
        const runs = await archive.listRuns();
        await repo.withTx(async (tx) => {
            await tx.insertDeletionLog({
                id: uuid(1),
                scopeType: 'memory',
                scopeValue: null,
                sources: [{ archive_path: runs[0]!.archivePath, line_no: 1 }],
                requestedAt: new Date(),
            });
        });
        const outcomes = await ingestor.ingestPending();
        expect(outcomes.every((item) => item.status === 'distilled')).toBe(true);
        expect(await repo.listActive()).toHaveLength(0);
    });
});
