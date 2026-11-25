/**
 * memory/v2/ingest/writer.ts —— 蒸馏产物查重入库（实施设计 §4.4 / §4.5）。
 *
 * 四条路径：新插、实质相同跳过、版本切换（backfill）、取代（episodic 收敛）。
 * 所有“等待 embedding”都保持 job pending，不消耗 attempt_count。
 */

import { randomUUID } from 'node:crypto';
import { MEMORY_V2_BASELINE, type MemoryV2Baseline } from '../config.js';
import type {
    DistilledMemoryDraft,
    EmbeddingPort,
    EvidenceLevel,
    JobRow,
    MemoryRepository,
    MemoryRow,
    NewMemoryRow,
    SourceRef,
    SourceRefBundle,
    TtlHint,
} from '../contract.js';
import {
    compareTurnSets,
    cosineSimilarity,
    decideEpisodicBranch,
    episodicKey,
    quoteSetKey,
} from '../dedup.js';
import { locateQuote, quoteHash } from '../distill/evidence.js';
import type { DistillPipeline, DistillPlan } from '../distill/pipeline.js';
import type { ValidatedDraft } from '../distill/schema.js';

const CONFIDENCE_PRIOR: Record<EvidenceLevel, number> = {
    user_explicit: 0.9,
    behavioral: 0.7,
    llm_inferred: 0.5,
    third_party: 0.4,
};

export type IngestPath = 'insert' | 'skip' | 'version' | 'supersede' | 'wait' | 'review';

export interface DraftIngestResult {
    readonly path: IngestPath;
    readonly memoryId: string;
    readonly version?: number;
    readonly reason?: string;
}

export interface IngestOutcome {
    readonly status: 'distilled' | 'waiting' | 'failed' | 'skipped';
    readonly results: readonly DraftIngestResult[];
    readonly error?: string;
}

export interface MemoryIngestorOptions {
    readonly now?: () => Date;
    readonly id?: () => string;
    readonly baseline?: MemoryV2Baseline;
}

interface BuiltDraft {
    readonly draft: DistilledMemoryDraft;
    readonly sessionId: string;
    readonly refs: readonly SourceRef[];
    readonly bundle: SourceRefBundle;
    readonly embedding: readonly number[];
    readonly dedupKey: string;
    readonly confidence: number;
    readonly expiresAt: Date | null;
    readonly needsReview: boolean;
}

export class MemoryIngestor {
    private readonly now: () => Date;
    private readonly id: () => string;
    private readonly baseline: MemoryV2Baseline;

    constructor(
        private readonly repository: MemoryRepository,
        private readonly pipeline: DistillPipeline,
        private readonly embedding: EmbeddingPort,
        options: MemoryIngestorOptions = {},
    ) {
        this.now = options.now ?? (() => new Date());
        this.id = options.id ?? randomUUID;
        this.baseline = options.baseline ?? MEMORY_V2_BASELINE;
    }

    async ingestJob(rawJob: JobRow): Promise<IngestOutcome> {
        const job = await this.refresh(rawJob);
        const plan = await this.pipeline.prepareJob(job);
        if (plan.status === 'failed') {
            await this.pipeline.markFailed(job, plan.error ?? 'distill failed');
            return { status: 'failed', results: [], error: plan.error };
        }
        if (plan.status === 'skipped') {
            return { status: 'skipped', results: [] };
        }
        if (plan.drafts.length === 0) {
            await this.pipeline.markDistilled(job.id);
            return { status: 'distilled', results: [] };
        }
        try {
            return await this.persistDrafts(job, plan);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await this.pipeline.markFailed(job, `write_failed: ${message}`);
            return { status: 'failed', results: [], error: message };
        }
    }

    /** 顺序入库所有 pending job（M8 调度器复用）。 */
    async ingestPending(limit = Number.POSITIVE_INFINITY): Promise<IngestOutcome[]> {
        const outcomes: IngestOutcome[] = [];
        for (const kind of ['immediate', 'episodic_deferred'] as const) {
            for (const job of await this.repository.listPendingJobs(kind)) {
                if (outcomes.length >= limit) return outcomes;
                outcomes.push(await this.ingestJob(job));
            }
        }
        return outcomes;
    }

    /** 人工/上层入口：取代旧记忆（新草稿必须先过查重）。 */
    async supersedeWith(memoryId: string, draft: DistilledMemoryDraft): Promise<DraftIngestResult> {
        const old = await this.repository.findById(memoryId);
        if (old === undefined || old.status !== 'active') {
            throw new Error(`supersede requires an active memory: ${memoryId}`);
        }
        const built = await this.planFromDraft(draft, old.sourceSessionId ?? '');
        const newId = this.id();
        await this.supersede(old, newId, built);
        return { path: 'supersede', memoryId: newId };
    }

    private async persistDrafts(job: JobRow, plan: DistillPlan): Promise<IngestOutcome> {
        const results: DraftIngestResult[] = [];
        for (const item of plan.drafts) {
            const result = await this.ingestOne(job, plan, item);
            results.push(result);
            if (result.path === 'wait') {
                return { status: 'waiting', results };
            }
        }
        await this.pipeline.markDistilled(job.id);
        return { status: 'distilled', results };
    }

    private async ingestOne(
        job: JobRow,
        plan: DistillPlan,
        item: ValidatedDraft,
    ): Promise<DraftIngestResult> {
        const built = await this.build(plan, item);
        if (built.draft.type === 'episodic') {
            return this.ingestEpisodic(job, plan, built);
        }
        const existing = await this.findExisting(built);
        if (existing === undefined) return this.insert(built);
        return this.reconcile(job, existing, built);
    }

    private async findExisting(built: BuiltDraft): Promise<MemoryRow | undefined> {
        const exact = await this.repository.findActiveByKey(built.draft.type, built.dedupKey);
        if (exact.length > 0) return exact[0];
        const shared = await this.repository.scanSharedSource(built.refs, []);
        return shared[0];
    }

    private async ingestEpisodic(
        job: JobRow,
        plan: DistillPlan,
        built: BuiltDraft,
    ): Promise<DraftIngestResult> {
        const existing = await this.repository.findActiveEpisodics(job.sessionId);
        for (const old of existing) {
            const oldTurns = refTurnIds(old);
            const newTurns = plan.turns.map((turn) => turn.turnId);
            if (oldTurns.length === 0) continue;
            const relation = compareTurnSets(newTurns, oldTurns);
            if (relation === 'none' || relation === 'equal') continue;
            const diffHits = await this.diffHitsTombstone(old, plan);
            const action = decideEpisodicBranch({ relation, diffHitsTombstone: diffHits }).action;
            if (action === 'skip_and_review') {
                await this.repository.withTx(async (tx) => {
                    await tx.updateDynamics(old.id, { needsReview: true });
                });
                return { path: 'review', memoryId: old.id };
            }
            if (action === 'replace') {
                const newId = this.id();
                await this.supersede(old, newId, built);
                return { path: 'supersede', memoryId: newId };
            }
        }
        return this.insert(built);
    }

    private async diffHitsTombstone(old: MemoryRow, plan: DistillPlan): Promise<boolean> {
        // 差集是“旧有新无”：被删掉的部分是否正好落在墓碑里。
        const nextTurns = new Set(plan.turns.map((turn) => turn.turnId));
        const diff = (old.sourceRef?.refs ?? []).filter((ref) => !nextTurns.has(ref.turnId));
        if (diff.length === 0) return false;
        return this.repository.isTombstoned(diff);
    }

    private async reconcile(
        job: JobRow,
        existing: MemoryRow,
        built: BuiltDraft,
    ): Promise<DraftIngestResult> {
        if (existing.embedding === null || built.embedding.length === 0) {
            return this.waitOrFuse(job, existing, built);
        }
        const cosine = cosineSimilarity(built.embedding, existing.embedding);
        if (cosine >= this.baseline.dedupThreshold) {
            return { path: 'skip', memoryId: existing.id };
        }
        const keepKey = existing.dedupKey === built.dedupKey;
        const version = await this.switchVersion(existing, built, false, keepKey);
        return { path: 'version', memoryId: existing.id, version };
    }

    private async waitOrFuse(
        job: JobRow,
        existing: MemoryRow,
        built: BuiltDraft,
    ): Promise<DraftIngestResult> {
        const firstPendingAt = job.firstPendingAt;
        if (firstPendingAt === null) {
            await this.repository.withTx(async (tx) => {
                await tx.updateJob(job.id, { firstPendingAt: this.now() });
            });
            return { path: 'wait', memoryId: existing.id, reason: 'embedding_missing' };
        }
        if (this.now().getTime() - firstPendingAt.getTime() < this.baseline.fallbackFuseMs) {
            return { path: 'wait', memoryId: existing.id, reason: 'embedding_wait' };
        }
        const keepKey = existing.dedupKey === built.dedupKey;
        const version = await this.switchVersion(existing, built, true, keepKey);
        return { path: 'version', memoryId: existing.id, version };
    }

    private async switchVersion(
        existing: MemoryRow,
        built: BuiltDraft,
        forceReview: boolean,
        keepKey: boolean,
    ): Promise<number> {
        const latest = await this.repository.latestVersion(existing.id);
        const version = (latest?.version ?? 0) + 1;
        const cache = {
            content: built.draft.content,
            conditions: built.draft.conditions ?? null,
            entity: built.draft.entity ?? null,
            topic: built.draft.topic ?? null,
            emotion: built.draft.emotion ?? null,
            observedAt: built.draft.observedAt,
            ttlHint: built.draft.ttlHint,
            expiresAt: built.expiresAt,
            sourceSessionId: existing.sourceSessionId,
            sourceRef: built.bundle,
            classificationReason: built.draft.classificationReason,
            ...(keepKey ? {} : { dedupKey: built.dedupKey }),
        };
        await this.repository.withTx(async (tx) => {
            const inserted = await tx.insertVersion({
                id: this.id(),
                memoryId: existing.id,
                version,
                content: built.draft.content,
                conditions: built.draft.conditions ?? null,
                confidence: built.confidence,
                snapshot: snapshot(existing, { content: built.draft.content, status: 'active' }),
                changeReason: 'backfill',
                sourceRef: built.bundle,
                createdAt: this.now(),
            });
            await tx.updatePointer(existing.id, inserted.id, cache, {
                confidence: built.confidence,
                confidencePrior: built.confidence,
                importance: built.draft.importance ?? existing.importance,
                needsReview: forceReview,
            });
        });
        await this.repository.updateEmbedding(
            existing.id,
            built.embedding,
            this.embedding.modelVersion,
        );
        return version;
    }

    private async insert(built: BuiltDraft): Promise<DraftIngestResult> {
        const id = this.id();
        const row = this.row(id, built);
        await this.repository.withTx(async (tx) => {
            await tx.insertMemory(row);
            const created = await tx.insertVersion({
                id: this.id(),
                memoryId: id,
                version: 1,
                content: built.draft.content,
                conditions: built.draft.conditions ?? null,
                confidence: built.confidence,
                snapshot: snapshotFromNew(row),
                changeReason: 'distill',
                sourceRef: built.bundle,
                createdAt: this.now(),
            });
            await tx.updatePointer(
                id,
                created.id,
                {},
                {
                    confidence: built.confidence,
                    confidencePrior: built.confidence,
                    importance: built.draft.importance ?? 0.5,
                },
            );
        });
        return { path: 'insert', memoryId: id, version: 1 };
    }

    private async supersede(old: MemoryRow, newId: string, built: BuiltDraft): Promise<void> {
        const latest = await this.repository.latestVersion(old.id);
        const oldVersion = (latest?.version ?? 0) + 1;
        const row = this.row(newId, built);
        await this.repository.withTx(async (tx) => {
            await tx.insertVersion({
                id: this.id(),
                memoryId: old.id,
                version: oldVersion,
                content: old.content,
                conditions: old.conditions,
                confidence: old.confidence,
                snapshot: snapshot(old, { status: 'superseded' }),
                changeReason: 'state_transition',
                sourceRef: old.sourceRef,
                createdAt: this.now(),
            });
            await tx.updateStatus(old.id, 'superseded', { needsReview: false });
            await tx.insertMemory(row);
            const created = await tx.insertVersion({
                id: this.id(),
                memoryId: newId,
                version: 1,
                content: built.draft.content,
                conditions: built.draft.conditions ?? null,
                confidence: built.confidence,
                snapshot: snapshotFromNew(row),
                changeReason: 'distill',
                sourceRef: built.bundle,
                createdAt: this.now(),
            });
            await tx.updatePointer(
                newId,
                created.id,
                {},
                {
                    confidence: built.confidence,
                    confidencePrior: built.confidence,
                    importance: built.draft.importance ?? 0.5,
                },
            );
            await tx.updateStatus(old.id, 'superseded', { supersededBy: newId });
        });
    }

    private row(id: string, built: BuiltDraft): NewMemoryRow {
        return {
            id,
            type: built.draft.type,
            content: built.draft.content,
            conditions: built.draft.conditions ?? null,
            entity: built.draft.entity ?? null,
            topic: built.draft.topic ?? null,
            emotion: built.draft.emotion ?? null,
            observedAt: built.draft.observedAt,
            ttlHint: built.draft.ttlHint,
            expiresAt: built.expiresAt,
            sourceSessionId: built.sessionId,
            sourceRef: built.bundle,
            confidence: built.confidence,
            confidencePrior: built.confidence,
            importance: built.draft.importance ?? 0.5,
            needsReview: built.needsReview,
            classificationReason: built.draft.classificationReason,
            embedding: built.embedding,
            embeddingModelVersion: this.embedding.modelVersion,
            capturedAt: this.now(),
            dedupKey: built.dedupKey,
        };
    }

    private async build(plan: DistillPlan, item: ValidatedDraft): Promise<BuiltDraft> {
        const draft = item.draft;
        const refs = this.sourceRefs(plan, draft);
        const dedupKey =
            draft.type === 'episodic'
                ? episodicKey(
                      plan.sessionId,
                      plan.turns.map((turn) => turn.turnId),
                  )
                : quoteSetKey(refs);
        const embedding = await this.embedding.embed(embeddingText(draft), 'document');
        return {
            draft,
            sessionId: plan.sessionId,
            refs,
            bundle: {
                refs,
                distill: { model: plan.model, promptVersion: plan.promptVersion },
            },
            embedding,
            dedupKey,
            confidence: CONFIDENCE_PRIOR[draft.evidenceLevel],
            expiresAt: this.expiresAt(draft.ttlHint, draft.observedAt),
            needsReview: item.needsReview,
        };
    }

    private sourceRefs(plan: DistillPlan, draft: DistilledMemoryDraft): SourceRef[] {
        if (draft.type === 'episodic') {
            return plan.turns.map((turn) => {
                const context = plan.context.get(turn.turnId);
                return {
                    archivePath: context?.archivePath ?? '',
                    lineNo: context?.lineNo ?? 0,
                    turnId: turn.turnId,
                    charRange: [0, Array.from(turn.text).length] as const,
                    quoteHash: quoteHash(turn.text),
                };
            });
        }
        return draft.evidence.map((evidence) => {
            const context = plan.context.get(evidence.turnId);
            const text = context?.text ?? '';
            const located = locateQuote(text, evidence.quote);
            return {
                archivePath: context?.archivePath ?? '',
                lineNo: context?.lineNo ?? 0,
                turnId: evidence.turnId,
                ...(located !== undefined ? { charRange: located.charRange } : {}),
                quoteHash: quoteHash(evidence.quote),
            };
        });
    }

    private expiresAt(ttlHint: TtlHint, observedAt: Date): Date | null {
        const days =
            ttlHint === 'days'
                ? this.baseline.ttlDays.days
                : ttlHint === 'weeks'
                  ? this.baseline.ttlDays.weeks
                  : ttlHint === 'months'
                    ? this.baseline.ttlDays.months
                    : null;
        if (days === null) return null;
        return new Date(observedAt.getTime() + days * 86_400_000);
    }

    private async planFromDraft(
        draft: DistilledMemoryDraft,
        sessionId: string,
    ): Promise<BuiltDraft> {
        const refs = draft.evidence.map((evidence) => ({
            archivePath: '',
            lineNo: 0,
            turnId: evidence.turnId,
            quoteHash: quoteHash(evidence.quote),
        }));
        const embedding = await this.embedding.embed(embeddingText(draft), 'document');
        return {
            draft,
            sessionId,
            refs,
            bundle: { refs },
            embedding,
            dedupKey:
                draft.type === 'episodic'
                    ? episodicKey(
                          sessionId,
                          refs.map((ref) => ref.turnId),
                      )
                    : quoteSetKey(refs),
            confidence: CONFIDENCE_PRIOR[draft.evidenceLevel],
            expiresAt: this.expiresAt(draft.ttlHint, draft.observedAt),
            needsReview: false,
        };
    }

    private async refresh(job: JobRow): Promise<JobRow> {
        const jobs = await this.repository.listJobsBySession(job.sessionId);
        return jobs.find((item) => item.id === job.id) ?? job;
    }
}

function refTurnIds(memory: MemoryRow): string[] {
    return memory.sourceRef?.refs.map((ref) => ref.turnId).filter((id) => id.length > 0) ?? [];
}

function embeddingText(draft: DistilledMemoryDraft): string {
    return draft.conditions === undefined ? draft.content : `${draft.content}\n${draft.conditions}`;
}

function snapshot(memory: MemoryRow, overrides: Record<string, unknown>): Record<string, unknown> {
    return {
        id: memory.id,
        type: memory.type,
        content: memory.content,
        conditions: memory.conditions,
        entity: memory.entity,
        topic: memory.topic,
        modality: memory.modality,
        emotion: memory.emotion,
        status: memory.status,
        confidence: memory.confidence,
        importance: memory.importance,
        observed_at: memory.observedAt.toISOString(),
        valid_from: memory.validFrom?.toISOString() ?? null,
        valid_to: memory.validTo?.toISOString() ?? null,
        ttl_hint: memory.ttlHint,
        expires_at: memory.expiresAt?.toISOString() ?? null,
        privacy_class: memory.privacyClass,
        source_session_id: memory.sourceSessionId,
        source_ref: memory.sourceRef,
        dedup_key: memory.dedupKey,
        ...overrides,
    };
}

function snapshotFromNew(row: NewMemoryRow): Record<string, unknown> {
    return {
        id: row.id,
        type: row.type,
        content: row.content,
        conditions: row.conditions ?? null,
        entity: row.entity ?? null,
        topic: row.topic ?? null,
        modality: row.modality ?? null,
        emotion: row.emotion ?? null,
        status: row.status ?? 'active',
        confidence: row.confidence,
        importance: row.importance ?? 0.5,
        observed_at: row.observedAt.toISOString(),
        valid_from: row.validFrom?.toISOString() ?? null,
        valid_to: row.validTo?.toISOString() ?? null,
        ttl_hint: row.ttlHint ?? null,
        expires_at: row.expiresAt?.toISOString() ?? null,
        privacy_class: row.privacyClass ?? 'standard',
        source_session_id: row.sourceSessionId ?? null,
        source_ref: row.sourceRef ?? null,
        dedup_key: row.dedupKey ?? null,
    };
}

export type { BuiltDraft };
