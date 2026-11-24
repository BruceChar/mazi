/**
 * Skill 候选服务：从 GoalStore 的 invocation 轨迹 + conversations.json 挖掘重复模式。
 *
 * 只读轨迹、只写 `$MAZI_HOME/skill-candidates`；不修改 skills 根与挂载状态。
 * 设计见 docs/runtime/SKILL_CANDIDATES.md。
 */

import { DatabaseSync } from 'node:sqlite';
import {
    FileSkillCandidateStore,
    generateCandidateBundle,
    mineSkillCandidates,
    type SkillCandidate,
    type TraceOutputField,
    type TraceRun,
    type TraceToolCall,
} from '@mazi/runtime';
import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/api-error.js';
import Logger from '../common/log.js';
import { ApiRuntimeService } from '../common/runtime.service.js';
import { ConversationsService } from '../conversations/conversations.service.js';

const FAILED_STEP_STATUSES = new Set(['failed', 'error', 'cancelled']);
const URL_RE = /https?:\/\/[^\s"'<>]+/g;
const SENSITIVE_QUERY_RE = /^(key|token|access_token|signature|sig|secret|password|api_key)$/i;
const MAX_PREVIEW = 200;

/** 递归收集参数里的 http(s) host；只用于分组，不保留完整 URL。 */
function urlHostsOf(value: unknown, depth = 0): string[] {
    if (depth > 4) return [];
    if (typeof value === 'string') {
        const hosts: string[] = [];
        for (const match of value.matchAll(URL_RE)) {
            try {
                hosts.push(new URL(match[0]).host);
            } catch {
                // 非法 URL 忽略。
            }
        }
        return hosts;
    }
    if (Array.isArray(value)) return value.flatMap((item) => urlHostsOf(item, depth + 1));
    if (value !== null && typeof value === 'object') {
        return Object.values(value as Record<string, unknown>).flatMap((item) =>
            urlHostsOf(item, depth + 1),
        );
    }
    return [];
}

/** 脱敏后的参数预览：URL query 的敏感键替换为 ***，整体截断 200 字。 */
function previewOf(value: unknown): string {
    const raw = JSON.stringify(value ?? {});
    const redacted = raw.replace(/([?&]([^=&]+)=)([^&#"\\]+)/g, (match, prefix, key) =>
        SENSITIVE_QUERY_RE.test(String(key)) ? `${prefix}***` : match,
    );
    return redacted.length > MAX_PREVIEW ? `${redacted.slice(0, MAX_PREVIEW)}…` : redacted;
}

function argKeysOf(value: unknown): string[] {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
    return Object.keys(value as Record<string, unknown>).sort();
}

function typeOf(value: unknown): string {
    if (Array.isArray(value)) return 'array';
    if (value === null) return 'null';
    return typeof value;
}

/** 从 invocation 输出推断顶层字段；非 JSON 输出直接忽略。 */
function outputFieldsOf(output: unknown): TraceOutputField[] | undefined {
    let value = output;
    if (typeof output === 'string') {
        const text = output.trim();
        if (!text.startsWith('{') && !text.startsWith('[')) return undefined;
        try {
            value = JSON.parse(text);
        } catch {
            return undefined;
        }
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    return Object.entries(value as Record<string, unknown>)
        .slice(0, 20)
        .map(([name, field]) => ({ name, type: typeOf(field) }));
}

interface TraceStep {
    goalId: string;
    kind: string;
    status?: string;
    startedAt?: number;
    endedAt?: number;
    payload?: {
        toolName?: unknown;
        arguments?: unknown;
        output?: unknown;
    };
}

function stepTimeOf(step: TraceStep): number {
    return Number(step.endedAt ?? step.startedAt ?? 0);
}

function toolCallOf(step: TraceStep): TraceToolCall | undefined {
    const payload = step.payload;
    if (payload === undefined || typeof payload.toolName !== 'string') return undefined;
    const toolName = payload.toolName;
    const args = payload.arguments;
    const outputFields = outputFieldsOf(payload.output);
    return {
        toolName,
        argKeys: argKeysOf(args),
        argsPreview: previewOf(args),
        urlHosts: urlHostsOf(args),
        ...(outputFields !== undefined ? { outputFields } : {}),
    };
}

@Injectable()
export class SkillCandidatesService {
    private readonly logger = new Logger('skill-candidates');

    constructor(
        private readonly runtime: ApiRuntimeService,
        private readonly conversations: ConversationsService,
    ) {}

    private store(): FileSkillCandidateStore {
        return new FileSkillCandidateStore(this.runtime.homePaths.skillCandidatesDir);
    }

    /** 重新挖掘；保留已有候选的 generated/dismissed 状态与 bundle 路径。 */
    async mine(): Promise<{
        candidates: SkillCandidate[];
        summary: { total: number; candidate: number; generated: number; dismissed: number };
    }> {
        const runs = await this.collectRuns();
        const mined = mineSkillCandidates(runs, { now: Date.now() });
        const store = this.store();
        for (const candidate of mined) {
            const existing = store.read(candidate.id);
            candidate.status = existing?.status ?? 'candidate';
            candidate.createdAt = existing?.createdAt ?? candidate.createdAt;
            if (existing?.generatedAt !== undefined) candidate.generatedAt = existing.generatedAt;
            if (existing?.bundleDir !== undefined) candidate.bundleDir = existing.bundleDir;
            store.write(candidate);
        }
        this.logger.log(`skill candidates mined=${mined.length} runs=${runs.length}`);
        return this.snapshot();
    }

    list(): { candidates: SkillCandidate[] } {
        return { candidates: this.store().list() };
    }

    detail(id: string): SkillCandidate {
        const candidate = this.store().read(id);
        if (candidate === undefined) throw new ApiError(404, '候选不存在：' + id);
        return candidate;
    }

    generate(id: string): SkillCandidate {
        const store = this.store();
        const candidate = store.read(id);
        if (candidate === undefined) throw new ApiError(404, '候选不存在：' + id);
        const bundle = generateCandidateBundle(candidate, store.bundleDirOf(id));
        return store.patch(id, {
            status: 'generated',
            generatedAt: Date.now(),
            bundleDir: bundle.dir,
            updatedAt: Date.now(),
        }) as SkillCandidate;
    }

    dismiss(id: string): SkillCandidate {
        const store = this.store();
        const current = store.read(id);
        if (current === undefined) throw new ApiError(404, '候选不存在：' + id);
        if (current.status === 'dismissed') return current;
        return store.patch(id, {
            status: 'dismissed',
            updatedAt: Date.now(),
        }) as SkillCandidate;
    }

    private snapshot(): {
        candidates: SkillCandidate[];
        summary: { total: number; candidate: number; generated: number; dismissed: number };
    } {
        const candidates = this.store().list();
        const summary = { total: candidates.length, candidate: 0, generated: 0, dismissed: 0 };
        for (const item of candidates) summary[item.status] += 1;
        return { candidates, summary };
    }

    /** 读取主会话 Goal 库的 Steps，按 rootGoalId 组装挖掘输入。 */
    private async collectRuns(): Promise<TraceRun[]> {
        const runMap = new Map(
            this.conversations.allRuns().map((run) => [run.rootGoalId, run] as const),
        );
        const db = new DatabaseSync(this.runtime.homePaths.dbPath);
        try {
            const rows = db.prepare('SELECT json FROM goal_steps').all() as Array<{
                json: string;
            }>;
            const steps = rows
                .map((row) => {
                    try {
                        return JSON.parse(row.json) as TraceStep;
                    } catch {
                        return undefined;
                    }
                })
                .filter((step): step is TraceStep => step !== undefined);
            return this.buildRuns(runMap, steps);
        } finally {
            db.close();
        }
    }

    private buildRuns(
        runMap: Map<string, { rootGoalId: string; conversationId: string; title: string }>,
        steps: readonly TraceStep[],
    ): TraceRun[] {
        const stepsByGoal = new Map<string, TraceStep[]>();
        for (const step of steps) {
            if (!runMap.has(step.goalId)) continue;
            const group = stepsByGoal.get(step.goalId) ?? [];
            group.push(step);
            stepsByGoal.set(step.goalId, group);
        }
        const runs: TraceRun[] = [];
        for (const [rootGoalId, meta] of runMap) {
            const goalSteps = stepsByGoal.get(rootGoalId) ?? [];
            const toolCalls = goalSteps
                .filter((step) => step.kind === 'invocation' && step.payload?.toolName)
                .map(toolCallOf)
                .filter((call): call is TraceToolCall => call !== undefined);
            if (toolCalls.length === 0) continue;
            runs.push({
                conversationId: meta.conversationId,
                rootGoalId,
                input: meta.title,
                createdAt: Math.max(0, ...goalSteps.map(stepTimeOf)),
                success: !goalSteps.some(
                    (step) => step.status !== undefined && FAILED_STEP_STATUSES.has(step.status),
                ),
                toolCalls,
            });
        }
        return runs;
    }
}
