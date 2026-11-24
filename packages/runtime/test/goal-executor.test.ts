import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import type { Goal, Task } from '../../core/src/gts.js';
import { MemoryGoalStore } from '../src/memory/goal-store.js';
import { executeTask } from '../src/gts/goal-executor.js';
import type { RoundResult } from '../src/gts/round-types.js';
import { ulid } from '../../core/src/ulid.js';

function goal(): Goal {
    return {
        goalId: ulid(),
        origin: { kind: 'human' },
        statement: '读取 README 并汇报',
        contract: {
            successConditions: [{ id: ulid(), checkType: 'deterministic' }],
            failureConditions: [],
            forbiddenResources: [],
            budget: {},
            terminationPolicy: {},
            riskProfile: {
                hasIrreversibleActions: false,
                touchesNetwork: false,
                touchesExternalApi: false,
            },
        },
        permissionCeiling: 'read-only',
        budget: {},
        status: 'active',
        createdAt: 1,
    };
}
function task(): Task {
    return {
        taskId: ulid(),
        goalId: ulid(),
        title: '读取 README 并汇报',
        acceptance: { conditions: ['c1'] },
        status: 'pending',
    };
}
const okRound: RoundResult = {
    text: 'README 内容为 AHF 契约。',
    reasoning: '先读取 README，再总结其内容。',
    toolCalls: [],
    finishReason: 'stop',
    ttftMs: 1,
    totalMs: 2,
};

describe('goal-executor（C3c：Task 单轮执行）', () => {
    it('执行产 deliberation Step（推理与模型输出合一）并持久化；Task 置 succeeded', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        const outcome = await executeTask(
            {
                store,
                requestRound: async () => okRound,
                systemPrompt: 'sys',
            },
            t,
            g,
        );
        expect(outcome.ok).toBe(true);
        expect(outcome.reason).toBe('final-answer');
        expect(outcome.finalMessage).toContain('README');
        const steps = await store.listSteps(t.taskId);
        expect(steps).toHaveLength(1);
        expect(steps[0]?.goalId).toBe(t.goalId);
        expect(steps[0]?.kind).toBe('deliberation');
        const payload = steps[0]?.payload as { thinking?: string; answer?: string };
        expect(payload.thinking).toContain('先读取 README');
        expect(payload.answer).toContain('README');
        expect((await store.loadTask(t.taskId))?.status).toBe('succeeded');
    });

    it('默认归属：deliberation 属于 think/reasoner，工具调用属于 act/executor', async () => {
        const store = new MemoryGoalStore();
        let roundIndex = 0;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['fs.read'],
                invoker: { invoke: async () => ({ ok: true, content: 'A' }) },
                requestRound: async () => {
                    roundIndex += 1;
                    return roundIndex === 1
                        ? {
                              text: '',
                              reasoning: '先读文件',
                              toolCalls: [
                                  { callId: 'c1', toolName: 'fs.read', arguments: { path: 'a' } },
                              ],
                              finishReason: 'tool_calls',
                              ttftMs: 0,
                              totalMs: 1,
                          }
                        : okRound;
                },
            },
            task(),
            goal(),
        );
        const steps = await store.listSteps(outcome.task.taskId);
        const deliberation = steps.find((step) => step.kind === 'deliberation');
        const invocation = steps.find((step) => step.kind === 'invocation');
        expect(deliberation?.role).toBe('think');
        expect(deliberation?.nodeId).toBe('think');
        expect(deliberation?.agentRole).toBe('reasoner');
        expect(deliberation?.nodeRunId?.startsWith('think:')).toBe(true);
        expect(invocation?.role).toBe('act');
        expect(invocation?.nodeId).toBe('act');
        expect(invocation?.agentRole).toBe('executor');
        expect(invocation?.nodeRunId?.startsWith('act:')).toBe(true);
        const observation = steps.find((step) => step.kind === 'observation');
        expect(observation?.role).toBe('observe');
        expect(observation?.nodeId).toBe('observe');
        expect(observation?.agentRole).toBe('observer');
        expect(observation?.nodeRunId?.startsWith('observe:')).toBe(true);
        if (observation?.kind === 'observation') {
            expect(observation.payload.disposition).toBe('continue');
            expect(observation.payload.observations[0]).toMatchObject({
                callId: 'c1',
                toolName: 'fs.read',
                status: 'succeeded',
            });
            expect(observation.payload.observations[0]?.summary).toContain('成功');
        }
    });

    it('roleForStep 按 StepKind 写入节点角色；不改 kind 判别式', async () => {
        const store = new MemoryGoalStore();
        let roundIndex = 0;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['fs.read'],
                invoker: { invoke: async () => ({ ok: true, content: 'A' }) },
                roleForStep: (kind) => (kind === 'deliberation' ? 'think' : 'act'),
                provenanceForStep: () => ({
                    nodeRunId: 'act:test',
                    nodeId: 'act',
                    nodeRole: 'act',
                    agentRole: 'executor',
                }),
                requestRound: async () => {
                    roundIndex += 1;
                    if (roundIndex === 1) {
                        return {
                            text: '',
                            reasoning: '',
                            toolCalls: [
                                { callId: 'c1', toolName: 'fs.read', arguments: { path: 'a' } },
                            ],
                            finishReason: 'tool_calls',
                            ttftMs: 0,
                            totalMs: 1,
                        };
                    }
                    return { ...okRound, text: '完成。' };
                },
            },
            task(),
            goal(),
        );
        expect(outcome.ok).toBe(true);
        const steps = await store.listSteps(outcome.task.taskId);
        expect(steps.find((step) => step.kind === 'deliberation')?.role).toBe('think');
        expect(steps.find((step) => step.kind === 'invocation')?.role).toBe('act');
        for (const step of steps) {
            expect(step.nodeRunId).toBe('act:test');
            expect(step.nodeId).toBe('act');
            expect(step.nodeRole).toBe('act');
            expect(step.agentRole).toBe('executor');
        }
    });

    it('模型步真实起止窗口 = now − totalMs；task 起止落库；context bytes 入库', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        const clock = 1000;
        await executeTask(
            {
                store,
                now: () => clock,
                requestRound: async () => ({
                    ...okRound,
                    totalMs: 300,
                    raw: {
                        providerId: 'deepseek',
                        modelId: 'deepseek-flash',
                        inputTokens: 100,
                        outputTokens: 20,
                        totalTokens: 120,
                        ttftMs: 50,
                        totalMs: 300,
                    },
                    vendorUsage: {
                        inputTokens: 100,
                        outputTokens: 20,
                        reportedByVendor: true,
                    },
                    contextUsage: {
                        systemPromptTokens: 10,
                        systemPromptRatio: 0.1,
                        historyTokens: 20,
                        toolSchemaTokens: 5,
                        newInputTokens: 10,
                        observationTokens: 0,
                        retrievedTokens: 0,
                        exampleTokens: 0,
                        totalContextTokens: 45,
                        contextBytes: 180,
                        contextWindowTokens: 1000000,
                        contextWindowUtilization: 0.000045,
                        contextDeltaFromPrev: 0,
                        strategyApplied: [],
                    },
                }),
            },
            t,
            g,
        );
        const steps = await store.listSteps(t.taskId);
        const deliberation = steps.find((s) => s.kind === 'deliberation');
        // 模型轮窗口 = 结束时刻 − totalMs，不再是「同一时刻」
        expect(deliberation?.endedAt).toBe(1000);
        expect(deliberation?.startedAt).toBe(700);
        const usage = deliberation?.usage as
            | { runtime?: { contextBytes?: number; contextWindowTokens?: number } }
            | undefined;
        expect(usage?.runtime?.contextBytes).toBe(180);
        expect(usage?.runtime?.contextWindowTokens).toBe(1000000);
        const storedTask = await store.loadTask(t.taskId);
        expect(storedTask?.startedAt).toBe(1000);
        expect(storedTask?.endedAt).toBe(1000);
    });

    it('执行前先落库 running Task：进行中的 task/step 可被 timeline 观测', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        let duringRun: Task[] = [];
        await executeTask(
            {
                store,
                requestRound: async () => {
                    duringRun = await store.listTasks(t.goalId);
                    return okRound;
                },
            },
            t,
            g,
        );
        expect(duringRun.map((x) => x.taskId)).toContain(t.taskId);
        expect(duringRun[0]?.status).toBe('active');
    });

    it('requestRound 抛错 → driver-error，不落 Step', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        const outcome = await executeTask(
            {
                store,
                requestRound: async () => {
                    throw new Error('all providers failed');
                },
            },
            t,
            g,
        );
        expect(outcome.ok).toBe(false);
        expect(outcome.reason).toBe('driver-error');
        expect(await store.listSteps(t.taskId)).toEqual([]);
    });

    it('工具闭环：deliberation → invocation → 回注 → 最终回答（C5-1）', async () => {
        const store = new MemoryGoalStore();
        const seenToolRound = { value: false };
        const roundCalls: string[] = [];
        const t = task();
        const g = goal();
        const toolRound: RoundResult = {
            text: '',
            reasoning: '',
            toolCalls: [{ callId: 'c1', toolName: 'fs.read', arguments: { path: '/tmp/a' } }],
            finishReason: 'tool_calls',
            ttftMs: 0,
            totalMs: 1,
        };
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['fs.read'],
                invoker: {
                    invoke: async (name) => {
                        roundCalls.push(name);
                        return { ok: true, content: 'FILE CONTENT' };
                    },
                },
                requestRound: async (ctx) => {
                    if (!seenToolRound.value) {
                        seenToolRound.value = true;
                        return toolRound;
                    }
                    const hasTool = ctx.messages.some((m) => m.role === 'tool');
                    expect(hasTool).toBe(true); // 回注发生了
                    return okRound;
                },
            },
            t,
            g,
        );
        expect(outcome.ok).toBe(true);
        expect(outcome.reason).toBe('final-answer');
        expect(roundCalls).toEqual(['fs.read']);
        const steps = await store.listSteps(t.taskId);
        const kinds = steps.map((s) => s.kind);
        expect(kinds).toContain('invocation');
        const toolStep = steps.find((s) => s.kind === 'invocation');
        expect(toolStep?.payload).toHaveProperty('output');
        // 工具轮与最终轮各一个模型输出步；工具执行一步
        expect(kinds.filter((k) => k === 'deliberation').length).toBe(2);
        expect(kinds.filter((k) => k === 'invocation').length).toBe(1);
    });

    it('白名单外工具 → blocked-tool，工具不执行（C5-1）', async () => {
        const store = new MemoryGoalStore();
        let invoked = false;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['fs.read'],
                invoker: {
                    invoke: async () => {
                        invoked = true;
                        return { ok: true, content: '' };
                    },
                },
                requestRound: async () => ({
                    text: '',
                    reasoning: '',
                    toolCalls: [{ callId: 'x', toolName: 'fs.write', arguments: {} }],
                    finishReason: 'tool_calls',
                    ttftMs: 0,
                    totalMs: 1,
                }),
            },
            task(),
            goal(),
        );
        expect(outcome.ok).toBe(false);
        expect(outcome.reason).toBe('blocked-tool');
        expect(invoked).toBe(false);
    });

    it('usage 归属：挂在 deliberation step（带 roundId），审计总量只计一次', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        const round: RoundResult = {
            text: 'answer',
            reasoning: 'think',
            toolCalls: [],
            finishReason: 'stop',
            ttftMs: 100,
            totalMs: 300,
            vendorUsage: { inputTokens: 10, outputTokens: 20, reportedByVendor: true },
            cost: {
                inputCostUsd: 0.001,
                outputCostUsd: 0.002,
                cacheWriteCostUsd: 0,
                cacheReadCostUsd: 0,
                reasoningCostUsd: 0,
                totalCostUsd: 0.003,
                priceTierApplied: 'base',
                pricingVersion: 'v1',
                currency: 'USD',
                calculatedAt: 1,
            },
            estimate: { outputTokens: 18, outputDriftTokens: 3, outputDriftRate: 0.2 },
            estimatedCost: {
                inputCostUsd: 0.0008,
                outputCostUsd: 0.0016,
                cacheWriteCostUsd: 0,
                cacheReadCostUsd: 0,
                reasoningCostUsd: 0,
                totalCostUsd: 0.0024,
                priceTierApplied: 'base',
                pricingVersion: 'v1',
                currency: 'USD',
                calculatedAt: 1,
            },
        };
        await executeTask({ store, requestRound: async () => round }, t, g);
        const steps = await store.listSteps(t.taskId);
        const deliberation = steps.find((s) => s.kind === 'deliberation');
        const usage = deliberation?.usage as {
            roundId?: string;
            timing?: { tokensPerSecond?: number };
            cost?: { totalCostUsd?: number };
            estimatedCost?: { totalCostUsd?: number };
            estimate?: { outputTokens?: number };
            vendor?: { inputTokens?: number };
        };
        expect(usage?.vendor?.inputTokens).toBe(10);
        expect(usage?.timing?.tokensPerSecond).toBeCloseTo((20 / 200) * 1000, 6);
        expect(usage?.cost?.totalCostUsd).toBeCloseTo(0.003, 12);
        expect(usage?.estimate?.outputTokens).toBe(18);
        expect(usage?.estimatedCost?.totalCostUsd).toBeCloseTo(0.0024, 12);
        // 一轮只有一个模型输出步；roundId 供聚合去重
        expect(usage?.roundId).toBeDefined();
    });

    it('原始事实入库：raw（provider/model/token/耗时）与 pin 随 usage 落库', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        const round: RoundResult = {
            text: 'answer',
            reasoning: '',
            toolCalls: [],
            finishReason: 'stop',
            ttftMs: 10,
            totalMs: 20,
            vendorUsage: { inputTokens: 5, outputTokens: 6, reportedByVendor: true },
            raw: {
                providerId: 'deepseek',
                modelId: 'deepseek-flash',
                inputTokens: 5,
                outputTokens: 6,
                totalTokens: 11,
                ttftMs: 10,
                totalMs: 20,
            },
            pin: {
                offeringId: 'deepseek/deepseek-flash',
                pricingPlanId: 'plan-1',
                catalogEpoch: 2,
            },
        };
        await executeTask({ store, requestRound: async () => round }, t, g);
        const steps = await store.listSteps(t.taskId);
        const deliberation = steps.find((s) => s.kind === 'deliberation');
        const usage = deliberation?.usage as
            | { raw?: Record<string, unknown>; pin?: Record<string, unknown> }
            | undefined;
        expect(usage?.raw).toMatchObject({
            providerId: 'deepseek',
            modelId: 'deepseek-flash',
            inputTokens: 5,
            totalTokens: 11,
        });
        expect(usage?.pin).toEqual({
            offeringId: 'deepseek/deepseek-flash',
            pricingPlanId: 'plan-1',
            catalogEpoch: 2,
        });
    });

    it('连续相同工具调用 → 去重后重试收尾，不再判失败', async () => {
        const store = new MemoryGoalStore();
        let calls = 0;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['fs.read'],
                invoker: {
                    invoke: async () => {
                        calls += 1;
                        return { ok: true, content: 'SAME' };
                    },
                },
                requestRound: async () => ({
                    text: '',
                    reasoning: '',
                    toolCalls: [{ callId: 'c', toolName: 'fs.read', arguments: { path: 'a' } }],
                    finishReason: 'tool_calls',
                    ttftMs: 0,
                    totalMs: 1,
                }),
                maxSteps: 50,
            },
            task(),
            goal(),
        );
        expect(outcome.ok).toBe(true);
        expect(outcome.reason).toBe('final-answer');
        expect(outcome.finalMessage).toBe('SAME');
        expect(calls).toBe(1);
    });

    it('工具失败后重放旧读取结果不当作完成，继续等到模型给出最终答案', async () => {
        const store = new MemoryGoalStore();
        let roundIndex = 0;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['fs.read', 'shell.run'],
                invoker: {
                    invoke: async (toolName) => {
                        if (toolName === 'shell.run') {
                            return { ok: false, error: 'pattern did not match' };
                        }
                        return { ok: true, content: 'MAIN_RS_CONTENT' };
                    },
                },
                requestRound: async () => {
                    roundIndex += 1;
                    if (roundIndex === 1) {
                        return {
                            text: '',
                            reasoning: '',
                            toolCalls: [
                                { callId: 'c1', toolName: 'fs.read', arguments: { path: 'a' } },
                            ],
                            finishReason: 'tool_calls',
                            ttftMs: 0,
                            totalMs: 1,
                        };
                    }
                    if (roundIndex === 2) {
                        return {
                            text: '',
                            reasoning: '',
                            toolCalls: [
                                { callId: 'c2', toolName: 'shell.run', arguments: { cmd: 'edit' } },
                            ],
                            finishReason: 'tool_calls',
                            ttftMs: 0,
                            totalMs: 1,
                        };
                    }
                    if (roundIndex === 3) {
                        return {
                            text: '',
                            reasoning: '',
                            toolCalls: [
                                { callId: 'c3', toolName: 'fs.read', arguments: { path: 'a' } },
                            ],
                            finishReason: 'tool_calls',
                            ttftMs: 0,
                            totalMs: 1,
                        };
                    }
                    return {
                        text: '已修复并完成。',
                        reasoning: '',
                        toolCalls: [],
                        finishReason: 'stop',
                        ttftMs: 0,
                        totalMs: 1,
                    };
                },
                maxSteps: 50,
            },
            task(),
            goal(),
        );
        expect(outcome.ok).toBe(true);
        expect(outcome.reason).toBe('final-answer');
        expect(outcome.finalMessage).toBe('已修复并完成。');
        expect(roundIndex).toBe(4);
    });

    it('空成功输出带 [ok] 状态：模型可见且 Step 记录一致', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        let roundIndex = 0;
        let observedOutput = '';
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['noop'],
                invoker: { invoke: async () => ({ ok: true, content: '' }) },
                requestRound: async (ctx) => {
                    roundIndex += 1;
                    if (roundIndex === 1) {
                        return {
                            text: '',
                            reasoning: '',
                            toolCalls: [{ callId: 'c1', toolName: 'noop', arguments: {} }],
                            finishReason: 'tool_calls',
                            ttftMs: 0,
                            totalMs: 1,
                        };
                    }
                    const toolMessage = ctx.messages.find((message) => message.role === 'tool');
                    observedOutput =
                        toolMessage?.role === 'tool'
                            ? String(toolMessage.results[0]?.output ?? '')
                            : '';
                    return okRound;
                },
            },
            t,
            g,
        );
        expect(outcome.ok).toBe(true);
        expect(observedOutput).toContain('[ok]');
        const steps = await store.listSteps(t.taskId);
        const invocation = steps.find((step) => step.kind === 'invocation');
        expect((invocation?.payload as { output?: string }).output).toContain('[ok]');
    });

    it('大工具输出：模型看到投影 + 落盘引用，invocation Step 保留原文', async () => {
        const home = mkdtempSync(join(tmpdir(), 'mazi-projection-'));
        const previousHome = process.env.MAZI_HOME;
        process.env.MAZI_HOME = home;
        try {
            const store = new MemoryGoalStore();
            const t = task();
            const g = goal();
            const hourly = Array.from({ length: 8 }, (_, index) => ({
                time: String(index * 300),
                tempC: String(5 + index),
                weatherDesc: [{ value: 'Clear' }],
                extraDebugPayload: 'x'.repeat(64),
            }));
            const raw = JSON.stringify({
                current_condition: [{ temp_C: '5', humidity: '66' }],
                weather: Array.from({ length: 3 }, (_, day) => ({
                    date: `2026-11-${25 + day}`,
                    maxtempC: String(13 + day),
                    astronomy: [{ sunrise: '06:32 AM' }],
                    hourly,
                })),
                hugeIrrelevantBlob: 'z'.repeat(20_000),
            });
            let roundIndex = 0;
            let observedOutput = '';
            const outcome = await executeTask(
                {
                    store,
                    allowedTools: ['xh'],
                    toolResultBudgetTokens: 400,
                    invoker: { invoke: async () => ({ ok: true, content: raw }) },
                    requestRound: async (ctx) => {
                        roundIndex += 1;
                        if (roundIndex === 1) {
                            return {
                                text: '',
                                reasoning: '',
                                toolCalls: [
                                    {
                                        callId: 'c1',
                                        toolName: 'xh',
                                        arguments: {
                                            url: 'https://wttr.in/Hangzhou?format=j1',
                                        },
                                    },
                                ],
                                finishReason: 'tool_calls',
                                ttftMs: 0,
                                totalMs: 1,
                            };
                        }
                        const toolMessage = ctx.messages.find((message) => message.role === 'tool');
                        observedOutput =
                            toolMessage?.role === 'tool'
                                ? String(toolMessage.results[0]?.output ?? '')
                                : '';
                        return okRound;
                    },
                },
                t,
                g,
            );
            expect(outcome.ok).toBe(true);
            expect(observedOutput).toContain('json.budget');
            expect(observedOutput).toContain('full:');
            expect(observedOutput).toContain('sha256');
            expect(Buffer.byteLength(observedOutput, 'utf8')).toBeLessThan(
                Buffer.byteLength(raw, 'utf8') / 2,
            );

            const steps = await store.listSteps(t.taskId);
            const invocation = steps.find((step) => step.kind === 'invocation');
            expect((invocation?.payload as { output?: string }).output).toContain(
                'hugeIrrelevantBlob',
            );
            const observation = steps.find((step) => step.kind === 'observation');
            const projections = (
                observation?.payload as
                    | {
                          projections?: Array<{
                              callId: string;
                              projector: string;
                              originalTokens: number;
                              keptTokens: number;
                              sourcePath?: string;
                              sha256?: string;
                          }>;
                      }
                    | undefined
            )?.projections;
            expect(projections).toHaveLength(1);
            expect(projections?.[0]?.projector).toBe('json.budget');
            expect(projections?.[0]?.originalTokens).toBeGreaterThan(
                projections?.[0]?.keptTokens ?? 0,
            );
            expect(projections?.[0]?.sourcePath?.startsWith(home)).toBe(true);
            expect(readFileSync(projections?.[0]?.sourcePath ?? '', 'utf8')).toBe(raw);
        } finally {
            if (previousHome === undefined) delete process.env.MAZI_HOME;
            else process.env.MAZI_HOME = previousHome;
            rmSync(home, { recursive: true, force: true });
        }
    });

    it('模板 + 工具调用：单轮收尾，不再请求 LLM', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        let rounds = 0;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['weather'],
                invoker: { invoke: async () => ({ ok: true, content: '晴' }) },
                requestRound: async () => {
                    rounds += 1;
                    return {
                        text: '**明天的天气是 {{result}}**',
                        reasoning: '',
                        toolCalls: [{ callId: 'c1', toolName: 'weather', arguments: {} }],
                        finishReason: 'tool_calls',
                        ttftMs: 0,
                        totalMs: 1,
                    };
                },
            },
            t,
            g,
        );
        expect(rounds).toBe(1);
        expect(outcome.ok).toBe(true);
        expect(outcome.reason).toBe('final-answer');
        expect(outcome.finalMessage).toContain('晴');
        expect(outcome.finalMessage).not.toContain('{{result}}');
        const steps = await store.listSteps(t.taskId);
        expect(steps.some((step) => step.kind === 'invocation')).toBe(true);
        const deliberation = steps.find((step) => step.kind === 'deliberation');
        expect((deliberation?.payload as { answer?: string }).answer).toContain('晴');
        expect((deliberation?.payload as { answerTemplate?: string }).answerTemplate).toBe(
            '**明天的天气是 {{result}}**',
        );
    });

    it('占位符无法填满时不收尾，继续请求模型', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        let rounds = 0;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['weather'],
                invoker: { invoke: async () => ({ ok: true, content: '晴' }) },
                requestRound: async () => {
                    rounds += 1;
                    if (rounds === 1) {
                        return {
                            text: '{{result:2}}',
                            reasoning: '',
                            toolCalls: [{ callId: 'c1', toolName: 'weather', arguments: {} }],
                            finishReason: 'tool_calls',
                            ttftMs: 0,
                            totalMs: 1,
                        };
                    }
                    return okRound;
                },
            },
            t,
            g,
        );
        expect(rounds).toBe(2);
        expect(outcome.reason).toBe('final-answer');
        expect(outcome.finalMessage).toContain('README');
    });

    it('工具失败时不做确定性收尾', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        let rounds = 0;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['weather'],
                invoker: { invoke: async () => ({ ok: false, error: 'boom' }) },
                requestRound: async () => {
                    rounds += 1;
                    if (rounds === 1) {
                        return {
                            text: '{{result}}',
                            reasoning: '',
                            toolCalls: [{ callId: 'c1', toolName: 'weather', arguments: {} }],
                            finishReason: 'tool_calls',
                            ttftMs: 0,
                            totalMs: 1,
                        };
                    }
                    return okRound;
                },
            },
            t,
            g,
        );
        expect(rounds).toBe(2);
        expect(outcome.reason).toBe('final-answer');
        expect(outcome.finalMessage).toContain('README');
    });

    it('重复相同成功调用不重复执行，直接以已有结果收尾', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        let rounds = 0;
        let invokes = 0;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['noop'],
                invoker: {
                    invoke: async () => {
                        invokes += 1;
                        return { ok: true, content: '' };
                    },
                },
                requestRound: async () => {
                    rounds += 1;
                    return {
                        text: '',
                        reasoning: '',
                        toolCalls: [{ callId: `c${rounds}`, toolName: 'noop', arguments: { a: 1 } }],
                        finishReason: 'tool_calls',
                        ttftMs: 0,
                        totalMs: 1,
                    };
                },
            },
            t,
            g,
        );
        expect(invokes).toBe(1);
        expect(rounds).toBe(2);
        expect(outcome.ok).toBe(true);
        expect(outcome.reason).toBe('final-answer');
        expect(outcome.finalMessage).toContain('已完成');
    });

    it('重复调用但模型给出文本时按正常循环继续', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        let rounds = 0;
        let invokes = 0;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['noop'],
                invoker: {
                    invoke: async () => {
                        invokes += 1;
                        return { ok: true, content: '' };
                    },
                },
                requestRound: async () => {
                    rounds += 1;
                    if (rounds <= 2) {
                        return {
                            text: rounds === 2 ? '继续处理' : '',
                            reasoning: '',
                            toolCalls: [
                                { callId: `c${rounds}`, toolName: 'noop', arguments: { a: 1 } },
                            ],
                            finishReason: 'tool_calls',
                            ttftMs: 0,
                            totalMs: 1,
                        };
                    }
                    return okRound;
                },
            },
            t,
            g,
        );
        expect(invokes).toBe(1);
        expect(rounds).toBe(3);
        expect(outcome.reason).toBe('final-answer');
        expect(outcome.finalMessage).toContain('README');
    });
});

describe('工具失败口径（docs/runtime/AHF_RUNTIME_FAULTS.md §8）', () => {
    const toolRound: RoundResult = {
        text: '',
        reasoning: '需要读文件。',
        toolCalls: [{ callId: 'c1', toolName: 'fs.read', arguments: { path: 'README.md' } }],
        finishReason: 'tool_calls',
        ttftMs: 1,
        totalMs: 2,
    };

    it('工具抛出不再把 Task 打成 driver-error，而是回填观察后继续', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        let round = 0;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['fs.read'],
                invoker: {
                    invoke: async () => {
                        throw new TypeError('handler exploded');
                    },
                },
                requestRound: async () => {
                    round += 1;
                    return round === 1 ? toolRound : { ...okRound, text: '换了个方式读到了' };
                },
            },
            t,
            g,
        );
        expect(outcome.ok).toBe(true);
        const invocation = outcome.steps.find((step) => step.kind === 'invocation');
        expect(invocation).toBeDefined();
        expect(invocation?.status).toBe('error');
        if (invocation?.kind === 'invocation') {
            expect(invocation.error?.source).toBe('tool');
            expect(invocation.error?.code).toBe('EXECUTION_FAILED');
        }
    });

    it('StepError 采用错误层给的 retryable，而不是硬编码 false', async () => {
        const store = new MemoryGoalStore();
        const t = task();
        const g = goal();
        let round = 0;
        const outcome = await executeTask(
            {
                store,
                allowedTools: ['fs.read'],
                invoker: {
                    invoke: async () => ({
                        ok: false,
                        content: '',
                        error: 'TIMEOUT: 工具执行超时',
                        code: 'TIMEOUT',
                        retryable: true,
                    }),
                },
                requestRound: async () => {
                    round += 1;
                    return round === 1 ? toolRound : { ...okRound, text: '超时后改用缓存' };
                },
            },
            t,
            g,
        );
        expect(outcome.ok).toBe(true);
        const invocation = outcome.steps.find((step) => step.kind === 'invocation');
        if (invocation?.kind === 'invocation') {
            expect(invocation.error?.code).toBe('TIMEOUT');
            expect(invocation.error?.retryable).toBe(true);
        }
    });
});
