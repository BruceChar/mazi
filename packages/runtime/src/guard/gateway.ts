/**
 * 单模式执行网关：意图记录 → 配置边界 → 判定器 → 人工 → 执行 → 结果记录。
 *
 * 这里没有任何风险推断：边界由配置给出，灰区由判定器回答，拿不准交人工。
 * 唯一不可放宽的是 fail-closed：没有审批 seam、判定失败、超时，一律不放行。
 */

import type { AuditIdentifiers, HarnessEvent } from '@mazi/core';
import { guard, ulid } from '@mazi/core';

import type { ToolCallResult, ToolConfig } from '../config.js';
import type { ToolGatewayPort } from '../harness/tool-invoker.js';

import { GuardApprovalMemory } from './approval-memory.js';
import { buildGuardRecordEvent, digestOfContent } from './record.js';
import { classifyOperation, decideByConfig, type GuardOp, type RuleDecision } from './rules.js';

export interface GuardGatewayOptions {
    config: guard.GuardConfig;
    configDigest: string;
    tools: readonly ToolConfig[];
    workspaceRoot?: string;
    identifiers: { rootGoalId: string; goalId: string; taskId: string };
    sessionId?: string;
    judge?: guard.GuardJudge;
    approval?: guard.GuardApprovalPort;
    approvalMemory?: GuardApprovalMemory;
    emit: (event: HarnessEvent) => void;
    execute: (
        tool: ToolConfig,
        args: Record<string, unknown>,
        ctx?: { identifiers?: AuditIdentifiers },
    ) => Promise<ToolCallResult>;
    now?: () => number;
}

interface DecisionOutcome {
    verdict: guard.GuardVerdict;
    basis: guard.GuardBasis[];
    matched: string[];
    reason: string;
    judge?: guard.GuardRecord['judge'];
    human?: guard.GuardRecord['human'];
}

export class GuardGateway implements ToolGatewayPort {
    private readonly tools = new Map<string, ToolConfig>();
    private readonly memory: GuardApprovalMemory;
    private readonly now: () => number;

    constructor(private readonly options: GuardGatewayOptions) {
        for (const tool of options.tools) this.tools.set(tool.name, tool);
        this.memory = options.approvalMemory ?? new GuardApprovalMemory();
        this.now = options.now ?? Date.now;
    }

    visibleToolNames(): string[] {
        return [...this.tools.keys()];
    }

    async invoke(
        toolName: string,
        args: Record<string, unknown>,
        ctx: { stepId?: string; signal?: AbortSignal } = {},
    ): Promise<ToolCallResult> {
        const tool = this.tools.get(toolName);
        if (tool === undefined) return { ok: false, error: `工具未注册：${toolName}` };

        const startedAt = this.now();
        const stepId = ctx.stepId ?? ulid();
        const recordId = ulid();
        const identifiers: AuditIdentifiers = {
            rootGoalId: this.options.identifiers.rootGoalId,
            goalId: this.options.identifiers.goalId,
            taskId: this.options.identifiers.taskId,
            stepId,
        };
        const correlation: guard.GuardCorrelation = {
            ...this.options.identifiers,
            stepId,
            ...(this.options.sessionId !== undefined ? { sessionId: this.options.sessionId } : {}),
        };
        const op = classifyOperation({
            tool,
            args,
            ...(this.options.workspaceRoot !== undefined
                ? { workspaceRoot: this.options.workspaceRoot }
                : {}),
            maxPreviewChars: this.options.config.limits.maxPreviewChars,
        });

        this.emit({
            id: recordId,
            at: this.now(),
            stage: 'intent',
            correlation,
            op,
            config: { digest: this.options.configDigest, matched: [] },
        });

        const rule = decideByConfig(op, this.options.config);
        let outcome: DecisionOutcome;
        if (rule.mode === 'allow') {
            outcome = {
                verdict: 'allow',
                basis: ['config-allow'],
                matched: rule.matched,
                reason: rule.reason,
            };
        } else if (rule.mode === 'deny') {
            outcome = {
                verdict: 'deny',
                basis: ['config-deny'],
                matched: rule.matched,
                reason: rule.reason,
            };
        } else if (rule.mode === 'ask') {
            outcome = await this.askHuman(op, recordId, identifiers, rule, undefined, [
                'config-ask',
            ]);
        } else {
            outcome = await this.judgeOrAsk(op, recordId, identifiers, rule, ctx.signal);
        }

        if (outcome.verdict !== 'allow') {
            this.emit({
                id: recordId,
                at: this.now(),
                stage: 'settled',
                correlation,
                op,
                config: { digest: this.options.configDigest, matched: outcome.matched },
                verdict: outcome.verdict,
                basis: outcome.basis,
                ...(outcome.judge !== undefined ? { judge: outcome.judge } : {}),
                ...(outcome.human !== undefined ? { human: outcome.human } : {}),
                outcome: { status: 'rejected', durationMs: this.now() - startedAt },
                detail: outcome.reason,
            });
            return { ok: false, error: `已拒绝：${outcome.reason}` };
        }

        const execStarted = this.now();
        let result: ToolCallResult;
        try {
            result = await this.options.execute(tool, args, { identifiers });
        } catch (error) {
            result = { ok: false, error: (error as Error).message };
        }
        this.emit({
            id: recordId,
            at: this.now(),
            stage: 'settled',
            correlation,
            op,
            config: { digest: this.options.configDigest, matched: outcome.matched },
            verdict: 'allow',
            basis: outcome.basis,
            ...(outcome.judge !== undefined ? { judge: outcome.judge } : {}),
            ...(outcome.human !== undefined ? { human: outcome.human } : {}),
            outcome: {
                status: result.ok ? 'ok' : 'failed',
                durationMs: this.now() - execStarted,
                ...(result.ok && result.content !== undefined
                    ? { outputDigest: digestOfContent(result.content) }
                    : {}),
            },
            ...(outcome.reason.length > 0 ? { detail: outcome.reason } : {}),
        });
        return result;
    }

    private async judgeOrAsk(
        op: GuardOp,
        recordId: string,
        identifiers: AuditIdentifiers,
        rule: RuleDecision,
        signal?: AbortSignal,
    ): Promise<DecisionOutcome> {
        const judge = this.options.judge;
        if (judge === undefined) {
            return this.askHuman(
                op,
                recordId,
                identifiers,
                { ...rule, reason: '未装配判定器（fail-closed）' },
                undefined,
                ['no-judge'],
            );
        }
        const judgeStarted = this.now();
        const raw = await judge.assess(
            {
                tool: op.tool,
                action: op.action,
                targetKind: op.targetKind,
                target: op.target,
                preview: op.preview,
                argsDigest: op.argsDigest,
                ...(this.options.workspaceRoot !== undefined
                    ? { workspaceRoot: this.options.workspaceRoot }
                    : {}),
                configDigest: this.options.configDigest,
            },
            signal,
        );
        const judged = guard.clampJudgeVerdict(raw, {
            allowIsSafe: rule.allowIsSafe,
            minConfidence: this.options.config.judge.minConfidence,
        });
        const judgeRecord: NonNullable<guard.GuardRecord['judge']> = {
            model: judge.id,
            verdict: judged.verdict,
            reason: judged.reason,
            confidence: judged.confidence,
            risk: judged.risk,
            latencyMs: this.now() - judgeStarted,
            cached: false,
        };

        if (judged.verdict === 'deny') {
            return {
                verdict: 'deny',
                basis: ['judge'],
                matched: judged.evidence,
                reason: judged.reason,
                judge: judgeRecord,
            };
        }
        if (judged.verdict === 'allow') {
            return {
                verdict: 'allow',
                basis: ['judge'],
                matched: judged.evidence,
                reason: judged.reason,
                judge: judgeRecord,
            };
        }
        return this.askHuman(
            op,
            recordId,
            identifiers,
            { ...rule, reason: judged.reason },
            judgeRecord,
            ['judge'],
        );
    }

    private async askHuman(
        op: GuardOp,
        recordId: string,
        identifiers: AuditIdentifiers,
        rule: RuleDecision,
        judge: guard.GuardRecord['judge'] | undefined,
        extraBasis: guard.GuardBasis[],
    ): Promise<DecisionOutcome> {
        const key = GuardApprovalMemory.keyOf({
            ...(this.options.sessionId !== undefined ? { sessionId: this.options.sessionId } : {}),
            tool: op.tool,
            target: op.target,
            argsDigest: op.argsDigest,
        });
        if (this.memory.has(key)) {
            return {
                verdict: 'allow',
                basis: ['human'],
                matched: [...extraBasis, 'approval-memory'],
                reason: '会话内同一操作已批准',
                ...(judge !== undefined ? { judge } : {}),
            };
        }
        if (this.options.approval === undefined) {
            return {
                verdict: 'deny',
                basis: ['fail-closed'],
                matched: rule.matched,
                reason: `未装配人工审批（fail-closed）：${rule.reason}`,
                ...(judge !== undefined ? { judge } : {}),
            };
        }
        const decision = await this.options.approval.request({
            invocationId: recordId,
            tool: op.tool,
            action: op.action,
            target: op.target,
            summary: [op.tool, op.action, op.target.length > 0 ? op.target : op.preview]
                .filter((part) => part.length > 0)
                .join(' · '),
            allowedScopes: op.irreversible ? ['once'] : ['once', 'session'],
            correlation: {
                rootGoalId: identifiers.rootGoalId,
                goalId: identifiers.goalId,
                stepId: identifiers.stepId,
            },
        });

        if (decision.decision === 'granted') {
            if (decision.scope === 'session') this.memory.grant(key);
            return {
                verdict: 'allow',
                basis: [...extraBasis, 'human'],
                matched: rule.matched,
                reason: judge?.reason ?? rule.reason,
                ...(judge !== undefined ? { judge } : {}),
                human: {
                    actor: 'human',
                    decision: 'granted',
                    scope: decision.scope,
                    at: this.now(),
                },
            };
        }
        return {
            verdict: 'deny',
            basis: [...extraBasis, 'human'],
            matched: rule.matched,
            reason: decision.decision === 'rejected' ? (decision.reason ?? '人工拒绝') : '人工取消',
            ...(judge !== undefined ? { judge } : {}),
            human: {
                actor: 'human',
                decision: 'rejected',
                at: this.now(),
            },
        };
    }

    private emit(record: guard.GuardRecord): void {
        this.options.emit(buildGuardRecordEvent(record));
    }
}
