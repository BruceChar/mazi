/**
 * memory/v2/correction.ts —— 三路径纠正入口（实施设计 §4.6）。
 *
 * 返回值必须显式说明走了哪条路径：UI 与验收 #2/#3/#11 都依赖它，
 * 不允许“看起来更新了但走错分支”。
 */

import { randomUUID } from 'node:crypto';
import type {
    ChangeReason,
    DistilledMemoryDraft,
    MemoryCachePatch,
    MemoryRepository,
    MemoryRow,
} from './contract.js';
import type { DraftIngestResult, MemoryIngestor } from './ingest/writer.js';

export type CorrectionPath = 'version' | 'confidence' | 'supersede';

export interface CorrectionResult {
    readonly path: CorrectionPath;
    readonly memoryId: string;
    readonly version?: number;
}

export class NoVersionChange extends Error {
    constructor(message = '版本化字段没有变化；如需重置置信度请用 resetConfidence') {
        super(message);
        this.name = 'NoVersionChange';
    }
}

export class ReviewRequired extends Error {
    constructor(message = 'reject 只接受 needs_review=true 的记忆') {
        super(message);
        this.name = 'ReviewRequired';
    }
}

export interface MemoryCorrectionOptions {
    readonly now?: () => Date;
    readonly id?: () => string;
}

export class MemoryCorrection {
    private readonly now: () => Date;
    private readonly id: () => string;

    constructor(
        private readonly repository: MemoryRepository,
        private readonly ingestor: MemoryIngestor,
        options: MemoryCorrectionOptions = {},
    ) {
        this.now = options.now ?? (() => new Date());
        this.id = options.id ?? randomUUID;
    }

    /** 内容/条件变更：版本化，不改变 identity。 */
    async switchVersion(
        memoryId: string,
        patch: MemoryCachePatch,
        reason: ChangeReason = 'user_correction',
    ): Promise<CorrectionResult> {
        const memory = await this.active(memoryId);
        if (!hasChange(memory, patch)) throw new NoVersionChange();

        const latest = await this.repository.latestVersion(memoryId);
        const version = (latest?.version ?? 0) + 1;
        const content = patch.content ?? memory.content;
        await this.repository.withTx(async (tx) => {
            const inserted = await tx.insertVersion({
                id: this.id(),
                memoryId,
                version,
                content,
                conditions: patch.conditions ?? memory.conditions,
                confidence: memory.confidencePrior,
                snapshot: snapshot(memory, patch),
                changeReason: reason,
                sourceRef: memory.sourceRef,
                createdAt: this.now(),
            });
            await tx.updatePointer(memoryId, inserted.id, patch, {
                confidence: memory.confidencePrior,
                confidencePrior: memory.confidencePrior,
                needsReview: false,
            });
        });
        return { path: 'version', memoryId, version };
    }

    /** 只重置置信度：记 usage(corrected) + 原地回先验，不产版本。 */
    async resetConfidence(memoryId: string, sessionId: string): Promise<CorrectionResult> {
        const memory = await this.active(memoryId);
        await this.repository.withTx(async (tx) => {
            await tx.recordUsage({
                id: this.id(),
                memoryId,
                sessionId,
                event: 'corrected',
                createdAt: this.now(),
            });
            await tx.updateDynamics(memoryId, {
                confidence: memory.confidencePrior,
                confidencePrior: memory.confidencePrior,
            });
        });
        return { path: 'confidence', memoryId };
    }

    /** 人工否定 needs_review：清标志，记 manual 版本。 */
    async reject(memoryId: string): Promise<CorrectionResult> {
        const memory = await this.active(memoryId);
        if (!memory.needsReview) throw new ReviewRequired();
        const latest = await this.repository.latestVersion(memoryId);
        const version = (latest?.version ?? 0) + 1;
        await this.repository.withTx(async (tx) => {
            const inserted = await tx.insertVersion({
                id: this.id(),
                memoryId,
                version,
                content: memory.content,
                conditions: memory.conditions,
                confidence: memory.confidence,
                snapshot: snapshot(memory, { needsReview: false }),
                changeReason: 'manual',
                sourceRef: memory.sourceRef,
                createdAt: this.now(),
            });
            await tx.updatePointer(memoryId, inserted.id, {}, { needsReview: false });
        });
        return { path: 'version', memoryId, version };
    }

    /** 用户改口：旧记录取代，新草稿走完整入库。 */
    async supersede(memoryId: string, draft: DistilledMemoryDraft): Promise<CorrectionResult> {
        const result: DraftIngestResult = await this.ingestor.supersedeWith(memoryId, draft);
        return { path: 'supersede', memoryId: result.memoryId };
    }

    private async active(memoryId: string): Promise<MemoryRow> {
        const memory = await this.repository.findById(memoryId);
        if (memory === undefined) throw new Error(`memory not found: ${memoryId}`);
        if (memory.status !== 'active') {
            throw new Error(`memory is not active: ${memoryId} (${memory.status})`);
        }
        return memory;
    }
}

const VERSIONED_FIELDS: readonly (keyof MemoryCachePatch)[] = [
    'type',
    'content',
    'conditions',
    'entity',
    'topic',
    'modality',
    'emotion',
    'observedAt',
    'validFrom',
    'validTo',
    'ttlHint',
    'expiresAt',
    'privacyClass',
    'classificationReason',
    'dedupKey',
];

function hasChange(memory: MemoryRow, patch: MemoryCachePatch): boolean {
    for (const field of VERSIONED_FIELDS) {
        const next = patch[field];
        if (next === undefined) continue;
        if (!sameValue(memory[field], next)) return true;
    }
    return false;
}

function sameValue(left: unknown, right: unknown): boolean {
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    return left === right;
}

function snapshot(
    memory: MemoryRow,
    patch: MemoryCachePatch & { readonly needsReview?: boolean },
): Record<string, unknown> {
    return {
        id: memory.id,
        type: patch.type ?? memory.type,
        content: patch.content ?? memory.content,
        conditions: patch.conditions ?? memory.conditions,
        entity: patch.entity ?? memory.entity,
        topic: patch.topic ?? memory.topic,
        modality: patch.modality ?? memory.modality,
        emotion: patch.emotion ?? memory.emotion,
        status: memory.status,
        confidence: memory.confidencePrior,
        importance: memory.importance,
        observed_at: (patch.observedAt ?? memory.observedAt).toISOString(),
        valid_from: (patch.validFrom ?? memory.validFrom)?.toISOString() ?? null,
        valid_to: (patch.validTo ?? memory.validTo)?.toISOString() ?? null,
        ttl_hint: patch.ttlHint ?? memory.ttlHint,
        expires_at: (patch.expiresAt ?? memory.expiresAt)?.toISOString() ?? null,
        privacy_class: patch.privacyClass ?? memory.privacyClass,
        source_session_id: memory.sourceSessionId,
        source_ref: memory.sourceRef,
        dedup_key: patch.dedupKey ?? memory.dedupKey,
        needs_review: memory.needsReview,
        reason: 'correction',
    };
}
