/**
 * memory/v2/dynamics-runner.ts —— 在线事件、逻辑日重放与每日衰减。
 *
 * 唯一公式来自 dynamics.ts；本文件只负责取数、持久化与幂等检查点，
 * 不允许出现第二套衰减/冲突因子。
 */

import type { MemoryRepository, MemoryRow, UsageEventName } from './contract.js';
import { type DynamicsState, replayDynamics, silenceFactor, type UsageEvent } from './dynamics.js';

export interface DynamicsRunnerOptions {
    readonly now?: () => Date;
}

export interface RecordEventInput {
    readonly event: UsageEventName;
    readonly sessionId?: string | null;
    readonly id: string;
}

export class MemoryDynamicsRunner {
    private readonly now: () => Date;

    constructor(
        private readonly repository: MemoryRepository,
        options: DynamicsRunnerOptions = {},
    ) {
        this.now = options.now ?? (() => new Date());
    }

    /** 记录 usage 后重放；同 session 同日 contradicted 由 DB 唯一索引去重。 */
    async recordEvent(memoryId: string, input: RecordEventInput): Promise<DynamicsState> {
        await this.repository.withTx(async (tx) => {
            await tx.recordUsage({
                id: input.id,
                memoryId,
                sessionId: input.sessionId ?? null,
                event: input.event,
                createdAt: this.now(),
            });
        });
        return this.replay(memoryId);
    }

    /** 从最近版本锚点重放全部 usage；结果写回主表。 */
    async replay(memoryId: string): Promise<DynamicsState> {
        const memory = await this.repository.findById(memoryId);
        if (memory === undefined) throw new Error(`memory not found: ${memoryId}`);

        const anchor = await anchorOf(this.repository, memory);
        const usage = await this.repository.listUsage(memoryId);
        const events: UsageEvent[] = usage.map((row) => ({
            event: row.event,
            createdAt: row.createdAt ?? memory.observedAt,
            id: row.id,
        }));
        const state = replayDynamics({
            anchorConfidence: anchor.confidence,
            anchorAt: anchor.at,
            capturedAt: memory.capturedAt ?? memory.observedAt,
            events,
            now: this.now(),
            prior: anchor.confidence,
        });
        await this.repository.withTx(async (tx) => {
            await tx.updateDynamics(memoryId, {
                confidence: state.confidence,
                injectionBlocked: state.injectionBlocked,
                needsReview: state.needsReview,
            });
        });
        return state;
    }

    /**
     * 每日沉默衰减：检查点 = UTC 日期；recordDecay 的 WHERE 条件保证重复 tick 不二次衰减。
     * 返回真正衰减的记忆数。
     */
    async tickDecay(): Promise<number> {
        const now = this.now();
        const day = now.toISOString().slice(0, 10);
        const memories = await this.repository.listActive();
        let decayed = 0;
        for (const memory of memories) {
            const lastHitAt = await this.lastHitAt(memory);
            const factor = silenceFactor(lastHitAt, now);
            if (!factor.decayed) continue;
            const confidence = Math.max(0, memory.confidence * factor.factor);
            if (await this.repository.recordDecay(memory.id, day, confidence)) decayed += 1;
        }
        return decayed;
    }

    async reviewQueue(): Promise<readonly MemoryRow[]> {
        return this.repository.listReview();
    }

    private async lastHitAt(memory: MemoryRow): Promise<Date> {
        const capturedAt = memory.capturedAt ?? memory.observedAt;
        let latest = capturedAt;
        for (const event of await this.repository.listUsage(memory.id)) {
            if (event.event !== 'hit' && event.event !== 'corrected') continue;
            const at = event.createdAt ?? capturedAt;
            if (at.getTime() > latest.getTime()) latest = at;
        }
        return latest;
    }
}

async function anchorOf(
    repository: MemoryRepository,
    memory: MemoryRow,
): Promise<{ readonly confidence: number; readonly at: Date }> {
    const version = await repository.latestVersion(memory.id);
    if (version === undefined) {
        return {
            confidence: memory.confidencePrior,
            at: memory.capturedAt ?? memory.observedAt,
        };
    }
    const snapshotConfidence = version.snapshot.confidence;
    return {
        confidence:
            typeof snapshotConfidence === 'number' && Number.isFinite(snapshotConfidence)
                ? snapshotConfidence
                : memory.confidencePrior,
        at: version.createdAt ?? memory.capturedAt ?? memory.observedAt,
    };
}
