import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ColdArchive } from '../src/memory/v2/archive.js';
import { MEMORY_V2_BASELINE } from '../src/memory/v2/config.js';
import type {
    ArchiveTurn,
    DistilledMemoryDraft,
    EmbeddingPort,
    JobRow,
    MemoryRow,
} from '../src/memory/v2/contract.js';
import { MemoryCorrection } from '../src/memory/v2/correction.js';
import { MemoryDeletionService } from '../src/memory/v2/deletion-service.js';
import { FakeDistiller } from '../src/memory/v2/distill/fake.js';
import { DistillPipeline } from '../src/memory/v2/distill/pipeline.js';
import { JobRegistry } from '../src/memory/v2/ingest/jobs.js';
import { MemoryIngestor } from '../src/memory/v2/ingest/writer.js';
import { MemoryDatabase } from '../src/memory/v2/pglite/client.js';
import { PgliteMemoryRepository } from '../src/memory/v2/pglite/repository.js';

const dirs: string[] = [];
const databases: MemoryDatabase[] = [];

function tmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mazi-memory-v2-deletion-'));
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
    readonly ingestor: MemoryIngestor;
    readonly correction: MemoryCorrection;
    readonly deletion: MemoryDeletionService;
    readonly now: { value: Date };
}

async function harness(turns: ArchiveTurn[] = [turn()]): Promise<Harness> {
    const now = { value: new Date('2026-11-25T08:00:00.000Z') };
    const archive = new ColdArchive({ dir: tmpDir(), now: () => now.value });
    await archive.open();
    const db = await MemoryDatabase.open({ dataDir: null });
    databases.push(db);
    const repo = new PgliteMemoryRepository(db);
    const registry = new JobRegistry(repo, archive, { now: () => now.value });
    await registry.registerSegment((await archive.append(turns)).segments[0]!);
    const pipeline = new DistillPipeline(repo, archive, new FakeDistiller(), {
        now: () => now.value,
    });
    const ingestor = new MemoryIngestor(repo, pipeline, new FakeEmbedding(), {
        now: () => now.value,
    });
    const correction = new MemoryCorrection(repo, ingestor, { now: () => now.value });
    const deletion = new MemoryDeletionService(repo, archive, registry, { now: () => now.value });
    return { archive, repo, registry, ingestor, correction, deletion, now };
}

function activeOf(repo: PgliteMemoryRepository, type: string): Promise<MemoryRow | undefined> {
    return repo.listActive().then((rows) => rows.find((row) => row.type === type));
}

describe('M7 删除级联', () => {
    it('memory：目标物理删除，共享源记忆降级并墓碑命中', async () => {
        const h = await harness();
        await h.ingestor.ingestPending();
        const fact = (await activeOf(h.repo, 'fact_state'))!;
        const episodic = (await activeOf(h.repo, 'episodic'))!;
        const refs = fact.sourceRef?.refs ?? [];

        const result = await h.deletion.delete('memory', fact.id);
        expect(result.memoriesDeleted).toBe(1);
        expect(result.sharedDemoted).toBe(1);
        expect(await h.repo.findById(fact.id)).toBeUndefined();

        const demoted = (await h.repo.findById(episodic.id))!;
        expect(demoted.injectionBlocked).toBe(true);
        expect(demoted.needsReview).toBe(true);
        expect((await h.repo.listUsage(episodic.id)).map((row) => row.event)).toContain(
            'privacy_demoted',
        );
        expect(await h.repo.isTombstoned(refs)).toBe(true);
        const lines = await h.archive.sessionTurns('s1');
        expect(lines[0]?.turn.text).toContain('[REDACTED');
        expect((await h.repo.listDeletionLogs()).at(-1)?.lossFlag).toBe(false);
    });

    it('session：删全部记忆、取消 pending job、整行改写', async () => {
        const h = await harness();
        await h.ingestor.ingestPending();
        await h.archive.append([turn({ turnId: 't2', text: '我负责订单模块' })]);
        await h.registry.registerSegment((await h.archive.listRuns())[0]!);

        const pendingBefore = (await h.repo.listPendingJobs()).length;
        expect(pendingBefore).toBeGreaterThan(0);
        const result = await h.deletion.delete('session', 's1');
        expect(result.memoriesDeleted).toBe(2);
        expect(result.jobsCancelled).toBe(pendingBefore);
        expect(await h.repo.listActive()).toHaveLength(0);
        expect(await h.repo.listPendingJobs()).toHaveLength(0);

        for (const line of await h.archive.sessionTurns('s1')) {
            expect(line.turn.text).toContain('[REDACTED');
        }
        expect((await h.repo.listDeletionLogs()).at(-1)?.sources.length).toBeGreaterThan(0);
    });

    it('entity：按 entity 命中并改写其会话档案', async () => {
        const h = await harness();
        await h.ingestor.ingestPending();
        const fact = (await activeOf(h.repo, 'fact_state'))!;
        await h.correction.switchVersion(fact.id, { entity: '张三' });

        const result = await h.deletion.delete('entity', '张三');
        expect(result.memoriesDeleted).toBe(1);
        expect((await h.archive.sessionTurns('s1'))[0]?.turn.text).toContain('[REDACTED');
    });

    it('all：清空记忆与档案，墓碑为 {all:true}', async () => {
        const h = await harness();
        await h.ingestor.ingestPending();
        const result = await h.deletion.delete('all', null);
        expect(result.memoriesDeleted).toBe(2);
        expect(await h.repo.listActive()).toHaveLength(0);
        expect(h.archive.listFiles()).toHaveLength(0);
        expect((await h.repo.listDeletionLogs()).at(-1)?.sources).toEqual([{ all: true }]);
    });

    it('区间越界：整行删除并置 loss_flag', async () => {
        const h = await harness();
        const run = (await h.archive.listRuns())[0]!;
        await h.repo.withTx(async (tx) => {
            await tx.insertMemory({
                id: uuid(1),
                type: 'fact_durable',
                content: '越界溯源',
                observedAt: new Date('2026-11-20T00:00:00.000Z'),
                confidence: 0.9,
                confidencePrior: 0.9,
                sourceSessionId: 's1',
                sourceRef: {
                    refs: [
                        {
                            archivePath: run.archivePath,
                            lineNo: 1,
                            turnId: 't1',
                            charRange: [0, 999],
                            quoteHash: 'sha256:broken',
                        },
                    ],
                },
                dedupKey: 'q:broken',
            });
        });
        const result = await h.deletion.delete('memory', uuid(1));
        expect(result.linesRemoved).toBe(1);
        expect(result.lossFlag).toBe(true);
        expect(await h.archive.readFile(run.archivePath)).toHaveLength(0);
        expect((await h.repo.listDeletionLogs()).at(-1)?.lossFlag).toBe(true);
    });

    it('非法 scope：缺 value 直接拒绝', async () => {
        const h = await harness();
        await expect(h.deletion.delete('session', '')).rejects.toThrow();
    });
});

describe('M7 派生常量', () => {
    it('基线可被删除服务复用（防止两套配置）', () => {
        expect(MEMORY_V2_BASELINE.retentionDays).toBe(365);
    });
});
