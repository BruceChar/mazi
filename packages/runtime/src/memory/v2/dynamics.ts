/**
 * memory/v2/dynamics.ts —— 置信度动力学：在线事件 + 逻辑日重放（V2 §8.1）。
 *
 * 纪律：动力学只改主表、不追加版本；重放是纯函数（逻辑时间），
 * 与定时任务是否真的跑过无关。在线衰减与重放共用同一衰减因子。
 */

const DAY_MS = 86_400_000;
/** 契约基线：90 天无使用信号 → ×0.9，按日历日检查点。 */
const SILENCE_THRESHOLD_DAYS = 90;
const SILENCE_FACTOR = 0.9;
const CONTRADICTION_FACTOR = 0.7;
const REVIEW_AFTER_CONTRADICTIONS = 2;

import type { UsageEventName } from './contract.js';

export type { UsageEventName } from './contract.js';

export interface UsageEvent {
    readonly event: UsageEventName;
    readonly createdAt: Date;
    /** usage 主键/排序 tie-break；重放必须可复现。 */
    readonly id?: string;
}

export interface DynamicsState {
    readonly confidence: number;
    readonly injectionBlocked: boolean;
    readonly needsReview: boolean;
    readonly consecutiveContradictions: number;
    /** max(hit, corrected, captured_at)；privacy_demoted 不计入。 */
    readonly lastHitAt: Date;
}

function clamp01(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(1, value));
}

function utcDayStart(instant: Date): number {
    return Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth(), instant.getUTCDate());
}

export function initialDynamics(input: {
    readonly confidence: number;
    readonly capturedAt: Date;
}): DynamicsState {
    return {
        confidence: clamp01(input.confidence),
        injectionBlocked: false,
        needsReview: false,
        consecutiveContradictions: 0,
        lastHitAt: input.capturedAt,
    };
}

/** 单事件推进：纯函数，调用方负责持久化（事件本身落 memory_usage）。 */
export function applyUsageEvent(
    state: DynamicsState,
    event: UsageEvent,
    prior: number,
): DynamicsState {
    switch (event.event) {
        case 'hit':
            return {
                ...state,
                consecutiveContradictions: 0,
                lastHitAt: event.createdAt,
            };
        case 'adopted':
            // 弱信号：Phase1 不参与公式，也不刷新 last_hit（避免“看见即使用”）。
            return state;
        case 'contradicted': {
            const consecutive = state.consecutiveContradictions + 1;
            return {
                ...state,
                confidence: clamp01(state.confidence * CONTRADICTION_FACTOR),
                consecutiveContradictions: consecutive,
                needsReview: state.needsReview || consecutive >= REVIEW_AFTER_CONTRADICTIONS,
            };
        }
        case 'corrected':
            return {
                ...state,
                confidence: clamp01(prior),
                consecutiveContradictions: 0,
                needsReview: false,
                lastHitAt: event.createdAt,
            };
        case 'privacy_demoted':
            // 隐私操作不是使用信号：不改 confidence，也不刷新 last_hit。
            return { ...state, injectionBlocked: true };
    }
}

/**
 * 从版本锚点重放动力学。
 *
 * 锚点 = 最近一次版本事务 snapshot 的 confidence（v1 初值或 corrected 先验）。
 * 检查点在每日 UTC 00:00：早于该时点的 last_hit 超过 90 天才衰减，
 * 因此结果与时区/当前时刻无关，测试可完全确定。
 */
export function replayDynamics(input: {
    readonly anchorConfidence: number;
    readonly anchorAt: Date;
    readonly capturedAt: Date;
    readonly events: readonly UsageEvent[];
    readonly now: Date;
    /** corrected 的重置值；缺省 = 锚点值（快照 confidence 即来源先验）。 */
    readonly prior?: number;
}): DynamicsState {
    const prior = input.prior ?? input.anchorConfidence;
    const events = [...input.events].sort(
        (left, right) =>
            left.createdAt.getTime() - right.createdAt.getTime() ||
            (left.id ?? '').localeCompare(right.id ?? ''),
    );

    const start = Math.max(input.anchorAt.getTime(), input.capturedAt.getTime());
    let state = initialDynamics({
        confidence: input.anchorConfidence,
        capturedAt: new Date(start),
    });

    let cursor = 0;
    const nowMs = input.now.getTime();
    const lastCheckpoint = utcDayStart(input.now);

    for (
        let checkpoint = utcDayStart(input.anchorAt) + DAY_MS;
        checkpoint <= lastCheckpoint;
        checkpoint += DAY_MS
    ) {
        while (cursor < events.length) {
            const event = events[cursor];
            if (event === undefined || event.createdAt.getTime() >= checkpoint) break;
            state = applyUsageEvent(state, event, prior);
            cursor += 1;
        }
        if (checkpoint - state.lastHitAt.getTime() > SILENCE_THRESHOLD_DAYS * DAY_MS) {
            state = { ...state, confidence: clamp01(state.confidence * SILENCE_FACTOR) };
        }
    }

    while (cursor < events.length) {
        const event = events[cursor];
        if (event === undefined || event.createdAt.getTime() > nowMs) break;
        state = applyUsageEvent(state, event, prior);
        cursor += 1;
    }

    return state;
}

/** 在线沉默衰减因子：与重放共用，禁止第二套公式。 */
export function silenceFactor(
    lastHitAt: Date,
    checkpointAt: Date,
): { readonly decayed: boolean; readonly factor: number } {
    const elapsed = checkpointAt.getTime() - lastHitAt.getTime();
    return elapsed > SILENCE_THRESHOLD_DAYS * DAY_MS
        ? { decayed: true, factor: SILENCE_FACTOR }
        : { decayed: false, factor: 1 };
}
