import { describe, expect, it } from 'vitest';
import type { SourceRef } from '../src/memory/v2/contract.js';
import {
    classifySimilarity,
    compareTurnSets,
    cosineSimilarity,
    decideEpisodicBranch,
    episodicKey,
    quoteSetKey,
} from '../src/memory/v2/dedup.js';

function ref(lineNo: number, quoteHash: string): SourceRef {
    return { archivePath: 'cold/2026-11/2026-11-25.jsonl', lineNo, turnId: `t${lineNo}`, quoteHash };
}

describe('memory v2 幂等键（V2 §6.0 第一步）', () => {
    it('quoteSetKey 与 refs 顺序、行号无关，只依赖 quote_hash 排序集合', () => {
        const a = quoteSetKey([ref(1, 'sha256:aa'), ref(2, 'sha256:bb')]);
        const b = quoteSetKey([ref(9, 'sha256:bb'), ref(7, 'sha256:aa')]);
        expect(a).toBe(b);
        expect(a.startsWith('q:sha256:')).toBe(true);
        expect(a).not.toBe(quoteSetKey([ref(1, 'sha256:aa')]));
    });

    it('quoteSetKey 拒绝空集合（无 quote 的记忆无法幂等）', () => {
        expect(() => quoteSetKey([])).toThrow(/quote/i);
        expect(() => quoteSetKey([{ archivePath: 'x', lineNo: 1, turnId: 't', quoteHash: '' }]))
            .toThrow(/quote/i);
    });

    it('episodicKey 与 turn 顺序无关，与 session 绑定', () => {
        expect(episodicKey('s1', ['t2', 't1'])).toBe(episodicKey('s1', ['t1', 't2']));
        expect(episodicKey('s1', ['t1'])).not.toBe(episodicKey('s2', ['t1']));
        expect(episodicKey('s1', ['t1']).startsWith('e:sha256:')).toBe(true);
    });

    it('episodicKey 对重复 turn 去重，避免同一集合多种写法', () => {
        expect(episodicKey('s1', ['t1', 't1', 't2'])).toBe(episodicKey('s1', ['t1', 't2']));
    });
});

describe('相似度判定（补 P-04）', () => {
    it('余弦：同向量 1，正交 0，维度不符抛错', () => {
        expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 10);
        expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 10);
        expect(() => cosineSimilarity([1, 2], [1, 2, 3])).toThrow(/dimension/i);
    });

    it('τ=0.92 是闭区间边界：≥ 判同，< 判异', () => {
        expect(classifySimilarity(0.92)).toBe('same');
        expect(classifySimilarity(0.9200001)).toBe('same');
        expect(classifySimilarity(0.9199)).toBe('different');
        expect(classifySimilarity(0.5, 0.5)).toBe('same');
    });
});

describe('episodic 四支（V2 §6.0 第二步）', () => {
    it('turn 集合关系只认包含/相等，部分重叠归为无包含', () => {
        expect(compareTurnSets(['t1', 't2'], ['t2', 't1'])).toBe('equal');
        expect(compareTurnSets(['t1', 't2', 't3'], ['t1', 't2'])).toBe('superset');
        expect(compareTurnSets(['t1'], ['t1', 't2'])).toBe('subset');
        expect(compareTurnSets(['t1', 't2'], ['t2', 't3'])).toBe('none');
    });

    it('空集合视为非法输入：一个静默段至少包含一个 turn', () => {
        expect(() => compareTurnSets([], ['t1'])).toThrow(/empty/i);
        expect(() => compareTurnSets(['t1'], [])).toThrow(/empty/i);
    });

    it('⊇ 自动取代；墓碑致 ⊂ 取代；非墓碑致 ⊂ 跳过并转人工；无包含新插', () => {
        expect(decideEpisodicBranch({ relation: 'superset', diffHitsTombstone: false })).toEqual({
            action: 'replace',
        });
        expect(decideEpisodicBranch({ relation: 'subset', diffHitsTombstone: true })).toEqual({
            action: 'replace',
        });
        expect(decideEpisodicBranch({ relation: 'subset', diffHitsTombstone: false })).toEqual({
            action: 'skip_and_review',
        });
        expect(decideEpisodicBranch({ relation: 'none', diffHitsTombstone: false })).toEqual({
            action: 'insert',
        });
    });

    it('集合相等 = 实质相同，走跳过（不误判为新插）', () => {
        expect(decideEpisodicBranch({ relation: 'equal', diffHitsTombstone: false })).toEqual({
            action: 'skip',
        });
    });
});
