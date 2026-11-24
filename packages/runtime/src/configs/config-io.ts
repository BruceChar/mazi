import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { PermissionLevel } from '@mazi/core';
import type { ProviderOverview, ProviderPricingView } from '@mazi/libs';
import { builtinModelsFor } from '@mazi/provider';
import type {
    ProviderConfig,
    RuntimeConfig,
    RuntimeMemoryConfig,
    RuntimeWebSearchConfig,
    ToolConfig,
} from '../config.js';
import { ensureMaziDirs, maziPaths } from '../paths.js';
import { type AgentPromptOverrides, isAgentPromptId } from '../prompts/agent-prompts.js';
import type { WikiRuntimeOptions } from '../wiki/index.js';

/**
 * settings.json 结构：系统级 Goal 配置，与 providers/tools 分离。
 *
 * - `goal.permissionCeiling` 是新工作区/会话的默认权限；
 * - `permissions` 是按作用域的覆盖：`workspace:<path>` 与 `conversation:<id>`，
 *   二者相互独立，解析顺序 会话 → 工作区 → 默认。
 */
/** 单个厂商（vendor）的官方价目源与最近同步状态。 */
export interface VendorPricingSource {
    /** 官方价目页地址（空 = 该厂商不抓取）。 */
    sourceUrl?: string;
    /** 最近一次成功同步时间（epoch ms）。 */
    lastSyncedAt?: number;
    /** 最近一次失败原因（成功时清除）。 */
    lastError?: string;
    /** 最近一次解析到的模型档数。 */
    models?: number;
}

export interface RuntimeSettingsFile {
    goal?: {
        permissionCeiling?: PermissionLevel;
        allowedTools?: string[];
    };
    permissions?: Record<string, string>;
    /**
     * 官方价目源：按**厂商（vendor）**配置（如 deepseek），而非全局单一地址；
     * 以后接入多个 vendor 时各自独立。`sourceUrl` 为兼容旧数据的默认厂商字段。
     */
    pricing?: {
        /** @deprecated 旧版单一地址；等价于 `vendors.deepseek.sourceUrl`。 */
        sourceUrl?: string;
        vendors?: Record<string, VendorPricingSource>;
    };
    /** 项目 wiki 开关与参数（见 docs/项目wiki设计.md §12）。 */
    wiki?: WikiRuntimeOptions;
    /** 检索后端配置；与聊天 provider 分开。 */
    webSearch?: RuntimeWebSearchConfig;
    /** 长期记忆平面配置。 */
    memory?: RuntimeMemoryConfig;
    /**
     * Agent 系统提示覆盖：id → 提示全文。配置优先于代码内置默认，
     * 空白值等价于未配置（恢复默认）。
     */
    prompts?: AgentPromptOverrides;
}

/**
 * 解析某厂商生效的价目源：`pricing.vendors[vendor]` → 旧 `pricing.sourceUrl`（视为 deepseek）
 * → 传入的默认地址。
 */
export function resolveVendorPricingSource(
    settings: RuntimeSettingsFile,
    vendor: string,
    defaultSource?: string,
): string {
    const direct = settings.pricing?.vendors?.[vendor]?.sourceUrl;
    if (direct !== undefined) return direct.trim();
    if (vendor === 'deepseek' && settings.pricing?.sourceUrl !== undefined) {
        return settings.pricing.sourceUrl.trim();
    }
    return defaultSource?.trim() ?? '';
}

export interface FileRuntimeConfig {
    providers: ProviderConfig[];
    tools: ToolConfig[];
    goal?: RuntimeSettingsFile['goal'];
    wiki?: RuntimeSettingsFile['wiki'];
    webSearch?: RuntimeSettingsFile['webSearch'];
    memory?: RuntimeSettingsFile['memory'];
    agentPrompts?: AgentPromptOverrides;
}

function readJson(file: string): unknown {
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined;
        }
        throw error;
    }
}

/** 从 MAZI_HOME（或显式目录）加载 providers/tools 配置（flags.json 属旧执行模型，已停止读取） */
export function loadRuntimeConfig(configDir?: string): FileRuntimeConfig {
    const home = configDir && configDir.length > 0 ? configDir : undefined;
    const paths = home ? maziPaths(home) : ensureMaziDirs();
    const providersJson = readJson(paths.providersFile) as
        | { providers?: ProviderConfig[] }
        | undefined;
    const toolsJson = readJson(paths.toolsFile) as { tools?: ToolConfig[] } | undefined;
    const settingsJson = readJson(paths.settingsFile) as RuntimeSettingsFile | undefined;
    return {
        providers: providersJson?.providers ?? [],
        tools: toolsJson?.tools ?? [],
        ...(settingsJson?.goal ? { goal: settingsJson.goal } : {}),
        ...(settingsJson?.wiki ? { wiki: settingsJson.wiki } : {}),
        ...(settingsJson?.webSearch ? { webSearch: settingsJson.webSearch } : {}),
        ...(settingsJson?.memory ? { memory: settingsJson.memory } : {}),
        ...(settingsJson?.prompts !== undefined
            ? { agentPrompts: normalizeAgentPrompts(settingsJson.prompts) }
            : {}),
    };
}

/** 读取 settings.json（不存在返回空对象）。 */
export function loadRuntimeSettings(configDir?: string): RuntimeSettingsFile {
    const home = configDir && configDir.length > 0 ? configDir : undefined;
    const paths = home ? maziPaths(home) : ensureMaziDirs();
    return (readJson(paths.settingsFile) as RuntimeSettingsFile | undefined) ?? {};
}

/** 过滤非法 id / 非字符串 / 空白值，得到可用的提示覆盖表。 */
function normalizeAgentPrompts(input: unknown): AgentPromptOverrides {
    const result: AgentPromptOverrides = {};
    if (input === null || typeof input !== 'object') return result;
    for (const [id, value] of Object.entries(input as Record<string, unknown>)) {
        if (!isAgentPromptId(id) || typeof value !== 'string') continue;
        const text = value.trim();
        if (text.length === 0) continue;
        result[id] = text;
    }
    return result;
}

/** 增量合并提示覆盖：收到空白值即删除该 id（恢复默认）。 */
function mergeAgentPrompts(
    current: AgentPromptOverrides | undefined,
    incoming: AgentPromptOverrides | undefined,
): AgentPromptOverrides {
    const next = normalizeAgentPrompts(current);
    for (const [id, value] of Object.entries(incoming ?? {})) {
        if (!isAgentPromptId(id)) continue;
        const text = typeof value === 'string' ? value.trim() : '';
        if (text.length === 0) {
            delete next[id];
            continue;
        }
        next[id] = text;
    }
    return next;
}

/** 写入 settings.json（与既有内容合并；goal 与 permissions 各自浅合并）。 */
const WEB_SEARCH_SECTIONS = ['deepseek', 'exa', 'perplexity', 'bing'] as const;

/** settings 增量保存：顶层与 provider 段都做浅合并，避免局部更新丢掉其他字段。 */
function mergeWebSearchSettings(
    current: RuntimeWebSearchConfig | undefined,
    incoming: RuntimeWebSearchConfig,
): RuntimeWebSearchConfig {
    const merged: RuntimeWebSearchConfig = { ...current, ...incoming };
    for (const section of WEB_SEARCH_SECTIONS) {
        const existing = current?.[section];
        const next = incoming[section];
        if (existing === undefined && next === undefined) continue;
        (merged as Record<string, unknown>)[section] = { ...existing, ...next };
    }
    return merged;
}

export function saveRuntimeSettings(settings: RuntimeSettingsFile, configDir?: string): void {
    const home = configDir && configDir.length > 0 ? configDir : undefined;
    const paths = home ? maziPaths(home) : ensureMaziDirs();
    const current = (readJson(paths.settingsFile) as RuntimeSettingsFile | undefined) ?? {};
    const next: RuntimeSettingsFile = {
        ...current,
        ...(settings.goal ? { goal: { ...current.goal, ...settings.goal } } : {}),
        ...(settings.permissions
            ? { permissions: { ...current.permissions, ...settings.permissions } }
            : {}),
        ...(settings.prompts
            ? { prompts: mergeAgentPrompts(current.prompts, settings.prompts) }
            : {}),
        ...(settings.webSearch
            ? { webSearch: mergeWebSearchSettings(current.webSearch, settings.webSearch) }
            : {}),
        ...(settings.memory ? { memory: { ...current.memory, ...settings.memory } } : {}),
        ...(settings.pricing
            ? {
                  pricing: {
                      ...current.pricing,
                      ...settings.pricing,
                      ...(settings.pricing.vendors
                          ? {
                                vendors: {
                                    ...current.pricing?.vendors,
                                    // 厂商条目内部也做浅合并，避免局部更新（如 lastSyncedAt）丢掉 sourceUrl。
                                    ...Object.fromEntries(
                                        Object.entries(settings.pricing.vendors).map(
                                            ([vendor, next]) => [
                                                vendor,
                                                {
                                                    ...current.pricing?.vendors?.[vendor],
                                                    ...next,
                                                },
                                            ],
                                        ),
                                    ),
                                },
                            }
                          : {}),
                  },
              }
            : {}),
    };
    mkdirSync(paths.home, { recursive: true });
    writeFileSync(paths.settingsFile, `${JSON.stringify(next, null, 2)}\n`);
}

/**
 * 解析生效权限：`conversation:<id>` 覆盖 → `workspace:<path>` 覆盖 → 默认。
 * 二者独立，互不影响（不同会话/不同项目各自持有）。
 */
export function resolveScopedPermission(
    permissions: Record<string, string> | undefined,
    opts: { workspace?: string; conversationId?: string; fallback: PermissionLevel },
): PermissionLevel {
    const map = permissions ?? {};
    const conversationKey = opts.conversationId ? `conversation:${opts.conversationId}` : undefined;
    if (conversationKey && map[conversationKey]) return map[conversationKey] as PermissionLevel;
    const workspaceKey = `workspace:${opts.workspace && opts.workspace.length > 0 ? opts.workspace : '__free__'}`;
    if (map[workspaceKey]) return map[workspaceKey] as PermissionLevel;
    return opts.fallback;
}

/** 由已加载文件配置 + 存储路径默认值组装 RuntimeConfig（未显式传入则用 home 存储） */
export function toRuntimeConfig(
    file: FileRuntimeConfig,
    opts: {
        eventDir?: string;
        dbPath?: string;
        behaviorDir?: string;
        consoleEnabled?: boolean;
    } = {},
): RuntimeConfig {
    const paths = maziPaths();
    return {
        ...file,
        eventDir: opts.eventDir ?? paths.eventDir,
        dbPath: opts.dbPath ?? paths.dbPath,
        behaviorDir: opts.behaviorDir ?? paths.behaviorDir,
        consoleEnabled: opts.consoleEnabled ?? false,
    };
}

/** PricingSchedule（入库）→ 线协议价目视图。 */
function schedulePricingView(schedule: {
    currency?: string;
    base?: Record<string, number | undefined>;
    tiers?: Array<{
        name: string;
        windowHoursUtc: [number, number];
        multiplier: number;
        weekdays?: number[];
    }>;
    version?: string;
    effectiveAt?: number;
}): ProviderPricingView {
    return {
        currency: schedule.currency === 'CNY' ? 'CNY' : 'USD',
        base: {
            ...(schedule.base?.inputPerMTok !== undefined
                ? { inputPerMTok: schedule.base.inputPerMTok }
                : {}),
            ...(schedule.base?.outputPerMTok !== undefined
                ? { outputPerMTok: schedule.base.outputPerMTok }
                : {}),
            ...(schedule.base?.cacheReadPerMTok !== undefined
                ? { cacheReadPerMTok: schedule.base.cacheReadPerMTok }
                : {}),
            ...(schedule.base?.cacheWritePerMTok !== undefined
                ? { cacheWritePerMTok: schedule.base.cacheWritePerMTok }
                : {}),
            ...(schedule.base?.reasoningPerMTok !== undefined
                ? { reasoningPerMTok: schedule.base.reasoningPerMTok }
                : {}),
        },
        ...(Array.isArray(schedule.tiers) && schedule.tiers.length > 0
            ? {
                  tiers: schedule.tiers.map((tier) => ({
                      name: tier.name,
                      windowHoursUtc: tier.windowHoursUtc,
                      multiplier: tier.multiplier,
                      ...(tier.weekdays !== undefined ? { weekdays: tier.weekdays } : {}),
                  })),
              }
            : {}),
        ...(schedule.version !== undefined ? { version: schedule.version } : {}),
        ...(schedule.effectiveAt !== undefined ? { effectiveAt: schedule.effectiveAt } : {}),
    };
}

/** pi-ai 目录价（扁平 USD）→ 价目视图。 */
function flatPricingView(pricing: {
    inputPerMTok?: number;
    outputPerMTok?: number;
    cacheReadPerMTok?: number;
    cacheWritePerMTok?: number;
    currency?: 'USD' | 'CNY';
}): ProviderPricingView {
    return {
        currency: pricing.currency === 'CNY' ? 'CNY' : 'USD',
        base: {
            ...(pricing.inputPerMTok !== undefined ? { inputPerMTok: pricing.inputPerMTok } : {}),
            ...(pricing.outputPerMTok !== undefined
                ? { outputPerMTok: pricing.outputPerMTok }
                : {}),
            ...(pricing.cacheReadPerMTok !== undefined
                ? { cacheReadPerMTok: pricing.cacheReadPerMTok }
                : {}),
            ...(pricing.cacheWritePerMTok !== undefined
                ? { cacheWritePerMTok: pricing.cacheWritePerMTok }
                : {}),
        },
    };
}

export function configOverview(): {
    home: string;
    providers: ProviderOverview[];
    hasProvidersFile: boolean;
} {
    const paths = maziPaths();
    const providersJson = readJson(paths.providersFile) as
        | { providers?: ProviderConfig[] }
        | undefined;
    return {
        home: paths.home,
        providers: (providersJson?.providers ?? []).map((p) => {
            // 目录（能力）按 vendor 读取并按 id 合并到配置模型上；价格优先用入库官方价。
            const infos = builtinModelsFor(p.driver?.provider ?? '');
            const byId = new Map(infos.map((info) => [info.id, info]));
            return {
                id: p.id,
                // vendor 缺省回退 driver.provider：与价目源按 vendor 归组的口径保持一致。
                vendor: p.vendor?.trim() || p.driver?.provider || p.id,
                ...(p.pricing ? { pricing: schedulePricingView(p.pricing) } : {}),
                models: (p.models ?? []).map((m) => {
                    const info = byId.get(m.id);
                    const pricing =
                        m.pricing !== undefined
                            ? schedulePricingView(m.pricing)
                            : info?.pricing !== undefined
                              ? flatPricingView(info.pricing)
                              : undefined;
                    return {
                        id: m.id,
                        name: m.name,
                        ...(m.modelVersion !== undefined ? { modelVersion: m.modelVersion } : {}),
                        ...(m.contextWindow !== undefined
                            ? { contextWindow: m.contextWindow }
                            : {}),
                        ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
                        ...(pricing !== undefined ? { pricing } : {}),
                        ...(info !== undefined
                            ? {
                                  capabilities: {
                                      supportsTools: info.capabilities.supportsToolCalls,
                                      supportsReasoning:
                                          info.capabilities.supportsReasoning === true,
                                      supportsVision:
                                          info.capabilities.inputTypes.includes('image'),
                                  },
                              }
                            : {}),
                    };
                }),
            };
        }),
        hasProvidersFile: providersJson !== undefined,
    };
}
