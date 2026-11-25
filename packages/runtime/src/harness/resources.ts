import type { RuntimeConfig } from '../config.js';
import type { EffectStore } from '../effects/effect-store.js';
import { MemoryEffectStore, SqliteEffectStore } from '../effects/effect-store.js';
import { MemoryBehaviorStore, SqliteBehaviorStore } from '../memory/behavior-store.js';
import type { FailureLedgerStore } from '../memory/failure-ledger.js';
import { SqliteFailureLedger } from '../memory/failure-ledger.js';
import type { GoalStore } from '../memory/goal-store.js';
import { SqliteGoalStore } from '../memory/goal-store.js';
import type { LongTermMemory } from '../memory/long-term.js';
import { MemoryManager } from '../memory/memory.js';
import { PersonalMemoryService } from '../memory/personal-memory.js';
import type { PersonalMemoryPort } from '../memory/personal-memory-port.js';
import { SqliteMemoryStore } from '../memory/store.js';
import { AsyncMemoryV2 } from '../memory/v2/async-runtime.js';
import type { DistillerPort, EmbeddingPort } from '../memory/v2/contract.js';
import { FakeDistiller } from '../memory/v2/distill/fake.js';
import { LlmDistiller } from '../memory/v2/distill/llm.js';
import { LocalHashingEmbedding } from '../memory/v2/embedding.js';
import { OpenAICompatibleEmbedding } from '../memory/v2/http-embedding.js';
import { MemoryV2PersonalService } from '../memory/v2/personal.js';
import { MemoryV2Runtime, memoryV2ConfigFor } from '../memory/v2/runtime.js';
import { BehaviorRecorder } from '../observability/behavior-recorder.js';
import { maziPaths } from '../paths.js';
import {
    MemoryPromptPackStore,
    PromptPackRegistry,
    SqlitePromptPackStore,
} from '../prompts/index.js';
import { QuestionService } from '../question/service.js';
import type { RunOptions } from './conversation.js';
import { LazySlot } from './lazy.js';
import { buildLlmProviders } from './model-resolver.js';

/** 默认构建 V2 蒸馏器：显式 fake → 注入 → 配置 provider 的第一个可用模型。 */
function defaultDistiller(config: RuntimeConfig, options: RunOptions): DistillerPort {
    const injected = options.memoryV2?.distiller;
    if (injected !== undefined) return injected;
    if (config.memory?.distiller === 'fake') return new FakeDistiller();
    const providers = buildLlmProviders(config, options);
    const provider = providers.values().next().value;
    if (provider === undefined) {
        throw new Error(
            'memory.v2 需要至少一个可用 provider 作为蒸馏器；或显式配置 memory.distiller=fake',
        );
    }
    return new LlmDistiller(provider);
}

function embeddingFor(memory: RuntimeConfig['memory']): EmbeddingPort {
    const remote = memory?.embedding;
    if (remote === undefined) {
        return new LocalHashingEmbedding(memory?.embeddingModelVersion ?? 'hashing-768@v1');
    }
    const apiKey =
        remote.apiKeyEnv !== undefined && remote.apiKeyEnv.length > 0
            ? process.env[remote.apiKeyEnv]
            : undefined;
    return new OpenAICompatibleEmbedding({
        baseUrl: remote.baseUrl,
        model: remote.model,
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(remote.timeoutMs !== undefined ? { timeoutMs: remote.timeoutMs } : {}),
        ...(remote.queryPrefix !== undefined ? { queryPrefix: remote.queryPrefix } : {}),
        ...(remote.documentPrefix !== undefined ? { documentPrefix: remote.documentPrefix } : {}),
        ...(remote.modelVersion !== undefined ? { modelVersion: remote.modelVersion } : {}),
    });
}

/**
 * P3 资源槽集合：SQLite 句柄与文件型服务一律延迟打开。
 *
 * 只建槽不 open，因此构造阶段零句柄；`views` 是交给 ctx 的稳定代理。
 * 打开时机由真实入口决定（建会话、工具执行、查询账本），关闭按逆序且幂等。
 * V2 记忆不是同步 LazySlot：首次调用才异步打开 PGlite，失败降级为“无记忆”。
 */
export class RuntimeResources {
    readonly goalStore: LazySlot<GoalStore>;
    readonly memoryManager: LazySlot<MemoryManager>;
    readonly memoryV2: AsyncMemoryV2 | undefined;
    readonly effectStore: LazySlot<EffectStore>;
    readonly behaviorRecorder: LazySlot<BehaviorRecorder>;
    readonly questionService: LazySlot<QuestionService>;
    readonly failureLedger: LazySlot<FailureLedgerStore>;
    readonly promptPacks: LazySlot<PromptPackRegistry>;

    /** 交给 ctx 的代理视图（构造阶段零 IO）。 */
    readonly views: {
        readonly goalStore: GoalStore;
        readonly memoryManager: LongTermMemory;
        readonly personalMemory: PersonalMemoryPort;
        readonly effectStore: EffectStore;
        readonly behaviorRecorder: BehaviorRecorder;
        readonly questionService: QuestionService;
        readonly failureLedger: FailureLedgerStore;
        readonly promptPacks: PromptPackRegistry;
    };

    private readonly embedding: EmbeddingPort;
    private readonly extra: LazySlot<object>[] = [];

    constructor(
        readonly config: RuntimeConfig,
        options: RunOptions = {},
    ) {
        this.goalStore = new LazySlot(() => new SqliteGoalStore(config.dbPath ?? ':memory:'));
        this.memoryManager = new LazySlot(
            () =>
                new MemoryManager(
                    config.dbPath !== undefined
                        ? { store: new SqliteMemoryStore(config.dbPath) }
                        : {},
                ),
        );
        this.embedding = options.memoryV2?.embedding ?? embeddingFor(config.memory);
        const v2Config = memoryV2ConfigFor(config);
        this.memoryV2 =
            v2Config === undefined
                ? undefined
                : new AsyncMemoryV2(
                      () =>
                          MemoryV2Runtime.open({
                              dataDir: v2Config.dataDir,
                              archiveDir: v2Config.archiveDir,
                              embedding: this.embedding,
                              distiller: defaultDistiller(config, options),
                              baseline: v2Config.baseline,
                              onWarning: (message) => process.stderr.write(`${message}\n`),
                          }),
                      (message) => process.stderr.write(`${message}\n`),
                  );
        this.effectStore = new LazySlot(() =>
            config.dbPath !== undefined
                ? new SqliteEffectStore(config.dbPath)
                : new MemoryEffectStore(),
        );
        this.behaviorRecorder = new LazySlot(() => {
            const recorder = new BehaviorRecorder(
                config.dbPath !== undefined
                    ? new SqliteBehaviorStore(config.dbPath)
                    : new MemoryBehaviorStore(),
            );
            // 迁移只在行为库首次打开时跑一次（single-flight 由 recorder 保证）。
            if (config.behaviorDir !== undefined && config.dbPath !== undefined) {
                void recorder.migrateFromJsonl(config.behaviorDir).catch((error: unknown) => {
                    process.stderr.write(`behavior migration error: ${String(error)}\n`);
                });
            }
            return recorder;
        });
        this.questionService = new LazySlot(
            () =>
                new QuestionService({
                    ...(config.dbPath !== undefined ? { dbPath: config.dbPath } : {}),
                    taxonomyFile: config.questionTaxonomyFile ?? maziPaths().questionTaxonomyFile,
                }),
        );
        this.failureLedger = new LazySlot(
            () => new SqliteFailureLedger(config.dbPath ?? ':memory:'),
        );
        this.promptPacks = new LazySlot(
            () =>
                new PromptPackRegistry(
                    undefined,
                    config.dbPath !== undefined
                        ? new SqlitePromptPackStore(config.dbPath)
                        : new MemoryPromptPackStore(),
                ),
        );
        const memoryV2 = this.memoryV2;
        const personalMemory: PersonalMemoryPort =
            memoryV2 === undefined
                ? new PersonalMemoryService(this.memoryManager.view())
                : new MemoryV2PersonalService(() => memoryV2.requireRuntime(), this.embedding);
        this.views = {
            goalStore: this.goalStore.view(),
            memoryManager: this.memoryV2 ?? this.memoryManager.view(),
            personalMemory,
            effectStore: this.effectStore.view(),
            behaviorRecorder: this.behaviorRecorder.view(),
            questionService: this.questionService.view(),
            failureLedger: this.failureLedger.view(),
            promptPacks: this.promptPacks.view(),
        };
    }

    /** 追加自定义资源槽（仍需延迟打开；用于按依赖闭包构造的栈）。 */
    addSlot<T extends object>(open: () => T): LazySlot<T> {
        const slot = new LazySlot(open);
        this.extra.push(slot);
        return slot;
    }

    /** 已打开的槽数量（验收与测试用）。 */
    openCount(): number {
        return this.slots().filter((slot) => slot.isOpen()).length;
    }

    /** 逆序释放已打开的资源；未打开的槽不产生副作用。幂等。 */
    async close(): Promise<void> {
        await this.memoryV2?.close();
        for (const slot of this.slots().reverse()) slot.closeIfOpen();
    }

    private slots(): LazySlot<object>[] {
        return [
            ...this.extra,
            this.goalStore,
            this.memoryManager,
            this.effectStore,
            this.behaviorRecorder,
            this.questionService,
            this.failureLedger,
            this.promptPacks,
        ];
    }
}
