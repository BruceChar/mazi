/**
 * 召回 query 场景化：当前问题 + 最近三轮对话，避免“我多大”这类短问句
 * 脱离上下文后无法命中年龄/偏好等长期记忆。
 */
import { describe, expect, it } from 'vitest';
import { memoryQueryText } from '../src/memory/query.js';

describe('memoryQueryText', () => {
    it('无历史时只返回当前问题', () => {
        expect(memoryQueryText('我今年几岁')).toBe('我今年几岁');
        expect(memoryQueryText('我今年几岁', [])).toBe('我今年几岁');
    });

    it('拼最近三轮对话，较早轮次不进入 query', () => {
        const history = [
            { role: 'user' as const, text: '最早的问题' },
            { role: 'assistant' as const, text: '最早的回答' },
            { role: 'user' as const, text: '很早的问题' },
            { role: 'assistant' as const, text: '很早的回答' },
            { role: 'user' as const, text: '上一轮问题' },
            { role: 'assistant' as const, text: '上一轮回答' },
            { role: 'user' as const, text: '再上一轮问题' },
            { role: 'assistant' as const, text: '再上一轮回答' },
        ];
        const query = memoryQueryText('我今年几岁', history);
        expect(query).toContain('我今年几岁');
        expect(query).toContain('上一轮问题');
        expect(query).toContain('再上一轮回答');
        expect(query).not.toContain('最早的问题');
    });

    it('单条过长的历史回答被截断，避免挤占 embedding 输入', () => {
        const query = memoryQueryText('继续', [
            { role: 'assistant', text: '长'.repeat(1000) },
        ]);
        expect(query).toContain('长'.repeat(400));
        expect(query).not.toContain('长'.repeat(401));
    });
});
