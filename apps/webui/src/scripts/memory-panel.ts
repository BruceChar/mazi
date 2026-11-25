/**
 * memory-panel.ts —— 用户中心记忆面板的纯视图逻辑。
 *
 * 面板只负责「治理视图」：把后端 MemoryItem 归一成 生效 / 待确认 / 归档 三态，
 * 做本地筛选与治理优先排序。不在这里发请求，也不推断后端未返回的事实。
 */

export type MemoryPanelState = 'active' | 'pending' | 'archived';
export type MemoryPanelStateFilter = MemoryPanelState | 'all';
export type MemoryCategoryId = 'episode' | 'behavior' | 'fact' | 'profile' | 'causal' | 'other';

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
    category?: MemoryCategoryId | 'all';
    query?: string;
    /** 后端已按语义召回执行 query；前端只做治理维度过滤，不再按字面二次筛。 */
    queryAppliedByServer?: boolean;
}

export interface MemoryPanelSummary {
    total: number;
    active: number;
    pending: number;
    archived: number;
}

export interface MemoryIdentityOption {
    id: string;
    label: string;
}

export const DEFAULT_MEMORY_IDENTITY = 'local';

export function memoryIdentityLabel(identity: string): string {
    if (identity === 'local') return '本机用户';
    if (identity === 'all') return '全部身份';
    return identity;
}

/**
 * 身份选项：优先使用本地记忆里真实出现过的 userId，并保留当前选中值。
 * V2 是单用户库，通常只会有 local；V1 或多用户数据存在时会自动多出选项。
 */
export function memoryIdentityOptions(
    items: readonly MemoryPanelItem[],
    selected: string = DEFAULT_MEMORY_IDENTITY,
): readonly MemoryIdentityOption[] {
    const ids = new Set<string>([DEFAULT_MEMORY_IDENTITY]);
    const current = selected.trim();
    if (current.length > 0) ids.add(current);
    for (const item of items) {
        const itemUserId = item.userId?.trim();
        if (itemUserId !== undefined && itemUserId.length > 0) ids.add(itemUserId);
    }
    return [...ids]
        .sort((left, right) => {
            if (left === DEFAULT_MEMORY_IDENTITY) return -1;
            if (right === DEFAULT_MEMORY_IDENTITY) return 1;
            return left.localeCompare(right, 'zh-CN');
        })
        .map((id) => ({ id, label: memoryIdentityLabel(id) }));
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

export interface MemoryCategoryDefinition {
    id: MemoryCategoryId;
    label: string;
    description: string;
}

/** 记忆分类视图：面向用户解释“这条记忆在回答什么问题”，不替代 kind 明细。 */
export const MEMORY_PANEL_CATEGORIES: readonly MemoryCategoryDefinition[] = [
    {
        id: 'episode',
        label: '情境记忆',
        description: '对话与事件经过、会话摘要，回答“之前发生过什么”。',
    },
    {
        id: 'behavior',
        label: '行为记忆',
        description: '稳定偏好、习惯与反馈，回答“应该怎么配合你”。',
    },
    {
        id: 'fact',
        label: '事实记忆',
        description: '稳定事实、决策与关系，回答“什么是确定的”。',
    },
    {
        id: 'profile',
        label: '画像记忆',
        description: '长期特征与画像，回答“你通常是怎样的”。',
    },
    {
        id: 'causal',
        label: '因果记忆',
        description: '原因与结果、经验规律，回答“为什么会这样”。',
    },
    {
        id: 'other',
        label: '其他记忆',
        description: '尚未归入以上分类的记忆。',
    },
];

const KIND_LABELS: Record<string, string> = {
    preference: '偏好',
    fact: '事实',
    episode: '情境',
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

export function memoryCategoryOf(item: MemoryPanelItem): MemoryCategoryId {
    const kind = item.kind.trim().toLowerCase();
    if (kind === 'episode' || kind === 'episodic' || kind === 'summary' || kind === 'turn') {
        return 'episode';
    }
    if (kind === 'behavior' || kind === 'preference') return 'behavior';
    if (
        kind === 'fact' ||
        kind === 'decision' ||
        kind === 'relationship' ||
        kind.startsWith('fact_')
    ) {
        return 'fact';
    }
    if (kind === 'profile' || kind === 'trait') return 'profile';
    if (kind === 'causal') return 'causal';
    return 'other';
}

export function memoryCategoryDefinition(id: MemoryCategoryId): MemoryCategoryDefinition {
    const category = MEMORY_PANEL_CATEGORIES.find((entry) => entry.id === id);
    if (category === undefined) throw new Error(`未知记忆分类: ${id}`);
    return category;
}

export function memoryCategoryLabel(item: MemoryPanelItem): string {
    return memoryCategoryDefinition(memoryCategoryOf(item)).label;
}

export function countMemoryCategories(
    items: readonly MemoryPanelItem[],
): Record<MemoryCategoryId, number> {
    const counts: Record<MemoryCategoryId, number> = {
        episode: 0,
        behavior: 0,
        fact: 0,
        profile: 0,
        causal: 0,
        other: 0,
    };
    for (const item of items) counts[memoryCategoryOf(item)] += 1;
    return counts;
}

export interface MemoryPanelGroup extends MemoryCategoryDefinition {
    items: readonly MemoryPanelItem[];
    count: number;
}

/**
 * 分类分组：先应用状态/细分类型/关键词，再按分类归组。
 * category='all' 默认只返回非空分组；显式选中某分类时返回该分组（可为空，用于展示空态）。
 */
export function groupMemoryPanel(
    items: readonly MemoryPanelItem[],
    filters: MemoryPanelFilters = {},
    options: { includeEmpty?: boolean } = {},
): readonly MemoryPanelGroup[] {
    const category = filters.category ?? 'all';
    const filtered = filterMemoryPanel(items, { ...filters, category: 'all' });
    const groups = MEMORY_PANEL_CATEGORIES.map((definition) => {
        const groupItems = filtered.filter((item) => memoryCategoryOf(item) === definition.id);
        return { ...definition, items: groupItems, count: groupItems.length };
    });
    if (category !== 'all') return groups.filter((group) => group.id === category);
    return options.includeEmpty === true ? groups : groups.filter((group) => group.count > 0);
}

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
    const category = filters.category ?? 'all';
    const query = filters.query?.trim().toLowerCase() ?? '';
    return items.filter((item) => {
        if (status !== 'all' && memoryPanelState(item) !== status) return false;
        if (kind && item.kind !== kind) return false;
        if (category !== 'all' && memoryCategoryOf(item) !== category) return false;
        if (!query || filters.queryAppliedByServer === true) return true;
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
        memoryCategoryLabel(item),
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
