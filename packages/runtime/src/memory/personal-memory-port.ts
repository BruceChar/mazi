/**
 * 个人记忆管理端口（用户中心 / `/api/memory` 使用）。
 * 与 LongTermMemory 分离：前者面向“用户可治理的条目”，后者面向“运行态注入”。
 */

import type { MemoryWriteInput } from './personal-memory.js';
import type { MemoryItem, MemoryQuery } from './store.js';

export interface PersonalMemoryPort {
    rememberExplicit(input: MemoryWriteInput): Promise<MemoryItem>;
    rememberCandidate(input: MemoryWriteInput): Promise<MemoryItem>;
    confirm(memoryId: string): Promise<MemoryItem | undefined>;
    correct(memoryId: string, text: string): Promise<MemoryItem | undefined>;
    forget(memoryId: string): Promise<MemoryItem | undefined>;
    list(query: MemoryQuery): Promise<readonly MemoryItem[]>;
}
