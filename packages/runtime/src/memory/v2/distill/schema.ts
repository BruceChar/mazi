/**
 * memory/v2/distill/schema.ts —— 蒸馏输出校验（手写，zod-free）。
 *
 * 纪律：单条不合格只丢这一条并记录原因；整体不是合法 JSON/结构才让 job 失败。
 * 模型给出的 char_range/quote_hash 一律重算（实施设计 §4.3）。
 */

import type {
    DistillEvidence,
    DistillInput,
    DistilledMemoryDraft as Draft,
    EvidenceLevel,
    MemoryType,
    TtlHint,
} from '../contract.js';
import { locateQuote, quoteHash } from './evidence.js';
import { allowedTypes } from './prompt.js';

export const IMPORTANCE_DEFAULT: Record<MemoryType, number> = {
    fact_constant: 0.8,
    fact_durable: 0.7,
    fact_state: 0.6,
    behavior: 0.5,
    episodic: 0.45,
    causal: 0.45,
    trait: 0.45,
};

const EVIDENCE_LEVELS: readonly EvidenceLevel[] = [
    'user_explicit',
    'behavioral',
    'llm_inferred',
    'third_party',
];
const TTL_BY_TYPE: Partial<Record<MemoryType, readonly TtlHint[]>> = {
    episodic: ['until_event'],
    behavior: ['until_event'],
    fact_state: ['days', 'weeks'],
    fact_durable: ['months', 'durable'],
    fact_constant: ['months', 'durable'],
    causal: ['months', 'durable'],
    trait: ['months', 'durable'],
};

export type DropReason =
    | 'invalid_shape'
    | 'type_not_allowed'
    | 'ttl_not_allowed'
    | 'missing_content'
    | 'invalid_conditions'
    | 'unknown_turn'
    | 'evidence_not_found'
    | 'behavior_rule';

export interface DroppedDraft {
    readonly index: number;
    readonly reason: DropReason;
    readonly detail: string;
}

export interface ValidatedDraft {
    readonly draft: Draft;
    readonly needsReview: boolean;
}

export interface ValidationResult {
    readonly drafts: readonly ValidatedDraft[];
    readonly dropped: readonly DroppedDraft[];
}

export class DistillValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'DistillValidationError';
    }
}

export interface EvidenceContext {
    readonly archivePath: string;
    readonly lineNo: number;
    readonly text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseDate(value: unknown): Date | undefined {
    if (value instanceof Date && Number.isFinite(value.getTime())) return value;
    if (typeof value === 'string') {
        const parsed = new Date(value);
        if (Number.isFinite(parsed.getTime())) return parsed;
    }
    return undefined;
}

function validConditions(conditions: string): boolean {
    for (const part of conditions.split(';')) {
        const trimmed = part.trim();
        const separator = trimmed.indexOf('=');
        if (separator <= 0 || separator === trimmed.length - 1) return false;
    }
    return true;
}

function clampImportance(value: unknown, type: MemoryType): number {
    const fallback = IMPORTANCE_DEFAULT[type];
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(0.3, Math.min(0.9, value));
}

interface DraftAttempt {
    readonly draft: Draft;
    readonly needsReview: boolean;
}

function validateOne(
    raw: unknown,
    index: number,
    input: DistillInput,
    context: ReadonlyMap<string, EvidenceContext>,
): DraftAttempt | DroppedDraft {
    if (!isRecord(raw)) {
        return { index, reason: 'invalid_shape', detail: '记忆条目不是对象' };
    }

    const type = text(raw.type) as MemoryType | undefined;
    if (type === undefined || !allowedByKind(input, type)) {
        return { index, reason: 'type_not_allowed', detail: `type=${String(raw.type)}` };
    }

    const content = text(raw.content);
    if (content === undefined) {
        return { index, reason: 'missing_content', detail: 'content 为空' };
    }

    const ttlHint = text(raw.ttlHint) as TtlHint | undefined;
    const allowedTtl = TTL_BY_TYPE[type] ?? [];
    if (ttlHint === undefined || !allowedTtl.includes(ttlHint)) {
        return {
            index,
            reason: 'ttl_not_allowed',
            detail: `type=${type} ttlHint=${String(raw.ttlHint)}`,
        };
    }

    const conditions = text(raw.conditions);
    if (conditions !== undefined && !validConditions(conditions)) {
        return { index, reason: 'invalid_conditions', detail: conditions };
    }

    const evidenceLevel = text(raw.evidenceLevel) as EvidenceLevel | undefined;
    if (evidenceLevel === undefined || !EVIDENCE_LEVELS.includes(evidenceLevel)) {
        return { index, reason: 'invalid_shape', detail: 'evidenceLevel 非法' };
    }

    const classificationReason = text(raw.classificationReason) ?? '';
    if (
        type === 'behavior' &&
        (classificationReason.length === 0 ||
            !['user_explicit', 'behavioral'].includes(evidenceLevel))
    ) {
        return {
            index,
            reason: 'behavior_rule',
            detail: 'behavior 需要 classificationReason 且 evidenceLevel ∈ {user_explicit,behavioral}',
        };
    }

    const evidence = validateEvidence(raw.evidence, input, context);
    if ('reason' in evidence) {
        return { index, reason: evidence.reason, detail: evidence.detail };
    }

    const fallbackAt = input.turns[0]?.at ?? input.now;
    const observedAt = parseDate(raw.observedAt) ?? fallbackAt;

    return {
        needsReview: evidence.needsReview,
        draft: {
            type,
            content,
            ...(conditions !== undefined ? { conditions } : {}),
            ...(text(raw.entity) !== undefined ? { entity: text(raw.entity) } : {}),
            ...(text(raw.topic) !== undefined ? { topic: text(raw.topic) } : {}),
            ...(text(raw.emotion) !== undefined ? { emotion: text(raw.emotion) } : {}),
            ttlHint,
            observedAt,
            evidenceLevel,
            evidence: evidence.refs,
            classificationReason,
            importance: clampImportance(raw.importance, type),
        },
    };
}

function allowedByKind(input: DistillInput, type: MemoryType): boolean {
    return allowedTypes(input.kind).includes(type);
}

interface EvidenceFailure {
    readonly reason: DropReason;
    readonly detail: string;
}

function validateEvidence(
    raw: unknown,
    input: DistillInput,
    context: ReadonlyMap<string, EvidenceContext>,
): { readonly refs: DistillEvidence[]; readonly needsReview: boolean } | EvidenceFailure {
    if (!Array.isArray(raw) || raw.length === 0) {
        return { reason: 'invalid_shape', detail: 'evidence 必须是非空数组' };
    }
    const allowedTurns = new Set(input.turns.map((turn) => turn.turnId));
    const refs: DistillEvidence[] = [];
    let needsReview = false;

    for (const item of raw) {
        if (!isRecord(item)) {
            return { reason: 'invalid_shape', detail: 'evidence 条目不是对象' };
        }
        const turnId = text(item.turnId);
        const quote = text(item.quote);
        if (turnId === undefined || quote === undefined) {
            return { reason: 'invalid_shape', detail: 'evidence.turnId/quote 缺失' };
        }
        if (!allowedTurns.has(turnId)) {
            return { reason: 'unknown_turn', detail: turnId };
        }
        const located = locateQuote(context.get(turnId)?.text ?? '', quote);
        if (located === undefined) {
            return { reason: 'evidence_not_found', detail: quote.slice(0, 48) };
        }
        if (located.occurrences > 1) needsReview = true;
        refs.push({ turnId, quote });
    }
    return { refs, needsReview };
}

/** 同 quote 集合 + 同 type 合并；不同 type 绝不合并。 */
function mergeDrafts(attempts: readonly DraftAttempt[]): ValidatedDraft[] {
    const groups = new Map<string, ValidatedDraft>();
    for (const attempt of attempts) {
        const key = mergeKey(attempt.draft);
        const existing = groups.get(key);
        if (existing === undefined) {
            groups.set(key, {
                draft: attempt.draft,
                needsReview: attempt.needsReview,
            });
            continue;
        }
        groups.set(key, {
            needsReview: existing.needsReview || attempt.needsReview,
            draft: {
                ...existing.draft,
                content: uniqueJoin(existing.draft.content, attempt.draft.content),
                conditions: joinOptional(existing.draft.conditions, attempt.draft.conditions),
                entity: existing.draft.entity ?? attempt.draft.entity,
                topic: existing.draft.topic ?? attempt.draft.topic,
                emotion: existing.draft.emotion ?? attempt.draft.emotion,
                importance: Math.max(existing.draft.importance ?? 0, attempt.draft.importance ?? 0),
                observedAt: earlier(existing.draft.observedAt, attempt.draft.observedAt),
                evidence: unionEvidence(existing.draft.evidence, attempt.draft.evidence),
            },
        });
    }
    return [...groups.values()];
}

function mergeKey(draft: Draft): string {
    const hashes = draft.evidence.map((ref) => quoteHash(ref.quote)).sort();
    return `${draft.type}\u0000${hashes.join('\n')}`;
}

function uniqueJoin(left: string, right: string): string {
    if (left === right || right.length === 0) return left;
    if (left.length === 0) return right;
    const parts = [...left.split('；'), ...right.split('；')].map((part) => part.trim());
    return [...new Set(parts.filter((part) => part.length > 0))].join('；');
}

function joinOptional(left: string | undefined, right: string | undefined): string | undefined {
    if (left === undefined) return right;
    if (right === undefined) return left;
    return uniqueJoin(left, right);
}

function earlier(left: Date, right: Date): Date {
    return left.getTime() <= right.getTime() ? left : right;
}

function unionEvidence(
    left: readonly DistillEvidence[],
    right: readonly DistillEvidence[],
): DistillEvidence[] {
    const seen = new Set<string>();
    const merged: DistillEvidence[] = [];
    for (const ref of [...left, ...right]) {
        const key = `${ref.turnId}\u0000${ref.quote}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(ref);
    }
    return merged;
}

/**
 * 校验整份输出。`memories` 不是数组 → 抛 DistillValidationError（job 失败）；
 * 单条非法 → 丢弃该条并记录原因。
 */
export function validateDistillOutput(
    raw: unknown,
    input: DistillInput,
    context: ReadonlyMap<string, EvidenceContext>,
): ValidationResult {
    if (!isRecord(raw) || !Array.isArray(raw.memories)) {
        throw new DistillValidationError('输出缺少 memories 数组');
    }
    const attempts: DraftAttempt[] = [];
    const dropped: DroppedDraft[] = [];

    for (const [index, item] of raw.memories.entries()) {
        const result = validateOne(item, index, input, context);
        if ('reason' in result) {
            dropped.push(result);
            continue;
        }
        attempts.push(result);
    }

    return { drafts: mergeDrafts(attempts), dropped };
}

export type { Draft };
