/**
 * memory/v2/pglite/repository.ts —— 五表仓储（PGlite 实现）。
 *
 * 边界：
 * - 读操作走串行队列；事务内不得回调本对象（会死锁），所需读必须在开事务前完成。
 * - 列名映射只在本文件发生；上层只见 domain 对象（camelCase）。
 * - JSONB / vector / timestamptz 的参数格式在此统一，避免调用方各自序列化。
 */

import type {
    ChangeReason,
    DeletionLogRow,
    DistillKind,
    DynamicsPatch,
    JobPatch,
    JobRow,
    MemoryCachePatch,
    MemoryRepository,
    MemoryRow,
    MemoryStatus,
    MemoryTx,
    MemoryType,
    MemoryVersionRow,
    Modality,
    NearestMemoryRow,
    NewDeletionLogRow,
    NewJobRow,
    NewMemoryRow,
    NewUsageRow,
    NewVersionRow,
    PrivacyClass,
    SourceRef,
    SourceRefBundle,
    TombstoneSource,
    TtlHint,
    UsageRow,
} from '../contract.js';
import { sourcesIntersect } from '../deletion.js';
import type { MemoryDatabase, MemoryDbTx } from './client.js';

// ---------------------------------------------------------------------------
// 参数/结果序列化
// ---------------------------------------------------------------------------

const MEMORY_COLUMNS = [
    'id',
    'user_id',
    'type',
    'content',
    'conditions',
    'entity',
    'topic',
    'modality',
    'emotion',
    'status',
    'current_version_id',
    'superseded_by',
    'confidence',
    'importance',
    'injection_blocked',
    'observed_at',
    'valid_from',
    'valid_to',
    'ttl_hint',
    'expires_at',
    'source_session_id',
    'source_ref',
    'privacy_class',
    'needs_review',
    'classification_reason',
    'embedding',
    'embedding_model_version',
    'captured_at',
    'updated_at',
    'dedup_key',
    'confidence_prior',
    'last_decay_checkpoint',
] as const;

const MEMORY_SELECT = MEMORY_COLUMNS.join(', ');

interface RawMemoryRow {
    readonly id: string;
    readonly type: string;
    readonly content: string;
    readonly conditions: string | null;
    readonly entity: string | null;
    readonly topic: string | null;
    readonly modality: string | null;
    readonly emotion: string | null;
    readonly status: string;
    readonly current_version_id: string | null;
    readonly superseded_by: string | null;
    readonly confidence: number;
    readonly confidence_prior: number;
    readonly importance: number;
    readonly injection_blocked: boolean;
    readonly observed_at: string | Date;
    readonly valid_from: string | Date | null;
    readonly valid_to: string | Date | null;
    readonly ttl_hint: string | null;
    readonly expires_at: string | Date | null;
    readonly source_session_id: string | null;
    readonly source_ref: unknown;
    readonly privacy_class: string;
    readonly needs_review: boolean;
    readonly classification_reason: string | null;
    readonly embedding: unknown;
    readonly embedding_model_version: string | null;
    readonly captured_at: string | Date | null;
    readonly updated_at: string | Date | null;
    readonly dedup_key: string | null;
    readonly last_decay_checkpoint: string | Date | null;
}

interface RawVersionRow {
    readonly id: string;
    readonly memory_id: string;
    readonly version: number;
    readonly content: string;
    readonly conditions: string | null;
    readonly confidence: number | null;
    readonly snapshot: unknown;
    readonly change_reason: string;
    readonly source_ref: unknown;
    readonly created_at: string | Date | null;
}

interface RawUsageRow {
    readonly id: string;
    readonly memory_id: string;
    readonly session_id: string | null;
    readonly event: string;
    readonly created_at: string | Date | null;
}

interface RawJobRow {
    readonly id: string;
    readonly session_id: string;
    readonly archive_path: string;
    readonly line_start: number;
    readonly line_end: number;
    readonly turn_ids: unknown;
    readonly distill_kind: string;
    readonly status: string;
    readonly attempt_count: number;
    readonly last_error: string | null;
    readonly distilled_at: string | Date | null;
    readonly created_at: string | Date | null;
    readonly first_pending_at: string | Date | null;
}

interface RawDeletionRow {
    readonly id: string;
    readonly scope_type: string;
    readonly scope_value: string | null;
    readonly sources: unknown;
    readonly lines_removed: number | null;
    readonly loss_flag: boolean;
    readonly requested_at: string | Date | null;
}

function asDate(value: string | Date | null | undefined): Date | null {
    if (value === null || value === undefined) return null;
    return value instanceof Date ? value : new Date(value);
}

function requiredDate(value: string | Date): Date {
    return value instanceof Date ? value : new Date(value);
}

function toParam(value: Date | null | undefined): string | null {
    if (value === null || value === undefined) return null;
    return value.toISOString();
}

function parseVector(value: unknown): readonly number[] | null {
    if (value === null || value === undefined) return null;
    if (Array.isArray(value)) return value.map((item) => Number(item));
    if (typeof value === 'string') {
        const parsed = JSON.parse(value) as unknown;
        return Array.isArray(parsed) ? parsed.map((item) => Number(item)) : null;
    }
    return null;
}

function vectorToParam(vector: readonly number[] | null | undefined): string | null {
    if (vector === null || vector === undefined) return null;
    return `[${vector.join(',')}]`;
}

function parseJson(value: unknown): unknown {
    if (typeof value === 'string') return JSON.parse(value);
    return value;
}

function mapSourceRef(raw: unknown): SourceRef {
    const item = raw as Record<string, unknown>;
    const range = item.char_range;
    return {
        archivePath: String(item.archive_path ?? ''),
        lineNo: Number(item.line_no ?? 0),
        turnId: String(item.turn_id ?? ''),
        ...(Array.isArray(range)
            ? { charRange: [Number(range[0]), Number(range[1])] as const }
            : {}),
        quoteHash: String(item.quote_hash ?? ''),
    };
}

function mapSourceBundle(raw: unknown): SourceRefBundle | null {
    if (raw === null || raw === undefined) return null;
    const value = parseJson(raw) as Record<string, unknown>;
    const refs = Array.isArray(value.refs) ? value.refs.map(mapSourceRef) : [];
    const distill = value.distill as Record<string, unknown> | undefined;
    const legacy = value.legacy as Record<string, unknown> | undefined;
    return {
        refs,
        ...(distill !== undefined
            ? {
                  distill: {
                      model: String(distill.model ?? ''),
                      promptVersion: String(distill.prompt_version ?? ''),
                  },
              }
            : {}),
        ...(legacy !== undefined
            ? { legacy: { store: String(legacy.store ?? ''), id: String(legacy.id ?? '') } }
            : {}),
    };
}

function bundleToJson(bundle: SourceRefBundle | null | undefined): string | null {
    if (bundle === null || bundle === undefined) return null;
    return JSON.stringify({
        refs: bundle.refs.map((ref) => ({
            archive_path: ref.archivePath,
            line_no: ref.lineNo,
            turn_id: ref.turnId,
            ...(ref.charRange !== undefined ? { char_range: ref.charRange } : {}),
            quote_hash: ref.quoteHash,
        })),
        ...(bundle.distill !== undefined
            ? {
                  distill: {
                      model: bundle.distill.model,
                      prompt_version: bundle.distill.promptVersion,
                  },
              }
            : {}),
        ...(bundle.legacy !== undefined ? { legacy: bundle.legacy } : {}),
    });
}

function mapMemoryRow(raw: RawMemoryRow): MemoryRow {
    return {
        id: raw.id,
        type: raw.type as MemoryType,
        content: raw.content,
        conditions: raw.conditions,
        entity: raw.entity,
        topic: raw.topic,
        modality: raw.modality as Modality | null,
        emotion: raw.emotion,
        status: raw.status as MemoryStatus,
        currentVersionId: raw.current_version_id,
        supersededBy: raw.superseded_by,
        confidence: Number(raw.confidence),
        confidencePrior: Number(raw.confidence_prior),
        importance: Number(raw.importance),
        injectionBlocked: raw.injection_blocked,
        observedAt: requiredDate(raw.observed_at),
        validFrom: asDate(raw.valid_from),
        validTo: asDate(raw.valid_to),
        ttlHint: raw.ttl_hint as TtlHint | null,
        expiresAt: asDate(raw.expires_at),
        sourceSessionId: raw.source_session_id,
        sourceRef: mapSourceBundle(raw.source_ref),
        privacyClass: raw.privacy_class as PrivacyClass,
        needsReview: raw.needs_review,
        classificationReason: raw.classification_reason,
        embedding: parseVector(raw.embedding),
        embeddingModelVersion: raw.embedding_model_version,
        capturedAt: asDate(raw.captured_at),
        updatedAt: asDate(raw.updated_at),
        dedupKey: raw.dedup_key,
        lastDecayCheckpoint:
            raw.last_decay_checkpoint === null
                ? null
                : new Date(raw.last_decay_checkpoint).toISOString().slice(0, 10),
    };
}

function mapVersionRow(raw: RawVersionRow): MemoryVersionRow {
    return {
        id: raw.id,
        memoryId: raw.memory_id,
        version: Number(raw.version),
        content: raw.content,
        conditions: raw.conditions,
        confidence: raw.confidence === null ? null : Number(raw.confidence),
        snapshot: (parseJson(raw.snapshot) ?? {}) as Record<string, unknown>,
        changeReason: raw.change_reason as ChangeReason,
        sourceRef: mapSourceBundle(raw.source_ref),
        createdAt: asDate(raw.created_at),
    };
}

function mapUsageRow(raw: RawUsageRow): UsageRow {
    return {
        id: raw.id,
        memoryId: raw.memory_id,
        sessionId: raw.session_id,
        event: raw.event as UsageRow['event'],
        createdAt: asDate(raw.created_at),
    };
}

function mapJobRow(raw: RawJobRow): JobRow {
    return {
        id: raw.id,
        sessionId: raw.session_id,
        archivePath: raw.archive_path,
        lineStart: Number(raw.line_start),
        lineEnd: Number(raw.line_end),
        turnIds: Array.isArray(parseJson(raw.turn_ids))
            ? (parseJson(raw.turn_ids) as string[])
            : [],
        distillKind: raw.distill_kind as DistillKind,
        status: raw.status as JobRow['status'],
        attemptCount: Number(raw.attempt_count),
        lastError: raw.last_error,
        distilledAt: asDate(raw.distilled_at),
        createdAt: asDate(raw.created_at),
        firstPendingAt: asDate(raw.first_pending_at),
    };
}

function mapDeletionRow(raw: RawDeletionRow): DeletionLogRow {
    const sources = parseJson(raw.sources);
    return {
        id: raw.id,
        scopeType: raw.scope_type as DeletionLogRow['scopeType'],
        scopeValue: raw.scope_value,
        sources: (Array.isArray(sources) ? sources : []) as TombstoneSource[],
        linesRemoved: raw.lines_removed === null ? null : Number(raw.lines_removed),
        lossFlag: raw.loss_flag,
        requestedAt: asDate(raw.requested_at),
    };
}

function placeholders(count: number, offset = 0): string {
    return Array.from({ length: count }, (_, index) => `$${offset + index + 1}`).join(', ');
}

// ---------------------------------------------------------------------------
// 事务写原语
// ---------------------------------------------------------------------------

class PgliteMemoryTx implements MemoryTx {
    constructor(
        private readonly tx: MemoryDbTx,
        private readonly now: () => Date,
    ) {}

    async insertMemory(row: NewMemoryRow): Promise<void> {
        const capturedAt = row.capturedAt ?? this.now();
        const params: unknown[] = [
            row.id,
            'local',
            row.type,
            row.content,
            row.conditions ?? null,
            row.entity ?? null,
            row.topic ?? null,
            row.modality ?? null,
            row.emotion ?? null,
            row.status ?? 'active',
            null,
            null,
            row.confidence,
            row.importance ?? 0.5,
            row.injectionBlocked ?? false,
            toParam(row.observedAt),
            toParam(row.validFrom ?? null),
            toParam(row.validTo ?? null),
            row.ttlHint ?? null,
            toParam(row.expiresAt ?? null),
            row.sourceSessionId ?? null,
            bundleToJson(row.sourceRef ?? null),
            row.privacyClass ?? 'standard',
            row.needsReview ?? false,
            row.classificationReason ?? null,
            vectorToParam(row.embedding ?? null),
            row.embeddingModelVersion ?? null,
            toParam(capturedAt),
            toParam(this.now()),
            row.dedupKey ?? null,
            row.confidencePrior,
            null,
        ];
        await this.tx.query(
            `INSERT INTO memories (${MEMORY_SELECT})
             VALUES (${placeholders(params.length)})`,
            params,
        );
    }

    async insertVersion(row: NewVersionRow): Promise<MemoryVersionRow> {
        const createdAt = row.createdAt ?? this.now();
        await this.tx.query(
            `INSERT INTO memory_versions
             (id, memory_id, version, content, conditions, confidence, snapshot,
              change_reason, source_ref, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10)`,
            [
                row.id,
                row.memoryId,
                row.version,
                row.content,
                row.conditions ?? null,
                row.confidence ?? null,
                JSON.stringify(row.snapshot),
                row.changeReason,
                bundleToJson(row.sourceRef ?? null),
                toParam(createdAt),
            ],
        );
        return {
            id: row.id,
            memoryId: row.memoryId,
            version: row.version,
            content: row.content,
            conditions: row.conditions ?? null,
            confidence: row.confidence ?? null,
            snapshot: row.snapshot,
            changeReason: row.changeReason,
            sourceRef: row.sourceRef ?? null,
            createdAt,
        };
    }

    async updatePointer(
        memoryId: string,
        versionId: string,
        cache: MemoryCachePatch,
        dynamics?: DynamicsPatch,
    ): Promise<void> {
        const sets = ['current_version_id = $2', 'updated_at = $3'];
        const params: unknown[] = [memoryId, versionId, toParam(this.now())];

        const assign = (column: string, value: unknown, cast?: string): void => {
            params.push(value);
            sets.push(`${column} = $${params.length}${cast !== undefined ? `::${cast}` : ''}`);
        };
        this.appendCacheSet(cache, assign);
        this.appendDynamicsSet(dynamics, assign);

        await this.tx.query(`UPDATE memories SET ${sets.join(', ')} WHERE id = $1`, params);
    }

    async updateDynamics(memoryId: string, patch: DynamicsPatch): Promise<void> {
        const sets: string[] = ['updated_at = $2'];
        const params: unknown[] = [memoryId, toParam(this.now())];
        const assign = (column: string, value: unknown, cast?: string): void => {
            params.push(value);
            sets.push(`${column} = $${params.length}${cast !== undefined ? `::${cast}` : ''}`);
        };
        this.appendDynamicsSet(patch, assign);
        await this.tx.query(`UPDATE memories SET ${sets.join(', ')} WHERE id = $1`, params);
    }

    async updateStatus(
        memoryId: string,
        status: MemoryStatus,
        opts: { readonly supersededBy?: string | null; readonly needsReview?: boolean } = {},
    ): Promise<void> {
        const sets: string[] = ['status = $2', 'updated_at = $3'];
        const params: unknown[] = [memoryId, status, toParam(this.now())];
        if (opts.supersededBy !== undefined) {
            params.push(opts.supersededBy);
            sets.push(`superseded_by = $${params.length}`);
        }
        if (opts.needsReview !== undefined) {
            params.push(opts.needsReview);
            sets.push(`needs_review = $${params.length}`);
        }
        await this.tx.query(`UPDATE memories SET ${sets.join(', ')} WHERE id = $1`, params);
    }

    async recordUsage(row: NewUsageRow): Promise<void> {
        await this.tx.query(
            `INSERT INTO memory_usage (id, memory_id, session_id, event, created_at)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT DO NOTHING`,
            [row.id, row.memoryId, row.sessionId ?? null, row.event, toParam(row.createdAt)],
        );
    }

    async insertJob(row: NewJobRow): Promise<void> {
        await this.tx.query(
            `INSERT INTO ingestion_jobs
             (id, session_id, archive_path, line_start, line_end, turn_ids, distill_kind,
              status, attempt_count, created_at)
             VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,0,$9)`,
            [
                row.id,
                row.sessionId,
                row.archivePath,
                row.lineStart,
                row.lineEnd,
                JSON.stringify(row.turnIds),
                row.distillKind,
                row.status ?? 'pending',
                toParam(row.createdAt),
            ],
        );
    }

    async updateJob(id: string, patch: JobPatch): Promise<void> {
        const sets: string[] = [];
        const params: unknown[] = [id];
        const assign = (column: string, value: unknown, cast?: string): void => {
            params.push(value);
            sets.push(`${column} = $${params.length}${cast !== undefined ? `::${cast}` : ''}`);
        };
        if (patch.status !== undefined) assign('status', patch.status);
        if (patch.attemptCount !== undefined) assign('attempt_count', patch.attemptCount);
        if (patch.lastError !== undefined) assign('last_error', patch.lastError);
        if (patch.distilledAt !== undefined) assign('distilled_at', toParam(patch.distilledAt));
        if (patch.firstPendingAt !== undefined) {
            assign('first_pending_at', toParam(patch.firstPendingAt));
        }
        if (patch.lineStart !== undefined) assign('line_start', patch.lineStart);
        if (patch.lineEnd !== undefined) assign('line_end', patch.lineEnd);
        if (patch.turnIds !== undefined) {
            assign('turn_ids', JSON.stringify(patch.turnIds), 'jsonb');
        }
        if (sets.length === 0) return;
        await this.tx.query(`UPDATE ingestion_jobs SET ${sets.join(', ')} WHERE id = $1`, params);
    }

    async deleteMemory(id: string): Promise<void> {
        await this.tx.query('DELETE FROM memories WHERE id = $1', [id]);
    }

    async insertDeletionLog(row: NewDeletionLogRow): Promise<void> {
        await this.tx.query(
            `INSERT INTO deletion_log
             (id, scope_type, scope_value, sources, lines_removed, loss_flag, requested_at)
             VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7)`,
            [
                row.id,
                row.scopeType,
                row.scopeValue ?? null,
                JSON.stringify(row.sources),
                row.linesRemoved ?? null,
                row.lossFlag ?? false,
                toParam(row.requestedAt),
            ],
        );
    }

    private appendCacheSet(
        cache: MemoryCachePatch,
        assign: (column: string, value: unknown, cast?: string) => void,
    ): void {
        if (cache.type !== undefined) assign('type', cache.type);
        if (cache.content !== undefined) assign('content', cache.content);
        if (cache.conditions !== undefined) assign('conditions', cache.conditions);
        if (cache.entity !== undefined) assign('entity', cache.entity);
        if (cache.topic !== undefined) assign('topic', cache.topic);
        if (cache.modality !== undefined) assign('modality', cache.modality);
        if (cache.emotion !== undefined) assign('emotion', cache.emotion);
        if (cache.status !== undefined) assign('status', cache.status);
        if (cache.supersededBy !== undefined) assign('superseded_by', cache.supersededBy);
        if (cache.observedAt !== undefined) assign('observed_at', toParam(cache.observedAt));
        if (cache.validFrom !== undefined) assign('valid_from', toParam(cache.validFrom));
        if (cache.validTo !== undefined) assign('valid_to', toParam(cache.validTo));
        if (cache.ttlHint !== undefined) assign('ttl_hint', cache.ttlHint);
        if (cache.expiresAt !== undefined) assign('expires_at', toParam(cache.expiresAt));
        if (cache.sourceSessionId !== undefined) {
            assign('source_session_id', cache.sourceSessionId);
        }
        if (cache.sourceRef !== undefined) {
            assign('source_ref', bundleToJson(cache.sourceRef), 'jsonb');
        }
        if (cache.privacyClass !== undefined) assign('privacy_class', cache.privacyClass);
        if (cache.classificationReason !== undefined) {
            assign('classification_reason', cache.classificationReason);
        }
        if (cache.dedupKey !== undefined) assign('dedup_key', cache.dedupKey);
    }

    private appendDynamicsSet(
        patch: DynamicsPatch | undefined,
        assign: (column: string, value: unknown, cast?: string) => void,
    ): void {
        if (patch === undefined) return;
        if (patch.confidence !== undefined) assign('confidence', patch.confidence);
        if (patch.confidencePrior !== undefined) {
            assign('confidence_prior', patch.confidencePrior);
        }
        if (patch.importance !== undefined) assign('importance', patch.importance);
        if (patch.injectionBlocked !== undefined) {
            assign('injection_blocked', patch.injectionBlocked);
        }
        if (patch.needsReview !== undefined) assign('needs_review', patch.needsReview);
        if (patch.lastDecayCheckpoint !== undefined) {
            assign('last_decay_checkpoint', patch.lastDecayCheckpoint, 'date');
        }
    }
}

// ---------------------------------------------------------------------------
// 仓储
// ---------------------------------------------------------------------------

export class PgliteMemoryRepository implements MemoryRepository {
    constructor(
        private readonly db: MemoryDatabase,
        private readonly now: () => Date = () => new Date(),
    ) {}

    withTx<T>(fn: (tx: MemoryTx) => Promise<T>): Promise<T> {
        return this.db.transaction((tx) => fn(new PgliteMemoryTx(tx, this.now)));
    }

    async findById(id: string): Promise<MemoryRow | undefined> {
        const rows = await this.db.query<RawMemoryRow>(
            `SELECT ${MEMORY_SELECT} FROM memories WHERE id = $1`,
            [id],
        );
        const row = rows[0];
        return row === undefined ? undefined : mapMemoryRow(row);
    }

    async findActiveByKey(type: MemoryType, dedupKey: string): Promise<MemoryRow[]> {
        const rows = await this.db.query<RawMemoryRow>(
            `SELECT ${MEMORY_SELECT} FROM memories
             WHERE type = $1 AND dedup_key = $2 AND status = 'active'`,
            [type, dedupKey],
        );
        return rows.map(mapMemoryRow);
    }

    async findActiveEpisodics(sessionId: string): Promise<MemoryRow[]> {
        const rows = await this.db.query<RawMemoryRow>(
            `SELECT ${MEMORY_SELECT} FROM memories
             WHERE source_session_id = $1 AND type = 'episodic' AND status = 'active'
             ORDER BY observed_at ASC, id ASC`,
            [sessionId],
        );
        return rows.map(mapMemoryRow);
    }

    async listActive(limit = 1000): Promise<MemoryRow[]> {
        const rows = await this.db.query<RawMemoryRow>(
            `SELECT ${MEMORY_SELECT} FROM memories WHERE status = 'active'
             ORDER BY observed_at DESC, id ASC LIMIT $1`,
            [limit],
        );
        return rows.map(mapMemoryRow);
    }

    async listActiveBySession(sessionId: string): Promise<MemoryRow[]> {
        const rows = await this.db.query<RawMemoryRow>(
            `SELECT ${MEMORY_SELECT} FROM memories
             WHERE source_session_id = $1 AND status = 'active'`,
            [sessionId],
        );
        return rows.map(mapMemoryRow);
    }

    async listActiveByEntity(entity: string): Promise<MemoryRow[]> {
        const rows = await this.db.query<RawMemoryRow>(
            `SELECT ${MEMORY_SELECT} FROM memories WHERE entity = $1 AND status = 'active'`,
            [entity],
        );
        return rows.map(mapMemoryRow);
    }

    async listBySession(sessionId: string): Promise<MemoryRow[]> {
        const rows = await this.db.query<RawMemoryRow>(
            'SELECT * FROM memories WHERE source_session_id = $1 ORDER BY observed_at DESC, id ASC',
            [sessionId],
        );
        return rows.map(mapMemoryRow);
    }

    async listByEntity(entity: string): Promise<MemoryRow[]> {
        const rows = await this.db.query<RawMemoryRow>(
            'SELECT * FROM memories WHERE entity = $1 ORDER BY observed_at DESC, id ASC',
            [entity],
        );
        return rows.map(mapMemoryRow);
    }

    async listAllMemories(): Promise<MemoryRow[]> {
        const rows = await this.db.query<RawMemoryRow>(
            'SELECT * FROM memories ORDER BY observed_at DESC, id ASC',
        );
        return rows.map(mapMemoryRow);
    }

    async listReview(): Promise<MemoryRow[]> {
        const rows = await this.db.query<RawMemoryRow>(
            `SELECT ${MEMORY_SELECT} FROM memories
             WHERE needs_review = true AND status <> 'superseded'
             ORDER BY observed_at ASC, id ASC`,
        );
        return rows.map(mapMemoryRow);
    }

    async listNearest(
        embedding: readonly number[],
        limit: number,
        modelVersion?: string,
    ): Promise<NearestMemoryRow[]> {
        const rows = await this.db.query<RawMemoryRow & { cosine: number }>(
            `SELECT ${MEMORY_SELECT}, 1 - (embedding <=> $1::vector(768)) AS cosine
             FROM memories
             WHERE status = 'active' AND injection_blocked = false AND embedding IS NOT NULL
               AND ($3::text IS NULL OR embedding_model_version = $3)
             ORDER BY embedding <=> $1::vector(768)
             LIMIT $2`,
            [vectorToParam(embedding), limit, modelVersion ?? null],
        );
        return rows.map((row) => ({ ...mapMemoryRow(row), cosine: Number(row.cosine) }));
    }

    async listMissingEmbeddings(modelVersion: string): Promise<MemoryRow[]> {
        const rows = await this.db.query<RawMemoryRow>(
            `SELECT ${MEMORY_SELECT} FROM memories
             WHERE status = 'active'
               AND (embedding IS NULL OR embedding_model_version IS DISTINCT FROM $1)`,
            [modelVersion],
        );
        return rows.map(mapMemoryRow);
    }

    async scanSharedSource(
        refs: readonly SourceRef[],
        excludeIds: readonly string[],
    ): Promise<MemoryRow[]> {
        if (refs.length === 0) return [];
        const rows = await this.db.query<RawMemoryRow>(
            `SELECT ${MEMORY_SELECT} FROM memories
             WHERE status = 'active' AND source_ref IS NOT NULL AND dedup_key IS NOT NULL`,
        );
        return rows
            .map(mapMemoryRow)
            .filter((row) => !excludeIds.includes(row.id))
            .filter((row) => row.sourceRef !== null)
            .filter((row) => sourcesIntersect(row.sourceRef?.refs ?? [], refsAsSources(refs)));
    }

    async isTombstoned(refs: readonly SourceRef[]): Promise<boolean> {
        if (refs.length === 0) return false;
        const logs = await this.listDeletionLogs();
        return logs.some((log) => sourcesIntersect(refs, log.sources));
    }

    async latestVersion(memoryId: string): Promise<MemoryVersionRow | undefined> {
        const rows = await this.db.query<RawVersionRow>(
            `SELECT * FROM memory_versions WHERE memory_id = $1
             ORDER BY version DESC LIMIT 1`,
            [memoryId],
        );
        const row = rows[0];
        return row === undefined ? undefined : mapVersionRow(row);
    }

    async listVersions(memoryId: string): Promise<MemoryVersionRow[]> {
        const rows = await this.db.query<RawVersionRow>(
            `SELECT * FROM memory_versions WHERE memory_id = $1 ORDER BY version ASC`,
            [memoryId],
        );
        return rows.map(mapVersionRow);
    }

    async listUsage(memoryId: string): Promise<UsageRow[]> {
        const rows = await this.db.query<RawUsageRow>(
            `SELECT * FROM memory_usage WHERE memory_id = $1
             ORDER BY created_at ASC, id ASC`,
            [memoryId],
        );
        return rows.map(mapUsageRow);
    }

    async updateEmbedding(
        memoryId: string,
        embedding: readonly number[],
        modelVersion: string,
    ): Promise<void> {
        await this.db.query(
            `UPDATE memories SET embedding = $2::vector(768),
             embedding_model_version = $3, updated_at = $4
             WHERE id = $1`,
            [memoryId, vectorToParam(embedding), modelVersion, toParam(this.now())],
        );
    }

    async recordDecay(memoryId: string, day: string, confidence: number): Promise<boolean> {
        const rows = await this.db.query<{ id: string }>(
            `UPDATE memories SET confidence = $3, last_decay_checkpoint = $2::date,
             updated_at = $4
             WHERE id = $1 AND status = 'active'
               AND (last_decay_checkpoint IS NULL OR last_decay_checkpoint < $2::date)
             RETURNING id`,
            [memoryId, day, confidence, toParam(this.now())],
        );
        return rows.length > 0;
    }

    async repairOrphanPointers(): Promise<number> {
        const rows = await this.db.query<{ id: string }>(
            `UPDATE memories m SET current_version_id = v.id
             FROM (
               SELECT DISTINCT ON (memory_id) memory_id, id
               FROM memory_versions
               ORDER BY memory_id, version DESC
             ) v
             WHERE m.id = v.memory_id AND m.current_version_id IS NULL
             RETURNING m.id`,
        );
        return rows.length;
    }

    async listPendingJobs(kind?: DistillKind): Promise<JobRow[]> {
        const rows =
            kind === undefined
                ? await this.db.query<RawJobRow>(
                      "SELECT * FROM ingestion_jobs WHERE status = 'pending' ORDER BY created_at ASC, id ASC",
                  )
                : await this.db.query<RawJobRow>(
                      "SELECT * FROM ingestion_jobs WHERE status = 'pending' AND distill_kind = $1 ORDER BY created_at ASC, id ASC",
                      [kind],
                  );
        return rows.map(mapJobRow);
    }

    async listJobsBySession(sessionId: string): Promise<JobRow[]> {
        const rows = await this.db.query<RawJobRow>(
            `SELECT * FROM ingestion_jobs WHERE session_id = $1
             ORDER BY created_at ASC, id ASC`,
            [sessionId],
        );
        return rows.map(mapJobRow);
    }

    async listDeletionLogs(): Promise<DeletionLogRow[]> {
        const rows = await this.db.query<RawDeletionRow>(
            'SELECT * FROM deletion_log ORDER BY requested_at ASC, id ASC',
        );
        return rows.map(mapDeletionRow);
    }

    async deleteMemories(ids: readonly string[]): Promise<number> {
        if (ids.length === 0) return 0;
        const rows = await this.db.query<{ id: string }>(
            `DELETE FROM memories WHERE id IN (${ids.map((_, index) => `$${index + 1}`).join(', ')})
             RETURNING id`,
            [...ids],
        );
        return rows.length;
    }

    async close(): Promise<void> {
        await this.db.close();
    }
}

/** 把 refs 直接转为墓碑源，供共用交集实现（quote_hash + 行号）。 */
function refsAsSources(refs: readonly SourceRef[]): TombstoneSource[] {
    return refs.map((ref) => ({
        archive_path: ref.archivePath,
        line_no: ref.lineNo,
        quote_hash: ref.quoteHash,
    }));
}
