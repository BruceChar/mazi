/**
 * memory-panel.ts —— 用户中心记忆面板的纯视图逻辑。
 *
 * 面板只负责「治理视图」：把后端 MemoryItem 归一成 生效 / 待确认 / 归档 三态，
 * 做本地筛选与治理优先排序。不在这里发请求，也不推断后端未返回的事实。
 */

export type MemoryPanelState = 'active' | 'pending' | 'archived';
export type MemoryPanelStateFilter = MemoryPanelState | 'all';

export interface MemoryPanelItem {
    id: string;
    kind: string;
    text: string;
    createdAt?: number | string;
    status?: string;
    version?: number;
    importance?: number;
    tags?: readonly string[];
    projectId?: string;
    userId?: string;
    provenance?: {
        source?: string;
        confidence?: string;
        trustTier?: string;
    };
}

export interface MemoryPanelFilters {
    status?: MemoryPanelStateFilter;
    kind?: string;
    query?: string;
}

export interface MemoryPanelSummary {
    total: number;
    active: number;
    pending: number;
    archived: number;
}

export const MEMORY_PANEL_STATUS_OPTIONS: readonly {
    id: MemoryPanelStateFilter;
    label: string;
}[] = [
    { id: 'active', label: '生效' },
    { id: 'pending', label: '待确认' },
    { id: 'archived', label: '归档' },
    { id: 'all', label: '全部' },
];

const KIND_LABELS: Record<string, string> = {
    preference: '偏好',
    fact: '事实',
    episode: '经历',
    decision: '决策',
    relationship: '关系',
    summary: '摘要',
    behavior: '行为',
    turn: '对话轮次',
    profile: '画像',
    causal: '因果',
};

const STATE_LABELS: Record<MemoryPanelState, string> = {
    active: '生效',
    pending: '待确认',
    archived: '已归档',
};

const STATE_PRIORITY: Record<MemoryPanelState, number> = {
    pending: 0,
    active: 1,
    archived: 2,
};

/** 三态归一：归档优先判定，其次待确认，最后才是生效。 */
export function memoryPanelState(item: MemoryPanelItem): MemoryPanelState {
    if (item.status !== undefined && item.status !== 'active') return 'archived';
    if (item.provenance?.confidence === 'pending_confirmation') return 'pending';
    return 'active';
}

export function memoryPanelStateLabel(item: MemoryPanelItem): string {
    return STATE_LABELS[memoryPanelState(item)];
}

export function summarizeMemoryPanel(items: readonly MemoryPanelItem[]): MemoryPanelSummary {
    const summary: MemoryPanelSummary = { total: 0, active: 0, pending: 0, archived: 0 };
    for (const item of items) {
        summary.total += 1;
        summary[memoryPanelState(item)] += 1;
    }
    return summary;
}

export function filterMemoryPanel(
    items: readonly MemoryPanelItem[],
    filters: MemoryPanelFilters = {},
): readonly MemoryPanelItem[] {
    const status = filters.status ?? 'all';
    const kind = filters.kind?.trim() ?? '';
    const query = filters.query?.trim().toLowerCase() ?? '';
    return items.filter((item) => {
        if (status !== 'all' && memoryPanelState(item) !== status) return false;
        if (kind && item.kind !== kind) return false;
        if (!query) return true;
        return haystackOf(item).includes(query);
    });
}

/** 治理优先：待确认候选置顶，其次生效，归档最后；同状态新记录在前。 */
export function sortMemoryPanel(items: readonly MemoryPanelItem[]): readonly MemoryPanelItem[] {
    return [...items].sort((left, right) => {
        const byState =
            STATE_PRIORITY[memoryPanelState(left)] - STATE_PRIORITY[memoryPanelState(right)];
        if (byState !== 0) return byState;
        const byTime = createdAtOf(right) - createdAtOf(left);
        if (byTime !== 0) return byTime;
        return left.id.localeCompare(right.id);
    });
}

export function memoryKindLabel(kind: string): string {
    return KIND_LABELS[kind] ?? kind;
}

export function memoryConfidenceLabel(item: MemoryPanelItem): string {
    const confidence = item.provenance?.confidence;
    if (!confidence) return '未知';
    if (confidence === 'pending_confirmation') return '待确认';
    if (confidence === 'confirmed') return '已确认';
    return confidence;
}

export function memoryProvenanceLabel(item: MemoryPanelItem): string {
    const provenance = item.provenance;
    if (provenance === undefined) return '-';
    return (
        [provenance.source, memoryConfidenceLabel(item), provenance.trustTier]
            .filter((part) => part !== undefined && part !== '')
            .join(' · ') || '-'
    );
}

export function formatMemoryPanelTime(value: number | string | undefined): string {
    if (value === undefined || value === null || value === '') return '-';
    const time = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(time)) return '-';
    return new Date(time).toLocaleString();
}

function haystackOf(item: MemoryPanelItem): string {
    return [
        item.text,
        item.kind,
        item.projectId,
        item.userId,
        item.provenance?.source,
        item.provenance?.confidence,
        item.provenance?.trustTier,
        ...(item.tags ?? []),
    ]
        .filter((part): part is string => typeof part === 'string')
        .join(' ')
        .toLowerCase();
}

function createdAtOf(item: MemoryPanelItem): number {
    const time = typeof item.createdAt === 'number' ? item.createdAt : Number(item.createdAt);
    return Number.isFinite(time) ? time : 0;
}
