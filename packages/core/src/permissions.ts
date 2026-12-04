/**
 * 效果分类：只用于观测聚合与工具目录查找，不参与任何放行判定。
 */

export type SideEffectScope =
    | 'fs'
    | 'net'
    | 'process'
    | 'db'
    | 'pay'
    | 'external-api'
    | (string & {});
