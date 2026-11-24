import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MemoryRow, NewMemoryRow } from '../src/memory/v2/contract.js';
import { MemoryDynamicsRunner } from '../src/memory/v2/dynamics-runner.js';
import { MemoryDatabase } from '../src/memory/v2/pglite/client.js';
import { PgliteMemoryRepository } from '../src/memory/v2/pglite/repository.js';

const dirs: string[] = [];
const databases: MemoryDatabase[] = [];

function tmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mazi-memory-v2-dynamics-'));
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

async function make(
    over: Partial<NewMemoryRow> = {},
): Promise<{ repo: PgliteMemoryRepository; runner: MemoryDynamicsRunner; id: string; clock: { value: Date } }> {
    const clock = { value: new Date('2026-11-25T08:00:00.000Z') };
    const db = await MemoryDatabase.open({ dataDir: null });
    databases.push(db);
    const repo = new PgliteMemoryRepository(db);
    const id = uuid(1);
    const row: NewMemoryRow = {
        id,
        type: 'fact_state',
        content: '用户下周三入职',
        observedAt: new Date('2026-11-20T00:00:00.000Z'),
        capturedAt: new Date('2026-11-20T00:00:00.000Z'),
        confidence: 0.9,
        confidencePrior: 0.9,
        importance: 0.6,
        embedding: vector(1),
        embeddingModelVersion: 'fake@768',
        ...over,
    };
    await repo.withTx(async (tx) => {
        await tx.insertMemory(row);
        const version = await tx.insertVersion({
            id: uuid(2),
            memoryId: id,
            version: 1,
            content: row.content,
            confidence: row.confidence,
            snapshot: { confidence: row.confidence },
            changeReason: 'distill',
            createdAt: row.capturedAt ?? row.observedAt,
        });
        await tx.updatePointer(id, version.id, {}, {});
    });
    const runner = new MemoryDynamicsRunner(repo, { now: () => clock.value });
    return { repo, runner, id, clock };
}

async function memoryOf(repo: PgliteMemoryRepository, id: string): Promise<MemoryRow> {
    return (await repo.findById(id))!;
}

describe('M6 在线事件', () => {
    it('连续两次 contradicted：×0.7 两次并转 review', async () => {
        const { repo, runner, id, clock } = await make();
        await runner.recordEvent(id, { id: uuid(11), event: 'contradicted', sessionId: 's1' });
        expect((await memoryOf(repo, id)).confidence).toBeCloseTo(0.63, 6);
        expect((await memoryOf(repo, id)).needsReview).toBe(false);

        clock.value = new Date('2026-11-25T09:00:00.000Z');
        await runner.recordEvent(id, { id: uuid(12), event: 'contradicted', sessionId: 's2' });
        const memory = await memoryOf(repo, id);
        expect(memory.confidence).toBeCloseTo(0.441, 6);
        expect(memory.needsReview).toBe(true);
        expect((await runner.reviewQueue()).map((item) => item.id)).toEqual([id]);
    });

    it('hit 打断连续计数；corrected 回先验并清 review', async () => {
        const { repo, runner, id, clock } = await make();
        await runner.recordEvent(id, { id: uuid(21), event: 'contradicted', sessionId: 's1' });
        clock.value = new Date('2026-11-25T08:10:00.000Z');
        await runner.recordEvent(id, { id: uuid(22), event: 'hit' });
        clock.value = new Date('2026-11-25T08:20:00.000Z');
        await runner.recordEvent(id, { id: uuid(23), event: 'contradicted', sessionId: 's2' });
        expect((await memoryOf(repo, id)).needsReview).toBe(false);

        clock.value = new Date('2026-11-25T08:30:00.000Z');
        const state = await runner.recordEvent(id, {
            id: uuid(24),
            event: 'corrected',
            sessionId: 's1',
        });
        expect(state.confidence).toBe(0.9);
        expect(state.consecutiveContradictions).toBe(0);
        expect((await memoryOf(repo, id)).needsReview).toBe(false);
    });

    it('privacy_demoted：置 injection_blocked，不改 confidence', async () => {
        const { repo, runner, id } = await make();
        const before = (await memoryOf(repo, id)).confidence;
        await runner.recordEvent(id, { id: uuid(31), event: 'privacy_demoted' });
        const memory = await memoryOf(repo, id);
        expect(memory.injectionBlocked).toBe(true);
        expect(memory.confidence).toBe(before);
    });

    it('重放确定：同一数据两次结果一致', async () => {
        const { repo, runner, id } = await make();
        await runner.recordEvent(id, { id: uuid(41), event: 'contradicted', sessionId: 's1' });
        const first = await runner.replay(id);
        const second = await runner.replay(id);
        expect(second).toEqual(first);
    });
});

describe('M6 每日衰减', () => {
    it('90 天沉默 ×0.9；同日重复 tick 幂等，次日再衰减', async () => {
        const { repo, runner, id, clock } = await make({
            capturedAt: new Date('2026-08-01T00:00:00.000Z'),
        });
        expect(await runner.tickDecay()).toBe(1);
        expect((await memoryOf(repo, id)).confidence).toBeCloseTo(0.81, 6);
        expect(
            new Date((await memoryOf(repo, id)).lastDecayCheckpoint ?? '').toISOString().slice(0, 10),
        ).toBe('2026-11-25');

        expect(await runner.tickDecay()).toBe(0);
        expect((await memoryOf(repo, id)).confidence).toBeCloseTo(0.81, 6);

        clock.value = new Date('2026-11-26T00:00:00.000Z');
        expect(await runner.tickDecay()).toBe(1);
        expect((await memoryOf(repo, id)).confidence).toBeCloseTo(0.729, 6);
    });

    it('有 hit 记录时不衰减', async () => {
        const { runner, id } = await make();
        await runner.recordEvent(id, { id: uuid(51), event: 'hit' });
        expect(await runner.tickDecay()).toBe(0);
    });
});
