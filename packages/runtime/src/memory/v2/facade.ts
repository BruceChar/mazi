/**
 * memory/v2/facade.ts —— 兼容现有 MemoryManager 调用的 V2 外观。
 *
 * 纪律：remember 只接受 turn（事实权威在 GoalStore / 会话历史）；
 * recall 只返回 fact/summary 视图，绝不回吐原始轮次。
 */

import type { ContextContribution } from '../../harness/context-manager.js';
import type { MemoryItem, MemoryQuery } from '../store.js';
import type { ColdArchive } from './archive.js';
import type { DeletionScope, MemoryRepository } from './contract.js';
import type { JobRegistry } from './ingest/jobs.js';
import { renderMemoryBlock } from './injection.js';
import type { MemoryRetrieval, RetrievalResult, RetrieveOptions } from './retrieval.js';

export interface MemoryDeletionPort {
    delete(scope: DeletionScope, value: string | null): Promise<unknown>;
}

export interface MemoryV2FacadeOptions {
    readonly now?: () => Date;
    readonly onWarning?: (message: string) => void;
    readonly deletion?: MemoryDeletionPort;
}

export interface ForgetInput extends MemoryQuery {
    /** 无条件清库：必须显式给出，禁止空 query 触发。 */
    readonly all?: boolean;
}

export class InvalidDeletionScope extends Error {
    constructor() {
        super('forget 需要 conversationId 或显式 all=true');
        this.name = 'InvalidDeletionScope';
    }
}

export class MemoryV2Facade {
    private readonly now: () => Date;
    private readonly onWarning: (message: string) => void;

    constructor(
        private readonly repository: MemoryRepository,
        private readonly archive: ColdArchive,
        private readonly registry: JobRegistry,
        private readonly retrieval: MemoryRetrieval,
        private readonly options: MemoryV2FacadeOptions = {},
    ) {
        this.now = options.now ?? (() => new Date());
        this.onWarning = options.onWarning ?? (() => undefined);
    }

    /** 只接受 kind='turn'；其他 kind 告警并忽略（不制造第二套事实源）。 */
    async remember(items: readonly MemoryItem[]): Promise<void> {
        const turns = items.filter((item) => {
            if (item.kind === 'turn') return true;
            this.onWarning(`memory.v2 remember 忽略非 turn 记录：${item.kind} (${item.id})`);
            return false;
        });
        if (turns.length === 0) return;

        const appended = await this.archive.append(
            turns.map((item) => ({
                turnId: item.id,
                sessionId: item.conversationId ?? item.rootGoalId ?? 'unknown',
                role: item.role ?? 'user',
                at: new Date(item.createdAt),
                text: item.text,
            })),
        );
        for (const segment of appended.segments) await this.registry.registerSegment(segment);
    }

    async recall(input: MemoryQuery = {}): Promise<readonly MemoryItem[]> {
        const result = await this.search(input.queryText ?? '', {
            sessionId: input.conversationId,
            topK: input.limit,
            excludeIds: input.excludeIds,
        });
        return result.items.map(({ candidate }) => toMemoryItem(candidate));
    }

    async search(query: string, opts: RetrieveOptions = {}): Promise<RetrievalResult> {
        return this.retrieval.retrieve(query, opts);
    }

    async prepareContribution(
        input: MemoryQuery = {},
        opts: { readonly id?: string } = {},
    ): Promise<ContextContribution | undefined> {
        const result = await this.search(input.queryText ?? '', {
            sessionId: input.conversationId,
            excludeIds: input.excludeIds,
        });
        if (result.block === undefined) return undefined;
        return {
            id: opts.id ?? 'memory:v2',
            systemPrompt: () => result.block,
        };
    }

    async toContribution(
        items: readonly MemoryItem[],
        opts: { readonly id?: string } = {},
    ): Promise<ContextContribution | undefined> {
        if (items.length === 0) return undefined;
        const block = renderMemoryBlock(
            items.map((item) => ({
                id: item.id,
                content: item.text,
                confidence: item.provenance?.confidence === 'confirmed' ? 0.9 : 0.5,
                observedAt: new Date(item.createdAt),
                privacyClass: 'standard',
            })),
        );
        if (block === undefined) return undefined;
        return { id: opts.id ?? 'memory:v2', systemPrompt: () => block };
    }

    async forget(input: ForgetInput = {}): Promise<unknown> {
        const deletion = this.options.deletion;
        if (deletion === undefined) throw new Error('memory.v2 deletion port 未接线');
        if (input.all === true) return deletion.delete('all', null);
        if (input.conversationId !== undefined) {
            return deletion.delete('session', input.conversationId);
        }
        throw new InvalidDeletionScope();
    }

    /** 只读诊断视图：仅 active。 */
    async all(): Promise<readonly MemoryItem[]> {
        const rows = await this.repository.listActive();
        return rows.map((row) =>
            toMemoryItem({
                id: row.id,
                content: row.content,
                type: row.type,
                importance: row.importance,
                observedAt: row.observedAt,
                expiresAt: row.expiresAt,
                sourceSessionId: row.sourceSessionId,
            }),
        );
    }
}

function toMemoryItem(candidate: {
    readonly id: string;
    readonly content: string;
    readonly type: string;
    readonly importance: number;
    readonly observedAt: Date;
    readonly expiresAt?: Date | null;
    readonly sourceSessionId?: string | null;
}): MemoryItem {
    return {
        id: candidate.id,
        kind: candidate.type === 'episodic' ? 'summary' : 'fact',
        text: candidate.content,
        createdAt: candidate.observedAt.getTime(),
        tags: [candidate.type],
        importance: candidate.importance,
        ...(candidate.expiresAt != null ? { expiresAt: candidate.expiresAt.getTime() } : {}),
        ...(candidate.sourceSessionId != null ? { conversationId: candidate.sourceSessionId } : {}),
    };
}
