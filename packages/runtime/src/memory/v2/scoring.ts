/**
 * memory/v2/scoring.ts —— 检索过滤、match 判定与重排（V2 §7.1）。
 *
 * 全部是纯函数：SQL 负责粗筛 top50，本文件负责硬过滤与打分；
 * match 判定必须唯一实现（重排与隐私注入共用），不许出现第二套。
 */

import type { RetrievalCandidate, TtlHint } from './contract.js';

const DAY_MS = 86_400_000;
const HAN = /\p{Script=Han}/u;

/** 契约 §7.1 基线；NULL 兜底 30（fact 类漏写 ttl_hint 的防御值）。 */
const HALF_LIFE: Record<TtlHint, number> = {
    days: 2,
    weeks: 14,
    months: 60,
    until_event: 30,
    durable: 365,
};
const DEFAULT_HALF_LIFE = 30;

export interface ScoreParts {
    readonly id: string;
    readonly simN: number;
    readonly recency: number;
    readonly match: 0 | 1;
    readonly total: number;
}

export function halfLifeDays(ttlHint: TtlHint | null | undefined): number {
    return ttlHint === null || ttlHint === undefined ? DEFAULT_HALF_LIFE : HALF_LIFE[ttlHint];
}

export function recency(observedAt: Date, now: Date, ttlHint: TtlHint | null | undefined): number {
    const ageDays = Math.max(0, (now.getTime() - observedAt.getTime()) / DAY_MS);
    return Math.exp(-ageDays / halfLifeDays(ttlHint));
}

function normalize(text: string): string {
    return text
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[\p{P}\p{S}]+/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim();
}

function tokenize(text: string): string[] {
    const normalized = normalize(text);
    return normalized.length === 0 ? [] : normalized.split(' ');
}

function clamp01(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(1, value));
}

/**
 * entity 命中：CJK 实体要求 ≥2 码点且整串出现；拉丁实体要求按词边界连续出现。
 * 单字 CID 实体一律不算（避免“李”命中所有 query）。
 */
export function matchesEntity(query: string, entity: string): boolean {
    const needle = normalize(entity);
    if (needle.length === 0) return false;
    const haystack = normalize(query);

    if (HAN.test(needle)) {
        return Array.from(needle).length >= 2 && haystack.includes(needle);
    }

    const words = needle.split(' ');
    const queryWords = haystack.split(' ');
    for (let i = 0; i + words.length <= queryWords.length; i += 1) {
        if (words.every((word, offset) => queryWords[i + offset] === word)) return true;
    }
    return false;
}

/** topic 命中：任一个 ≥2 码点的词出现在 query 中即可。 */
export function matchesEntityOrTopic(
    query: string,
    target: { readonly entity?: string | null; readonly topic?: string | null },
): boolean {
    if (
        target.entity !== null &&
        target.entity !== undefined &&
        matchesEntity(query, target.entity)
    ) {
        return true;
    }
    const topic = target.topic;
    if (topic === null || topic === undefined) return false;
    const haystack = normalize(query);
    return tokenize(topic).some((word) => Array.from(word).length >= 2 && haystack.includes(word));
}

/**
 * conditions 匹配（补 P-07）：`k=v;k=v`，所有 v 都要出现在场景文本中。
 * 解析失败一律判不匹配——宁可少注入，不误注入。
 */
export function conditionsMatch(conditions: string | null | undefined, sceneText: string): boolean {
    if (conditions === null || conditions === undefined || conditions.trim().length === 0) {
        return true;
    }
    const scene = normalize(sceneText);
    for (const part of conditions.split(';')) {
        const separator = part.indexOf('=');
        if (separator <= 0) return false;
        const value = normalize(part.slice(separator + 1));
        if (value.length === 0) return false;
        if (!scene.includes(value)) return false;
    }
    return true;
}

/** 应用层硬过滤：V2 §7.1 的“双保险”，防定期任务延迟的竞态。 */
export function eligible(candidate: RetrievalCandidate, now: Date): boolean {
    if (candidate.status !== 'active') return false;
    if (candidate.injectionBlocked) return false;
    if (candidate.validFrom != null && candidate.validFrom.getTime() > now.getTime()) return false;
    if (candidate.validTo != null && candidate.validTo.getTime() <= now.getTime()) return false;
    if (candidate.expiresAt != null && candidate.expiresAt.getTime() <= now.getTime()) return false;
    return candidate.confidence >= 0.5;
}

/** 5 项加权，权重写死为契约 §7.1；调用方按 score desc / observed_at desc / id asc 排序。 */
export function scoreCandidate(candidate: RetrievalCandidate, now: Date): ScoreParts {
    const simN = clamp01((1 + candidate.cosine) / 2);
    const fresh = recency(candidate.observedAt, now, candidate.ttlHint);
    const confidence = clamp01(candidate.confidence);
    const importance = clamp01(candidate.importance);
    const total =
        0.45 * simN + 0.15 * confidence + 0.15 * fresh + 0.15 * importance + 0.1 * candidate.match;
    return { id: candidate.id, simN, recency: fresh, match: candidate.match, total };
}
