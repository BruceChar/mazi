/**
 * 兼容桥：把旧的 `authz.ApprovalSeam` 适配成 `guard.GuardApprovalPort`。
 * 仅用于迁移期；旧审批层删除后本文件一并删除。
 */

import type { authz, guard } from '@mazi/core';

export function fromAuthzApproval(seam: authz.ApprovalSeam): guard.GuardApprovalPort {
    return {
        request: async (input) => {
            const decision = await seam.decide({
                invocationId: input.invocationId,
                tool: input.tool,
                capability: input.action,
                echo: {
                    invocationId: input.invocationId,
                    tool: input.tool,
                    effectClass: input.action,
                    ...(input.target.length > 0 ? { targetAsset: input.target } : {}),
                    command: input.summary,
                },
                allowedScopes: input.allowedScopes,
                identifiers: {
                    rootGoalId: input.correlation.rootGoalId,
                    goalId: input.correlation.goalId,
                    taskId: input.correlation.stepId,
                    stepId: input.correlation.stepId,
                },
            });
            if (decision.decision === 'granted') {
                return {
                    decision: 'granted',
                    scope: decision.scope === 'session' ? 'session' : 'once',
                };
            }
            if (decision.decision === 'rejected') {
                return {
                    decision: 'rejected',
                    ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
                };
            }
            return { decision: 'cancelled' };
        },
    };
}
