import { describe, expect, it } from 'vitest';

import { guard } from '@mazi/core';

const allow = (): guard.GuardJudgeOutput => ({
    verdict: 'allow',
    risk: 'low',
    confidence: 0.9,
    reason: '工作区内覆盖写',
    evidence: ['fs.roots[1]'],
});

describe('guard verdict clamp', () => {
    it('passes deny through untouched', () => {
        const result = guard.clampJudgeVerdict(
            { ...allow(), verdict: 'deny', reason: '系统路径删除' },
            { allowIsSafe: true, minConfidence: 0 },
        );
        expect(result.verdict).toBe('deny');
        expect(result.reason).toBe('系统路径删除');
    });

    it('downgrades allow when the deterministic boundary is not satisfied', () => {
        const result = guard.clampJudgeVerdict(allow(), {
            allowIsSafe: false,
            minConfidence: 0.7,
        });
        expect(result.verdict).toBe('ask');
        expect(result.reason).toContain('边界不满足');
    });

    it('downgrades low confidence to ask', () => {
        const result = guard.clampJudgeVerdict(
            { ...allow(), confidence: 0.4 },
            { allowIsSafe: true, minConfidence: 0.7 },
        );
        expect(result.verdict).toBe('ask');
        expect(result.reason).toContain('置信度不足');
    });

    it('treats NaN confidence as uncertain', () => {
        const result = guard.clampJudgeVerdict(
            { ...allow(), confidence: Number.NaN },
            { allowIsSafe: true, minConfidence: 0.7 },
        );
        expect(result.verdict).toBe('ask');
    });
});
