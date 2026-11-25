/**
 * 会话启动画像投影：只从本地已确认的偏好/画像记忆生成稳定块，
 * 不依赖语义召回，也不把普通行为陈述误当画像。
 */
import { describe, expect, it } from 'vitest';
import { projectSessionProfile } from '../src/memory/profile.js';
import type { MemoryItem } from '../src/memory/store.js';

const CONFIRMED = {
    source: 'user_explicit' as const,
    confidence: 'confirmed' as const,
    trustTier: 'T1' as const,
};

function item(patch: Partial<MemoryItem> & Pick<MemoryItem, 'id' | 'text'>): MemoryItem {
    return {
        kind: 'preference',
        status: 'active',
        createdAt: 1,
        provenance: CONFIRMED,
        importance: 0.8,
        ...patch,
    };
}

describe('projectSessionProfile', () => {
    it('按称呼、工具、代码、回答风格排序，只取已确认有效记忆', () => {
        const rows = [
            item({ id: 'style', text: '回答风格：直接、结构化', createdAt: 4 }),
            item({
                id: 'code',
                kind: 'behavior',
                text: '代码风格：简洁优先，必要时注释',
                createdAt: 3,
            }),
            item({ id: 'name', kind: 'fact', text: '称呼：Bruce', createdAt: 1 }),
            item({ id: 'tools', text: '偏好工具：Vue、TypeScript', createdAt: 2 }),
            item({
                id: 'pending',
                text: '称呼：待确认',
                provenance: { ...CONFIRMED, confidence: 'pending_confirmation' },
            }),
            item({ id: 'archived', text: '回答风格：归档', status: 'deprecated' }),
            item({ id: 'habit', kind: 'behavior', text: '排查问题先看端口和进程' }),
            item({ id: 'fact', kind: 'fact', text: 'V2 使用 PGlite' }),
        ];

        const profile = projectSessionProfile(rows);
        expect(profile.ids).toEqual(['name', 'code', 'style', 'tools']);
        expect(profile.fragment).toContain('- 称呼：Bruce');
        expect(profile.fragment?.indexOf('称呼：Bruce')).toBeLessThan(
            profile.fragment?.indexOf('代码风格：简洁优先') ?? 0,
        );
        expect(profile.fragment).not.toContain('待确认');
        expect(profile.fragment).not.toContain('归档');
        expect(profile.fragment).not.toContain('排查问题先看端口');
        expect(profile.fragment).not.toContain('PGlite');
    });

    it('未带标签的偏好与画像也纳入，但去重、限 8 条并截断长文本', () => {
        const rows = [
            item({ id: 'p1', text: '不要用 emoji' }),
            item({ id: 'p2', text: '不要用 emoji', importance: 0.5 }),
            item({ id: 'profile', kind: 'profile', text: '长期偏好中文沟通' }),
            ...Array.from({ length: 5 }, (_, index) =>
                item({ id: `extra-${index}`, text: `偏好 ${index}` }),
            ),
            item({ id: 'long', text: `回答风格：${'长'.repeat(300)}` }),
        ];

        const profile = projectSessionProfile(rows);
        expect(profile.ids.length).toBe(8);
        expect(profile.fragment?.match(/不要用 emoji/g)?.length).toBe(1);
        expect(profile.fragment).toContain('长期偏好中文沟通');
        expect(profile.fragment).not.toContain('长'.repeat(241));
    });

    it('没有可用画像时返回空投影', () => {
        expect(projectSessionProfile([])).toEqual({ ids: [] });
        expect(
            projectSessionProfile([
                item({ id: 'habit', kind: 'behavior', text: '排查先看日志' }),
            ]),
        ).toEqual({ ids: [] });
    });
});
