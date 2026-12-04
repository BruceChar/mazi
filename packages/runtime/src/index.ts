/**
 * @mazi/runtime —— Goal/Task/Step 坐标系的执行实现聚合包（C5 收口）。
 */

export type {
    HookContext,
    HookDecision,
    HookHost,
    HookInvocationResult,
    HookPoint,
    HookRegistration,
    ProviderModelInfo,
    ProviderModelPricing,
} from '@mazi/core';
// Goal/Task/Step 坐标投影（审计/API/WebUI 消费；类型已上移到 @mazi/libs，此处 re-export 保持兼容）
export type {
    GoalNodeView,
    GoalTreeSnapshot,
    StepUsage,
    StepView,
    TaskNodeView,
    TimelineEntry,
    TocAnalysisStatus,
    TocAnalysisView,
    TocFeedbackView,
    TocIterationView,
    TocRecordView,
    UserBehaviorAnchor,
    UserBehaviorRef,
    UserBehaviorType,
    UserBehaviorView,
} from '@mazi/libs';
export {
    buildPricingAnalysisPrompt,
    builtinModelsFor,
    builtinVendors,
    type CatalogModel,
    DEEPSEEK_PEAK_TIERS,
    DEEPSEEK_PRICING_SOURCE,
    type DiscoverModelsOptions,
    deepseekPricingVersion,
    deepseekTierOf,
    discoverModels,
    htmlToText,
    type ModelDiscoveryResult,
    type ParsedDeepseekPricing,
    type ParsedModelPricing,
    parseAgentPricingJson,
    parseDeepseekPricingPage,
    peakMultiplierOf,
} from '@mazi/provider';
export * from './agent/index.js';
// 系统迭代记录（分析报告 → 系统改动的闭环；状态机 + 版本快照由 API 层注入）
export {
    type IterationStore,
    MemoryIterationStore,
    SqliteIterationStore,
} from './analysis/iteration-store.js';
export {
    type CreateIterationInput,
    canTransition,
    ITERATION_STATUSES,
    IterationTracker,
    type IterationTrackerDeps,
    type UpdateIterationPatch,
} from './analysis/iteration-tracker.js';
export { type AnalyzeTocInput, TocAnalyst, type TocAnalystDeps } from './analysis/toc-analyst.js';
// TOC / 独立分析 / 反馈（Iterations 面板的数据面；不进 Goal 坐标系）
export {
    buildIterations,
    MemoryTocStore,
    SqliteTocStore,
    type TocAnalysisRecord,
    type TocFeedbackRecord,
    type TocRecord,
    type TocStore,
} from './analysis/toc-store.js';
export type {
    AuthPolicyLoadResult,
    CommandPolicyValidation,
} from './auth/command-policy.js';
export {
    AUTH_COMMAND_POLICY_FILE,
    AUTH_COMMAND_POLICY_SCHEMA,
    AUTH_COMMAND_POLICY_SCHEMA_FILE,
    AUTH_COMMAND_POLICY_VERSION,
    COMMAND_POLICY_DOC,
    DEFAULT_COMMAND_POLICY,
    loadCommandPolicy,
    mergeCommandPolicy,
    parseCommandPolicy,
    renderDefaultCommandPolicy,
    validateCommandPolicy,
    writeDefaultCommandPolicy,
} from './auth/command-policy.js';
// 能力包（Skill）管理：注册表 / 意图解析 / 激活卸载 / 记忆命名空间（docs/能力包规范.md）
export * from './capabilities/index.js';
export type {
    ProviderConfig,
    RuntimeConfig,
    RuntimeMemoryConfig,
    RuntimeMemoryDistiller,
    RuntimeMemoryMode,
    ToolCallResult,
    ToolConfig,
} from './config.js';
export type {
    FileRuntimeConfig,
    RuntimeSettingsFile,
    VendorPricingSource,
} from './configs/config-io.js';
export {
    configOverview,
    loadRuntimeConfig,
    loadRuntimeSettings,
    resolveScopedPermission,
    resolveVendorPricingSource,
    saveRuntimeSettings,
    toRuntimeConfig,
} from './configs/config-io.js';
export {
    argsDigest,
    type EffectRecord,
    type EffectStatus,
    type EffectStore,
    effectPathsForTool,
    type FileSnapshot,
    MemoryEffectStore,
    newEffectRecord,
    rollbackEffects,
    SqliteEffectStore,
    snapshotFiles,
} from './effects/effect-store.js';
// 评测（任务 schema / 指标 / 失败归因 / suite runner / 会话评测；原 @mazi/eval 并入 runtime）
export * from './eval/index.js';
// 观测层（事件总线；apps 直接消费）
export type { ChainVerification, EventBusOptions, NewEventInput } from './events/event-bus.js';
export { ConsoleSink, DefaultEventBus, newHarnessEvent } from './events/event-bus.js';
export { shouldPersist, slimForStore } from './events/persist-policy.js';
export { type ChainHead, type EventQuery, SqliteEventStore } from './events/sqlite-event-store.js';

// 对照实验（Experiment）：日志 / 折叠复盘 / 指标 / 执行器（docs/AB测试设计.md §5-§7）
export * from './experiment/index.js';
// 错误处置层（归一化 + 策略 + 管线；设计 docs/runtime/AHF_RUNTIME_FAULTS.md）
export {
    BUILTIN_FAULT_KINDS,
    backoffDelay,
    CODE_TO_KIND,
    DEFAULT_FAULT_POLICY,
    DefaultFaultPipeline,
    defaultSeverityOf,
    FALLBACK_FAULT_POLICY,
    FAULT_SCOPES,
    type Fault,
    type FaultAction,
    type FaultContext,
    type FaultDomainPolicy,
    type FaultEventType,
    type FaultFix,
    type FaultPipeline,
    type FaultPipelineDeps,
    type FaultPolicy,
    type FaultPolicyTable,
    type FaultRecovery,
    type FaultScope,
    type FaultSeverity,
    isEscalation,
    isFatalSeverity,
    kindFromCode,
    parseCode,
    toFault,
    toFaultFromResult,
} from './faults/index.js';
// 特性开关（Feature）：定义持久化 + 运行期解析（docs/AB测试设计.md §3）
export * from './features/index.js';
export type {
    FinalizeDecision,
    FinalizeResult,
    RenderedTemplate,
} from './gts/deterministic-finalize.js';
export {
    decideFinalize,
    hasResultPlaceholder,
    RESULT_PLACEHOLDER,
    renderResultTemplate,
} from './gts/deterministic-finalize.js';
export {
    compileTaskPlan,
    DEFAULT_GOAL_MAX_STEPS,
    effectiveGoalLimits,
    type PlanGraph,
    type PlannedTask,
    type PlanTool,
    type PlanValidation,
    topologicalTaskOrder,
    validatePlanGraph,
} from './gts/plan-graph.js';
export * from './gts/replan.js';
export * from './gts/task-planner.js';
export {
    guardConfigDigest,
    loadGuardConfig,
    renderDefaultGuardConfig,
    saveGuardConfig,
} from './guard/config.js';
export {
    buildGuardRecordEvent,
    digestOfContent,
    extractGuardRecords,
    settleGuardRecords,
} from './guard/record.js';
export {
    type ContextAssistantTurn,
    type ContextContribution,
    ContextManager,
    type ContextManagerOptions,
    type ContextSecretRef,
    type ContextSnapshot,
    type ContextToolObservation,
    HarnessRuntime,
    parseSecretRef,
    type RunOptions,
    SECRET_REF_FIELD,
    SecretRedactionUnavailableError,
    type SecretRedactor,
    secretServiceRedactor,
    serializeSecretRef,
} from './harness/index.js';
// 控制面（钩子；设计 docs/runtime/AHF_RUNTIME_KERNEL_AND_HOOKS.md §4）
export {
    HookDispatcher,
    type HookDispatcherOptions,
    HookRunner,
    type HookRunnerOptions,
} from './hooks/index.js';
// 装配容器（服务注册/依赖/可逆 effect；设计 §5）
export {
    type KernelServiceState,
    RuntimeKernel,
    type RuntimeKernelOptions,
    type ServiceDefinition,
} from './kernel/index.js';
export type {
    BehaviorMigrationResult,
    BehaviorRecordInput,
    BehaviorStore,
} from './memory/behavior-store.js';
export {
    JsonlBehaviorStore,
    MemoryBehaviorStore,
    migrateBehaviorJsonlToSqlite,
    SqliteBehaviorStore,
} from './memory/behavior-store.js';
export type {
    FailureLedgerEntry,
    FailureLedgerQuery,
    FailureLedgerStore,
} from './memory/failure-ledger.js';
export { MemoryFailureLedger, SqliteFailureLedger } from './memory/failure-ledger.js';
export type { GoalStore } from './memory/goal-store.js';
export type {
    LongTermMemory,
    MemoryItem,
    MemoryKind,
    MemoryLinks,
    MemoryPolicy,
    MemoryProvenance,
    MemoryQuery,
    MemoryStatus,
    MemoryStore,
    MemoryTurn,
    MemoryWriteInput,
    PersonalMemoryPort,
    RecallInput,
    RecentMemoryPolicyOptions,
    TurnsToMemoryOptions,
} from './memory/index.js';
export {
    InMemoryMemoryStore,
    MemoryManager,
    PersonalMemoryService,
    recentMemoryPolicy,
    SqliteMemoryStore,
    turnsToMemory,
} from './memory/index.js';
export type {
    QuestionLabelInput,
    QuestionQuery,
    QuestionStore,
} from './memory/question-store.js';
export { ensureQuestionTables, SqliteQuestionStore } from './memory/question-store.js';
export {
    type AuditTrailBundle,
    exportMemoryBundle,
    importMemoryBundle,
    MEMORY_BUNDLE_FORMAT,
    MEMORY_BUNDLE_SCHEMA_VERSION,
    type MemoryBundle,
} from './memory/transfer.js';
export { BehaviorRecorder, feedbackBehaviorRecords } from './observability/behavior-recorder.js';
export type { MaziPaths } from './paths.js';
export {
    defaultBehaviorDir,
    defaultConfigDir,
    defaultDbPath,
    defaultEventDir,
    ensureMaziDirs,
    maziHome,
    maziPaths,
} from './paths.js';
export * from './prompts/index.js';
// 模型目录与计费数据架构（catalog）：目录事实 / 同步 / 快照 / 路由 / 账本
export * from './provider/catalog/index.js';
export type { PricingSchedule } from './provider/pricing.js';
export type { PricingPage, PricingPageAnalyst } from './provider/pricing-analyst.js';
export { createPricingAnalyst } from './provider/pricing-analyst.js';
// 问题标注：规则 + LLM seam（QQ-D）
export type { QuestionClassifier } from './question/labeler.js';
export { QuestionLabeler, ruleQuestionLabels, ruleSpeechAct } from './question/labeler.js';
export type { QuestionTaxonomy } from './question/taxonomy.js';
export {
    DEFAULT_QUESTION_TAXONOMY,
    filterTaxonomyLabels,
    KNOWN_AXES,
    loadQuestionTaxonomy,
    QUESTION_TAXONOMY_VERSION,
} from './question/taxonomy.js';
export type { SecretsFile } from './secrets.js';
export {
    apiKeyStatus,
    loadSecrets,
    maskApiKey,
    saveProviderApiKey,
    withProviderSecrets,
} from './secrets.js';
export type { GoalRunResult } from './strategy/goal-strategy.js';
export type {
    ApprovalSettlement,
    ApprovalSettler,
    PendingApproval,
} from './tool-gateway/approval.js';
export { ApprovalBroker, DEFAULT_APPROVAL_TTL_MS } from './tool-gateway/approval.js';
export { RuntimeToolGateway } from './tool-gateway/permission.js';
export { RuntimePolicyAuditSink } from './tool-gateway/policy-audit.js';
// 启动期可执行路径兜底（内置 CLI 工具按名字 execFile，见 docs/runtime/AHF_RUNTIME_CLI_TOOLS.md §6）
export {
    augmentedExecutablePath,
    ensureExecutablePath,
    executablePathCandidates,
} from './utils/path-env.js';
export * from './verifier/index.js';
// 项目 wiki（runtime 事实/契约层；设计见 docs/项目wiki设计.md §2.1/§6）
export {
    buildWikiInjection,
    createLlmSummarizer,
    DEFAULT_INJECT_BUDGET_TOKENS,
    DEFAULT_LOG_LIMIT,
    DEFAULT_SNAPSHOT_THRESHOLD,
    formatLocalTimestamp,
    listProjectWikis,
    type ProjectWikiClaim,
    type ProjectWikiClaimState,
    type ProjectWikiClaimStatus,
    type ProjectWikiCommit,
    type ProjectWikiDoc,
    type ProjectWikiEvidence,
    type ProjectWikiOperationResult,
    type ProjectWikiRepository,
    ProjectWikiService,
    type ProjectWikiSessionEndResult,
    type ProjectWikiSummary,
    type ProjectWikiUpdatePlan,
    parseChangeLines,
    parseWikiMarkdown,
    readProjectWiki,
    renderWikiMarkdown,
    renderWikiSection,
    TemplateSummarizer,
    type WikiChangeFacts,
    type WikiDoc,
    type WikiEntry,
    type WikiFlushContext,
    type WikiProjectSummary,
    type WikiRuntimeOptions,
    WikiService,
    type WikiSnapshotInput,
    type WikiStoreOptions,
    type WikiSummarizer,
} from './wiki/index.js';
export {
    type ActRawResult,
    assertTransition,
    buildContextView,
    type ContextView,
    canEnterPhase,
    createBuiltinNodes,
    DEFAULT_LIMITS,
    IllegalTransitionError,
    type NodeResult,
    type ObserveFact,
    type Outcome,
    openTaskCount,
    PHASES,
    type Phase,
    type PlanSnapshot,
    type PlanTask,
    type PromptSections,
    type RunState,
    TRANSITIONS,
    type WorkflowEvent,
    type WorkflowHost,
    type WorkflowLimits,
    type WorkflowNode,
    WorkflowRunner,
    type WorkflowRunResult,
    type WorkflowState,
    type WorkflowUsage,
} from './workflow/index.js';
export { projectIdForWorkspace } from './workspace-project.js';
