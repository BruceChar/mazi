import { describe, expect, it } from 'vitest';
import {
    applyUsageEvent,
    initialDynamics,
    replayDynamics,
    type UsageEvent,
} from '../src/memory/v2/dynamics.js';

const DAY = 86_400_000;
const T0 = new Date('2026-01-01T00:00:00.000Z');

function at(dayOffset: number, hour = 12): Date {
    return new Date(T0.getTime() + dayOffset * DAY + hour * 3_600_000);
}

function event(name: UsageEvent['event'], dayOffset: number, hour = 12): UsageEvent {
    return { event: name, createdAt: at(dayOffset, hour) };
}

describe('动力学事件（V2 §8.1）', () => {
    it('contradicted 每次 ×0.7；连续 2 次置 needs_review；中间 hit 会打断连续计数', () => {
        const s0 = initialDynamics({ confidence: 0.9, capturedAt: T0 });
        const s1 = applyUsageEvent(s0, event('contradicted', 0), 0.9);
        expect(s1.confidence).toBeCloseTo(0.63, 6);
        expect(s1.needsReview).toBe(false);
        expect(s1.consecutiveContradictions).toBe(1);

        const s2 = applyUsageEvent(s1, event('contradicted', 1), 0.9);
        expect(s2.confidence).toBeCloseTo(0.441, 6);
        expect(s2.needsReview).toBe(true);

        const s3 = applyUsageEvent(s2, event('hit', 2), 0.9);
        expect(s3.consecutiveContradictions).toBe(0);
        expect(s3.needsReview).toBe(true); // 已置位不因 hit 自动清除
        expect(s3.lastHitAt).toEqual(at(2));
    });

    it('corrected 重置为先验、刷新 last_hit 并清 review', () => {
        const dirty = applyUsageEvent(
            applyUsageEvent(
                initialDynamics({ confidence: 0.9, capturedAt: T0 }),
                event('contradicted', 0),
                0.9,
            ),
            event('contradicted', 1),
            0.9,
        );
        const corrected = applyUsageEvent(dirty, event('corrected', 2), 0.7);
        expect(corrected.confidence).toBe(0.7);
        expect(corrected.needsReview).toBe(false);
        expect(corrected.lastHitAt).toEqual(at(2));
    });

    it('privacy_demoted 只置禁入：confidence 与 last_hit 都不动', () => {
        const s0 = initialDynamics({ confidence: 0.9, capturedAt: T0 });
        const hit = applyUsageEvent(s0, event('hit', 3), 0.9);
        const demoted = applyUsageEvent(hit, event('privacy_demoted', 5), 0.9);
        expect(demoted.injectionBlocked).toBe(true);
        expect(demoted.confidence).toBe(hit.confidence);
        expect(demoted.lastHitAt).toEqual(hit.lastHitAt);
    });

    it('adopted 是弱信号：Phase1 不改 confidence', () => {
        const s0 = initialDynamics({ confidence: 0.9, capturedAt: T0 });
        expect(applyUsageEvent(s0, event('adopted', 1), 0.9).confidence).toBe(0.9);
    });
});

describe('逻辑日重放（V2 §8.1）', () => {
    it('90 天内不衰减；跨过 90 天检查点只衰减一次', () => {
        const before = replayDynamics({
            anchorConfidence: 0.9,
            anchorAt: T0,
            capturedAt: T0,
            events: [],
            now: at(90, 0),
        });
        expect(before.confidence).toBe(0.9);

        const after = replayDynamics({
            anchorConfidence: 0.9,
            anchorAt: T0,
            capturedAt: T0,
            events: [],
            now: at(91, 0),
        });
        expect(after.confidence).toBeCloseTo(0.81, 6);
    });

    it('期间的 hit 刷新基准，重放结果与在线衰减同源', () => {
        const hitAtDay60 = replayDynamics({
            anchorConfidence: 0.9,
            anchorAt: T0,
            capturedAt: T0,
            events: [event('hit', 60)],
            now: at(91, 0),
        });
        expect(hitAtDay60.confidence).toBe(0.9); // 距 hit 31 天，未到阈值
    });

    it('先衰减后 corrected：最终回到先验，且 corrected 计入 last_hit', () => {
        const state = replayDynamics({
            anchorConfidence: 0.9,
            anchorAt: T0,
            capturedAt: T0,
            events: [event('corrected', 95)],
            now: at(100, 0),
        });
        expect(state.confidence).toBe(0.9);
        expect(state.lastHitAt).toEqual(at(95));
    });

    it('重放 = 逐事件推进（无检查点场景）', () => {
        const events = [event('hit', 1), event('contradicted', 2), event('adopted', 3)];
        const replayed = replayDynamics({
            anchorConfidence: 0.9,
            anchorAt: T0,
            capturedAt: T0,
            events,
            now: at(10, 0),
        });
        let incremental = initialDynamics({ confidence: 0.9, capturedAt: T0 });
        for (const e of events) incremental = applyUsageEvent(incremental, e, 0.9);
        expect(replayed).toEqual(incremental);
    });

    it('置信度始终夹在 [0,1]，多次 contradicted 不会变负', () => {
        const events = Array.from({ length: 20 }, (_, i) => event('contradicted', i));
        const state = replayDynamics({
            anchorConfidence: 0.9,
            anchorAt: T0,
            capturedAt: T0,
            events,
            now: at(30, 0),
        });
        expect(state.confidence).toBeGreaterThanOrEqual(0);
        expect(state.confidence).toBeLessThanOrEqual(1);
    });
});
