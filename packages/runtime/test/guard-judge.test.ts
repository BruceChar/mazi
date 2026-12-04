import { describe, expect, it } from 'vitest';

import type { LLMRequest, LLMResponse } from '@mazi/core';

import { FAIL_CLOSED_JUDGE, ModelJudge } from '../src/guard/judge.js';

function response(text: string): LLMResponse {
    return {
        model: 'stub',
        content: [{ type: 'text', text }],
        finishReason: 'stop',
    };
}

const input = {
    tool: 'shell.run',
    action: 'exec' as const,
    targetKind: 'command' as const,
    target: 'pnpm build',
    preview: 'pnpm build',
    argsDigest: 'x',
    workspaceRoot: '/w',
    configDigest: 'c',
};

describe('guard judge', () => {
    it('parses a strict JSON verdict', async () => {
        const judge = new ModelJudge({
            id: 'stub/model',
            timeoutMs: 1000,
            ask: async () =>
                response(
                    '{"verdict":"allow","risk":"low","confidence":0.88,"reason":"常规构建","evidence":["commands.allow"]}',
                ),
        });
        await expect(judge.assess(input)).resolves.toMatchObject({
            verdict: 'allow',
            risk: 'low',
            confidence: 0.88,
            evidence: ['commands.allow'],
        });
    });

    it('fails closed when output is not JSON', async () => {
        const judge = new ModelJudge({
            id: 'stub/model',
            timeoutMs: 1000,
            ask: async () => response('我觉得没问题'),
        });
        await expect(judge.assess(input)).resolves.toMatchObject({ verdict: 'ask' });
    });

    it('fails closed when the verdict shape is invalid', async () => {
        const judge = new ModelJudge({
            id: 'stub/model',
            timeoutMs: 1000,
            ask: async () => response('{"verdict":"yes","risk":"low","confidence":1,"reason":"x"}'),
        });
        await expect(judge.assess(input)).resolves.toMatchObject({ verdict: 'ask' });
    });

    it('fails closed when the model throws', async () => {
        const judge = new ModelJudge({
            id: 'stub/model',
            timeoutMs: 1000,
            ask: async () => {
                throw new Error('provider down');
            },
        });
        const result = await judge.assess(input);
        expect(result.verdict).toBe('ask');
        expect(result.reason).toContain('provider down');
    });

    it('fails closed on timeout', async () => {
        const judge = new ModelJudge({
            id: 'stub/model',
            timeoutMs: 30,
            ask: (_request: LLMRequest, signal: AbortSignal) =>
                new Promise<LLMResponse>((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(new Error('aborted')));
                }),
        });
        await expect(judge.assess(input)).resolves.toMatchObject({ verdict: 'ask' });
    });

    it('static fallback always asks', async () => {
        await expect(FAIL_CLOSED_JUDGE.assess(input)).resolves.toMatchObject({ verdict: 'ask' });
    });
});
