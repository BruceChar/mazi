/**
 * ApprovalBroker —— 人工审批传输（单模式 guard 的 GuardApprovalPort 实现）。
 *
 * 每次需要人审的调用发 `approval.requested` 事件（含摘要与允许作用域），
 * 阻塞等待 API 结算；TTL 到期视为取消（fail-closed）。
 * 这里只做传输，不做任何风险判断。
 */

import type { AuditIdentifiers, guard, HarnessEvent } from '@mazi/core';

import { newHarnessEvent } from '../events/index.js';

export interface PendingApproval {
    invocationId: string;
    tool: string;
    action: guard.GuardAction;
    target: string;
    summary: string;
    /** 允许的作用域；不可逆操作只有 once。 */
    allowedScopes: readonly ('once' | 'session')[];
    identifiers: AuditIdentifiers;
    requestedAt: number;
    /** Event id of approval.requested; settlements cite it through causedBy. */
    requestEventId?: string;
}

/** 结算来源：人工响应 / TTL 超时 / 停机关闭。 */
export type ApprovalSettler = 'user' | 'timeout' | 'shutdown';

export type ApprovalSettlement =
    | { decision: 'granted'; scope: 'once' | 'session' }
    | { decision: 'rejected'; reason?: string }
    | { decision: 'cancelled' };

export interface ApprovalBrokerOptions {
    /** Event sink (the runtime bus) used for approval.requested/granted/cancelled. */
    emit: (event: HarnessEvent) => void;
    /** TTL before an unanswered request is cancelled (fail-closed). */
    timeoutMs?: number;
    now?: () => number;
}

interface Waiter {
    pending: PendingApproval;
    resolve: (decision: guard.GuardApprovalDecision) => void;
    timer: ReturnType<typeof setTimeout>;
}

export const DEFAULT_APPROVAL_TTL_MS = 5 * 60 * 1000;

export class ApprovalBroker implements guard.GuardApprovalPort {
    private readonly waiters = new Map<string, Waiter>();
    private readonly timeoutMs: number;
    private readonly now: () => number;
    private readonly emit: (event: HarnessEvent) => void;

    constructor(opts: ApprovalBrokerOptions) {
        this.emit = opts.emit;
        this.timeoutMs = opts.timeoutMs ?? DEFAULT_APPROVAL_TTL_MS;
        this.now = opts.now ?? (() => Date.now());
    }

    request(input: guard.GuardApprovalRequest): Promise<guard.GuardApprovalDecision> {
        const invocationId = input.invocationId;
        const identifiers: AuditIdentifiers = {
            rootGoalId: input.correlation.rootGoalId,
            goalId: input.correlation.goalId,
            taskId: input.correlation.goalId,
            stepId: input.correlation.stepId,
        };
        return new Promise<guard.GuardApprovalDecision>((resolve) => {
            const pending: PendingApproval = {
                invocationId,
                tool: input.tool,
                action: input.action,
                target: input.target,
                summary: input.summary,
                allowedScopes: input.allowedScopes.filter(
                    (scope): scope is 'once' | 'session' => scope === 'once' || scope === 'session',
                ),
                identifiers,
                requestedAt: this.now(),
            };
            const timer = setTimeout(
                () => this.settle(invocationId, { decision: 'cancelled' }, 'timeout'),
                this.timeoutMs,
            );
            this.waiters.set(invocationId, { pending, resolve, timer });
            const requested = this.emitEvent(
                'approval.requested',
                identifiers,
                input.action,
                pending,
                'harness',
            );
            pending.requestEventId = requested.eventId;
        });
    }

    pending(): PendingApproval[] {
        return [...this.waiters.values()].map((waiter) => waiter.pending);
    }

    /**
     * 结算一条待审：
     * @param by 结算来源——`user` 人工响应；`timeout` TTL 到期；`shutdown` 停机关闭。
     */
    settle(
        invocationId: string,
        settlement: ApprovalSettlement,
        by: ApprovalSettler = 'user',
    ): boolean {
        const waiter = this.waiters.get(invocationId);
        if (!waiter) return false;
        clearTimeout(waiter.timer);
        this.waiters.delete(invocationId);

        const decision: guard.GuardApprovalDecision =
            settlement.decision === 'granted'
                ? { decision: 'granted', scope: settlement.scope }
                : settlement.decision === 'rejected'
                  ? { decision: 'rejected', reason: settlement.reason ?? '审批拒绝' }
                  : { decision: 'cancelled' };
        waiter.resolve(decision);

        const latencyMs = Math.max(0, this.now() - waiter.pending.requestedAt);
        this.emitEvent(
            settlement.decision === 'granted' ? 'approval.granted' : 'approval.cancelled',
            waiter.pending.identifiers,
            waiter.pending.action,
            {
                invocationId,
                ...settlement,
                ...(settlement.decision === 'granted' ? { scope: settlement.scope } : {}),
                by,
                latencyMs,
            },
            by === 'user' ? 'human' : 'system',
            waiter.pending.requestEventId,
        );
        return true;
    }

    cancelAll(): void {
        for (const invocationId of [...this.waiters.keys()]) {
            this.settle(invocationId, { decision: 'cancelled' }, 'shutdown');
        }
    }

    private emitEvent(
        type: HarnessEvent['type'],
        identifiers: AuditIdentifiers,
        capability: string,
        payload: unknown,
        actor: HarnessEvent['actor'],
        causedBy?: string,
    ): HarnessEvent {
        const event = newHarnessEvent({
            type,
            rootGoalId: identifiers.rootGoalId,
            goalId: identifiers.goalId,
            taskId: identifiers.taskId,
            stepId: identifiers.stepId,
            attributes: { 'harness.approval_effect_class': capability },
            payload,
            actor,
            ...(causedBy !== undefined ? { causedBy } : {}),
        });
        this.emit(event);
        return event;
    }
}
