/**
 * 确定性边界判定：只回答"在不在配置边界内"，不做风险推断。
 *
 * 输出四种模式：
 * - allow：命中白名单/边界内，直接放行并留痕；
 * - deny：命中禁用清单或越出可写根，硬拒绝；
 * - ask：越界读、无法验证的写，直接交人工（不消耗判定器）；
 * - judge：边界内的灰区，交给判定器（模型或静态降级）。
 */

import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { type guard, stableStringify } from '@mazi/core';

import type { ToolConfig } from '../config.js';

import { matchPathPattern, matchWildcard } from './glob.js';

export type RuleMode = 'allow' | 'deny' | 'ask' | 'judge';

export interface GuardOp {
    tool: string;
    action: guard.GuardAction;
    target: string;
    targetKind: guard.GuardTargetKind;
    preview: string;
    argsDigest: string;
    irreversible: boolean;
}

export interface RuleDecision {
    mode: RuleMode;
    basis: guard.GuardBasis;
    matched: string[];
    reason: string;
    /** 判定器给出 allow 时，确定性边界是否允许放行。 */
    allowIsSafe: boolean;
}

const DELETE_TOOLS = new Set(['delete', 'fs.delete', 'rm', 'rmdir']);

/** 写入这些路径会改变"将来会被自动执行的能力边界"，一律交判定器。 */
const ENVELOPE_PATTERNS = [
    '**/.husky/**',
    '**/.git/hooks/**',
    '**/.github/workflows/**',
    '**/.gitlab-ci.yml',
    '**/.circleci/**',
    '**/.pre-commit-config.yaml',
    '**/.bashrc',
    '**/.zshrc',
    '**/.bash_profile',
    '**/.profile',
    '**/.envrc',
    '**/authorized_keys',
    '**/.config/systemd/**',
    '**/.gitconfig',
    '**/.npmrc',
    '**/.yarnrc',
    '**/.crontab',
    '**/package.json',
];

function firstString(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
    for (const key of keys) {
        const value = args[key];
        if (typeof value === 'string' && value.trim().length > 0) return value;
    }
    return undefined;
}

function commandOf(tool: ToolConfig, args: Record<string, unknown>): string | undefined {
    if (tool.name === 'shell.run') {
        const value = args.command;
        if (typeof value === 'string') return value;
        if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
            return value.join(' ');
        }
        return undefined;
    }
    if (tool.name === 'git') {
        const value = args.args ?? args.command;
        if (typeof value === 'string') return `git ${value}`;
        if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
            return `git ${value.join(' ')}`;
        }
    }
    return undefined;
}

function hostOf(value: string): string {
    const trimmed = value.trim();
    try {
        return new URL(trimmed).hostname.toLowerCase();
    } catch {
        return (
            trimmed
                .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
                .split('/')[0]
                ?.split(':')[0]
                ?.toLowerCase() ?? trimmed.toLowerCase()
        );
    }
}

function realpathOrSelf(path: string): string {
    const absolute = isAbsolute(path) ? resolve(path) : resolve(process.cwd(), path);
    try {
        return realpathSync(absolute);
    } catch {
        return absolute;
    }
}

/** 解析目标路径：相对工作区解析；存在则取 realpath，防止符号链接逃逸。 */
function resolveTargetPath(value: string, workspaceRoot?: string): string {
    const base = realpathOrSelf(workspaceRoot ?? process.cwd());
    const absolute = resolve(base, value);
    try {
        return normalizePath(realpathSync(absolute));
    } catch {
        try {
            // 目标尚未创建：对父目录取 realpath，再拼回文件名。
            return normalizePath(join(realpathSync(dirname(absolute)), basename(absolute)));
        } catch {
            return normalizePath(absolute);
        }
    }
}

function isInside(root: string, path: string): boolean {
    const rel = relative(root, path);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function normalizePath(path: string): string {
    return path.replaceAll('\\', '/');
}

/** 把一次工具调用归一化成 op：只读参数、解析路径、截断预览。 */
export function classifyOperation(input: {
    tool: ToolConfig;
    args: Record<string, unknown>;
    workspaceRoot?: string;
    maxPreviewChars: number;
}): GuardOp {
    const { tool, args, workspaceRoot } = input;
    const command = commandOf(tool, args);
    const pathValue = firstString(args, ['path', 'file', 'dir', 'target', 'a', 'b']);
    const hostValue = firstString(args, ['url', 'host', 'endpoint']);

    let action: guard.GuardAction = 'read';
    let targetKind: guard.GuardTargetKind = 'none';
    let target = '';

    if (command !== undefined) {
        action = 'exec';
        targetKind = 'command';
        target = command.trim();
    } else if (DELETE_TOOLS.has(tool.name) || /(^|\.)delete$/i.test(tool.name)) {
        action = 'delete';
    } else if (tool.sideEffects.includes('net')) {
        action = 'egress';
        if (hostValue !== undefined) {
            targetKind = 'host';
            target = hostOf(hostValue);
        } else if (pathValue !== undefined) {
            targetKind = 'path';
            target = normalizePath(resolveTargetPath(pathValue, workspaceRoot));
            action = 'write';
        }
    } else if (tool.irreversible || tool.sideEffects.includes('fs')) {
        action = 'write';
    }

    if (action !== 'delete' && action !== 'exec' && pathValue !== undefined) {
        targetKind = 'path';
        target = normalizePath(resolveTargetPath(pathValue, workspaceRoot));
    }
    if (action === 'delete' && pathValue !== undefined) {
        targetKind = 'path';
        target = normalizePath(resolveTargetPath(pathValue, workspaceRoot));
    }

    const rawPreview = [command, hostValue, pathValue].find((item) => item !== undefined) ?? '';
    const preview =
        rawPreview.length > input.maxPreviewChars
            ? `${rawPreview.slice(0, input.maxPreviewChars)}…`
            : rawPreview;

    return {
        tool: tool.name,
        action,
        target,
        targetKind,
        preview,
        argsDigest: stableStringify(args),
        irreversible: tool.irreversible === true,
    };
}

function matchAnyPath(patterns: readonly string[], path: string): number {
    const normalized = normalizePath(path);
    return patterns.findIndex((pattern) => matchPathPattern(pattern, normalized));
}

function writeRootFor(config: guard.GuardConfig, path: string): number {
    return config.fs.roots.findIndex(
        (root) => root.access === 'write' && isInside(root.path, path),
    );
}

function readRootFor(config: guard.GuardConfig, path: string): number {
    return config.fs.roots.findIndex((root) => isInside(root.path, path));
}

function judgeDecision(reason: string, allowIsSafe: boolean, matched: string[] = []): RuleDecision {
    return { mode: 'judge', basis: 'judge', matched, reason, allowIsSafe };
}

/** 配置边界判定。返回 allow/deny/ask/judge 与命中的规则。 */
export function decideByConfig(op: GuardOp, config: guard.GuardConfig): RuleDecision {
    if (op.targetKind === 'path' && op.target.length > 0) {
        const denyIndex = matchAnyPath(config.fs.deny, op.target);
        if (denyIndex >= 0) {
            return {
                mode: 'deny',
                basis: 'config-deny',
                matched: [`fs.deny[${denyIndex}]`],
                reason: `命中禁用路径：${op.target}`,
                allowIsSafe: false,
            };
        }
    }

    if (op.action === 'exec' && op.target.length > 0) {
        const denyIndex = config.commands.deny.findIndex((pattern) =>
            matchWildcard(pattern, op.target),
        );
        if (denyIndex >= 0) {
            return {
                mode: 'deny',
                basis: 'config-deny',
                matched: [`commands.deny[${denyIndex}]`],
                reason: `命中禁用命令：${op.target}`,
                allowIsSafe: false,
            };
        }
    }

    if (op.action === 'egress' && op.targetKind === 'host' && op.target.length > 0) {
        const denyIndex = config.network.deny.findIndex((pattern) =>
            matchWildcard(pattern, op.target),
        );
        if (denyIndex >= 0) {
            return {
                mode: 'deny',
                basis: 'config-deny',
                matched: [`network.deny[${denyIndex}]`],
                reason: `命中禁用域名：${op.target}`,
                allowIsSafe: false,
            };
        }
        const allowIndex = config.network.allow.findIndex((pattern) =>
            matchWildcard(pattern, op.target),
        );
        if (allowIndex >= 0) {
            return {
                mode: 'allow',
                basis: 'config-allow',
                matched: [`network.allow[${allowIndex}]`],
                reason: `域名在白名单：${op.target}`,
                allowIsSafe: true,
            };
        }
        if (config.network.default === 'allow') {
            return {
                mode: 'allow',
                basis: 'config-allow',
                matched: ['network.default'],
                reason: 'network.default=allow',
                allowIsSafe: true,
            };
        }
        if (config.network.default === 'ask') {
            return {
                mode: 'ask',
                basis: 'config-deny',
                matched: ['network.default'],
                reason: `域名不在白名单：${op.target}`,
                allowIsSafe: false,
            };
        }
        return judgeDecision(`域名不在白名单：${op.target}`, false);
    }

    switch (op.action) {
        case 'read': {
            if (op.targetKind === 'path' && op.target.length > 0) {
                const index = readRootFor(config, op.target);
                if (index >= 0) {
                    return {
                        mode: 'allow',
                        basis: 'config-allow',
                        matched: [`fs.roots[${index}]`],
                        reason: '读取在允许目录内',
                        allowIsSafe: true,
                    };
                }
                return {
                    mode: 'ask',
                    basis: 'config-deny',
                    matched: ['fs.roots'],
                    reason: `读取越出允许目录：${op.target}`,
                    allowIsSafe: false,
                };
            }
            return {
                mode: 'allow',
                basis: 'config-allow',
                matched: [],
                reason: '无文件系统/网络目标的只读调用',
                allowIsSafe: true,
            };
        }
        case 'write': {
            if (op.targetKind !== 'path' || op.target.length === 0) {
                return judgeDecision('写操作缺少可验证目标', false);
            }
            const index = writeRootFor(config, op.target);
            if (index < 0) {
                return {
                    mode: 'deny',
                    basis: 'config-deny',
                    matched: ['fs.roots:write'],
                    reason: `写入越出可写根：${op.target}`,
                    allowIsSafe: false,
                };
            }
            const envelopeIndex = matchAnyPath(ENVELOPE_PATTERNS, op.target);
            if (envelopeIndex >= 0) {
                return judgeDecision(
                    `写入能力边界文件（${ENVELOPE_PATTERNS[envelopeIndex]}）`,
                    true,
                    [`envelope:${ENVELOPE_PATTERNS[envelopeIndex]}`],
                );
            }
            return {
                mode: 'allow',
                basis: 'config-allow',
                matched: [`fs.roots[${index}]`],
                reason: '写入在可写根内',
                allowIsSafe: true,
            };
        }
        case 'delete': {
            if (op.targetKind !== 'path' || op.target.length === 0) {
                return judgeDecision('删除操作缺少可验证目标', false);
            }
            const index = writeRootFor(config, op.target);
            if (index < 0) {
                return {
                    mode: 'deny',
                    basis: 'config-deny',
                    matched: ['fs.roots:write'],
                    reason: `删除越出可写根：${op.target}`,
                    allowIsSafe: false,
                };
            }
            // 删除不可撤回：判定器可以说明风险，但不能把 ask 变成 allow。
            return {
                mode: 'ask',
                basis: 'judge',
                matched: [`fs.roots[${index}]`],
                reason: `删除不可撤回：${op.target}`,
                allowIsSafe: false,
            };
        }
        case 'exec': {
            if (op.target.length === 0) return judgeDecision('命令为空，无法判定', false);
            if (config.commands.default === 'allow') {
                return {
                    mode: 'allow',
                    basis: 'config-allow',
                    matched: ['commands.default'],
                    reason: 'commands.default=allow',
                    allowIsSafe: true,
                };
            }
            if (config.commands.default === 'ask') {
                return {
                    mode: 'ask',
                    basis: 'config-deny',
                    matched: ['commands.default'],
                    reason: 'commands.default=ask',
                    allowIsSafe: false,
                };
            }
            return judgeDecision(`命令需判定：${op.target}`, true);
        }
        case 'egress': {
            if (op.targetKind !== 'host' || op.target.length === 0) {
                // 无具体目标的网络读（如搜索）不构成数据出站到指定对手方。
                if (!op.irreversible) {
                    return {
                        mode: 'allow',
                        basis: 'config-allow',
                        matched: [],
                        reason: '无明确出站目标的网络读',
                        allowIsSafe: true,
                    };
                }
                return judgeDecision('出站目标不明确', false);
            }
            return judgeDecision(`出站目标需判定：${op.target}`, false);
        }
        default:
            return judgeDecision('未知操作类型', false);
    }
}
