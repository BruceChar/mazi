/**
 * 单模式权限层的配置加载与校验。
 *
 * 配置只描述事实边界：可读写的目录根、可出站的域名、绝对禁止的路径/命令。
 * 判断留给判定器与人工；这里不做任何风险推断。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { type guard, stableStringify } from '@mazi/core';

import { maziPaths } from '../paths.js';

export const GUARD_CONFIG_VERSION = 1;

const CONFIG_DOC = [
    '单模式权限配置：只写事实边界，不写判断。',
    'fs.roots 是允许访问的目录根（access=write 才能写）；fs.deny 永远优先。',
    'network.allow 命中直接放行，network.deny 永远拒绝，其余默认交给判定器（default=judge）。',
    'commands.deny 命中直接拒绝；其余命令默认交给判定器。',
    'judge.model 缺省用运行时默认模型；没有可用模型时退化为静态规则判定器。',
].join(' ');

export class GuardConfigError extends Error {
    constructor(message: string) {
        super(`guard.json 非法：${message}`);
        this.name = 'GuardConfigError';
    }
}

function expandHomePath(value: string, home: string): string {
    if (value === '~') return home;
    if (value.startsWith('~/')) return join(home, value.slice(2));
    return value;
}

function normalizePattern(value: string, home: string): string {
    return expandHomePath(value.trim(), home);
}

function normalizeRootPath(value: string, home: string): string {
    const expanded = expandHomePath(value.trim(), home);
    const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(process.cwd(), expanded);
    try {
        // 与目标路径的 realpath 对齐：macOS 的 /tmp、/var 都可能是符号链接。
        return realpathSync(absolute);
    } catch {
        return absolute;
    }
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function enumOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
    if (typeof value !== 'string' || !allowed.includes(value as T)) {
        throw new GuardConfigError(`${field} 必须是 ${allowed.join(' | ')}`);
    }
    return value as T;
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
    if (!isRecord(value)) throw new GuardConfigError(`${field} 必须是 JSON 对象`);
    return value;
}

/**
 * 默认配置：home 只读、工作区可写；秘密目录与系统盘禁止。
 * 没有判定模型时也能开工（判定器退化为静态规则），但默认值本身不放松禁用清单。
 */
export function defaultGuardConfig(
    options: { workspaceRoot?: string; home?: string } = {},
): guard.GuardConfig {
    const home = options.home ?? homedir();
    const homePath = normalizeRootPath(home, home);
    const roots: guard.GuardFsRoot[] = [{ path: homePath, access: 'read' }];
    const workspaceRoot = options.workspaceRoot ?? process.cwd();
    roots.push({ path: normalizeRootPath(workspaceRoot, home), access: 'write' });
    return {
        version: GUARD_CONFIG_VERSION,
        fs: {
            roots,
            deny: [
                `${join(homePath, '.ssh')}/**`,
                `${join(homePath, '.aws')}/**`,
                `${join(homePath, '.gnupg')}/**`,
                `${join(homePath, '.config/gcloud')}/**`,
                join(homePath, '.mazi/secrets.json'),
                '**/.env',
                '/etc/**',
                '/System/**',
            ],
        },
        network: { allow: [], deny: [], default: 'judge' },
        commands: {
            deny: [
                'sudo *',
                'su *',
                'mkfs*',
                'shutdown*',
                'reboot*',
                'dd of=/dev/*',
                'rm -rf /',
                'rm -rf /*',
            ],
            default: 'judge',
        },
        judge: { timeoutMs: 8000, minConfidence: 0.7 },
        limits: { maxPreviewChars: 200 },
    };
}

/** 严格校验：类型不对直接报错，避免手误静默失效。 */
export function validateGuardConfig(
    raw: unknown,
    options: { home?: string } = {},
): guard.GuardConfig {
    const home = options.home ?? homedir();
    const homePath = normalizeRootPath(home, home);
    const root = requireRecord(raw, '顶层');

    if (root.version !== GUARD_CONFIG_VERSION) {
        throw new GuardConfigError(`version 必须是 ${GUARD_CONFIG_VERSION}`);
    }

    const fsSection = requireRecord(root.fs, 'fs');
    if (!Array.isArray(fsSection.roots) || fsSection.roots.length === 0) {
        throw new GuardConfigError('fs.roots 至少需要一个目录根');
    }
    const roots: guard.GuardFsRoot[] = [];
    for (const item of fsSection.roots) {
        const entry = requireRecord(item, 'fs.roots[]');
        if (typeof entry.path !== 'string' || entry.path.trim().length === 0) {
            throw new GuardConfigError('fs.roots[].path 必须是非空字符串');
        }
        roots.push({
            path: normalizeRootPath(entry.path, homePath),
            access: enumOf(entry.access, ['read', 'write'] as const, 'fs.roots[].access'),
        });
    }
    if (!isStringArray(fsSection.deny)) throw new GuardConfigError('fs.deny 必须是字符串数组');
    const network = requireRecord(root.network, 'network');
    if (!isStringArray(network.allow)) throw new GuardConfigError('network.allow 必须是字符串数组');
    if (!isStringArray(network.deny)) throw new GuardConfigError('network.deny 必须是字符串数组');
    const networkDefault = enumOf(
        network.default ?? 'judge',
        ['judge', 'ask', 'allow'] as const,
        'network.default',
    );

    const commands = requireRecord(root.commands, 'commands');
    if (!isStringArray(commands.deny)) throw new GuardConfigError('commands.deny 必须是字符串数组');
    const commandDefault = enumOf(
        commands.default ?? 'judge',
        ['judge', 'ask', 'allow'] as const,
        'commands.default',
    );

    const judge = requireRecord(root.judge ?? {}, 'judge');
    const judgeModel = judge.model;
    if (judgeModel !== undefined && (typeof judgeModel !== 'string' || judgeModel.length === 0)) {
        throw new GuardConfigError('judge.model 必须是非空字符串');
    }
    const timeoutMs = judge.timeoutMs ?? 8000;
    if (typeof timeoutMs !== 'number' || timeoutMs < 500 || timeoutMs > 60_000) {
        throw new GuardConfigError('judge.timeoutMs 必须在 500..60000 之间');
    }
    const minConfidence = judge.minConfidence ?? 0.7;
    if (typeof minConfidence !== 'number' || minConfidence < 0 || minConfidence > 1) {
        throw new GuardConfigError('judge.minConfidence 必须在 0..1 之间');
    }

    const limits = requireRecord(root.limits ?? {}, 'limits');
    const maxPreviewChars = limits.maxPreviewChars ?? 200;
    if (
        typeof maxPreviewChars !== 'number' ||
        !Number.isInteger(maxPreviewChars) ||
        maxPreviewChars < 32 ||
        maxPreviewChars > 2000
    ) {
        throw new GuardConfigError('limits.maxPreviewChars 必须是 32..2000 的整数');
    }

    return {
        version: GUARD_CONFIG_VERSION,
        fs: {
            roots,
            deny: fsSection.deny.map((item) => normalizePattern(item, homePath)),
        },
        network: {
            allow: network.allow.map((item) => item.trim()),
            deny: network.deny.map((item) => item.trim()),
            default: networkDefault,
        },
        commands: {
            deny: commands.deny.map((item) => normalizePattern(item, homePath)),
            default: commandDefault,
        },
        judge: {
            ...(typeof judgeModel === 'string' ? { model: judgeModel } : {}),
            timeoutMs,
            minConfidence,
        },
        limits: { maxPreviewChars },
    };
}

/** 配置快照指纹：决策记录据此回溯“当时用的是哪一版边界”。 */
export function guardConfigDigest(config: guard.GuardConfig): string {
    return createHash('sha256').update(stableStringify(config)).digest('hex');
}

export function renderDefaultGuardConfig(config: guard.GuardConfig): string {
    return `${JSON.stringify({ _doc: CONFIG_DOC, ...config }, null, 2)}\n`;
}

/**
 * 写回配置：先校验（含 realpath 归一），再整文件替换。
 * 只允许在既有边界上加严或调整；拒绝会抛出 GuardConfigError，由调用方转成 400。
 */
export function saveGuardConfig(
    raw: unknown,
    options: { home?: string; file?: string } = {},
): LoadedGuardConfig {
    const home = options.home ?? homedir();
    const file = options.file ?? maziPaths(home).guardConfigFile;
    const config = validateGuardConfig(raw, { home });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, renderDefaultGuardConfig(config), 'utf8');
    return { config, file, digest: guardConfigDigest(config), created: false };
}

export interface LoadGuardConfigOptions {
    home?: string;
    workspaceRoot?: string;
    /** 显式文件路径；缺省 $MAZI_HOME/config/auth/guard.json。 */
    file?: string;
    /** 文件缺失时写一份自说明模板；默认 true。 */
    createIfMissing?: boolean;
}

export interface LoadedGuardConfig {
    config: guard.GuardConfig;
    file: string;
    digest: string;
    created: boolean;
}

/**
 * 加载配置：缺失 → 写模板（失败不阻断）；损坏/非法 → 抛出，由调用方 fail-closed。
 * 这里不静默回退默认，否则一次手误会被悄悄忽略。
 */
export function loadGuardConfig(options: LoadGuardConfigOptions = {}): LoadedGuardConfig {
    const home = options.home ?? homedir();
    const file = options.file ?? maziPaths(home).guardConfigFile;
    const exists = existsSync(file);
    if (!exists) {
        const config = defaultGuardConfig({
            home,
            ...(options.workspaceRoot !== undefined
                ? { workspaceRoot: options.workspaceRoot }
                : {}),
        });
        if (options.createIfMissing !== false) {
            try {
                mkdirSync(dirname(file), { recursive: true });
                writeFileSync(file, renderDefaultGuardConfig(config), 'utf8');
            } catch {
                // 只读文件系统/权限不足：仍用默认配置开工，不阻断会话。
            }
        }
        return { config, file, digest: guardConfigDigest(config), created: true };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        throw new GuardConfigError(`无法解析 ${file}：${(error as Error).message}`);
    }
    const config = validateGuardConfig(parsed, { home });
    return { config, file, digest: guardConfigDigest(config), created: false };
}
