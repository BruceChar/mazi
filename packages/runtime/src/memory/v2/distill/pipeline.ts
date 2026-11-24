/**
 * memory/v2/distill/pipeline.ts —— job → 档案段 → 蒸馏 → 证据校验。
 *
 * prepareJob 只产出（不落 job 终态），供 M4 入库流程在“等待 embedding / 跳过”时保持 pending；
 * processJob 是 M3 的独立形态：产出后直接把 job 置 distilled。
 */

import { randomUUID } from 'node:crypto';
import type { ArchiveLine, ColdArchive } from '../archive.js';
import type { ArchiveTurn, DistillerPort, JobRow, MemoryRepository } from '../contract.js';
import { DISTILL_PROMPT_VERSION } from './prompt.js';
import {
    DistillValidationError,
    type DroppedDraft,
    type EvidenceContext,
    type ValidatedDraft,
    validateDistillOutput,
} from './schema.js';

export type DistillRunStatus = 'distilled' | 'failed' | 'skipped';

export interface DistillPlan {
    readonly jobId: string;
    readonly sessionId: string;
    readonly status: DistillRunStatus;
    readonly turns: readonly ArchiveTurn[];
    readonly tombstonedTurns: number;
    readonly drafts: readonly ValidatedDraft[];
    readonly dropped: readonly DroppedDraft[];
    readonly needsReview: boolean;
    readonly model: string;
    readonly promptVersion: string;
    readonly error?: string;
    /** turn_id → 档案定位；M4 组装 source_ref 时直接复用。 */
    readonly context: ReadonlyMap<string, EvidenceContext>;
}

export interface DistillPipelineOptions {
    readonly now?: () => Date;
    readonly id?: () => string;
}

export class DistillPipeline {
    private readonly now: () => Date;
    private readonly id: () => string;

    constructor(
        private readonly repository: MemoryRepository,
        private readonly archive: ColdArchive,
        private readonly distiller: DistillerPort,
        options: DistillPipelineOptions = {},
    ) {
        this.now = options.now ?? (() => new Date());
        this.id = options.id ?? randomUUID;
    }

    /** 只准备产物，不改 job 状态（M4 组合入库时使用）。 */
    async prepareJob(job: JobRow): Promise<DistillPlan> {
        if (job.status !== 'pending' && job.status !== 'failed') {
            return this.skipped(job, 'job 状态不可蒸馏');
        }

        const { kept: lines, tombstoned } = await this.loadTurns(job);
        if (lines.length === 0) {
            return {
                ...this.skipped(job, '档案段无有效 turn'),
                status: 'distilled',
                tombstonedTurns: tombstoned,
            };
        }

        const input = {
            kind: job.distillKind,
            sessionId: job.sessionId,
            turns: lines.map((line) => line.turn),
            now: this.now(),
        };

        let output: Awaited<ReturnType<DistillerPort['distill']>>;
        try {
            output = await this.distiller.distill(input);
        } catch (error) {
            return this.failed(job, `distill_call_failed: ${errorMessage(error)}`);
        }

        const context = evidenceContext(job.archivePath, lines);
        try {
            const validation = validateDistillOutput(output, input, context);
            const needsReview = validation.drafts.some((draft) => draft.needsReview);
            return {
                jobId: job.id,
                sessionId: job.sessionId,
                status: 'distilled',
                turns: input.turns,
                tombstonedTurns: tombstoned,
                drafts: validation.drafts,
                dropped: validation.dropped,
                needsReview,
                model: output.model,
                promptVersion: output.promptVersion || this.distiller.promptVersion,
                context,
            };
        } catch (error) {
            if (error instanceof DistillValidationError) {
                return this.failed(job, `invalid_output: ${error.message}`);
            }
            throw error;
        }
    }

    /** 准备 + 结算：成功 distilled，失败 failed 且 attempt_count+1。 */
    async processJob(job: JobRow): Promise<DistillPlan> {
        const plan = await this.prepareJob(job);
        if (plan.status === 'distilled') await this.markDistilled(job.id);
        if (plan.status === 'failed') await this.markFailed(job, plan.error ?? 'unknown');
        return plan;
    }

    /** 按 immediate → episodic_deferred 顺序处理 pending job。 */
    async processPending(limit = Number.POSITIVE_INFINITY): Promise<DistillPlan[]> {
        const results: DistillPlan[] = [];
        for (const kind of ['immediate', 'episodic_deferred'] as const) {
            if (results.length >= limit) break;
            for (const job of await this.repository.listPendingJobs(kind)) {
                if (results.length >= limit) break;
                results.push(await this.processJob(job));
            }
        }
        return results;
    }

    async markDistilled(jobId: string): Promise<void> {
        await this.repository.withTx(async (tx) => {
            await tx.updateJob(jobId, {
                status: 'distilled',
                distilledAt: this.now(),
                firstPendingAt: null,
                lastError: null,
            });
        });
    }

    async markFailed(job: JobRow, error: string): Promise<void> {
        await this.repository.withTx(async (tx) => {
            await tx.updateJob(job.id, {
                status: 'failed',
                attemptCount: job.attemptCount + 1,
                lastError: error.slice(0, 500),
            });
        });
    }

    private async loadTurns(
        job: JobRow,
    ): Promise<{ readonly kept: ArchiveLine[]; readonly tombstoned: number }> {
        const lines = await this.archive.readRange(job.archivePath, job.lineStart, job.lineEnd);
        const wanted = new Set(job.turnIds);
        let candidates = lines.filter(
            (line) => line.turn.sessionId === job.sessionId && wanted.has(line.turn.turnId),
        );
        if (candidates.length < wanted.size) {
            // 合并 job 可能跨天/跨文件：line_range 只代表首尾，turn_ids 才是权威。
            candidates = (await this.archive.sessionTurns(job.sessionId)).filter((line) =>
                wanted.has(line.turn.turnId),
            );
        }
        const kept: ArchiveLine[] = [];
        for (const line of candidates) {
            // 墓碑：行级 (path,line) 或整行 quote_hash 命中即跳过该 turn。
            const tombstoned = await this.repository.isTombstoned([
                {
                    archivePath: job.archivePath,
                    lineNo: line.lineNo,
                    turnId: line.turn.turnId,
                    quoteHash: line.textHash,
                },
            ]);
            if (!tombstoned) kept.push(line);
        }
        return { kept, tombstoned: candidates.length - kept.length };
    }

    private skipped(job: JobRow, reason: string): DistillPlan {
        return {
            jobId: job.id,
            sessionId: job.sessionId,
            status: 'skipped',
            turns: [],
            tombstonedTurns: 0,
            drafts: [],
            dropped: [],
            needsReview: false,
            model: this.distiller.promptVersion,
            promptVersion: this.distiller.promptVersion,
            error: reason,
            context: new Map(),
        };
    }

    private failed(job: JobRow, error: string): DistillPlan {
        return {
            jobId: job.id,
            sessionId: job.sessionId,
            status: 'failed',
            turns: [],
            tombstonedTurns: 0,
            drafts: [],
            dropped: [],
            needsReview: false,
            model: 'unknown',
            promptVersion: DISTILL_PROMPT_VERSION,
            error,
            context: new Map(),
        };
    }
}

function evidenceContext(
    archivePath: string,
    lines: readonly ArchiveLine[],
): ReadonlyMap<string, EvidenceContext> {
    const context = new Map<string, EvidenceContext>();
    for (const line of lines) {
        context.set(line.turn.turnId, {
            archivePath,
            lineNo: line.lineNo,
            text: line.turn.text,
        });
    }
    return context;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
