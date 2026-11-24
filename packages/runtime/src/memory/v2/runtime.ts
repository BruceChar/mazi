/**
 * memory/v2/runtime.ts —— V2 平面的组装根。
 *
 * 只负责按固定依赖顺序构造服务；不决定开关、不做进程级单例。
 * 打开失败由上层 AsyncMemoryV2 fail-closed，绝不在这里静默回退 legacy。
 */
import { randomUUID } from 'node:crypto';
import type { RuntimeConfig } from '../../config.js';
import { maziPaths } from '../../paths.js';
import { ColdArchive } from './archive.js';
import { MEMORY_V2_BASELINE, type MemoryV2Baseline, resolveMemoryV2Config } from './config.js';
import type { DistillerPort, EmbeddingPort } from './contract.js';
import { MemoryDeletionService } from './deletion-service.js';
import { DistillPipeline } from './distill/pipeline.js';
import { MemoryDynamicsRunner } from './dynamics-runner.js';
import { MemoryV2Facade } from './facade.js';
import { JobRegistry } from './ingest/jobs.js';
import { MemoryIngestor } from './ingest/writer.js';
import { MemoryDatabase } from './pglite/client.js';
import { PgliteMemoryRepository } from './pglite/repository.js';
import { MemoryRetrieval } from './retrieval.js';
import { MemoryScheduler, type SchedulerMetrics } from './scheduler.js';

export interface MemoryV2RuntimeOptions {
    readonly dataDir?: string | null;
    readonly archiveDir: string;
    readonly embedding: EmbeddingPort;
    readonly distiller: DistillerPort;
    readonly now?: () => Date;
    readonly id?: () => string;
    readonly baseline?: MemoryV2Baseline;
    readonly tickMs?: number;
    readonly onWarning?: (message: string) => void;
    readonly onMetrics?: (metrics: SchedulerMetrics) => void;
}

export class MemoryV2Runtime {
    private closed = false;

    private constructor(
        readonly repository: PgliteMemoryRepository,
        readonly archive: ColdArchive,
        readonly facade: MemoryV2Facade,
        readonly scheduler: MemoryScheduler,
        readonly deletion: MemoryDeletionService,
        readonly ingestor: MemoryIngestor,
    ) {}

    static async open(options: MemoryV2RuntimeOptions): Promise<MemoryV2Runtime> {
        const now = options.now ?? (() => new Date());
        const id = options.id ?? randomUUID;
        const baseline = options.baseline ?? MEMORY_V2_BASELINE;
        const database = await MemoryDatabase.open({
            dataDir: options.dataDir === undefined ? null : options.dataDir,
            now,
        });
        try {
            const repository = new PgliteMemoryRepository(database, now);
            const archive = new ColdArchive({ dir: options.archiveDir, now });
            await archive.open();
            const registry = new JobRegistry(repository, archive, { now, id });
            const pipeline = new DistillPipeline(repository, archive, options.distiller, {
                now,
                id,
            });
            const ingestor = new MemoryIngestor(repository, pipeline, options.embedding, {
                now,
                id,
                baseline,
            });
            const retrieval = new MemoryRetrieval(repository, options.embedding, {
                now,
                id,
                baseline,
            });
            const dynamics = new MemoryDynamicsRunner(repository, { now });
            const deletion = new MemoryDeletionService(repository, archive, registry, { now, id });
            const scheduler = new MemoryScheduler(
                repository,
                archive,
                ingestor,
                dynamics,
                options.embedding,
                {
                    now,
                    id,
                    baseline,
                    ...(options.tickMs !== undefined ? { tickMs: options.tickMs } : {}),
                    ...(options.onMetrics !== undefined ? { onMetrics: options.onMetrics } : {}),
                },
            );
            const facade = new MemoryV2Facade(repository, archive, registry, retrieval, {
                now,
                deletion,
                ...(options.onWarning !== undefined ? { onWarning: options.onWarning } : {}),
            });
            scheduler.start();
            return new MemoryV2Runtime(repository, archive, facade, scheduler, deletion, ingestor);
        } catch (error) {
            await database.close();
            throw error;
        }
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        await this.scheduler.stop();
        await this.repository.close();
    }
}

/** 从 RuntimeConfig 解析 V2 配置；legacy 模式返回 undefined。 */
export function memoryV2ConfigFor(
    config: RuntimeConfig,
): ReturnType<typeof resolveMemoryV2Config> | undefined {
    if ((config.memory?.mode ?? 'legacy') !== 'v2') return undefined;
    const baseDir = maziPaths().home;
    return resolveMemoryV2Config(baseDir, {
        enabled: true,
        ...(config.memory?.dataDir !== undefined ? { dataDir: config.memory.dataDir } : {}),
        ...(config.memory?.archiveDir !== undefined
            ? { archiveDir: config.memory.archiveDir }
            : {}),
        ...(config.memory?.embeddingModelVersion !== undefined
            ? { embeddingModelVersion: config.memory.embeddingModelVersion }
            : {}),
    });
}
