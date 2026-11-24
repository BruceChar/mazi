/**
 * memory/v2/ingest/jobs.ts —— job 登记与补登记（V2 §4.5 / §6.3）。
 *
 * 每个档案段登记两条 job：immediate（facts/behavior）与 episodic_deferred。
 * 这是补 P-02 的落地：登记发生在蒸馏之前，产出类型未知，双 job 才自洽。
 */

import { randomUUID } from 'node:crypto';
import type { ArchiveRun, ArchiveSegment, ColdArchive } from '../archive.js';
import type { DistillKind, JobRow, MemoryRepository } from '../contract.js';

export interface JobRegistryOptions {
    readonly now?: () => Date;
    readonly id?: () => string;
}

export class JobRegistry {
    private readonly now: () => Date;
    private readonly id: () => string;

    constructor(
        private readonly repository: MemoryRepository,
        private readonly archive: ColdArchive,
        options: JobRegistryOptions = {},
    ) {
        this.now = options.now ?? (() => new Date());
        this.id = options.id ?? randomUUID;
    }

    /** 为新增档案段登记双 job；同段范围已被覆盖时跳过（补登记幂等）。 */
    async registerSegment(segment: ArchiveSegment): Promise<JobRow[]> {
        const existing = await this.repository.listJobsBySession(segment.sessionId);
        const skipped: JobRow[] = [];
        const toInsert: DistillKind[] = [];

        for (const kind of ['immediate', 'episodic_deferred'] as const) {
            const covered = existing.some(
                (job) =>
                    job.archivePath === segment.archivePath &&
                    job.distillKind === kind &&
                    job.lineStart <= segment.lineStart &&
                    job.lineEnd >= segment.lineEnd,
            );
            if (covered) continue;
            toInsert.push(kind);
        }

        const created: JobRow[] = [];
        if (toInsert.length > 0) {
            const createdAt = this.now();
            await this.repository.withTx(async (tx) => {
                for (const kind of toInsert) {
                    const job: JobRow = {
                        id: this.id(),
                        sessionId: segment.sessionId,
                        archivePath: segment.archivePath,
                        lineStart: segment.lineStart,
                        lineEnd: segment.lineEnd,
                        turnIds: segment.turnIds,
                        distillKind: kind,
                        status: 'pending',
                        attemptCount: 0,
                        lastError: null,
                        distilledAt: null,
                        createdAt,
                        firstPendingAt: null,
                    };
                    await tx.insertJob({ ...job, status: 'pending', createdAt });
                    created.push(job);
                }
            });
        }
        return [...created, ...skipped];
    }

    /** 启动修复：扫描档案 run，补齐未被任何 job 覆盖的行区间。 */
    async recoverUnregistered(): Promise<number> {
        let registered = 0;
        for (const run of await this.archive.listRuns()) {
            const jobs = await this.repository.listJobsBySession(run.sessionId);
            const intervals = jobs
                .filter((job) => job.archivePath === run.archivePath)
                .map((job) => [job.lineStart, job.lineEnd] as const);
            const gaps = uncoveredIntervals(run.lineStart, run.lineEnd, intervals);
            for (const [lineStart, lineEnd] of gaps) {
                const lines = await this.archive.readRange(run.archivePath, lineStart, lineEnd);
                const turnIds = lines.map((line) => line.turn.turnId);
                if (turnIds.length === 0) continue;
                const segment: ArchiveSegment = {
                    archivePath: run.archivePath,
                    lineStart,
                    lineEnd,
                    sessionId: run.sessionId,
                    turnIds,
                    lastAt: lines[lines.length - 1]?.turn.at ?? run.lastAt,
                    archivedAt: run.archivedAt,
                };
                await this.registerSegment(segment);
                registered += 1;
            }
        }
        return registered;
    }

    /** 删除通道：涉及会话的 pending job 全部置 cancelled（契约 §8.4 ②）。 */
    async cancelPendingForSession(sessionId: string): Promise<number> {
        const jobs = await this.repository.listPendingJobs();
        const targets = jobs.filter((job) => job.sessionId === sessionId);
        if (targets.length === 0) return 0;
        await this.repository.withTx(async (tx) => {
            for (const job of targets) await tx.updateJob(job.id, { status: 'cancelled' });
        });
        return targets.length;
    }
}

/** 在 [start, end] 内求未被 intervals 覆盖的子区间（1-based 闭区间）。 */
export function uncoveredIntervals(
    start: number,
    end: number,
    intervals: readonly (readonly [number, number])[],
): readonly (readonly [number, number])[] {
    const sorted = [...intervals]
        .filter(([left, right]) => right >= start && left <= end)
        .sort((left, right) => left[0] - right[0]);
    const gaps: (readonly [number, number])[] = [];
    let cursor = start;
    for (const [left, right] of sorted) {
        if (right < cursor) continue;
        if (left > cursor) gaps.push([cursor, Math.min(end, left - 1)] as const);
        cursor = Math.max(cursor, right + 1);
        if (cursor > end) break;
    }
    if (cursor <= end) gaps.push([cursor, end] as const);
    return gaps;
}

export type { ArchiveRun };
