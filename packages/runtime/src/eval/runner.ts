import { evaluateObservation } from './metrics.js';
import type {
    EvalExecutionContext,
    EvalObservation,
    EvalTask,
    EvalTaskExecutor,
    EvalTaskResult,
} from './types.js';

export class EvalTaskTimeoutError extends Error {
    constructor(
        readonly taskId: string,
        readonly timeoutMs: number,
    ) {
        super(`评测任务超时：${taskId} > ${timeoutMs}ms`);
        this.name = 'EvalTaskTimeoutError';
    }
}

/** 超时后等待执行器自行收尾的上限；超过即判 unsettled（底层可能仍在跑）。 */
const DEFAULT_SETTLE_GRACE_MS = 2000;

type Settled = { ok: true; value: EvalObservation } | { ok: false; error: unknown };

function uncheckedAcceptance(task: EvalTask): EvalObservation['acceptance'] {
    return {
        checkedAt: Date.now(),
        passed: false,
        evaluated: 0,
        total: task.acceptance.length,
        conditions: task.acceptance.map((condition) => ({
            conditionId: condition.id,
            status: 'unchecked',
        })),
    };
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 未拿到执行器观测时的合成观测。
 * timedOut / aborted / unsettled 三个标记互不替代：超时也可能同时 unsettled。
 */
function syntheticObservation(
    task: EvalTask,
    error: unknown,
    flags: { timedOut?: boolean; aborted?: boolean; unsettled?: boolean } = {},
): EvalObservation {
    return {
        ok: false,
        acceptance: uncheckedAcceptance(task),
        steps: 0,
        toolCalls: [],
        interventions: 0,
        replans: 0,
        latencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        failureCategory: 'system',
        failureEvidence: [messageOf(error)],
        error: messageOf(error),
        ...(flags.timedOut === true ? { timedOut: true } : {}),
        ...(flags.aborted === true ? { aborted: true } : {}),
        ...(flags.unsettled === true ? { unsettled: true } : {}),
    };
}

function settleOf(promise: Promise<EvalObservation>): Promise<Settled> {
    return promise.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
    );
}

function abortNotice(signal: AbortSignal): Promise<{ aborted: true }> {
    return new Promise((resolve) => {
        if (signal.aborted) {
            resolve({ aborted: true });
            return;
        }
        signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true });
    });
}

function expired(ms: number): Promise<{ expired: true }> {
    return new Promise((resolve) => {
        setTimeout(() => resolve({ expired: true }), ms);
    });
}

/**
 * 超时/取消后统一收口：不因 abort 就立刻判负，先给执行器有限宽限收尾，
 * 再决定用它的观测（保留 steps/token 证据）还是合成 unsettled 观测。
 */
async function awaitSettlement(
    settled: Promise<Settled>,
    controller: AbortController,
    settleGraceMs: number,
    task: EvalTask,
    timeoutMs: number,
): Promise<EvalObservation> {
    const first = await Promise.race([
        settled.then((value) => ({ settled: value })),
        abortNotice(controller.signal),
    ]);
    if ('settled' in first) {
        return first.settled.ok
            ? first.settled.value
            : syntheticObservation(task, first.settled.error);
    }

    const timedOut = controller.signal.reason instanceof EvalTaskTimeoutError;
    const late = await Promise.race([
        settled.then((value) => ({ settled: value })),
        expired(settleGraceMs),
    ]);
    if ('settled' in late) {
        return late.settled.ok
            ? late.settled.value
            : syntheticObservation(
                  task,
                  late.settled.error,
                  timedOut ? { timedOut: true } : { aborted: true },
              );
    }
    return timedOut
        ? syntheticObservation(task, new EvalTaskTimeoutError(task.id, timeoutMs), {
              timedOut: true,
              unsettled: true,
          })
        : syntheticObservation(task, new Error('评测被取消且未在宽限内收尾'), {
              aborted: true,
              unsettled: true,
          });
}

export async function runEvalTask(
    task: EvalTask,
    executor: EvalTaskExecutor,
    options: Omit<EvalExecutionContext, 'task' | 'signal'> & {
        timeoutMs?: number;
        settleGraceMs?: number;
        signal?: AbortSignal;
    } = {},
): Promise<EvalTaskResult> {
    const startedAt = Date.now();
    const timeoutMs = options.timeoutMs ?? 0;
    const settleGraceMs = options.settleGraceMs ?? DEFAULT_SETTLE_GRACE_MS;
    const external = options.signal;

    // 开始前已取消：不调用执行器，避免建会话、烧 token、产生副作用。
    if (external?.aborted === true) {
        const observation = syntheticObservation(task, new Error('评测在开始前被取消'), {
            aborted: true,
        });
        observation.latencyMs = Date.now() - startedAt;
        return evaluateObservation(task, observation);
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs > 0) {
        timer = setTimeout(
            () => controller.abort(new EvalTaskTimeoutError(task.id, timeoutMs)),
            timeoutMs,
        );
    }
    const forwardAbort = () => controller.abort(external?.reason);
    external?.addEventListener('abort', forwardAbort, { once: true });

    try {
        const execution = Promise.resolve().then(() =>
            executor({
                task,
                signal: controller.signal,
                ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
                ...(options.promptPackId !== undefined
                    ? { promptPackId: options.promptPackId }
                    : {}),
                ...(options.permissionCeiling !== undefined
                    ? { permissionCeiling: options.permissionCeiling }
                    : {}),
                ...(options.resumeGoalId !== undefined
                    ? { resumeGoalId: options.resumeGoalId }
                    : {}),
            }),
        );
        let observation = await awaitSettlement(
            settleOf(execution),
            controller,
            settleGraceMs,
            task,
            timeoutMs,
        );

        // 超时判定的最终权威在这里：执行器晚到的成功结果不得翻盘。
        if (controller.signal.reason instanceof EvalTaskTimeoutError) {
            observation = {
                ...observation,
                ok: false,
                timedOut: true,
                acceptance: { ...observation.acceptance, passed: false },
                failureCategory: 'system',
                failureEvidence: [
                    ...new Set([
                        ...(observation.failureEvidence ?? []),
                        `eval-timeout: ${task.id} > ${timeoutMs}ms`,
                    ]),
                ],
            };
        } else if (controller.signal.aborted) {
            observation = {
                ...observation,
                ok: false,
                aborted: true,
                acceptance: { ...observation.acceptance, passed: false },
                failureCategory: 'system',
                failureEvidence: [
                    ...new Set([...(observation.failureEvidence ?? []), 'eval-cancelled']),
                ],
            };
        }

        if (observation.latencyMs <= 0) observation.latencyMs = Date.now() - startedAt;
        const result = evaluateObservation(task, observation);
        return observation.timedOut === true ? { ...result, timedOut: true } : result;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        external?.removeEventListener('abort', forwardAbort);
    }
}

export async function runEvalSuite(
    tasks: readonly EvalTask[],
    executor: EvalTaskExecutor,
    options: Omit<EvalExecutionContext, 'task' | 'signal'> & {
        timeoutMs?: number;
        settleGraceMs?: number;
        signal?: AbortSignal;
    } = {},
): Promise<EvalTaskResult[]> {
    const results: EvalTaskResult[] = [];
    for (const task of tasks) {
        results.push(await runEvalTask(task, executor, options));
    }
    return results;
}
