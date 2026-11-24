/**
 * skill-mining —— 从历史 run 轨迹挖掘重复的工具用法族，产出 Skill 候选。
 *
 * 纪律见 docs/runtime/SKILL_CANDIDATES.md：
 * - 只读轨迹，不写 GoalStore / conversations / skills 根；
 * - 候选只做分组、评分、证据与 schema 草案，不生成业务代码；
 * - 生成候选包只写 staging 目录，安装仍走用户显式挂载。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const GENERIC_TOOLS = new Set([
    'fs.read',
    'fs.list',
    'rg',
    'fd',
    'ls',
    'cat',
    'bat',
    'eza',
    'date',
    'shell.run',
    'git',
    'git.status',
]);

const GENERIC_HOSTS = new Set(['ipinfo.io', 'localhost', '127.0.0.1', '0.0.0.0', '::1']);

const MAX_TOOL_CALLS = 8;
const MAX_EVIDENCE = 8;
const MAX_FIELDS = 20;

export interface TraceOutputField {
    name: string;
    type: string;
}

/** 一条 invocation 的投影；不保存完整输出。 */
export interface TraceToolCall {
    toolName: string;
    argKeys: string[];
    /** 脱敏、截断后的参数预览。 */
    argsPreview: string;
    /** 参数里出现的 http(s) host。 */
    urlHosts: string[];
    /** 输出为 JSON 时的顶层字段与类型。 */
    outputFields?: TraceOutputField[];
}

/** 一个 run（root goal）的挖掘输入。 */
export interface TraceRun {
    conversationId: string;
    rootGoalId: string;
    input: string;
    createdAt: number;
    success: boolean;
    toolCalls: TraceToolCall[];
}

export type SkillCandidateStatus = 'candidate' | 'generated' | 'dismissed';

export interface SkillCandidateEvidence {
    conversationId: string;
    rootGoalId: string;
    input: string;
    createdAt: number;
    success: boolean;
    toolCalls: Array<{ toolName: string; argsPreview: string }>;
}

export interface SkillCandidateTool {
    name: string;
    count: number;
    argKeys: string[];
}

export interface SkillCandidateRisk {
    network: boolean;
    shell: boolean;
    writes: boolean;
}

export interface SkillCandidate {
    id: string;
    signature: string;
    title: string;
    status: SkillCandidateStatus;
    score: number;
    recurrence: {
        runs: number;
        conversations: number;
        successes: number;
        failures: number;
    };
    tools: SkillCandidateTool[];
    evidence: SkillCandidateEvidence[];
    /** 从历史 JSON 输出推断的顶层字段；没有则空对象。 */
    schemaDraft: {
        type: 'object';
        properties: Record<string, { type: string }>;
        required: string[];
    };
    risk: SkillCandidateRisk;
    createdAt: number;
    updatedAt: number;
    generatedAt?: number;
    bundleDir?: string;
}

export interface MiningOptions {
    minRuns?: number;
    minConversations?: number;
    minSuccessRate?: number;
    now?: number;
}

function sha1(value: string): string {
    return createHash('sha1').update(value).digest('hex');
}

function unique<T>(values: readonly T[]): T[] {
    return [...new Set(values)];
}

function lastInterestingHost(run: TraceRun): string | undefined {
    for (let index = run.toolCalls.length - 1; index >= 0; index -= 1) {
        const hosts = run.toolCalls[index]?.urlHosts ?? [];
        for (let hostIndex = hosts.length - 1; hostIndex >= 0; hostIndex -= 1) {
            const host = hosts[hostIndex];
            if (host !== undefined && !GENERIC_HOSTS.has(host)) return host;
        }
    }
    return undefined;
}

/**
 * 分组键：最后一个非通用数据源 host + 数据工具链；没有 host 时退化为
 * 「工具(参数键)」形状。通用本地工具不参与，避免把 date/ls 之类的噪声算进签名。
 */
export function signatureOf(run: TraceRun): string | undefined {
    if (run.toolCalls.length === 0 || run.toolCalls.length > MAX_TOOL_CALLS) return undefined;
    const host = lastInterestingHost(run);
    const dataTools = run.toolCalls.filter((call) => !GENERIC_TOOLS.has(call.toolName));
    if (host !== undefined) {
        const names = unique(dataTools.map((call) => call.toolName)).sort();
        return `net:${host}|${names.join('>')}`;
    }
    if (dataTools.length === 0) return undefined;
    return `local:${run.toolCalls
        .map((call) => `${call.toolName}(${unique(call.argKeys).sort().join(',')})`)
        .join('>')}`;
}

function titleOf(signature: string, runs: readonly TraceRun[]): string {
    if (signature.startsWith('net:')) {
        const host = signature.slice(4).split('|')[0] ?? signature;
        return `${host} 数据获取`;
    }
    const tools = unique(runs.flatMap((run) => run.toolCalls.map((call) => call.toolName)));
    return tools.join(' → ');
}

function riskOf(runs: readonly TraceRun[]): SkillCandidateRisk {
    let network = false;
    let shell = false;
    let writes = false;
    for (const run of runs) {
        for (const call of run.toolCalls) {
            if (
                call.urlHosts.length > 0 ||
                call.toolName === 'web.search' ||
                call.toolName === 'web.fetch' ||
                call.toolName === 'xh'
            ) {
                network = true;
            }
            if (call.toolName === 'shell.run') shell = true;
            if (/^(edit\.|fs\.write|write|apply_patch)/.test(call.toolName)) writes = true;
        }
    }
    return { network, shell, writes };
}

function schemaOf(runs: readonly TraceRun[]): SkillCandidate['schemaDraft'] {
    const counts = new Map<string, { count: number; types: Map<string, number> }>();
    for (const run of runs) {
        const seen = new Set<string>();
        for (const call of run.toolCalls) {
            for (const field of call.outputFields ?? []) {
                if (seen.has(field.name)) continue;
                seen.add(field.name);
                const entry = counts.get(field.name) ?? { count: 0, types: new Map() };
                entry.count += 1;
                entry.types.set(field.type, (entry.types.get(field.type) ?? 0) + 1);
                counts.set(field.name, entry);
            }
        }
    }
    const entries = [...counts.entries()]
        .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
        .slice(0, MAX_FIELDS);
    const properties: Record<string, { type: string }> = {};
    const required: string[] = [];
    const threshold = Math.max(1, Math.ceil(runs.length * 0.8));
    for (const [name, entry] of entries) {
        const type = [...entry.types.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'string';
        properties[name] = { type };
        if (entry.count >= threshold) required.push(name);
    }
    return { type: 'object', properties, required };
}

function scoreOf(runs: readonly TraceRun[], conversationCount: number): number {
    const successRate = runs.filter((run) => run.success).length / runs.length;
    const averageCalls =
        runs.reduce((sum, run) => sum + run.toolCalls.length, 0) / Math.max(1, runs.length);
    const recurrence = Math.min(runs.length / 8, 1) * 45;
    const conversations = Math.min(conversationCount / 4, 1) * 15;
    const success = successRate * 25;
    const efficiency = (averageCalls <= 4 ? 1 : 0.6) * 15;
    return Math.round(recurrence + conversations + success + efficiency);
}

function evidenceOf(runs: readonly TraceRun[]): SkillCandidateEvidence[] {
    return runs
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, MAX_EVIDENCE)
        .map((run) => ({
            conversationId: run.conversationId,
            rootGoalId: run.rootGoalId,
            input: run.input,
            createdAt: run.createdAt,
            success: run.success,
            toolCalls: run.toolCalls.map((call) => ({
                toolName: call.toolName,
                argsPreview: call.argsPreview,
            })),
        }));
}

function toolsOf(runs: readonly TraceRun[]): SkillCandidateTool[] {
    const stats = new Map<string, { count: number; argKeys: Set<string> }>();
    for (const run of runs) {
        for (const call of run.toolCalls) {
            const entry = stats.get(call.toolName) ?? { count: 0, argKeys: new Set<string>() };
            entry.count += 1;
            for (const key of call.argKeys) entry.argKeys.add(key);
            stats.set(call.toolName, entry);
        }
    }
    return [...stats.entries()]
        .map(([name, entry]) => ({
            name,
            count: entry.count,
            argKeys: [...entry.argKeys].sort(),
        }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * 纯函数挖掘：按 signature 分组 → 阈值过滤 → 评分/证据/风险/schema。
 * `now` 只影响 createdAt/updatedAt，保证测试可固定。
 */
export function mineSkillCandidates(
    runs: readonly TraceRun[],
    options: MiningOptions = {},
): SkillCandidate[] {
    const minRuns = options.minRuns ?? 3;
    const minConversations = options.minConversations ?? 2;
    const minSuccessRate = options.minSuccessRate ?? 0.7;
    const now = options.now ?? Date.now();
    const groups = new Map<string, TraceRun[]>();
    for (const run of runs) {
        const signature = signatureOf(run);
        if (signature === undefined) continue;
        const group = groups.get(signature) ?? [];
        group.push(run);
        groups.set(signature, group);
    }
    const candidates: SkillCandidate[] = [];
    for (const [signature, group] of groups) {
        if (group.length < minRuns) continue;
        const conversations = unique(group.map((run) => run.conversationId)).length;
        if (conversations < minConversations) continue;
        const successRate = group.filter((run) => run.success).length / group.length;
        if (successRate < minSuccessRate) continue;
        candidates.push({
            id: sha1(signature).slice(0, 12),
            signature,
            title: titleOf(signature, group),
            status: 'candidate',
            score: scoreOf(group, conversations),
            recurrence: {
                runs: group.length,
                conversations,
                successes: group.filter((run) => run.success).length,
                failures: group.filter((run) => !run.success).length,
            },
            tools: toolsOf(group),
            evidence: evidenceOf(group),
            schemaDraft: schemaOf(group),
            risk: riskOf(group),
            createdAt: now,
            updatedAt: now,
        });
    }
    return candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

function frontmatterValue(value: string): string {
    return JSON.stringify(value);
}

function skillMarkdownOf(candidate: SkillCandidate): string {
    const steps = candidate.tools.map((tool, index) => {
        const keys = tool.argKeys.length > 0 ? `（参数：${tool.argKeys.join(', ')}）` : '';
        return `${index + 1}. 使用 \`${tool.name}\`${keys}`;
    });
    const examples = candidate.evidence
        .slice(0, 3)
        .map((item) => `- ${item.input}`)
        .join('\n');
    const risks = [
        candidate.risk.network ? '访问外网' : undefined,
        candidate.risk.shell ? '执行 shell 命令' : undefined,
        candidate.risk.writes ? '写文件/改状态' : undefined,
    ].filter((value): value is string => value !== undefined);
    return [
        '---',
        `name: candidate-${candidate.id}`,
        `description: ${frontmatterValue(
            `从历史轨迹蒸馏的候选能力：${candidate.title}（${candidate.recurrence.runs} 次复现，未评审）`,
        )}`,
        '---',
        '',
        `# ${candidate.title}`,
        '',
        '> 自动蒸馏的候选 Skill，**未经影子回放与人工评审**。不要直接挂载；先核对证据与输出契约。',
        '',
        '## 何时使用',
        '',
        examples.length > 0 ? examples : `- ${candidate.signature}`,
        '',
        '## 步骤',
        '',
        ...steps,
        '',
        '## 输出',
        '',
        '按同目录 `schema.json` 返回结构化结果；缺失字段置 `null` 并说明原因；',
        '需要引用时保留来源 URL。',
        '',
        '## 注意事项',
        '',
        `- 权限：read-only；副作用：${risks.length > 0 ? risks.join('、') : '无'}。`,
        '- 这是候选包，安装前需人工确认触发条件与失败回退。',
        `- provenance: signature \`${candidate.signature}\`，${candidate.recurrence.runs} runs / ${candidate.recurrence.conversations} conversations。`,
        '',
    ].join('\n');
}

export interface GeneratedBundle {
    dir: string;
    files: string[];
}

/**
 * 在 staging 目录生成候选能力包；只写该目录，不碰 skills 根。
 * 幂等：同 id 重复生成覆盖同目录文件。
 */
export function generateCandidateBundle(
    candidate: SkillCandidate,
    bundleDir: string,
): GeneratedBundle {
    mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
    const schema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        title: `skill-candidate-${candidate.id}`,
        description: `从 ${candidate.recurrence.runs} 条历史轨迹推断的输出字段草案`,
        ...candidate.schemaDraft,
    };
    const policy = {
        permission: 'read-only',
        sideEffects: [
            ...(candidate.risk.network ? ['net'] : []),
            ...(candidate.risk.shell ? ['shell'] : []),
            ...(candidate.risk.writes ? ['write'] : []),
        ],
        cacheTtlSeconds: 0,
        source: 'skill-candidate-mining',
        requiresReview: true,
    };
    const cases = candidate.evidence.map((item) => ({
        input: item.input,
        conversationId: item.conversationId,
        rootGoalId: item.rootGoalId,
        toolCalls: item.toolCalls,
    }));
    const files: Array<[string, string]> = [
        ['SKILL.md', skillMarkdownOf(candidate)],
        ['schema.json', JSON.stringify(schema, null, 2)],
        ['policy.json', JSON.stringify(policy, null, 2)],
        ['eval/cases.jsonl', cases.map((item) => JSON.stringify(item)).join('\n')],
    ];
    for (const [relative, content] of files) {
        const path = join(bundleDir, relative);
        mkdirSync(join(bundleDir, relative.includes('/') ? relative.split('/')[0] : '.'), {
            recursive: true,
            mode: 0o700,
        });
        writeFileSync(path, content.endsWith('\n') ? content : `${content}\n`, {
            encoding: 'utf8',
            mode: 0o600,
        });
    }
    return { dir: bundleDir, files: files.map(([relative]) => relative) };
}

/** 文件实现：`$MAZI_HOME/skill-candidates/<id>.json`；bundle 放同目录 <id>/bundle。 */
export class FileSkillCandidateStore {
    constructor(private readonly dir: string) {}

    private fileOf(id: string): string {
        return join(this.dir, `${id}.json`);
    }

    list(): SkillCandidate[] {
        if (!existsSync(this.dir)) return [];
        const candidates: SkillCandidate[] = [];
        for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
            try {
                const parsed = JSON.parse(
                    readFileSync(join(this.dir, entry.name), 'utf8'),
                ) as SkillCandidate;
                if (typeof parsed.id === 'string') candidates.push(parsed);
            } catch {
                // 坏文件不阻塞列表；挖掘会重写。
            }
        }
        return candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    }

    read(id: string): SkillCandidate | undefined {
        const file = this.fileOf(id);
        if (!existsSync(file)) return undefined;
        try {
            return JSON.parse(readFileSync(file, 'utf8')) as SkillCandidate;
        } catch {
            return undefined;
        }
    }

    write(candidate: SkillCandidate): SkillCandidate {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        writeFileSync(this.fileOf(candidate.id), JSON.stringify(candidate, null, 2), {
            encoding: 'utf8',
            mode: 0o600,
        });
        return candidate;
    }

    patch(id: string, patch: Partial<SkillCandidate>): SkillCandidate | undefined {
        const current = this.read(id);
        if (current === undefined) return undefined;
        return this.write({ ...current, ...patch });
    }

    bundleDirOf(id: string): string {
        return join(this.dir, id, 'bundle');
    }
}
