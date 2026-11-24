import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ColdArchive } from '../src/memory/v2/archive.js';
import type {
    ArchiveTurn,
    DistillInput,
    DistillOutput,
    DistillerPort,
    JobRow,
} from '../src/memory/v2/contract.js';
import { locateQuote } from '../src/memory/v2/distill/evidence.js';
import { FakeDistiller } from '../src/memory/v2/distill/fake.js';
import { DistillPipeline } from '../src/memory/v2/distill/pipeline.js';
import { allowedTypes, buildPrompt, stripCodeFence } from '../src/memory/v2/distill/prompt.js';
import {
    validateDistillOutput,
    type EvidenceContext,
} from '../src/memory/v2/distill/schema.js';
import { JobRegistry } from '../src/memory/v2/ingest/jobs.js';
import { MemoryDatabase } from '../src/memory/v2/pglite/client.js';
import { PgliteMemoryRepository } from '../src/memory/v2/pglite/repository.js';

const dirs: string[] = [];
const databases: MemoryDatabase[] = [];

function tmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mazi-memory-v2-distill-'));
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

const NOW = new Date('2026-11-25T06:00:00.000Z');

function turn(over: Partial<ArchiveTurn> = {}): ArchiveTurn {
    return {
        turnId: 't1',
        sessionId: 's1',
        role: 'user',
        at: NOW,
        text: '我下周三入职，做后端',
        ...over,
    };
}

function input(over: Partial<DistillInput> = {}): DistillInput {
    return {
        kind: 'immediate',
        sessionId: 's1',
        turns: [turn()],
        now: NOW,
        ...over,
    };
}

function contextFor(turns: readonly ArchiveTurn[]): ReadonlyMap<string, EvidenceContext> {
    const map = new Map<string, EvidenceContext>();
    for (const item of turns) {
        map.set(item.turnId, { archivePath: 'p', lineNo: 1, text: item.text });
    }
    return map;
}

function draft(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        type: 'fact_state',
        content: '下周三入职',
        ttlHint: 'weeks',
        observedAt: NOW.toISOString(),
        evidenceLevel: 'user_explicit',
        evidence: [{ turnId: 't1', quote: '我下周三入职，做后端' }],
        classificationReason: '用户陈述入职时间',
        importance: 0.6,
        ...over,
    };
}

describe('M3 prompt', () => {
    it('类型白名单按 kind 分离，deferred 只允许 episodic', () => {
        expect(allowedTypes('immediate')).toEqual(['fact_state', 'fact_durable', 'behavior']);
        expect(allowedTypes('episodic_deferred')).toEqual(['episodic']);
    });

    it('prompt 带会话轮次与 ttl 规则；代码围栏可剥离', () => {
        const built = buildPrompt(input());
        expect(built.user).toContain('[t1] user');
        expect(built.user).toContain('我下周三入职，做后端');
        expect(built.user).toContain('fact_state ∈ {days,weeks}');
        expect(stripCodeFence('```json\n{"memories":[]}\n```')).toBe('{"memories":[]}');
    });
});

describe('M3 证据定位', () => {
    it('char_range 是 Unicode 码点偏移，并统计出现次数', () => {
        const located = locateQuote('🍜 明天入职', '明天入职');
        expect(located).toEqual({ charRange: [2, 6], occurrences: 1 });
        expect(locateQuote('好的，好的', '好的')?.occurrences).toBe(2);
        expect(locateQuote('abc', 'abcd')).toBeUndefined();
    });
});

describe('M3 输出校验', () => {
    it('非法 type / ttl / 证据 / behavior 规则逐条丢弃', () => {
        const result = validateDistillOutput(
            {
                memories: [
                    draft({ type: 'episodic' }),
                    draft({ type: 'fact_durable', ttlHint: 'days' }),
                    draft({ evidence: [{ turnId: 't1', quote: '不存在的句子' }] }),
                    draft({ evidence: [{ turnId: 'ghost', quote: '我下周三入职，做后端' }] }),
                    draft({ type: 'behavior', ttlHint: 'until_event', evidenceLevel: 'llm_inferred' }),
                    draft(),
                ],
            },
            input(),
            contextFor([turn()]),
        );
        expect(result.drafts).toHaveLength(1);
        expect(result.dropped.map((item) => item.reason).sort()).toEqual([
            'behavior_rule',
            'evidence_not_found',
            'ttl_not_allowed',
            'type_not_allowed',
            'unknown_turn',
        ]);
    });

    it('importance 截断到 [0.3,0.9]，缺省按 type 取值', () => {
        const clamped = validateDistillOutput(
            { memories: [draft({ importance: 1.4 })] },
            input(),
            contextFor([turn()]),
        );
        expect(clamped.drafts[0]?.draft.importance).toBe(0.9);
        const fallback = validateDistillOutput(
            { memories: [draft({ importance: undefined })] },
            input(),
            contextFor([turn()]),
        );
        expect(fallback.drafts[0]?.draft.importance).toBe(0.6);
    });

    it('quote 多次出现：取首次定位并标 needsReview', () => {
        const repeated = turn({ text: '好的，好的', turnId: 't1' });
        const result = validateDistillOutput(
            { memories: [draft({ evidence: [{ turnId: 't1', quote: '好的' }] })] },
            input({ turns: [repeated] }),
            contextFor([repeated]),
        );
        expect(result.drafts[0]?.needsReview).toBe(true);
        expect(result.drafts[0]?.draft.evidence).toHaveLength(1);
    });

    it('同 quote 同 type 合并，跨 type 不合并', () => {
        const result = validateDistillOutput(
            {
                memories: [
                    draft({ content: '下周三入职' }),
                    draft({ content: '做后端' }),
                    draft({ type: 'behavior', content: '偏好后端', ttlHint: 'until_event' }),
                ],
            },
            input(),
            contextFor([turn()]),
        );
        expect(result.drafts).toHaveLength(2);
        expect(result.drafts[0]?.draft.content).toBe('下周三入职；做后端');
    });

    it('输出缺少 memories 数组视为致命错误', () => {
        expect(() => validateDistillOutput({ memories: 'x' }, input(), new Map())).toThrow(
            /memories/i,
        );
    });
});

async function setup(): Promise<{
    archive: ColdArchive;
    repo: PgliteMemoryRepository;
    pipeline: DistillPipeline;
    jobs: JobRow[];
    segmentPath: string;
}> {
    const archive = new ColdArchive({ dir: tmpDir(), now: () => NOW });
    await archive.open();
    const db = await MemoryDatabase.open({ dataDir: null });
    databases.push(db);
    const repo = new PgliteMemoryRepository(db);
    const registry = new JobRegistry(repo, archive, { now: () => NOW });
    const appended = await archive.append([turn()]);
    const segment = appended.segments[0]!;
    await registry.registerSegment(segment);
    const pipeline = new DistillPipeline(repo, archive, new FakeDistiller(), { now: () => NOW });
    return {
        archive,
        repo,
        pipeline,
        jobs: await repo.listPendingJobs(),
        segmentPath: segment.archivePath,
    };
}

describe('M3 管道', () => {
    it('假蒸馏端到端：immediate 产事实，deferred 产 episodic', async () => {
        const { repo, pipeline } = await setup();
        const results = await pipeline.processPending();
        expect(results.map((result) => result.status)).toEqual(['distilled', 'distilled']);
        expect(results[0]?.drafts[0]?.draft.type).toBe('fact_state');
        expect(results[0]?.drafts[0]?.draft.evidence[0]?.quote).toBe('我下周三入职，做后端');
        expect(results[1]?.drafts[0]?.draft.type).toBe('episodic');
        expect(results[1]?.drafts[0]?.draft.evidence).toHaveLength(1);

        const jobs = await repo.listPendingJobs();
        expect(jobs).toEqual([]);
    });

    it('prepareJob 不结算 job；processJob 才置 distilled', async () => {
        const { repo, pipeline, jobs } = await setup();
        const job = jobs.find((item) => item.distillKind === 'immediate')!;
        const plan = await pipeline.prepareJob(job);
        expect(plan.status).toBe('distilled');
        expect((await repo.listPendingJobs()).length).toBe(2);
        await pipeline.processJob(job);
        expect((await repo.listPendingJobs()).length).toBe(1);
    });

    it('墓碑行被过滤：整段无 turn 时 distilled 且 tombstoned=1', async () => {
        const { repo, pipeline, jobs, segmentPath } = await setup();
        await repo.withTx(async (tx) => {
            await tx.insertDeletionLog({
                id: uuid(1),
                scopeType: 'memory',
                scopeValue: null,
                sources: [{ archive_path: segmentPath, line_no: 1 }],
                requestedAt: NOW,
            });
        });
        const job = jobs.find((item) => item.distillKind === 'immediate')!;
        const result = await pipeline.processJob(job);
        expect(result.status).toBe('distilled');
        expect(result.tombstonedTurns).toBe(1);
        expect(result.drafts).toEqual([]);
    });

    it('蒸馏调用失败：failed + attempt_count 推进 + last_error', async () => {
        const archive = new ColdArchive({ dir: tmpDir(), now: () => NOW });
        await archive.open();
        const db = await MemoryDatabase.open({ dataDir: null });
        databases.push(db);
        const repo = new PgliteMemoryRepository(db);
        const registry = new JobRegistry(repo, archive, { now: () => NOW });
        await registry.registerSegment((await archive.append([turn()])).segments[0]!);
        const broken: DistillerPort = {
            promptVersion: 'broken@1',
            distill: async () => {
                throw new Error('upstream 502');
            },
        };
        const pipeline = new DistillPipeline(repo, archive, broken, { now: () => NOW });
        const job = (await repo.listPendingJobs('immediate'))[0]!;
        const result = await pipeline.processJob(job);
        expect(result.status).toBe('failed');
        const failed = (await repo.listJobsBySession('s1')).find(
            (item) => item.distillKind === 'immediate',
        )!;
        expect(failed.status).toBe('failed');
        expect(failed.attemptCount).toBe(1);
        expect(failed.lastError).toContain('502');
    });

    it('输出结构非法：job failed 且错误以 invalid_output 开头', async () => {
        const archive = new ColdArchive({ dir: tmpDir(), now: () => NOW });
        await archive.open();
        const db = await MemoryDatabase.open({ dataDir: null });
        databases.push(db);
        const repo = new PgliteMemoryRepository(db);
        const registry = new JobRegistry(repo, archive, { now: () => NOW });
        await registry.registerSegment((await archive.append([turn()])).segments[0]!);
        const bad: DistillerPort = {
            promptVersion: 'bad@1',
            distill: async () => ({ memories: 'oops' }) as unknown as DistillOutput,
        };
        const pipeline = new DistillPipeline(repo, archive, bad, { now: () => NOW });
        const job = (await repo.listPendingJobs('immediate'))[0]!;
        expect((await pipeline.processJob(job)).status).toBe('failed');
        const stored = (await repo.listJobsBySession('s1')).find(
            (item) => item.distillKind === 'immediate',
        );
        expect(stored?.lastError).toMatch(/invalid_output/);
    });
});
