/**
 * 长期记忆统一端口：runtime 只依赖这组方法，V1 MemoryManager 与 V2 facade 各自实现。
 * 目的：装配层按 mode 选择实现，调用点不感知底层是 SQLite 还是 PGlite。
 */
import type { ContextContribution } from '../harness/context-manager.js';
import type { MemoryItem, MemoryQuery } from './store.js';

export interface LongTermMemory {
    remember(items: readonly MemoryItem[]): Promise<void>;
    recall(input?: MemoryQuery): Promise<readonly MemoryItem[]>;
    prepareContribution(
        input?: MemoryQuery,
        opts?: { readonly id?: string },
    ): Promise<ContextContribution>;
    all(): Promise<readonly MemoryItem[]>;
    forget?(query?: MemoryQuery): Promise<unknown>;
}
