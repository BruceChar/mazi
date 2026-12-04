/**
 * 权限页签的作用域：跟随选中 Step/Task 所属 run，无选中回退当前打开的 run。
 * 与决策面板的数据源解耦，只做 rootGoalId 解析。
 */

export interface AuditRunScope {
    rootGoalId?: string;
    kind?: string;
    rows?: Array<{ rootGoalId?: string }>;
}

export function scopeRootGoalId(
    view: AuditRunScope | null | undefined,
    current: string | null | undefined,
): string {
    const viewRootGoalId =
        (typeof view?.rootGoalId === 'string' ? view.rootGoalId : '') ||
        (view?.kind === 'task' && typeof view.rows?.[0]?.rootGoalId === 'string'
            ? view.rows[0].rootGoalId
            : '');
    return viewRootGoalId || (current ?? '');
}
