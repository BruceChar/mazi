/**
 * memory/v2/config.ts —— 记忆 V2 配置与基线参数（唯一落点）。
 *
 * 契约 §10 的基线值集中在此；任何调参必须改这里并留痕，不散落调用点。
 */

import { join } from 'node:path';

export interface MemoryV2Baseline {
    /** 幂等“实质相同”阈值 τ（契约 §6.0）。 */
    readonly dedupThreshold: number;
    /** contradicted 单次衰减因子。 */
    readonly contradictionFactor: number;
    /** 沉默衰减阈值（天）与因子。 */
    readonly silenceDays: number;
    readonly silenceFactor: number;
    /** 触发 episodic 延迟蒸馏的会话静默期。 */
    readonly silenceMs: number;
    /** 超长会话强制分段阈值（自 session 首 turn 起算）。 */
    readonly forceSplitMs: number;
    /** 补蒸扫描周期。 */
    readonly tickMs: number;
    /** embedding 未就绪时的 fallback 保险丝。 */
    readonly fallbackFuseMs: number;
    /** job 转 failed 的尝试上限。 */
    readonly maxAttempts: number;
    /** 注入 confidence 门槛。 */
    readonly injectionConfidence: number;
    /** 召回粗筛条数与注入上限。 */
    readonly candidateLimit: number;
    readonly injectionTopK: number;
    /** 原始余弦相似度下限；低于该值且无 entity/topic 命中的记忆不进入注入块。 */
    readonly minCosine: number;
    /** 冷档案保留期与摘要层生成时间（天）。 */
    readonly retentionDays: number;
    readonly summaryAfterDays: number;
    /** TTL 档位对应天数；until_event/durable 不设过期时间。 */
    readonly ttlDays: { readonly days: number; readonly weeks: number; readonly months: number };
}

export const MEMORY_V2_BASELINE: MemoryV2Baseline = {
    dedupThreshold: 0.92,
    contradictionFactor: 0.7,
    silenceDays: 90,
    silenceFactor: 0.9,
    silenceMs: 10 * 60_000,
    forceSplitMs: 24 * 3_600_000,
    tickMs: 5 * 60_000,
    fallbackFuseMs: 3_600_000,
    maxAttempts: 3,
    injectionConfidence: 0.5,
    candidateLimit: 50,
    injectionTopK: 8,
    minCosine: 0.6,
    retentionDays: 365,
    summaryAfterDays: 90,
    ttlDays: { days: 7, weeks: 28, months: 180 },
};

export interface MemoryV2Config {
    /** 是否启用 V2（默认 legacy，显式开启才切换）。 */
    readonly enabled: boolean;
    /** PGlite 数据目录；null = 进程内（测试/轻量运行）。 */
    readonly dataDir: string | null;
    readonly archiveDir: string;
    readonly embeddingModelVersion: string;
    readonly baseline: MemoryV2Baseline;
}

export interface MemoryV2ConfigInput {
    readonly enabled?: boolean;
    readonly dataDir?: string | null;
    readonly archiveDir?: string;
    readonly embeddingModelVersion?: string;
    readonly baseline?: Partial<MemoryV2Baseline>;
}

export function resolveMemoryV2Config(
    baseDir: string,
    input: MemoryV2ConfigInput = {},
): MemoryV2Config {
    return {
        enabled: input.enabled ?? false,
        dataDir: input.dataDir === undefined ? join(baseDir, 'memory', 'pgdata') : input.dataDir,
        archiveDir: input.archiveDir ?? join(baseDir, 'memory', 'cold_archive'),
        embeddingModelVersion: input.embeddingModelVersion ?? 'hashing-768@v1',
        baseline: { ...MEMORY_V2_BASELINE, ...(input.baseline ?? {}) },
    };
}
