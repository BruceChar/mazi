/**
 * memory/v2/id.ts —— V2 记忆主键契约。
 *
 * `memories.id` 是 UUID 列，写入侧不得把业务 key 直接落库：
 * 例如偏好写入传 `preference:local:displayName`，直接当主键会触发
 * PGlite/Postgres 的 `invalid input syntax for type uuid`，整次会话启动失败。
 * 因此非 UUID 标识一律替换为新 UUID，原标识只进 `source_ref.legacy` 溯源。
 */
import { randomUUID } from 'node:crypto';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** 判断字符串是否为合法 UUID（V2 主键格式）。 */
export function isUuid(value: string): boolean {
    return UUID_PATTERN.test(value);
}

/**
 * 把调用方传入的外部标识归一成 V2 主键：
 * 合法 UUID 原样保留（外部显式指定主键的兼容路径），
 * 其余（含未传）生成新的 UUID 主键。
 */
export function memoryIdFor(externalId: string | undefined): string {
    if (externalId !== undefined && isUuid(externalId)) return externalId;
    return randomUUID();
}
