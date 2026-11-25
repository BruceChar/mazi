/**
 * memory/v2/personal.ts —— V2 管理面适配器。
 *
 * `/api/memory` 与用户中心沿用既有 MemoryItem 视图；这里把 V2 五表映射回该视图，
 * 不修改 API 协议。V2 是单用户库，userId/projectId 仅作为调用上下文，不参与过滤。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { MemoryWriteInput } from '../personal-memory.js';
import type { PersonalMemoryPort } from '../personal-memory-port.js';
import type { MemoryItem, MemoryQuery, MemoryStatus } from '../store.js';
import type { EmbeddingPort, MemoryRow, MemoryType, TtlHint } from './contract.js';
import { MemoryCorrection } from './correction.js';
import { memoryIdFor } from './id.js';
import type { MemoryV2Runtime } from './runtime.js';

const DEFAULT_IMPORTANCE: Record<MemoryType, number> = {
    fact_constant: 0.8,
    fact_durable: 0.7,
    fact_state: 0.6,
    behavior: 0.9,
    episodic: 0.45,
    causal: 0.45,
    trait: 0.45,
};

function typeFor(kind: string): { type: MemoryType; ttlHint: TtlHint } {
    if (kind === 'preference' || kind === 'behavior')
        return { type: 'behavior', ttlHint: 'until_event' };
    if (kind === 'episode' || kind === 'episodic' || kind === 'summary') {
        return { type: 'episodic', ttlHint: 'until_event' };
    }
    if (kind === 'profile' || kind === 'trait') return { type: 'trait', ttlHint: 'durable' };
    if (kind === 'causal') return { type: 'causal', ttlHint: 'durable' };
    if (kind === 'decision') return { type: 'fact_durable', ttlHint: 'durable' };
    return { type: 'fact_durable', ttlHint: 'durable' };
}

function kindFor(type: MemoryType): string {
    if (type === 'behavior') return 'behavior';
    if (type === 'episodic') return 'episode';
    if (type === 'trait') return 'profile';
    if (type === 'causal') return 'causal';
    return 'fact';
}

function statusOf(row: MemoryRow): MemoryStatus {
    if (row.status === 'active') return 'active';
    if (row.status === 'archived') return 'tombstoned';
    return 'deprecated';
}

function dedupOf(type: MemoryType, text: string): string {
    return createHash('sha256').update(`${type}\u0000${text.trim()}`).digest('hex');
}

function snapshotOf(row: {
    id: string;
    type: MemoryType;
    content: string;
    conditions?: string | null;
    entity?: string | null;
    topic?: string | null;
    modality?: string | null;
    emotion?: string | null;
    observedAt: Date;
    ttlHint?: TtlHint | null;
    expiresAt?: Date | null;
    sourceSessionId?: string | null;
    sourceRef?: unknown;
    privacyClass?: string;
    dedupKey?: string | null;
    needsReview?: boolean;
    importance: number;
    confidence: number;
}): Record<string, unknown> {
    return {
        id: row.id,
        type: row.type,
        content: row.content,
        conditions: row.conditions ?? null,
        entity: row.entity ?? null,
        topic: row.topic ?? null,
        modality: row.modality ?? null,
        emotion: row.emotion ?? null,
        status: 'active',
        confidence: row.confidence,
        importance: row.importance,
        observed_at: row.observedAt.toISOString(),
        valid_from: null,
        valid_to: null,
        ttl_hint: row.ttlHint ?? null,
        expires_at: row.expiresAt?.toISOString() ?? null,
        privacy_class: row.privacyClass ?? 'standard',
        source_session_id: row.sourceSessionId ?? null,
        source_ref: row.sourceRef ?? null,
        dedup_key: row.dedupKey ?? null,
        needs_review: row.needsReview ?? false,
        reason: 'manual',
    };
}

export class MemoryV2PersonalService implements PersonalMemoryPort {
    constructor(
        private readonly core: () => Promise<MemoryV2Runtime>,
        private readonly embedding: EmbeddingPort,
        private readonly now: () => Date = () => new Date(),
    ) {}

    async rememberExplicit(input: MemoryWriteInput): Promise<MemoryItem> {
        return this.append(input, false);
    }

    async rememberCandidate(input: MemoryWriteInput): Promise<MemoryItem> {
        return this.append(input, true);
    }

    async confirm(memoryId: string): Promise<MemoryItem | undefined> {
        const { repository } = await this.core();
        const row = await repository.findById(memoryId);
        if (row === undefined || row.status !== 'active') return undefined;
        await repository.withTx(async (tx) => {
            await tx.updateDynamics(memoryId, {
                needsReview: false,
                confidence: row.confidencePrior,
            });
        });
        const updated = await repository.findById(memoryId);
        return updated === undefined ? undefined : this.toItem(updated);
    }

    async correct(memoryId: string, text: string): Promise<MemoryItem | undefined> {
        const { repository, ingestor } = await this.core();
        const row = await repository.findById(memoryId);
        if (row === undefined || row.status !== 'active') return undefined;
        if (row.content.trim() === text.trim()) return this.toItem(row);
        const correction = new MemoryCorrection(repository, ingestor, { now: this.now });
        try {
            await correction.switchVersion(memoryId, { content: text });
        } catch (error) {
            if (error instanceof Error && error.name === 'NoVersionChange') return this.toItem(row);
            throw error;
        }
        const updated = await repository.findById(memoryId);
        return updated === undefined ? undefined : this.toItem(updated);
    }

    async forget(memoryId: string): Promise<MemoryItem | undefined> {
        const { repository, deletion } = await this.core();
        const row = await repository.findById(memoryId);
        if (row === undefined) return undefined;
        await deletion.delete('memory', memoryId);
        return this.toItem(row, 'tombstoned');
    }

    async list(query: MemoryQuery): Promise<readonly MemoryItem[]> {
        const { repository, facade } = await this.core();
        const text = query.queryText?.trim() ?? '';
        let rows: readonly MemoryRow[];
        if (text.length > 0) {
            const result = await facade.search(text, { topK: query.limit ?? 100 });
            const found = await Promise.all(
                result.items.map((item) => repository.findById(item.candidate.id)),
            );
            rows = found.filter((row): row is MemoryRow => row !== undefined);
        } else {
            rows = await repository.listAllMemories();
        }
        const status = query.status ?? 'active';
        const filtered = rows.filter((row) => matchesStatus(row, status));
        const limited = filtered.slice(0, query.limit ?? 100);
        return Promise.all(limited.map((row) => this.toItem(row)));
    }

    private async append(input: MemoryWriteInput, needsReview: boolean): Promise<MemoryItem> {
        const { repository } = await this.core();
        const { type, ttlHint } = typeFor(input.kind);
        const dedupKey = dedupOf(type, input.text);
        const existing = await repository.findActiveByKey(type, dedupKey);
        if (existing[0] !== undefined) return this.toItem(existing[0]);

        const id = memoryIdFor(input.id);
        const observedAt = this.now();
        const confidence = needsReview ? 0.5 : 0.9;
        const importance = input.importance ?? DEFAULT_IMPORTANCE[type];
        const expiresAt = input.expiresAt === undefined ? null : new Date(input.expiresAt);
        const sourceRef = {
            refs: [],
            legacy: { store: 'api_memory', id: input.id ?? id },
        };
        let embedding: readonly number[] | null = null;
        try {
            embedding = await this.embedding.embed(input.text, 'document');
        } catch {
            embedding = null;
        }
        const row = {
            id,
            type,
            content: input.text,
            conditions: null,
            entity: null,
            topic: null,
            modality: null,
            emotion: null,
            status: 'active' as const,
            confidence,
            confidencePrior: confidence,
            importance,
            observedAt,
            validFrom: null,
            validTo: null,
            ttlHint,
            expiresAt,
            sourceSessionId: input.conversationId ?? null,
            sourceRef,
            privacyClass: 'standard' as const,
            needsReview,
            classificationReason: `manual:${input.kind}`,
            embedding,
            embeddingModelVersion: this.embedding.modelVersion,
            capturedAt: observedAt,
            dedupKey,
        };
        await repository.withTx(async (tx) => {
            await tx.insertMemory(row);
            const created = await tx.insertVersion({
                id: randomUUID(),
                memoryId: id,
                version: 1,
                content: input.text,
                conditions: null,
                confidence,
                snapshot: snapshotOf({
                    ...row,
                    modality: null,
                    privacyClass: 'standard',
                }),
                changeReason: 'manual',
                sourceRef,
                createdAt: observedAt,
            });
            await tx.updatePointer(
                id,
                created.id,
                {},
                {
                    confidence,
                    confidencePrior: confidence,
                    importance,
                    needsReview,
                },
            );
        });
        const created = await repository.findById(id);
        if (created === undefined) throw new Error(`memory.v2 写入后找不到记录：${id}`);
        return this.toItem(created);
    }

    private async toItem(row: MemoryRow, statusOverride?: MemoryStatus): Promise<MemoryItem> {
        const { repository } = await this.core();
        const latest = await repository.latestVersion(row.id);
        return {
            id: row.id,
            kind: kindFor(row.type),
            text: row.content,
            createdAt: row.observedAt.getTime(),
            ...(row.sourceSessionId !== null ? { conversationId: row.sourceSessionId } : {}),
            tags: [row.type],
            provenance: {
                source: row.needsReview
                    ? 'model_inferred'
                    : row.classificationReason?.startsWith('manual:') === true
                      ? 'user_explicit'
                      : 'system',
                confidence: row.needsReview ? 'pending_confirmation' : 'confirmed',
                trustTier: row.privacyClass === 'top' ? 'T0' : 'T1',
            },
            status: statusOverride ?? statusOf(row),
            importance: row.importance,
            version: latest?.version ?? 1,
            ...(row.expiresAt !== null ? { expiresAt: row.expiresAt.getTime() } : {}),
        };
    }
}

function matchesStatus(row: MemoryRow, status: MemoryStatus | 'all'): boolean {
    if (status === 'all') return true;
    if (status === 'active') return row.status === 'active';
    if (status === 'deprecated') return row.status === 'superseded' || row.status === 'expired';
    return row.status === 'archived';
}
