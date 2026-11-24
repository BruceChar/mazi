import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ColdArchive } from '../src/memory/v2/archive.js';
import type { ArchiveTurn } from '../src/memory/v2/contract.js';
import { JobRegistry, uncoveredIntervals } from '../src/memory/v2/ingest/jobs.js';
import { MemoryDatabase } from '../src/memory/v2/pglite/client.js';
import { PgliteMemoryRepository } from '../src/memory/v2/pglite/repository.js';

const dirs: string[] = [];
const databases: MemoryDatabase[] = [];

function tmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mazi-memory-v2-archive-'));
    dirs.push(dir);
    return dir;
}

afterEach(async () => {
    for (const db of databases.splice(0)) await db.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

async function makeArchive(now: () => Date): Promise<ColdArchive> {
    const archive = new ColdArchive({ dir: tmpDir(), now });
    await archive.open();
    return archive;
}

async function makeRepo(): Promise<PgliteMemoryRepository> {
    const db = await MemoryDatabase.open({ dataDir: null });
    databases.push(db);
    return new PgliteMemoryRepository(db);
}

describe('M2 冷档案', () => {
    it('追加：按天分文件、行号 1-based、返回段与 turn_ids', async () => {
        const archive = await makeArchive(() => new Date('2026-11-25T06:01:00.000Z'));
        const result = await archive.append([
            turn({ turnId: 't1', seq: 1 }),
            turn({ turnId: 't2', role: 'assistant', text: '收到', seq: 2 }),
        ]);
        expect(result.appended).toBe(2);
        expect(result.segments).toHaveLength(1);
        expect(result.segments[0]).toMatchObject({
            lineStart: 1,
            lineEnd: 2,
            sessionId: 's1',
            turnIds: ['t1', 't2'],
        });
        const lines = await archive.readRange(result.segments[0]?.archivePath ?? '', 1, 2);
        expect(lines.map((line) => line.turn.turnId)).toEqual(['t1', 't2']);
        expect(lines[0]?.turn.text).toBe('我下周三入职，做后端');
    });

    it('重复回写幂等：新实例重新扫描后同 turn 同文本跳过', async () => {
        const dir = tmpDir();
        const first = new ColdArchive({ dir, now: () => new Date('2026-11-25T06:01:00.000Z') });
        await first.open();
        await first.append([turn({ turnId: 't1' }), turn({ turnId: 't2' })]);
        await first.append([turn({ turnId: 't1' })]);

        const second = new ColdArchive({ dir, now: () => new Date('2026-11-25T06:02:00.000Z') });
        await second.open();
        const result = await second.append([turn({ turnId: 't1' }), turn({ turnId: 't2' })]);
        expect(result.appended).toBe(0);
        expect(result.skipped).toBe(2);
        expect(result.segments).toEqual([]);
    });

    it('同 turn_id 异文本：立即失败，不静默覆盖', async () => {
        const archive = await makeArchive(() => new Date('2026-11-25T06:01:00.000Z'));
        await archive.append([turn({ turnId: 't1', text: '原文' })]);
        await expect(
            archive.append([turn({ turnId: 't1', text: '被改写的文本' })]),
        ).rejects.toThrow(/collision/i);
    });

    it('跨天拆段：两个文件各自从第 1 行开始', async () => {
        const archive = await makeArchive(() => new Date('2026-11-25T06:01:00.000Z'));
        const result = await archive.append([
            turn({ turnId: 't1', at: new Date('2026-11-25T23:59:00.000Z') }),
            turn({ turnId: 't2', at: new Date('2026-11-26T00:01:00.000Z') }),
        ]);
        expect(result.segments).toHaveLength(2);
        expect(result.segments.map((segment) => segment.lineStart)).toEqual([1, 1]);
        expect(new Set(result.segments.map((segment) => segment.archivePath)).size).toBe(2);
    });

    it('会话跨文件读取按 turn 时间排序；bounds 记录最后追加时间', async () => {
        const archive = await makeArchive(() => new Date('2026-11-26T00:02:00.000Z'));
        await archive.append([
            turn({ turnId: 't2', at: new Date('2026-11-26T00:01:00.000Z') }),
            turn({ turnId: 't1', at: new Date('2026-11-25T23:59:00.000Z') }),
        ]);
        const lines = await archive.sessionTurns('s1');
        expect(lines.map((line) => line.turn.turnId)).toEqual(['t1', 't2']);
        const bounds = await archive.sessionBounds('s1');
        expect(bounds?.firstAt.toISOString()).toBe('2026-11-25T23:59:00.000Z');
        expect(bounds?.lastArchivedAt.toISOString()).toBe('2026-11-26T00:02:00.000Z');
    });
});

describe('M2 job 登记', () => {
    it('每个档案段登记 immediate + episodic_deferred 两条 pending', async () => {
        const archive = await makeArchive(() => new Date('2026-11-25T06:01:00.000Z'));
        const repo = await makeRepo();
        const registry = new JobRegistry(repo, archive, {
            now: () => new Date('2026-11-25T06:02:00.000Z'),
        });
        const result = await archive.append([turn({ turnId: 't1' }), turn({ turnId: 't2' })]);
        await registry.registerSegment(result.segments[0]!);
        const jobs = await repo.listPendingJobs();
        expect(jobs).toHaveLength(2);
        expect(jobs.map((job) => job.distillKind).sort()).toEqual([
            'episodic_deferred',
            'immediate',
        ]);
        expect(jobs[0]?.turnIds).toEqual(['t1', 't2']);
    });

    it('重复登记幂等：同范围同 kind 不重复插', async () => {
        const archive = await makeArchive(() => new Date('2026-11-25T06:01:00.000Z'));
        const repo = await makeRepo();
        const registry = new JobRegistry(repo, archive);
        const segment = (await archive.append([turn({ turnId: 't1' })])).segments[0]!;
        await registry.registerSegment(segment);
        await registry.registerSegment(segment);
        expect((await repo.listPendingJobs()).length).toBe(2);
    });

    it('补登记：只为未覆盖的行区间建 job（部分覆盖场景）', async () => {
        const archive = await makeArchive(() => new Date('2026-11-25T06:01:00.000Z'));
        const repo = await makeRepo();
        const registry = new JobRegistry(repo, archive);
        const first = await archive.append([turn({ turnId: 't1', seq: 1 })]);
        await registry.registerSegment(first.segments[0]!);
        await archive.append([turn({ turnId: 't2', seq: 2 })]);
        expect(await registry.recoverUnregistered()).toBe(1);
        const jobs = await repo.listPendingJobs();
        expect(jobs).toHaveLength(4);
        expect(jobs.some((job) => job.lineStart === 2 && job.lineEnd === 2)).toBe(true);
        expect(await registry.recoverUnregistered()).toBe(0);
    });

    it('全未登记时补登记两条 job', async () => {
        const archive = await makeArchive(() => new Date('2026-11-25T06:01:00.000Z'));
        const repo = await makeRepo();
        const registry = new JobRegistry(repo, archive);
        await archive.append([turn({ turnId: 't1' })]);
        expect(await registry.recoverUnregistered()).toBe(1);
        expect((await repo.listPendingJobs()).length).toBe(2);
    });

    it('删除会话：pending job 全部 cancelled', async () => {
        const archive = await makeArchive(() => new Date('2026-11-25T06:01:00.000Z'));
        const repo = await makeRepo();
        const registry = new JobRegistry(repo, archive);
        const segment = (await archive.append([turn({ turnId: 't1' })])).segments[0]!;
        await registry.registerSegment(segment);
        expect(await registry.cancelPendingForSession('s1')).toBe(2);
        expect(await repo.listPendingJobs()).toEqual([]);
        expect((await repo.listJobsBySession('s1')).every((job) => job.status === 'cancelled')).toBe(
            true,
        );
    });
});

describe('M2 覆盖区间算法', () => {
    it('未覆盖区间：头部、尾部、中间空隙', () => {
        expect(uncoveredIntervals(1, 10, [])).toEqual([[1, 10]]);
        expect(uncoveredIntervals(1, 10, [[3, 7]] )).toEqual([
            [1, 2],
            [8, 10],
        ]);
        expect(uncoveredIntervals(1, 10, [[1, 3], [5, 10]])).toEqual([[4, 4]]);
        expect(uncoveredIntervals(1, 10, [[1, 10]])).toEqual([]);
    });

    it('重叠区间先合并，不产出负数长度空隙', () => {
        expect(uncoveredIntervals(1, 10, [[5, 8], [7, 10], [1, 2]])).toEqual([[3, 4]]);
    });
});
