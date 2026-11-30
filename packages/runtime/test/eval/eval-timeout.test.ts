import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMProvider, StreamCompletionEvent } from '@mazi/core';
import { ProviderError } from '@mazi/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeConfig } from '../../src/config.js';
import {
    createRuntimeEvalExecutor,
    type EvalObservation,
    type EvalTask,
    type EvalTaskExecutor,
    runEvalTask,
} from '../../src/eval/index.js';
import { HarnessRuntime } from '../../src/harness/index.js';

const task: EvalTask = {
    id: 'timeout-task',
    title: '超时任务',
    difficulty: 'simple',
    category: 'timeout',
    risk: 'read-only',
    input: '做一件很慢的事',
    allowedTools: [],
    acceptance: [{ id: 'answer', description: '给出最终回答', kind: 'deterministic' }],
};

function passingObservation(): EvalObservation {
    return {
        ok: true,
        acceptance: {
            checkedAt: 1,
            passed: true,
            evaluated: 1,
            total: 1,
            conditions: [{ conditionId: 'answer', status: 'passed' }],
        },
        steps: 1,
        toolCalls: [],
        interventions: 0,
        replans: 0,
        latencyMs: 10,
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0.001,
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

/** 首次调用阻塞直到 caller abort，之后抛 aborted：用于真实超时中止。 */
function blockingProvider(): { provider: LLMProvider; calls: () => number } {
    let calls = 0;
    const provider: LLMProvider = {
        id: 'default',
        name: 'default',
        defaultModel: 'default',
        models: [],
        async ask() {
            throw new Error('ask unused');
        },
        async *askStream(request): AsyncIterable<StreamCompletionEvent> {
            calls += 1;
            await new Promise<void>((resolve) => {
                if (request.signal?.aborted === true) {
                    resolve();
                    return;
                }
                request.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            throw new ProviderError('aborted', 'eval timeout');
        },
    };
    return { provider, calls: () => calls };
}

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Eval 超时中止底层运行（LR-10）', () => {
    it('超时先 abort 执行器 signal，再有限宽限收尾', async () => {
        let seen: AbortSignal | undefined;
        const executor: EvalTaskExecutor = (context) => {
            seen = context.signal;
            return new Promise<EvalObservation>(() => {});
        };
        const result = await runEvalTask(task, executor, {
            timeoutMs: 20,
            settleGraceMs: 10,
        });

        expect(seen?.aborted).toBe(true);
        expect(result.timedOut).toBe(true);
        expect(result.success).toBe(false);
        expect(result.observation.timedOut).toBe(true);
        expect(result.observation.unsettled).toBe(true);
        expect(result.observation.ok).toBe(false);
        expect(result.failureCategory).toBe('system');
        expect(result.failureEvidence.join('|')).toContain('eval-timeout');
    });

    it('晚到的成功结果不得覆盖超时判定', async () => {
        const executor: EvalTaskExecutor = () =>
            new Promise<EvalObservation>((resolve) => {
                setTimeout(() => resolve(passingObservation()), 120);
            });
        const result = await runEvalTask(task, executor, {
            timeoutMs: 20,
            settleGraceMs: 10,
        });

        expect(result.timedOut).toBe(true);
        expect(result.success).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(result.success).toBe(false);
    });

    it('外部 signal 已中止时不调用执行器，直接返回取消观测', async () => {
        const controller = new AbortController();
        controller.abort('host-shutdown');
        let calls = 0;
        const result = await runEvalTask(
            task,
            () => {
                calls += 1;
                return Promise.resolve(passingObservation());
            },
            { signal: controller.signal },
        );

        expect(calls).toBe(0);
        expect(result.success).toBe(false);
        expect(result.observation.aborted).toBe(true);
        expect(result.observation.timedOut).toBeUndefined();
    });

    it('执行器配合中止并在宽限内返回时，保留其执行证据', async () => {
        const executor: EvalTaskExecutor = (context) =>
            new Promise<EvalObservation>((resolve) => {
                context.signal?.addEventListener(
                    'abort',
                    () => resolve({ ...passingObservation(), ok: false, aborted: true }),
                    { once: true },
                );
            });
        const result = await runEvalTask(task, executor, {
            timeoutMs: 30,
            settleGraceMs: 500,
        });

        expect(result.timedOut).toBe(true);
        expect(result.success).toBe(false);
        expect(result.observation.steps).toBe(1);
        expect(result.observation.unsettled).toBeUndefined();
        expect(result.observation.acceptance.passed).toBe(false);
    });

    it('真实 Runtime：超时后运行不再推进，事件流有 run.aborted', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'mazi-eval-timeout-'));
        dirs.push(dir);
        const fake = blockingProvider();
        const runtime = new HarnessRuntime(configIn(dir), {
            llmProviders: { default: fake.provider },
        });
        let rootGoalId = '';
        const executor = createRuntimeEvalExecutor(runtime, {
            onSessionStarted: (_taskId, id) => {
                rootGoalId = id;
            },
        });
        try {
            const result = await runEvalTask(task, executor, {
                timeoutMs: 150,
                settleGraceMs: 1500,
            });

            expect(result.timedOut).toBe(true);
            expect(result.success).toBe(false);
            expect(fake.calls()).toBe(1);
            expect(rootGoalId.length).toBeGreaterThan(0);
            expect(runtime.isGoalRunning(rootGoalId)).toBe(false);
            expect(result.observation.runtime?.rootGoalId).toBe(rootGoalId);
            expect(result.observation.runtime?.eventCounts['run.aborted']).toBe(1);
        } finally {
            await runtime.close();
        }
    });
});
