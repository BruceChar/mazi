/**
 * 会话启动画像接入验收：已确认偏好必须进入 system prompt，
 * 且工具 schema 不被画像污染。
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMMessage, LLMProvider, LLMRequest, StreamCompletionEvent } from '@mazi/core';
import { ProviderError } from '@mazi/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeConfig } from '../src/config.js';
import { HarnessRuntime } from '../src/harness/index.js';

function systemText(system: LLMRequest['system']): string {
    if (typeof system === 'string') return system;
    return (system ?? []).map((block) => block.text).join('');
}

function capturingProvider(requests: LLMRequest[]): LLMProvider {
    return {
        id: 'faux',
        name: 'faux',
        defaultModel: 'faux-model',
        models: [],
        async ask() {
            throw new ProviderError('unknown', 'ask unused');
        },
        async *askStream(request: LLMRequest): AsyncIterable<StreamCompletionEvent> {
            requests.push(request);
            yield { type: 'start', model: 'faux-model' };
            yield { type: 'text_delta', text: 'answer' };
            yield { type: 'finish', finishReason: 'stop' };
        },
    };
}

function configIn(dir: string): RuntimeConfig {
    return {
        providers: [],
        tools: [],
        dbPath: ':memory:',
        eventDir: dir,
        goal: { allowedTools: [], permissionCeiling: 'read-only' },
        contextWindow: 64000,
    };
}

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('会话启动画像接入', () => {
    it('已确认偏好进入 system prompt 末尾，工具 schema 不受影响', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'mazi-profile-'));
        dirs.push(dir);
        const requests: LLMRequest[] = [];
        const runtime = new HarnessRuntime(configIn(dir), {
            llmProviders: { default: capturingProvider(requests) },
        });
        try {
            const memory = runtime.personalMemoryService();
            await memory.rememberExplicit({
                id: randomUUID(),
                kind: 'preference',
                text: '称呼：测试用户',
                userId: 'local',
            });
            await memory.rememberExplicit({
                id: randomUUID(),
                kind: 'preference',
                text: '回答风格：先给结论',
                userId: 'local',
            });

            const created = await runtime.createGoalSession('回答风格是什么', {
                userId: 'local',
            });
            await runtime.executeGoalTree(created.rootGoalId);

            expect(requests.length).toBeGreaterThan(0);
            const system = systemText(requests[0]?.system);
            expect(system).toContain('## 用户画像（会话启动投影）');
            expect(system).toContain('- 称呼：测试用户');
            expect(system).toContain('- 回答风格：先给结论');
            // 画像已稳定注入，检索块必须排除同 id，避免重复占预算。
            expect(system.match(/回答风格：先给结论/g)?.length).toBe(1);
            expect(system.indexOf('## 用户画像')).toBeGreaterThan(system.indexOf('mazi'));
            expect(requests[0]?.tools ?? []).toEqual([]);
        } finally {
            await runtime.close();
        }
    });
});
