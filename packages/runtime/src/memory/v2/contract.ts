/**
 * memory/v2/contract.ts —— V2 领域类型（纯类型，零运行依赖）。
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

/** 一条溯源引用：quote_hash 是幂等键的输入，char_range 是改写冷档案的定位。 */
export interface SourceRef {
    readonly archivePath: string;
    readonly lineNo: number;
    readonly turnId: string;
    /** Unicode 码点偏移，[start, end)；非 UTF-16 code unit、非字节偏移。 */
    readonly charRange?: readonly [number, number];
    readonly quoteHash: string;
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
