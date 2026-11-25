/**
 * memory/v2/retrieval.ts —— 召回、硬过滤、重排、隐私门与注入块。
 *
 * SQL 只做向量粗筛；eligibility / match / conditions / privacy 全部在应用层，
 * 与 scoring.ts 共用同一套 match 判定，避免“召回能进、注入另一套规则”。
 */

import { randomUUID } from 'node:crypto';
import { MEMORY_V2_BASELINE, type MemoryV2Baseline } from './config.js';
import type {
    EmbeddingPort,
    MemoryRepository,
    PrivacyClass,
    RetrievalCandidate,
    TtlHint,
} from './contract.js';
import { type InjectionItem, injectionAllowed, renderMemoryBlock } from './injection.js';
import {
    conditionsMatch,
    eligible,
    matchesEntity,
    matchesEntityOrTopic,
    scoreCandidate,
} from './scoring.js';

export interface RetrieveOptions {
    readonly sessionId?: string;
    /** 场景文本：query + 最近 3 轮；缺省用 query 本身。 */
    readonly sceneText?: string;
    readonly topK?: number;
    /** 已由更稳定的上下文块注入的记忆 id，不参与本轮检索块。 */
    readonly excludeIds?: readonly string[];
}

interface RankedCandidate {
    readonly candidate: RetrievalCandidate;
    readonly entityHit: boolean;
    readonly topicHit: boolean;
}

export interface RetrievedMemory {
    readonly candidate: RetrievalCandidate;
    readonly score: number;
}

export interface RetrievalResult {
    readonly candidates: number;
    readonly items: readonly RetrievedMemory[];
    readonly block?: string;
}

export interface MemoryRetrievalOptions {
    readonly now?: () => Date;
    readonly id?: () => string;
    readonly baseline?: MemoryV2Baseline;
}

export class MemoryRetrieval {
    private readonly now: () => Date;
    private readonly id: () => string;
    private readonly baseline: MemoryV2Baseline;

    constructor(
        private readonly repository: MemoryRepository,
        private readonly embedding: EmbeddingPort,
        options: MemoryRetrievalOptions = {},
    ) {
        this.now = options.now ?? (() => new Date());
        this.id = options.id ?? randomUUID;
        this.baseline = options.baseline ?? MEMORY_V2_BASELINE;
    }

    async retrieve(query: string, opts: RetrieveOptions = {}): Promise<RetrievalResult> {
        const trimmed = query.trim();
        if (trimmed.length === 0) return { candidates: 0, items: [] };

        const vector = await this.embedding.embed(trimmed, 'query');
        const rows = await this.repository.listNearest(
            vector,
            this.baseline.candidateLimit,
            this.embedding.modelVersion,
        );
        const now = this.now();
        const sceneText = opts.sceneText ?? trimmed;
        const ranked = rows
            .map((row) => this.candidate(row, trimmed))
            .filter((item) => eligible(item.candidate, now))
            .filter((item) => this.conditionsPass(item.candidate, sceneText))
            .filter((item) => this.privacyPass(item))
            .map((item) => ({
                candidate: item.candidate,
                score: scoreCandidate(item.candidate, now).total,
            }))
            .filter((item) => opts.excludeIds?.includes(item.candidate.id) !== true)
            .filter(
                (item) =>
                    item.candidate.match === 1 || item.candidate.cosine >= this.baseline.minCosine,
            )
            .sort((left, right) => compareRank(left, right));

        const topK = opts.topK ?? this.baseline.injectionTopK;
        const items = ranked.slice(0, Math.max(0, topK));
        const block = renderMemoryBlock(
            items.map(({ candidate }) => toInjectionItem(candidate)),
            { maxItems: topK },
        );
        if (items.length > 0) await this.recordHits(items, opts.sessionId);
        return { candidates: ranked.length, items, block };
    }

    private candidate(
        row: Awaited<ReturnType<MemoryRepository['listNearest']>>[number],
        query: string,
    ): RankedCandidate {
        const entityHit =
            row.entity !== null && row.entity !== undefined
                ? matchesEntity(query, row.entity)
                : false;
        const topicHit = matchesEntityOrTopic(query, { topic: row.topic });
        return {
            entityHit,
            topicHit,
            candidate: {
                id: row.id,
                content: row.content,
                type: row.type,
                status: row.status,
                confidence: row.confidence,
                importance: row.importance,
                observedAt: row.observedAt,
                ttlHint: row.ttlHint as TtlHint | null | undefined,
                privacyClass: row.privacyClass,
                injectionBlocked: row.injectionBlocked,
                validFrom: row.validFrom,
                validTo: row.validTo,
                expiresAt: row.expiresAt,
                entity: row.entity,
                topic: row.topic,
                conditions: row.conditions,
                cosine: row.cosine,
                match: entityHit || topicHit ? 1 : 0,
            },
        };
    }

    private conditionsPass(candidate: RetrievalCandidate, sceneText: string): boolean {
        const conditions = candidate.conditions;
        if (conditions === null || conditions === undefined || conditions.trim().length === 0) {
            return true;
        }
        return conditionsMatch(conditions, sceneText);
    }

    private privacyPass(item: RankedCandidate): boolean {
        return injectionAllowed({
            privacyClass: item.candidate.privacyClass as PrivacyClass,
            entityHit: item.entityHit,
            topicHit: item.topicHit,
        });
    }

    private async recordHits(
        items: readonly RetrievedMemory[],
        sessionId: string | undefined,
    ): Promise<void> {
        await this.repository.withTx(async (tx) => {
            for (const { candidate } of items) {
                await tx.recordUsage({
                    id: this.id(),
                    memoryId: candidate.id,
                    sessionId: sessionId ?? null,
                    event: 'hit',
                    createdAt: this.now(),
                });
            }
        });
    }
}

function compareRank(left: RetrievedMemory, right: RetrievedMemory): number {
    if (right.score !== left.score) return right.score - left.score;
    const observed = right.candidate.observedAt.getTime() - left.candidate.observedAt.getTime();
    if (observed !== 0) return observed;
    return left.candidate.id.localeCompare(right.candidate.id);
}

function toInjectionItem(candidate: RetrievalCandidate): InjectionItem {
    return {
        id: candidate.id,
        content: candidate.content,
        confidence: candidate.confidence,
        observedAt: candidate.observedAt,
        privacyClass: candidate.privacyClass,
    };
}
