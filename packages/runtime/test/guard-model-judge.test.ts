import type { LLMProvider, LLMRequest, LLMResponse } from '@mazi/core';
import { describe, expect, it } from 'vitest';

import { createModelJudge } from '../src/guard/model-judge.js';
import type { ModelResolver } from '../src/harness/model-resolver.js';

function fakeProvider(reply: (request: LLMRequest) => string): LLMProvider {
    const models = [
        {
            id: 'm1',
            name: 'stub',
            capabilities: { supportsToolCalls: false, supportsStreaming: false },
        },
    ];
    return {
        id: 'stub',
        name: 'stub',
        defaultModel: 'm1',
        models,
        listModels: () => models.map(({ id, name, capabilities }) => ({ id, name, capabilities })),
        modelDetail: (id) => {
            const model = models.find((item) => item.id === id);
            return model === undefined ? undefined : { ...model };
        },
        ask: async (request): Promise<LLMResponse> => ({
            model: request.model ?? 'm1',
            content: [{ type: 'text', text: reply(request) }],
            finishReason: 'stop',
        }),
        askStream: () => {
            throw new Error('unused');
        },
    };
}

function resolverFor(provider: LLMProvider): ModelResolver {
    return {
        providerFor: (id: string) => (id === provider.id ? provider : undefined),
        defaultModelChoice: () => ({ providerId: provider.id, modelId: 'm1' }),
    } as unknown as ModelResolver;
}

const input = {
    tool: 'shell.run',
    action: 'exec' as const,
    targetKind: 'command' as const,
    target: 'rm -rf build',
    preview: '{"command":"rm -rf build"}',
    argsDigest: 'a'.repeat(16),
    configDigest: 'b'.repeat(64),
};

describe('model judge', () => {
    it('parses a strict JSON verdict', async () => {
        const judge = createModelJudge({
            resolver: resolverFor(
                fakeProvider(
                    () =>
                        '```json\n{"verdict":"allow","risk":"low","confidence":0.9,"reason":"仅删构建产物","evidence":["build/"]}\n```',
                ),
            ),
            timeoutMs: 1000,
        });
        expect(judge?.id).toBe('stub/m1');
        await expect(judge?.assess(input)).resolves.toEqual({
            verdict: 'allow',
            risk: 'low',
            confidence: 0.9,
            reason: '仅删构建产物',
            evidence: ['build/'],
        });
    });

    it('fails closed on unparseable output', async () => {
        const judge = createModelJudge({
            resolver: resolverFor(fakeProvider(() => '当然可以执行，放心吧')),
            timeoutMs: 1000,
        });
        await expect(judge?.assess(input)).resolves.toMatchObject({
            verdict: 'ask',
            confidence: 0,
            risk: 'high',
        });
    });

    it('fails closed when the provider throws', async () => {
        const provider = fakeProvider(() => '{}');
        provider.ask = async () => {
            throw new Error('boom');
        };
        const judge = createModelJudge({ resolver: resolverFor(provider), timeoutMs: 1000 });
        await expect(judge?.assess(input)).resolves.toMatchObject({
            verdict: 'ask',
            reason: expect.stringContaining('boom'),
        });
    });

    it('fails closed on timeout', async () => {
        const provider = fakeProvider(() => '{}');
        provider.ask = (request) =>
            new Promise((_resolve, reject) => {
                request.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            });
        const judge = createModelJudge({ resolver: resolverFor(provider), timeoutMs: 30 });
        await expect(judge?.assess(input)).resolves.toMatchObject({
            verdict: 'ask',
            evidence: ['judge-unavailable'],
        });
    });

    it('returns undefined when no model is available', () => {
        const resolver = {
            providerFor: () => undefined,
            defaultModelChoice: () => undefined,
        } as unknown as ModelResolver;
        expect(createModelJudge({ resolver, timeoutMs: 8000 })).toBeUndefined();
    });
});
