/** GoalContract defaults shared by the composer and the NewSessionModal. */

export const LOOP_MODES = [
    { value: 'default', label: 'Default · 串行计划执行' },
    { value: 'dynamic', label: 'Dynamic · 节点驱动' },
] as const;

export type LoopMode = (typeof LOOP_MODES)[number]['value'];

/** 旧设置值归一：历史 UI 的三档并非真实执行 loop，只保留两种后端语义。 */
export function normalizeLoopMode(value: unknown): LoopMode {
    if (value === 'dynamic' || value === 'react-only') return 'dynamic';
    return 'default';
}

export interface GoalContractDraft {
    statement: string;
    /** Maps to `maxCostUsd` on the wire. */
    budgetUsd: number;
    maxSteps: number;
    userId: string;
    loopMode: string;
}

/** Build a fresh draft with the product defaults. */
export function createGoalContractDraft(): GoalContractDraft {
    return {
        statement: '',
        budgetUsd: 0.5,
        maxSteps: 8,
        userId: '',
        loopMode: 'default',
    };
}

/** Map a draft onto the GoalContract payload accepted by POST /api/sessions. */
export function toGoalContractPayload(draft: GoalContractDraft): Record<string, unknown> {
    return {
        maxCostUsd: draft.budgetUsd,
        maxSteps: draft.maxSteps,
        userId: draft.userId || undefined,
        loopMode: draft.loopMode,
    };
}
