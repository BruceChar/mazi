import { describe, expect, it } from 'vitest';
import {
    MEMORY_PANEL_CATEGORIES,
    countMemoryCategories,
    filterMemoryPanel,
    formatMemoryPanelTime,
    groupMemoryPanel,
    memoryCategoryOf,
    memoryConfidenceLabel,
    memoryIdentityLabel,
    memoryIdentityOptions,
    memoryKindLabel,
    memoryPanelState,
    memoryPanelStateLabel,
    memoryProvenanceLabel,
    sortMemoryPanel,
    summarizeMemoryPanel,
} from '../src/scripts/memory-panel.ts';

function item(overrides = {}) {
    return {
        id: 'm1',
        kind: 'preference',
        text: '回答先给结论',
        createdAt: 1_700_000_000_000,
        status: 'active',
        provenance: { source: 'user_explicit', confidence: 'confirmed' },
        version: 1,
        importance: 0.9,
        tags: ['style'],
        ...overrides,
    };
}

describe('memory-panel（用户中心记忆面板纯函数）', () => {
    it('状态归一化：待确认优先于 active，非 active 一律归档', () => {
        expect(memoryPanelState(item())).toBe('active');
        expect(
            memoryPanelState(
                item({ provenance: { source: 'model_inferred', confidence: 'pending_confirmation' } }),
            ),
        ).toBe('pending');
        expect(memoryPanelState(item({ status: 'deprecated' }))).toBe('archived');
        expect(memoryPanelState(item({ status: 'tombstoned' }))).toBe('archived');
        expect(memoryPanelStateLabel(item({ status: 'tombstoned' }))).toBe('已归档');
        expect(memoryPanelStateLabel(item())).toBe('生效');
        expect(memoryPanelStateLabel(
            item({ provenance: { source: 'model_inferred', confidence: 'pending_confirmation' } }),
        )).toBe('待确认');
    });

    it('摘要分别统计生效 / 待确认 / 归档，互不重叠', () => {
        const summary = summarizeMemoryPanel([
            item({ id: 'active' }),
            item({
                id: 'pending',
                provenance: { source: 'model_inferred', confidence: 'pending_confirmation' },
            }),
            item({ id: 'deprecated', status: 'deprecated' }),
            item({ id: 'tombstoned', status: 'tombstoned' }),
        ]);
        expect(summary).toEqual({ total: 4, active: 1, pending: 1, archived: 2 });
        expect(summarizeMemoryPanel([])).toEqual({
            total: 0,
            active: 0,
            pending: 0,
            archived: 0,
        });
    });

    it('筛选：状态、类型与关键词可组合，关键词覆盖正文/标签/来源', () => {
        const rows = [
            item({ id: 'a', kind: 'preference', text: '回答先给结论', tags: ['style'] }),
            item({
                id: 'b',
                kind: 'fact',
                text: '使用 MySQL',
                tags: ['db'],
                provenance: { source: 'model_inferred', confidence: 'pending_confirmation' },
            }),
            item({ id: 'c', kind: 'fact', text: '项目在杭州', status: 'deprecated' }),
        ];

        expect(filterMemoryPanel(rows, { status: 'pending' }).map((row) => row.id)).toEqual(['b']);
        expect(filterMemoryPanel(rows, { status: 'archived' }).map((row) => row.id)).toEqual(['c']);
        expect(filterMemoryPanel(rows, { status: 'active' }).map((row) => row.id)).toEqual(['a']);
        expect(filterMemoryPanel(rows, { kind: 'fact' }).map((row) => row.id)).toEqual(['b', 'c']);
        expect(filterMemoryPanel(rows, { query: 'mysql' }).map((row) => row.id)).toEqual(['b']);
        expect(filterMemoryPanel(rows, { query: 'db' }).map((row) => row.id)).toEqual(['b']);
        expect(filterMemoryPanel(rows, { query: 'model_inferred' }).map((row) => row.id)).toEqual([
            'b',
        ]);
        expect(filterMemoryPanel(rows, { status: 'all', kind: '', query: '   ' })).toHaveLength(3);
    });

    it('排序：待确认置顶，同状态按创建时间倒序，id 兜底', () => {
        const rows = [
            item({ id: 'old', createdAt: 100 }),
            item({
                id: 'candidate',
                createdAt: 300,
                provenance: { source: 'model_inferred', confidence: 'pending_confirmation' },
            }),
            item({ id: 'new', createdAt: 500 }),
            item({ id: 'archived', createdAt: 900, status: 'tombstoned' }),
        ];
        expect(sortMemoryPanel(rows).map((row) => row.id)).toEqual([
            'candidate',
            'new',
            'old',
            'archived',
        ]);
        expect(
            sortMemoryPanel([
                item({ id: 'b', createdAt: 100 }),
                item({ id: 'a', createdAt: 100 }),
            ]).map((row) => row.id),
        ).toEqual(['a', 'b']);
    });

    it('分类：情境 / 行为 / 事实 / 画像 / 因果按 kind 归类，V2 fact_ 子类型仍归事实', () => {
        expect(memoryCategoryOf(item({ kind: 'episode' }))).toBe('episode');
        expect(memoryCategoryOf(item({ kind: 'episodic' }))).toBe('episode');
        expect(memoryCategoryOf(item({ kind: 'summary' }))).toBe('episode');
        expect(memoryCategoryOf(item({ kind: 'preference' }))).toBe('behavior');
        expect(memoryCategoryOf(item({ kind: 'behavior' }))).toBe('behavior');
        expect(memoryCategoryOf(item({ kind: 'fact' }))).toBe('fact');
        expect(memoryCategoryOf(item({ kind: 'fact_durable' }))).toBe('fact');
        expect(memoryCategoryOf(item({ kind: 'fact_state' }))).toBe('fact');
        expect(memoryCategoryOf(item({ kind: 'decision' }))).toBe('fact');
        expect(memoryCategoryOf(item({ kind: 'profile' }))).toBe('profile');
        expect(memoryCategoryOf(item({ kind: 'causal' }))).toBe('causal');
        expect(memoryCategoryOf(item({ kind: 'custom' }))).toBe('other');
        expect(MEMORY_PANEL_CATEGORIES.map((category) => category.label)).toContain('情境记忆');
        expect(MEMORY_PANEL_CATEGORIES.map((category) => category.label)).toContain('行为记忆');
    });

    it('分类筛选与分组：计数含空分类，全部只展示非空分组，选中空分类保留空态', () => {
        const rows = [
            item({ id: 'fact', kind: 'fact', tags: ['fact_durable'] }),
            item({ id: 'behavior', kind: 'preference' }),
            item({ id: 'episode', kind: 'episode' }),
        ];
        expect(filterMemoryPanel(rows, { category: 'behavior' }).map((row) => row.id)).toEqual([
            'behavior',
        ]);
        expect(countMemoryCategories(rows)).toEqual({
            episode: 1,
            behavior: 1,
            fact: 1,
            profile: 0,
            causal: 0,
            other: 0,
        });
        const groups = groupMemoryPanel(rows);
        expect(groups.map((group) => group.id)).toEqual(['episode', 'behavior', 'fact']);
        expect(groups.every((group) => group.count > 0)).toBe(true);
        const allGroups = groupMemoryPanel(rows, {}, { includeEmpty: true });
        expect(allGroups).toHaveLength(MEMORY_PANEL_CATEGORIES.length);
        const emptyProfile = groupMemoryPanel(rows, { category: 'profile' });
        expect(emptyProfile).toHaveLength(1);
        expect(emptyProfile[0]?.label).toBe('画像记忆');
        expect(emptyProfile[0]?.count).toBe(0);
    });

    it('后端语义召回结果不再按字面 query 二次过滤', () => {
        const rows = [item({ id: 'age', kind: 'fact', text: '我今年34' })];
        expect(
            filterMemoryPanel(rows, { query: '年龄', queryAppliedByServer: true }).map(
                (row) => row.id,
            ),
        ).toEqual(['age']);
        expect(
            filterMemoryPanel(rows, { query: '年龄', queryAppliedByServer: false }),
        ).toHaveLength(0);
    });

    it('关键词匹配覆盖分类名，输入情境 / 行为可以直接召回整类明细', () => {
        const rows = [
            item({ id: 'episode', kind: 'episode', text: '排查一次建库失败' }),
            item({ id: 'behavior', kind: 'behavior', text: '先给结论再补证据' }),
            item({ id: 'fact', kind: 'fact', text: 'API 监听 6294' }),
        ];
        expect(filterMemoryPanel(rows, { query: '情境' }).map((row) => row.id)).toEqual([
            'episode',
        ]);
        expect(filterMemoryPanel(rows, { query: '行为' }).map((row) => row.id)).toEqual([
            'behavior',
        ]);
        expect(filterMemoryPanel(rows, { query: '事实' }).map((row) => row.id)).toEqual(['fact']);
    });

    it('身份选项：从本地记忆的真实 userId 汇总，保留当前值并优先列本机', () => {
        const rows = [
            item({ id: 'a', userId: 'Bruce' }),
            item({ id: 'b', userId: 'local' }),
            item({ id: 'c', userId: 'Alice' }),
            item({ id: 'd', userId: 'Bruce' }),
            item({ id: 'e', userId: '   ' }),
        ];
        const options = memoryIdentityOptions(rows, 'Bruce');
        expect(options.map((option) => option.id)).toEqual(['local', 'Alice', 'Bruce']);
        expect(options.map((option) => option.label)).toEqual(['本机用户', 'Alice', 'Bruce']);
        expect(memoryIdentityOptions(rows, 'Zoe').map((option) => option.id)).toEqual([
            'local',
            'Alice',
            'Bruce',
            'Zoe',
        ]);
        expect(memoryIdentityOptions([], '').map((option) => option.id)).toEqual(['local']);
        expect(memoryIdentityLabel('local')).toBe('本机用户');
        expect(memoryIdentityLabel('all')).toBe('全部身份');
        expect(memoryIdentityLabel('Bruce')).toBe('Bruce');
    });

    it('展示文案：类型 / 置信度 / 来源 / 时间有稳定兜底', () => {
        expect(memoryKindLabel('preference')).toBe('偏好');
        expect(memoryKindLabel('episode')).toBe('情境');
        expect(memoryKindLabel('summary')).toBe('摘要');
        expect(memoryKindLabel('turn')).toBe('对话轮次');
        expect(memoryKindLabel('custom')).toBe('custom');
        expect(memoryConfidenceLabel(item())).toBe('已确认');
        expect(
            memoryConfidenceLabel(
                item({ provenance: { source: 'model_inferred', confidence: 'pending_confirmation' } }),
            ),
        ).toBe('待确认');
        expect(memoryConfidenceLabel(item({ provenance: undefined }))).toBe('未知');
        expect(memoryProvenanceLabel(item())).toBe('user_explicit · 已确认');
        expect(memoryProvenanceLabel(item({ provenance: undefined }))).toBe('-');
        expect(formatMemoryPanelTime(1_700_000_000_000)).not.toBe('-');
        expect(formatMemoryPanelTime(undefined)).toBe('-');
        expect(formatMemoryPanelTime('bad')).toBe('-');
    });
});
