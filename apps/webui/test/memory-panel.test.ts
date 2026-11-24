import { describe, expect, it } from 'vitest';
import {
    filterMemoryPanel,
    formatMemoryPanelTime,
    memoryConfidenceLabel,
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

    it('展示文案：类型 / 置信度 / 来源 / 时间有稳定兜底', () => {
        expect(memoryKindLabel('preference')).toBe('偏好');
        expect(memoryKindLabel('episode')).toBe('经历');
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
