/**
 * memory/v2/contract.ts —— V2 领域类型与端口契约（纯类型，零运行依赖）。
 *
 * 字段语义以 docs/runtime/AHF_RUNTIME_MEMORY_V2.md 为准；本文件只做 TS 侧映射。
 * 存储列名是 snake_case，TS 侧用 camelCase，跨边界只在 repository 序列化层转换。
 */

export type MemoryType =
    | 'fact_state'
    | 'fact_durable'
    | 'fact_constant'
    | 'episodic'
    | 'behavior'
    | 'causal'
    | 'trait';

export type TtlHint = 'days' | 'weeks' | 'months' | 'until_event' | 'durable';

export type MemoryStatus = 'active' | 'superseded' | 'expired' | 'archived';

export type PrivacyClass = 'standard' | 'sensitive' | 'top';

export type Modality = 'active_choice' | 'explicit_feedback' | 'passive_accept' | 'inferred';

export type ChangeReason =
    | 'distill'
    | 'user_correction'
    | 'conflict_feedback'
    | 'manual'
    | 'backfill'
    | 'state_transition';

export type UsageEventName = 'hit' | 'adopted' | 'contradicted' | 'corrected' | 'privacy_demoted';

export type DistillKind = 'immediate' | 'episodic_deferred';
export type JobStatus = 'pending' | 'distilled' | 'failed' | 'cancelled';

export type EvidenceLevel = 'user_explicit' | 'behavioral' | 'llm_inferred' | 'third_party';

export type DeletionScope = 'memory' | 'session' | 'entity' | 'all';

/** 一条溯源引用：quote_hash 是幂等键的输入，char_range 是改写冷档案的定位。 */
export interface SourceRef {
    readonly archivePath: string;
    readonly lineNo: number;
    readonly turnId: string;
    /** Unicode 码点偏移，[start, end)；非 UTF-16 code unit、非字节偏移。 */
    readonly charRange?: readonly [number, number];
    readonly quoteHash: string;
}

export interface SourceRefBundle {
    readonly refs: readonly SourceRef[];
    readonly distill?: { readonly model: string; readonly promptVersion: string };
    readonly legacy?: { readonly store: string; readonly id: string };
}

/** 墓碑源：与 deletion_log.sources 的 JSON 结构一致（snake_case）。 */
export interface TombstoneSource {
    readonly archive_path?: string;
    readonly line_no?: number;
    readonly quote_hash?: string;
    readonly all?: boolean;
}

/** 检索候选：SQL 粗筛结果 + 应用层计算的 match 分量。 */
export interface RetrievalCandidate {
    readonly id: string;
    readonly content: string;
    readonly type: MemoryType;
    readonly status: MemoryStatus;
    readonly confidence: number;
    readonly importance: number;
    readonly observedAt: Date;
    readonly ttlHint: TtlHint | null | undefined;
    readonly privacyClass: PrivacyClass;
    readonly injectionBlocked: boolean;
    readonly validFrom?: Date | null;
    readonly validTo?: Date | null;
    readonly expiresAt?: Date | null;
    readonly entity?: string | null;
    readonly topic?: string | null;
    readonly conditions?: string | null;
    readonly cosine: number;
    /** match 由 match 判定器算出（0/1），重排只消费不重算。 */
    readonly match: 0 | 1;
}

// ---------------------------------------------------------------------------
// 冷档案与蒸馏端口
// ---------------------------------------------------------------------------

export interface ArchiveTurn {
    readonly turnId: string;
    readonly sessionId: string;
    readonly role: 'user' | 'assistant' | 'system';
    readonly at: Date;
    readonly text: string;
    readonly seq?: number;
    readonly meta?: Record<string, unknown>;
}

export interface DistillInput {
    readonly kind: DistillKind;
    readonly sessionId: string;
    readonly turns: readonly ArchiveTurn[];
    readonly now: Date;
}

export interface DistillEvidence {
    readonly turnId: string;
    readonly quote: string;
}

export interface DistilledMemoryDraft {
    readonly type: MemoryType;
    readonly content: string;
    readonly conditions?: string;
    readonly entity?: string;
    readonly topic?: string;
    readonly emotion?: string;
    readonly ttlHint: TtlHint;
    readonly observedAt: Date;
    readonly evidenceLevel: EvidenceLevel;
    readonly evidence: readonly DistillEvidence[];
    readonly classificationReason: string;
    readonly importance?: number;
}

export interface DistillOutput {
    readonly memories: readonly DistilledMemoryDraft[];
    readonly promptVersion: string;
    readonly model: string;
}

/** 向量化端口：维度固定 768；实现负责重试与超时，不抛给写事务。 */
/** query 与 document 必须使用同一模型的不同任务前缀（如 Nomic）。 */
export type EmbeddingPurpose = 'query' | 'document';

export interface EmbeddingPort {
    readonly modelVersion: string;
    readonly dimensions: 768;
    embed(text: string, purpose?: EmbeddingPurpose): Promise<readonly number[]>;
}

/** 蒸馏端口：一次调用处理一个 job（immediate 段或合并后的会话段）。 */
export interface DistillerPort {
    readonly promptVersion: string;
    distill(input: DistillInput): Promise<DistillOutput>;
}

// ---------------------------------------------------------------------------
// 存储行（repository 输出）
// ---------------------------------------------------------------------------

export interface MemoryRow {
    readonly id: string;
    readonly type: MemoryType;
    readonly content: string;
    readonly conditions: string | null;
    readonly entity: string | null;
    readonly topic: string | null;
    readonly modality: Modality | null;
    readonly emotion: string | null;
    readonly status: MemoryStatus;
    readonly currentVersionId: string | null;
    readonly supersededBy: string | null;
    readonly confidence: number;
    readonly confidencePrior: number;
    readonly importance: number;
    readonly injectionBlocked: boolean;
    readonly observedAt: Date;
    readonly validFrom: Date | null;
    readonly validTo: Date | null;
    readonly ttlHint: TtlHint | null;
    readonly expiresAt: Date | null;
    readonly sourceSessionId: string | null;
    readonly sourceRef: SourceRefBundle | null;
    readonly privacyClass: PrivacyClass;
    readonly needsReview: boolean;
    readonly classificationReason: string | null;
    readonly embedding: readonly number[] | null;
    readonly embeddingModelVersion: string | null;
    readonly capturedAt: Date | null;
    readonly updatedAt: Date | null;
    readonly dedupKey: string | null;
    readonly lastDecayCheckpoint: string | null;
}

export interface NearestMemoryRow extends MemoryRow {
    readonly cosine: number;
}

export interface NewMemoryRow {
    readonly id: string;
    readonly type: MemoryType;
    readonly content: string;
    readonly conditions?: string | null;
    readonly entity?: string | null;
    readonly topic?: string | null;
    readonly modality?: Modality | null;
    readonly emotion?: string | null;
    readonly status?: MemoryStatus;
    readonly confidence: number;
    readonly confidencePrior: number;
    readonly importance?: number;
    readonly injectionBlocked?: boolean;
    readonly observedAt: Date;
    readonly validFrom?: Date | null;
    readonly validTo?: Date | null;
    readonly ttlHint?: TtlHint | null;
    readonly expiresAt?: Date | null;
    readonly sourceSessionId?: string | null;
    readonly sourceRef?: SourceRefBundle | null;
    readonly privacyClass?: PrivacyClass;
    readonly needsReview?: boolean;
    readonly classificationReason?: string | null;
    readonly embedding?: readonly number[] | null;
    readonly embeddingModelVersion?: string | null;
    readonly capturedAt?: Date | null;
    readonly dedupKey?: string | null;
}

/** 只允许更新“版本化缓存”字段；动力学字段走 DynamicsPatch。 */
export interface MemoryCachePatch {
    readonly type?: MemoryType;
    readonly content?: string;
    readonly conditions?: string | null;
    readonly entity?: string | null;
    readonly topic?: string | null;
    readonly modality?: Modality | null;
    readonly emotion?: string | null;
    readonly status?: MemoryStatus;
    readonly supersededBy?: string | null;
    readonly observedAt?: Date;
    readonly validFrom?: Date | null;
    readonly validTo?: Date | null;
    readonly ttlHint?: TtlHint | null;
    readonly expiresAt?: Date | null;
    readonly sourceSessionId?: string | null;
    readonly sourceRef?: SourceRefBundle | null;
    readonly privacyClass?: PrivacyClass;
    readonly classificationReason?: string | null;
    readonly dedupKey?: string | null;
}

export interface DynamicsPatch {
    readonly confidence?: number;
    readonly confidencePrior?: number;
    readonly importance?: number;
    readonly injectionBlocked?: boolean;
    readonly needsReview?: boolean;
    readonly lastDecayCheckpoint?: string | null;
}

export interface MemoryVersionRow {
    readonly id: string;
    readonly memoryId: string;
    readonly version: number;
    readonly content: string;
    readonly conditions: string | null;
    readonly confidence: number | null;
    readonly snapshot: Record<string, unknown>;
    readonly changeReason: ChangeReason;
    readonly sourceRef: SourceRefBundle | null;
    readonly createdAt: Date | null;
}

export interface NewVersionRow {
    readonly id: string;
    readonly memoryId: string;
    readonly version: number;
    readonly content: string;
    readonly conditions?: string | null;
    readonly confidence?: number | null;
    readonly snapshot: Record<string, unknown>;
    readonly changeReason: ChangeReason;
    readonly sourceRef?: SourceRefBundle | null;
    readonly createdAt?: Date | null;
}

export interface UsageRow {
    readonly id: string;
    readonly memoryId: string;
    readonly sessionId: string | null;
    readonly event: UsageEventName;
    readonly createdAt: Date | null;
}

export interface NewUsageRow {
    readonly id: string;
    readonly memoryId: string;
    readonly sessionId?: string | null;
    readonly event: UsageEventName;
    readonly createdAt: Date;
}

export interface JobRow {
    readonly id: string;
    readonly sessionId: string;
    readonly archivePath: string;
    readonly lineStart: number;
    readonly lineEnd: number;
    readonly turnIds: readonly string[];
    readonly distillKind: DistillKind;
    readonly status: JobStatus;
    readonly attemptCount: number;
    readonly lastError: string | null;
    readonly distilledAt: Date | null;
    readonly createdAt: Date | null;
    readonly firstPendingAt: Date | null;
}

export interface NewJobRow {
    readonly id: string;
    readonly sessionId: string;
    readonly archivePath: string;
    readonly lineStart: number;
    readonly lineEnd: number;
    readonly turnIds: readonly string[];
    readonly distillKind: DistillKind;
    readonly status?: JobStatus;
    readonly createdAt: Date;
}

export interface JobPatch {
    readonly status?: JobStatus;
    readonly attemptCount?: number;
    readonly lastError?: string | null;
    readonly distilledAt?: Date | null;
    readonly firstPendingAt?: Date | null;
    readonly lineStart?: number;
    readonly lineEnd?: number;
    readonly turnIds?: readonly string[];
}

export interface DeletionLogRow {
    readonly id: string;
    readonly scopeType: DeletionScope;
    readonly scopeValue: string | null;
    readonly sources: readonly TombstoneSource[];
    readonly linesRemoved: number | null;
    readonly lossFlag: boolean;
    readonly requestedAt: Date | null;
}

export interface NewDeletionLogRow {
    readonly id: string;
    readonly scopeType: DeletionScope;
    readonly scopeValue?: string | null;
    readonly sources: readonly TombstoneSource[];
    readonly linesRemoved?: number | null;
    readonly lossFlag?: boolean;
    readonly requestedAt: Date;
}

// ---------------------------------------------------------------------------
// 事务与仓储端口
// ---------------------------------------------------------------------------

export interface MemoryTx {
    insertMemory(row: NewMemoryRow): Promise<void>;
    insertVersion(row: NewVersionRow): Promise<MemoryVersionRow>;
    updatePointer(
        memoryId: string,
        versionId: string,
        cache: MemoryCachePatch,
        dynamics?: DynamicsPatch,
    ): Promise<void>;
    updateDynamics(memoryId: string, patch: DynamicsPatch): Promise<void>;
    updateStatus(
        memoryId: string,
        status: MemoryStatus,
        opts?: { readonly supersededBy?: string | null; readonly needsReview?: boolean },
    ): Promise<void>;
    recordUsage(row: NewUsageRow): Promise<void>;
    insertJob(row: NewJobRow): Promise<void>;
    updateJob(id: string, patch: JobPatch): Promise<void>;
    deleteMemory(id: string): Promise<void>;
    insertDeletionLog(row: NewDeletionLogRow): Promise<void>;
}

export interface MemoryRepository {
    withTx<T>(fn: (tx: MemoryTx) => Promise<T>): Promise<T>;

    findById(id: string): Promise<MemoryRow | undefined>;
    findActiveByKey(type: MemoryType, dedupKey: string): Promise<MemoryRow[]>;
    findActiveEpisodics(sessionId: string): Promise<MemoryRow[]>;
    listActive(limit?: number): Promise<MemoryRow[]>;
    listActiveBySession(sessionId: string): Promise<MemoryRow[]>;
    listActiveByEntity(entity: string): Promise<MemoryRow[]>;
    /** 删除通道用：含 superseded/expired/archived。 */
    listBySession(sessionId: string): Promise<MemoryRow[]>;
    listByEntity(entity: string): Promise<MemoryRow[]>;
    listAllMemories(): Promise<MemoryRow[]>;
    listReview(): Promise<MemoryRow[]>;
    listNearest(
        embedding: readonly number[],
        limit: number,
        modelVersion?: string,
    ): Promise<NearestMemoryRow[]>;
    listMissingEmbeddings(modelVersion: string): Promise<MemoryRow[]>;
    scanSharedSource(
        refs: readonly SourceRef[],
        excludeIds: readonly string[],
    ): Promise<MemoryRow[]>;
    isTombstoned(refs: readonly SourceRef[]): Promise<boolean>;

    latestVersion(memoryId: string): Promise<MemoryVersionRow | undefined>;
    listVersions(memoryId: string): Promise<MemoryVersionRow[]>;
    listUsage(memoryId: string): Promise<UsageRow[]>;

    updateEmbedding(
        memoryId: string,
        embedding: readonly number[],
        modelVersion: string,
    ): Promise<void>;
    recordDecay(memoryId: string, day: string, confidence: number): Promise<boolean>;
    repairOrphanPointers(): Promise<number>;

    listPendingJobs(kind?: DistillKind): Promise<JobRow[]>;
    listJobsBySession(sessionId: string): Promise<JobRow[]>;

    listDeletionLogs(): Promise<DeletionLogRow[]>;
    deleteMemories(ids: readonly string[]): Promise<number>;

    close(): Promise<void>;
}

/** 存储层 JSON：source_ref.refs 的元素（契约 §5.3）。 */
export function sourceRefToJson(ref: SourceRef): Record<string, unknown> {
    return {
        archive_path: ref.archivePath,
        line_no: ref.lineNo,
        turn_id: ref.turnId,
        ...(ref.charRange !== undefined
            ? { char_range: [ref.charRange[0], ref.charRange[1]] }
            : {}),
        quote_hash: ref.quoteHash,
    };
}
