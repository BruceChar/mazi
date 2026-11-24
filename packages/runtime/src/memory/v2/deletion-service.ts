/**
 * memory/v2/deletion-service.ts —— 删除级联（实施设计 §7.2）。
 *
 * 顺序不可倒：先热层删除/共享源封锁，再取消 job，最后改写冷档案并写墓碑。
 * 这样“删除当次”就退出检索，档案改写只影响历史审计。
 */

import { randomUUID } from 'node:crypto';
import type { ColdArchive } from './archive.js';
import { archiveTextLength } from './archive.js';
import type {
    DeletionScope,
    MemoryRepository,
    NewDeletionLogRow,
    SourceRef,
    TombstoneSource,
} from './contract.js';
import type { CharRange } from './deletion.js';
import { unionRanges } from './deletion.js';
import type { JobRegistry } from './ingest/jobs.js';

export interface DeletionResult {
    readonly scope: DeletionScope;
    readonly memoriesDeleted: number;
    readonly sharedDemoted: number;
    readonly jobsCancelled: number;
    readonly linesRemoved: number;
    readonly lossFlag: boolean;
}

export interface MemoryDeletionServiceOptions {
    readonly now?: () => Date;
    readonly id?: () => string;
}

interface PlannedSource {
    readonly tombstone: TombstoneSource;
    readonly path?: string;
    readonly lineNo?: number;
    readonly ranges?: readonly CharRange[] | null;
    readonly ref?: SourceRef;
}

export class MemoryInvalidDeletionScope extends Error {
    constructor() {
        super('delete 需要 memory/session/entity 的 value，或 all');
        this.name = 'MemoryInvalidDeletionScope';
    }
}

export class MemoryDeletionService {
    private readonly now: () => Date;
    private readonly id: () => string;

    constructor(
        private readonly repository: MemoryRepository,
        private readonly archive: ColdArchive,
        private readonly registry: JobRegistry,
        options: MemoryDeletionServiceOptions = {},
    ) {
        this.now = options.now ?? (() => new Date());
        this.id = options.id ?? randomUUID;
    }

    async delete(scope: DeletionScope, value: string | null): Promise<DeletionResult> {
        const plan = await this.plan(scope, value);
        const deletionId = this.id();

        const memoriesDeleted = await this.repository.deleteMemories(plan.memoryIds);
        const sharedDemoted = await this.demoteShared(plan);
        const jobsCancelled = await this.cancelJobs(plan);

        const rewrite =
            scope === 'all'
                ? await this.archive.clear().then(() => ({ linesRemoved: 0, lossFlag: false }))
                : await this.rewriteArchive(plan.sources, deletionId);

        const log: NewDeletionLogRow = {
            id: deletionId,
            scopeType: scope,
            scopeValue: value,
            sources: plan.sources.map((source) => source.tombstone),
            linesRemoved: rewrite.linesRemoved,
            lossFlag: rewrite.lossFlag,
            requestedAt: this.now(),
        };
        await this.repository.withTx(async (tx) => {
            await tx.insertDeletionLog(log);
        });

        return {
            scope,
            memoriesDeleted,
            sharedDemoted,
            jobsCancelled,
            linesRemoved: rewrite.linesRemoved,
            lossFlag: rewrite.lossFlag,
        };
    }

    private async plan(
        scope: DeletionScope,
        value: string | null,
    ): Promise<{
        readonly memoryIds: readonly string[];
        readonly sources: readonly PlannedSource[];
        readonly sessionIds: readonly string[];
    }> {
        if (scope === 'all') {
            const memories = await this.repository.listAllMemories();
            return {
                memoryIds: memories.map((memory) => memory.id),
                sources: [{ tombstone: { all: true } }],
                sessionIds: [],
            };
        }
        if (value === null || value.trim().length === 0) throw new MemoryInvalidDeletionScope();

        if (scope === 'memory') {
            const memory = await this.repository.findById(value);
            if (memory === undefined) return { memoryIds: [], sources: [], sessionIds: [] };
            return {
                memoryIds: [memory.id],
                sources: memorySources(memory.sourceRef?.refs ?? []),
                sessionIds: memory.sourceSessionId === null ? [] : [memory.sourceSessionId],
            };
        }
        if (scope === 'session') {
            const memories = await this.repository.listBySession(value);
            const sources = [
                ...memories.flatMap((memory) => memorySources(memory.sourceRef?.refs ?? [])),
                ...(await this.sessionSources(value)),
            ];
            return {
                memoryIds: memories.map((memory) => memory.id),
                sources,
                sessionIds: [value],
            };
        }

        const memories = await this.repository.listByEntity(value);
        const sessionIds = [
            ...new Set(
                memories
                    .map((memory) => memory.sourceSessionId)
                    .filter((sessionId): sessionId is string => sessionId !== null),
            ),
        ];
        const sources = [
            ...memories.flatMap((memory) => memorySources(memory.sourceRef?.refs ?? [])),
            ...(
                await Promise.all(sessionIds.map((sessionId) => this.sessionSources(sessionId)))
            ).flat(),
        ];
        return {
            memoryIds: memories.map((memory) => memory.id),
            sources,
            sessionIds,
        };
    }

    private async demoteShared(
        plan: { readonly sources: readonly PlannedSource[] },
    ): Promise<number> {
        const refs = plan.sources
            .map((source) => source.ref)
            .filter((ref): ref is SourceRef => ref !== undefined);
        if (refs.length === 0) return 0;
        const shared = await this.repository.scanSharedSource(refs, []);
        if (shared.length === 0) return 0;
        await this.repository.withTx(async (tx) => {
            for (const memory of shared) {
                await tx.updateDynamics(memory.id, {
                    injectionBlocked: true,
                    needsReview: true,
                });
                await tx.recordUsage({
                    id: this.id(),
                    memoryId: memory.id,
                    sessionId: null,
                    event: 'privacy_demoted',
                    createdAt: this.now(),
                });
            }
        });
        return shared.length;
    }

    private async cancelJobs(plan: { readonly sessionIds: readonly string[] }): Promise<number> {
        if (plan.sessionIds.length === 0) {
            const pending = await this.repository.listPendingJobs();
            const sessions = [...new Set(pending.map((job) => job.sessionId))];
            let count = 0;
            for (const sessionId of sessions)
                count += await this.registry.cancelPendingForSession(sessionId);
            return count;
        }
        let count = 0;
        for (const sessionId of plan.sessionIds) {
            count += await this.registry.cancelPendingForSession(sessionId);
        }
        return count;
    }

    private async rewriteArchive(
        sources: readonly PlannedSource[],
        deletionId: string,
    ): Promise<{ readonly linesRemoved: number; readonly lossFlag: boolean }> {
        const files = groupByFile(sources);
        let linesRemoved = 0;
        let lossFlag = false;
        for (const [path, lines] of files) {
            const result = await this.archive.rewrite(path, lines, `[REDACTED ${deletionId}]`);
            linesRemoved += result.linesRemoved;
            lossFlag = lossFlag || result.lossFlag;
        }
        return { linesRemoved, lossFlag };
    }

    private async sessionSources(sessionId: string): Promise<PlannedSource[]> {
        const lines = await this.archive.sessionTurns(sessionId);
        return lines.map((line) => ({
            tombstone: {
                archive_path: line.path,
                line_no: line.lineNo,
                quote_hash: line.textHash,
            },
            path: line.path,
            lineNo: line.lineNo,
            ranges: [[0, archiveTextLength(line.turn.text)] as const],
        }));
    }
}

function memorySources(refs: readonly SourceRef[]): PlannedSource[] {
    return refs.map((ref) => ({
        tombstone: {
            archive_path: ref.archivePath,
            line_no: ref.lineNo,
            ...(ref.quoteHash.length > 0 ? { quote_hash: ref.quoteHash } : {}),
        },
        path: ref.archivePath,
        lineNo: ref.lineNo,
        ranges: ref.charRange === undefined ? null : [ref.charRange],
        ref,
    }));
}

function groupByFile(
    sources: readonly PlannedSource[],
): Map<string, Map<number, readonly CharRange[] | null>> {
    const files = new Map<string, Map<number, readonly CharRange[] | null>>();
    for (const source of sources) {
        if (source.path === undefined || source.lineNo === undefined) continue;
        const lines = files.get(source.path) ?? new Map<number, readonly CharRange[] | null>();
        const existing = lines.get(source.lineNo);
        if (existing === null || source.ranges === null || source.ranges === undefined) {
            lines.set(source.lineNo, null);
        } else {
            lines.set(source.lineNo, unionRanges([...(existing ?? []), ...source.ranges]));
        }
        files.set(source.path, lines);
    }
    return files;
}
