/**
 * memory/v2/scheduler.ts —— 单飞 tick：episodic → immediate → 24h 强制 → backfill → 过期/衰减。
 *
 * 每个 job 独立收口；一个 job 失败不中断整轮。静默合并只处理 deferred，
 * immediate 永远逐条处理（事实/行为不跨段合并）。
 */

import { randomUUID } from 'node:crypto';
import type { ColdArchive } from './archive.js';
import { MEMORY_V2_BASELINE, type MemoryV2Baseline } from './config.js';
import type { EmbeddingPort, JobRow, MemoryRepository, MemoryRow } from './contract.js';
import type { MemoryDynamicsRunner } from './dynamics-runner.js';
import type { MemoryIngestor } from './ingest/writer.js';

export interface SchedulerMetrics {
    readonly episodicMerges: number;
    readonly immediateJobs: number;
    readonly backfilled: number;
    readonly expired: number;
    readonly decayed: number;
    readonly failures: number;
    readonly lastTickAt: Date | null;
}

export interface MemorySchedulerOptions {
    readonly now?: () => Date;
    readonly id?: () => string;
    readonly baseline?: MemoryV2Baseline;
    readonly tickMs?: number;
    readonly onMetrics?: (metrics: SchedulerMetrics) => void;
}

const EMPTY_METRICS: SchedulerMetrics = {
    episodicMerges: 0,
    immediateJobs: 0,
    backfilled: 0,
    expired: 0,
    decayed: 0,
    failures: 0,
    lastTickAt: null,
};

export class MemoryScheduler {
    private readonly now: () => Date;
    private readonly id: () => string;
    private readonly baseline: MemoryV2Baseline;
    private readonly tickMs: number;
    private readonly onMetrics?: (metrics: SchedulerMetrics) => void;
    private timer: ReturnType<typeof setInterval> | undefined;
    private running = false;
    private phaseFailures = 0;
    private lastDecayDay: string | null = null;
    private metrics: SchedulerMetrics = EMPTY_METRICS;

    constructor(
        private readonly repository: MemoryRepository,
        private readonly archive: ColdArchive,
        private readonly ingestor: MemoryIngestor,
        private readonly dynamics: MemoryDynamicsRunner,
        private readonly embedding: EmbeddingPort,
        options: MemorySchedulerOptions = {},
    ) {
        this.now = options.now ?? (() => new Date());
        this.id = options.id ?? randomUUID;
        this.baseline = options.baseline ?? MEMORY_V2_BASELINE;
        this.tickMs = options.tickMs ?? this.baseline.tickMs;
        this.onMetrics = options.onMetrics;
    }

    start(): void {
        if (this.timer !== undefined) return;
        this.timer = setInterval(() => {
            void this.tick();
        }, this.tickMs);
        this.timer.unref?.();
        // 启动即跑一轮：换 embedding 模型后不必等首个 5 分钟周期才回填。
        void this.tick();
    }

    async stop(): Promise<void> {
        if (this.timer !== undefined) clearInterval(this.timer);
        this.timer = undefined;
    }

    getMetrics(): SchedulerMetrics {
        return this.metrics;
    }

    /** 单飞：正在跑时直接返回上一轮指标，不排队。 */
    async tick(): Promise<SchedulerMetrics> {
        if (this.running) return this.metrics;
        this.running = true;
        const counters = { ...EMPTY_METRICS, lastTickAt: this.now() };
        this.phaseFailures = 0;
        try {
            counters.episodicMerges = await this.safe(() => this.sweepEpisodic(), 0);
            counters.immediateJobs = await this.safe(() => this.ingestImmediate(), 0);
            counters.backfilled = await this.safe(() => this.backfill(), 0);
            counters.expired = await this.safe(() => this.expire(), 0);
            counters.decayed = await this.safe(() => this.decayIfNewDay(), 0);
            this.metrics = { ...counters, failures: this.phaseFailures };
            this.onMetrics?.(counters);
            return counters;
        } finally {
            this.running = false;
        }
    }

    private async safe(fn: () => Promise<number>, fallback: number): Promise<number> {
        try {
            return await fn();
        } catch {
            this.phaseFailures += 1;
            return fallback;
        }
    }

    private async sweepEpisodic(): Promise<number> {
        const pending = await this.repository.listPendingJobs('episodic_deferred');
        const bySession = new Map<string, JobRow[]>();
        for (const job of pending) {
            const group = bySession.get(job.sessionId) ?? [];
            group.push(job);
            bySession.set(job.sessionId, group);
        }

        let merges = 0;
        for (const [sessionId, jobs] of bySession) {
            const bounds = await this.archive.sessionBounds(sessionId);
            if (bounds === undefined) continue;
            const now = this.now();
            const silent =
                now.getTime() - bounds.lastArchivedAt.getTime() >= this.baseline.silenceMs;
            const aged = now.getTime() - bounds.firstAt.getTime() >= this.baseline.forceSplitMs;
            if (!silent && !aged) continue;
            await this.mergeSession(jobs);
            merges += 1;
        }
        return merges;
    }

    private async mergeSession(jobs: readonly JobRow[]): Promise<void> {
        const ordered = [...jobs].sort(
            (left, right) =>
                (left.createdAt?.getTime() ?? 0) - (right.createdAt?.getTime() ?? 0) ||
                left.id.localeCompare(right.id),
        );
        const rep = ordered[0];
        if (rep === undefined) return;
        const turnIds = [...new Set(ordered.flatMap((job) => job.turnIds))];
        const lineStart = Math.min(...ordered.map((job) => job.lineStart));
        const lineEnd = Math.max(...ordered.map((job) => job.lineEnd));
        const merged: JobRow = { ...rep, turnIds, lineStart, lineEnd };

        await this.repository.withTx(async (tx) => {
            await tx.updateJob(rep.id, { turnIds, lineStart, lineEnd });
        });
        const outcome = await this.ingestor.ingestJob(merged);
        if (outcome.status === 'distilled') {
            await this.settle(ordered, 'distilled', null);
        } else if (outcome.status === 'waiting') {
            await this.settle(ordered, 'pending', null);
        } else if (outcome.status === 'failed') {
            await this.settleFailure(ordered, outcome.error ?? 'merged distill failed');
        }
    }

    private async settle(
        jobs: readonly JobRow[],
        status: 'distilled' | 'pending',
        error: string | null,
    ): Promise<void> {
        const now = this.now();
        await this.repository.withTx(async (tx) => {
            for (const job of jobs) {
                await tx.updateJob(job.id, {
                    status,
                    ...(status === 'distilled' ? { distilledAt: now } : {}),
                    ...(status === 'distilled' ? { firstPendingAt: null } : {}),
                    lastError: status === 'distilled' ? null : error,
                });
            }
        });
    }

    private async settleFailure(jobs: readonly JobRow[], error: string): Promise<void> {
        const attempts = jobs.map((job) => job.attemptCount + 1);
        const exhausted = attempts.some((count) => count >= this.baseline.maxAttempts);
        await this.repository.withTx(async (tx) => {
            for (const [index, job] of jobs.entries()) {
                await tx.updateJob(job.id, {
                    status: exhausted ? 'failed' : 'pending',
                    attemptCount: attempts[index],
                    lastError: error.slice(0, 500),
                });
            }
        });
    }

    private async ingestImmediate(): Promise<number> {
        let count = 0;
        for (const job of await this.repository.listPendingJobs('immediate')) {
            await this.ingestor.ingestJob(job);
            count += 1;
        }
        return count;
    }

    private async backfill(): Promise<number> {
        let count = 0;
        for (const memory of await this.repository.listMissingEmbeddings(
            this.embedding.modelVersion,
        )) {
            const vector = await this.embedding.embed(memory.content, 'document');
            await this.repository.updateEmbedding(memory.id, vector, this.embedding.modelVersion);
            count += 1;
        }
        await this.repository.repairOrphanPointers();
        return count;
    }

    private async expire(): Promise<number> {
        const now = this.now();
        const due = (await this.repository.listActive()).filter(
            (memory) => memory.expiresAt !== null && memory.expiresAt.getTime() <= now.getTime(),
        );
        let count = 0;
        for (const memory of due) {
            await this.expireOne(memory);
            count += 1;
        }
        return count;
    }

    private async expireOne(memory: MemoryRow): Promise<void> {
        const latest = await this.repository.latestVersion(memory.id);
        const version = (latest?.version ?? 0) + 1;
        await this.repository.withTx(async (tx) => {
            await tx.insertVersion({
                id: this.id(),
                memoryId: memory.id,
                version,
                content: memory.content,
                conditions: memory.conditions,
                confidence: memory.confidence,
                snapshot: snapshotOf(memory, 'expired'),
                changeReason: 'state_transition',
                sourceRef: memory.sourceRef,
                createdAt: this.now(),
            });
            await tx.updateStatus(memory.id, 'expired');
        });
    }

    private async decayIfNewDay(): Promise<number> {
        const day = this.now().toISOString().slice(0, 10);
        if (this.lastDecayDay === day) return 0;
        const count = await this.dynamics.tickDecay();
        this.lastDecayDay = day;
        return count;
    }
}

function snapshotOf(memory: MemoryRow, status: string): Record<string, unknown> {
    return {
        id: memory.id,
        type: memory.type,
        content: memory.content,
        conditions: memory.conditions,
        entity: memory.entity,
        topic: memory.topic,
        status,
        confidence: memory.confidence,
        importance: memory.importance,
        observed_at: memory.observedAt.toISOString(),
        ttl_hint: memory.ttlHint,
        expires_at: memory.expiresAt?.toISOString() ?? null,
        privacy_class: memory.privacyClass,
        source_session_id: memory.sourceSessionId,
        source_ref: memory.sourceRef,
        dedup_key: memory.dedupKey,
    };
}
