/**
 * memory/v2/migrate.ts —— V1 `memory_items` → V2 五表的一次性导入。
 *
 * 口径见实施设计 §9.2：只导入 active 的 fact/preference/summary；
 * turn、已退出检索的记录、工具执行痕迹不导入。V1 原库只读，不删除、不双写。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { MemoryItem, MemoryStore } from '../store.js';
import type { EmbeddingPort, MemoryRepository, MemoryType, NewMemoryRow } from './contract.js';

const V1_NAMESPACE = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');
const TOOL_FACT = /^已执行工具(?:\s|$)/u;

const DEFAULT_IMPORTANCE: Record<MemoryType, number> = {
    fact_constant: 0.8,
    fact_durable: 0.7,
    fact_state: 0.6,
    behavior: 0.5,
    episodic: 0.45,
    causal: 0.45,
    trait: 0.45,
};

export interface V1MigrationCandidate {
    readonly v1Id: string;
    readonly v2Id: string;
    readonly type: MemoryType;
    readonly content: string;
    readonly observedAt: Date;
    readonly ttlHint: 'days' | 'weeks' | 'months' | 'durable' | 'until_event';
    readonly expiresAt: Date | null;
    readonly sourceSessionId: string | null;
    readonly confidencePrior: number;
    readonly importance: number;
    readonly needsReview: boolean;
    readonly dedupKey: string;
    readonly classificationReason: string;
    readonly sourceRef: {
        readonly refs: readonly [];
        readonly legacy: { readonly store: 'v1'; readonly id: string };
    };
}

export interface V1MigrationPreview {
    readonly total: number;
    readonly candidates: readonly V1MigrationCandidate[];
    readonly skippedTurn: number;
    readonly skippedTool: number;
    readonly skippedStatus: number;
    readonly skippedUnsupported: number;
}

export interface V1MigrationOptions {
    readonly source: Pick<MemoryStore, 'all'>;
    readonly repository: MemoryRepository;
    readonly embedding: EmbeddingPort;
    readonly markerFile?: string;
    readonly sourceLabel?: string;
    readonly now?: () => Date;
    readonly batchSize?: number;
    /** 默认 false：工具执行痕迹不进入长期记忆。 */
    readonly includeToolFacts?: boolean;
}

export interface V1MigrationResult {
    readonly total: number;
    readonly imported: number;
    readonly alreadyImported: number;
    readonly skippedTurn: number;
    readonly skippedTool: number;
    readonly skippedStatus: number;
    readonly skippedUnsupported: number;
    readonly markerFile?: string;
}

interface V1ImportMarker {
    firstCompletedAt?: string;
    lastRunAt?: string;
    source?: string;
    total?: number;
    imported?: number;
    skippedTurn?: number;
    skippedTool?: number;
    skippedStatus?: number;
    skippedUnsupported?: number;
}

function uuidV5(name: string): string {
    const hash = createHash('sha1').update(V1_NAMESPACE).update(name).digest();
    const bytes = Buffer.from(hash.subarray(0, 16));
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isToolFact(item: MemoryItem): boolean {
    return item.provenance?.source === 'tool' || TOOL_FACT.test(item.text.trim());
}

function ttlFor(type: MemoryType, expiresAt: Date | null): V1MigrationCandidate['ttlHint'] {
    if (type === 'episodic' || type === 'behavior') return 'until_event';
    if (expiresAt !== null || type === 'fact_state') return 'days';
    return 'durable';
}

function planOne(
    item: MemoryItem,
    includeToolFacts: boolean,
): V1MigrationCandidate | 'turn' | 'tool' | 'status' | 'unsupported' {
    if (item.kind === 'turn') return 'turn';
    if ((item.status ?? 'active') !== 'active') return 'status';
    if (!includeToolFacts && isToolFact(item)) return 'tool';

    const observedAt = new Date(item.createdAt);
    let type: MemoryType;
    let confidencePrior: number;
    let needsReview = false;
    if (item.kind === 'summary') {
        type = 'episodic';
        confidencePrior = 0.7;
    } else if (item.kind === 'fact' || item.kind === 'preference') {
        const confirmed = item.provenance?.confidence === 'confirmed';
        const expiresAt = item.expiresAt === undefined ? null : new Date(item.expiresAt);
        type = confirmed && expiresAt === null ? 'fact_durable' : 'fact_state';
        confidencePrior = confirmed ? 0.9 : 0.5;
        needsReview = !confirmed;
    } else {
        return 'unsupported';
    }

    const expiresAt =
        item.expiresAt === undefined || !Number.isFinite(item.expiresAt)
            ? null
            : new Date(item.expiresAt);
    return {
        v1Id: item.id,
        v2Id: uuidV5(`mazi.memory.v1:${item.id}`),
        type,
        content: item.text,
        observedAt,
        ttlHint: ttlFor(type, expiresAt),
        expiresAt,
        sourceSessionId: item.conversationId ?? null,
        confidencePrior,
        importance: item.importance ?? DEFAULT_IMPORTANCE[type],
        needsReview,
        dedupKey: `legacy:${item.id}`,
        classificationReason: `v1:${item.kind}:${item.provenance?.confidence ?? 'unset'}`,
        sourceRef: { refs: [], legacy: { store: 'v1', id: item.id } },
    };
}

/** 只算导入计划，不触碰 V2；CLI `--dry-run` 复用。 */
export function previewV1Migration(
    items: readonly MemoryItem[],
    options: { readonly includeToolFacts?: boolean } = {},
): V1MigrationPreview {
    const candidates: V1MigrationCandidate[] = [];
    let skippedTurn = 0;
    let skippedTool = 0;
    let skippedStatus = 0;
    let skippedUnsupported = 0;
    for (const item of items) {
        const plan = planOne(item, options.includeToolFacts === true);
        if (plan === 'turn') skippedTurn += 1;
        else if (plan === 'tool') skippedTool += 1;
        else if (plan === 'status') skippedStatus += 1;
        else if (plan === 'unsupported') skippedUnsupported += 1;
        else candidates.push(plan);
    }
    return {
        total: items.length,
        candidates,
        skippedTurn,
        skippedTool,
        skippedStatus,
        skippedUnsupported,
    };
}

function snapshot(candidate: V1MigrationCandidate): Record<string, unknown> {
    return {
        id: candidate.v2Id,
        type: candidate.type,
        content: candidate.content,
        conditions: null,
        entity: null,
        topic: null,
        modality: null,
        emotion: null,
        status: 'active',
        confidence: candidate.confidencePrior,
        importance: candidate.importance,
        observed_at: candidate.observedAt.toISOString(),
        valid_from: null,
        valid_to: null,
        ttl_hint: candidate.ttlHint,
        expires_at: candidate.expiresAt?.toISOString() ?? null,
        privacy_class: 'standard',
        source_session_id: candidate.sourceSessionId,
        source_ref: candidate.sourceRef,
        dedup_key: candidate.dedupKey,
        needs_review: candidate.needsReview,
        reason: 'v1_migration',
    };
}

function rowOf(
    candidate: V1MigrationCandidate,
    embedding: readonly number[],
    model: string,
): NewMemoryRow {
    return {
        id: candidate.v2Id,
        type: candidate.type,
        content: candidate.content,
        conditions: null,
        entity: null,
        topic: null,
        modality: null,
        emotion: null,
        status: 'active',
        confidence: candidate.confidencePrior,
        confidencePrior: candidate.confidencePrior,
        importance: candidate.importance,
        observedAt: candidate.observedAt,
        validFrom: null,
        validTo: null,
        ttlHint: candidate.ttlHint,
        expiresAt: candidate.expiresAt,
        sourceSessionId: candidate.sourceSessionId,
        sourceRef: candidate.sourceRef,
        privacyClass: 'standard',
        needsReview: candidate.needsReview,
        classificationReason: candidate.classificationReason,
        embedding,
        embeddingModelVersion: model,
        capturedAt: candidate.observedAt,
        dedupKey: candidate.dedupKey,
    };
}

function readMarker(path: string | undefined): V1ImportMarker | undefined {
    if (path === undefined || !existsSync(path)) return undefined;
    try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as { v1Import?: V1ImportMarker };
        return parsed.v1Import;
    } catch {
        return undefined;
    }
}

function writeMarker(
    path: string | undefined,
    previous: V1ImportMarker | undefined,
    result: V1MigrationResult,
    sourceLabel: string | undefined,
): void {
    if (path === undefined) return;
    const now = new Date().toISOString();
    const marker: V1ImportMarker = {
        firstCompletedAt: previous?.firstCompletedAt ?? now,
        lastRunAt: now,
        ...(sourceLabel !== undefined ? { source: sourceLabel } : {}),
        total: result.total,
        imported: (previous?.imported ?? 0) + result.imported,
        skippedTurn: result.skippedTurn,
        skippedTool: result.skippedTool,
        skippedStatus: result.skippedStatus,
        skippedUnsupported: result.skippedUnsupported,
    };
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ v1Import: marker }, null, 2)}\n`, 'utf8');
    renameSync(tmp, path);
}

/**
 * 幂等导入。每批一个事务：任何一条失败整批回滚，下次重跑不会留下半行。
 */
export async function importV1Memory(options: V1MigrationOptions): Promise<V1MigrationResult> {
    const batchSize = Math.max(1, options.batchSize ?? 50);
    const preview = previewV1Migration(await options.source.all(), {
        includeToolFacts: options.includeToolFacts,
    });
    let alreadyImported = 0;
    let imported = 0;
    const pending: V1MigrationCandidate[] = [];
    for (const candidate of preview.candidates) {
        const existing = await options.repository.findActiveByKey(
            candidate.type,
            candidate.dedupKey,
        );
        if (existing.length > 0) alreadyImported += 1;
        else pending.push(candidate);
    }
    for (let offset = 0; offset < pending.length; offset += batchSize) {
        const batch = pending.slice(offset, offset + batchSize);
        const rows = await Promise.all(
            batch.map(async (candidate) => {
                let embedding: readonly number[] = [];
                try {
                    embedding = await options.embedding.embed(candidate.content, 'document');
                } catch {
                    embedding = [];
                }
                return rowOf(candidate, embedding, options.embedding.modelVersion);
            }),
        );
        await options.repository.withTx(async (tx) => {
            for (const [index, candidate] of batch.entries()) {
                const row = rows[index];
                if (row === undefined) continue;
                await tx.insertMemory(row);
                const version = await tx.insertVersion({
                    id: uuidV5(`mazi.memory.v1.version:${candidate.v1Id}:1`),
                    memoryId: candidate.v2Id,
                    version: 1,
                    content: candidate.content,
                    conditions: null,
                    confidence: candidate.confidencePrior,
                    snapshot: snapshot(candidate),
                    changeReason: 'manual',
                    sourceRef: candidate.sourceRef,
                    createdAt: candidate.observedAt,
                });
                await tx.updatePointer(
                    candidate.v2Id,
                    version.id,
                    {},
                    {
                        confidence: candidate.confidencePrior,
                        confidencePrior: candidate.confidencePrior,
                        importance: candidate.importance,
                        needsReview: candidate.needsReview,
                    },
                );
            }
        });
        imported += batch.length;
    }
    const result: V1MigrationResult = {
        total: preview.total,
        imported,
        alreadyImported,
        skippedTurn: preview.skippedTurn,
        skippedTool: preview.skippedTool,
        skippedStatus: preview.skippedStatus,
        skippedUnsupported: preview.skippedUnsupported,
        ...(options.markerFile !== undefined ? { markerFile: options.markerFile } : {}),
    };
    writeMarker(options.markerFile, readMarker(options.markerFile), result, options.sourceLabel);
    return result;
}
