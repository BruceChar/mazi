import { describe, expect, it } from 'vitest';
import type { RetrievalCandidate } from '../src/memory/v2/contract.js';
import {
    conditionsMatch,
    eligible,
    halfLifeDays,
    matchesEntity,
    matchesEntityOrTopic,
    recency,
    scoreCandidate,
} from '../src/memory/v2/scoring.js';

const NOW = new Date('2026-11-25T04:00:00.000Z');

function candidate(over: Partial<RetrievalCandidate> = {}): RetrievalCandidate {
    return {
        id: 'm1',
        content: '用户为后端工程师',
        type: 'fact_durable',
        status: 'active',
        confidence: 0.9,
        importance: 0.5,
        observedAt: NOW,
        ttlHint: 'durable',
        privacyClass: 'standard',
        injectionBlocked: false,
        cosine: 1,
        match: 1,
        ...over,
    };
}

describe('半衰期与重排（V2 §7.1）', () => {
    it('half_life 按 ttl_hint 映射，NULL 兜底 30 天', () => {
        expect(halfLifeDays('days')).toBe(2);
        expect(halfLifeDays('weeks')).toBe(14);
        expect(halfLifeDays('months')).toBe(60);
        expect(halfLifeDays('until_event')).toBe(30);
        expect(halfLifeDays('durable')).toBe(365);
        expect(halfLifeDays(null)).toBe(30);
        expect(halfLifeDays(undefined)).toBe(30);
    });

    it('recency = exp(-age/half_life)，基准是 observed_at', () => {
        const twoDaysAgo = new Date(NOW.getTime() - 2 * 86_400_000);
        expect(recency(twoDaysAgo, NOW, 'days')).toBeCloseTo(Math.exp(-1), 6);
        expect(recency(NOW, NOW, 'days')).toBe(1);
        // 未来时间（observed_at 晚于 now）按 0 天处理，不产生 >1 的新近度
        expect(recency(new Date(NOW.getTime() + 86_400_000), NOW, 'days')).toBe(1);
    });

    it('五项权重和恰好为 1：全满值得 1.0', () => {
        const score = scoreCandidate(
            candidate({ cosine: 1, confidence: 1, importance: 1, observedAt: NOW }),
            NOW,
        );
        expect(score.total).toBeCloseTo(1, 10);
        expect(score.simN).toBeCloseTo(1, 10);
        expect(score.match).toBe(1);
    });

    it('cos=-1/低置信/无命中/陈旧 → 只剩 confidence 与 importance 的分量', () => {
        const score = scoreCandidate(
            candidate({
                cosine: -1,
                confidence: 0.5,
                importance: 0.5,
                observedAt: new Date(NOW.getTime() - 3650 * 86_400_000),
                ttlHint: 'days',
                entity: undefined,
                topic: undefined,
                match: 0,
            }),
            NOW,
        );
        expect(score.total).toBeCloseTo(0.075 + 0.075, 6);
    });

    it('排序稳定：分数相同按 observed_at 降序、id 升序（由调用方排序时使用）', () => {
        const a = scoreCandidate(candidate({ id: 'a', cosine: 0.8 }), NOW);
        const b = scoreCandidate(candidate({ id: 'b', cosine: 0.8 }), NOW);
        expect(a.total).toBe(b.total);
        expect(a.id).toBe('a');
    });
});

describe('match 判定（唯一实现，重排与隐私共用）', () => {
    it('entity 全串命中；单字实体不算，避免“李”命中所有 query', () => {
        expect(matchesEntity('我想找后端工程师的岗位', '后端工程师')).toBe(true);
        expect(matchesEntity('李四最近在评职称', '李')).toBe(false);
    });

    it('拉丁实体按词边界，大小写与多余空白归一', () => {
        expect(matchesEntity('用  Li  的账号登录', 'li')).toBe(true);
        expect(matchesEntity('我是 li si 的同事', 'Li Si')).toBe(true);
        expect(matchesEntity('lisisi', 'Li Si')).toBe(false);
    });

    it('topic 任一词命中即可，短于 2 字的词忽略', () => {
        expect(matchesEntityOrTopic('typescript 泛型怎么写', { topic: 'TypeScript 类型系统' })).toBe(
            true,
        );
        expect(matchesEntityOrTopic('rust 生命周期', { topic: 'TypeScript 类型系统' })).toBe(false);
    });
});

describe('conditions 匹配（补 P-07）', () => {
    it('空/缺省 = 无条件，直接通过', () => {
        expect(conditionsMatch(undefined, '任意场景')).toBe(true);
        expect(conditionsMatch('', '任意场景')).toBe(true);
    });

    it('k=v 分号串：所有值都要出现在场景文本中', () => {
        expect(conditionsMatch('scene=技术讨论;audience=同事', '技术讨论时同事也在场')).toBe(true);
        expect(conditionsMatch('scene=技术讨论;audience=同事', '只有技术讨论')).toBe(false);
    });

    it('大小写不敏感（拉丁值）', () => {
        expect(conditionsMatch('tool=TypeScript', 'typescript 项目')).toBe(true);
    });

    it('无法解析的 conditions 一律不匹配（倒向不注入，不倒向误注入）', () => {
        expect(conditionsMatch('garbage', 'garbage')).toBe(false);
        expect(conditionsMatch('scene=', '任意')).toBe(false);
    });
});

describe('检索硬过滤（V2 §7.1 双保险）', () => {
    it('active + 未禁入 + 时间有效 + confidence ≥ 0.5 才合格', () => {
        expect(eligible(candidate(), NOW)).toBe(true);
    });

    it('逐项拒绝：状态/禁入/有效期/过期/阈值', () => {
        expect(eligible(candidate({ status: 'superseded' }), NOW)).toBe(false);
        expect(eligible(candidate({ status: 'expired' }), NOW)).toBe(false);
        expect(eligible(candidate({ injectionBlocked: true }), NOW)).toBe(false);
        expect(eligible(candidate({ validFrom: new Date(NOW.getTime() + 1000) }), NOW)).toBe(false);
        expect(eligible(candidate({ validTo: NOW }), NOW)).toBe(false);
        expect(eligible(candidate({ expiresAt: NOW }), NOW)).toBe(false);
        expect(eligible(candidate({ confidence: 0.499 }), NOW)).toBe(false);
        expect(eligible(candidate({ confidence: 0.5 }), NOW)).toBe(true);
    });

    it('valid_from/valid_to 为空表示不设限（until_event 语义）', () => {
        expect(eligible(candidate({ validFrom: null, validTo: null }), NOW)).toBe(true);
    });
});
