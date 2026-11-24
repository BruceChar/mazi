/**
 * memory/v2/dedup.ts —— 幂等键与查重判定（V2 §6.0）。
 *
 * 三条不可协商的规则：
 * 1) 键基于 source refs，不基于 content（LLM 非确定性使 content 不可作键）；
 * 2) 精确键命中后必须过“实质相同”判定器，不能见键即跳；
 * 3) episodic 的包含关系只在“精确键未命中”分支执行。
 */

import { createHash } from 'node:crypto';
import type { SourceRef } from './contract.js';

export type SimilarityVerdict = 'same' | 'different';
export type TurnSetRelation = 'equal' | 'superset' | 'subset' | 'none';
export type EpisodicAction = 'replace' | 'skip' | 'skip_and_review' | 'insert';

/** 契约 §6.0 基线阈值 τ；调参按补丁流程，不散落在调用点。 */
export const SIMILARITY_THRESHOLD = 0.92;

function sha256(input: string): string {
    return `sha256:${createHash('sha256').update(input).digest('hex')}`;
}

/**
 * fact/behavior 的精确键：quote_hash 排序集合的哈希。
 * 行号/顺序不参与，保证同源重蒸（换行位置）仍命中同一键。
 */
export function quoteSetKey(refs: readonly SourceRef[]): string {
    const hashes = refs.map((ref) => ref.quoteHash.trim()).filter((hash) => hash.length > 0);
    if (hashes.length === 0) {
        throw new Error('quoteSetKey requires at least one non-empty quote_hash');
    }
    return `q:${sha256([...hashes].sort().join('\n'))}`;
}

/** episodic 的精确键：session + turn_id 排序集合（重复 turn 先去重）。 */
export function episodicKey(sessionId: string, turnIds: readonly string[]): string {
    const id = sessionId.trim();
    if (id.length === 0) throw new Error('episodicKey requires a non-empty session_id');
    const unique = [...new Set(turnIds.map((turnId) => turnId.trim()).filter((t) => t.length > 0))];
    if (unique.length === 0) throw new Error('episodicKey requires at least one turn_id');
    unique.sort();
    return `e:${sha256(`${id}\u0000${unique.join('\n')}`)}`;
}

/** 余弦相似度；零向量不定义方向，按 0 处理（不会误判为“相同”）。 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
    if (a.length !== b.length) {
        throw new Error(`cosineSimilarity dimension mismatch: ${a.length} vs ${b.length}`);
    }
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i += 1) {
        const x = a[i] ?? 0;
        const y = b[i] ?? 0;
        dot += x * y;
        normA += x * x;
        normB += y * y;
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** “实质相同”判定器：补 P-04（契约 §6.0 末尾截断处）。 */
export function classifySimilarity(
    cosine: number,
    threshold: number = SIMILARITY_THRESHOLD,
): SimilarityVerdict {
    return cosine >= threshold ? 'same' : 'different';
}

/**
 * turn 集合关系。相等不算包含，单独成支（相等 = 实质相同 → 跳过）。
 * 空集合是非法输入：一个静默段/一条 episodic 至少包含一个 turn。
 */
export function compareTurnSets(
    next: readonly string[],
    existing: readonly string[],
): TurnSetRelation {
    const a = new Set(next.map((id) => id.trim()).filter((id) => id.length > 0));
    const b = new Set(existing.map((id) => id.trim()).filter((id) => id.length > 0));
    if (a.size === 0 || b.size === 0) {
        throw new Error('compareTurnSets requires non-empty turn sets');
    }
    if (a.size === b.size) {
        return [...a].every((id) => b.has(id)) ? 'equal' : 'none';
    }
    if (a.size > b.size && [...b].every((id) => a.has(id))) return 'superset';
    if (a.size < b.size && [...a].every((id) => b.has(id))) return 'subset';
    return 'none';
}

/**
 * 四支决策（契约 §6.0 第二步表）：
 * - superset → 取代（旧记录成为历史）
 * - subset + 差集命中墓碑 → 取代（隐私降级后的干净摘要替换旧摘要）
 * - subset + 差集未命中墓碑 → 跳过 + 旧记忆转人工（守“同段一条”不变式）
 * - none → 新插（不同静默段正常共存）
 */
export function decideEpisodicBranch(input: {
    readonly relation: TurnSetRelation;
    readonly diffHitsTombstone: boolean;
}): { readonly action: EpisodicAction } {
    switch (input.relation) {
        case 'equal':
            return { action: 'skip' };
        case 'superset':
            return { action: 'replace' };
        case 'subset':
            return { action: input.diffHitsTombstone ? 'replace' : 'skip_and_review' };
        case 'none':
            return { action: 'insert' };
    }
}
