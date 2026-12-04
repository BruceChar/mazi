/**
 * 仅存的历史权限词汇：档位与效果分类。
 *
 * 单模式 guard 不再按档位放行；这里保留类型只为兼容既有 Goal / 事件 / 配置
 * 的序列化字段，运行时不得据此做任何判定。
 */

export type PermissionLevel =
    | 'text'
    | 'read-only'
    | 'draft'
    | 'approved'
    | 'autonomous'
    | (string & {});

/** Coarse effect classification for observability aggregation only. */
export type SideEffectScope =
    | 'fs'
    | 'net'
    | 'process'
    | 'db'
    | 'pay'
    | 'external-api'
    | (string & {});

/** Historical approval scope vocabulary（guard 只用 once/session）。 */
export type ApprovalScope = 'once' | 'session' | 'workspace' | 'generation';
