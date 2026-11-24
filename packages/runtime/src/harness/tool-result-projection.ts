/**
 * 工具结果投影：进入模型 context 前的确定性视图压缩。
 *
 * 只决定「模型看到什么」：真实输出仍保存在 invocation Step；被丢弃的原文由
 * tool-result-store 落盘并给出 path + sha256，可回查、可回放。
 * 不调模型、不读全局状态，同输入同输出（设计见 docs/runtime/TOOL_RESULT_PROJECTION.md）。
 */

/** 默认单条工具结果进入 context 的估算 token 预算（0 或负数由调用方关闭投影）。 */
export const DEFAULT_TOOL_RESULT_BUDGET_TOKENS = 8000;

/** 文件/编辑类工具的输出是任务关键事实，默认不投影（避免模型基于残缺文件改动）。 */
export const DEFAULT_TOOL_RESULT_EXEMPT_PREFIXES: readonly string[] = ['fs.', 'edit.'];

/**
 * BPE tokenizer 对长文本是 O(n²) 级（实测 20k 重复字符要 20s+），投影内部不能逐节点调用；
 * 这里用偏保守的字符近似：CJK 1 字 ≈ 1 token，其余 3 字符 ≈ 1 token。
 * 只用于预算裁剪，最终 context 用量仍以 provider 上报为准。
 */
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;

function fastTokens(text: string): number {
    if (text.length === 0) return 0;
    let cjk = 0;
    let other = 0;
    for (const char of text) {
        if (CJK_CHAR.test(char)) cjk += 1;
        else other += 1;
    }
    return cjk + Math.ceil(other / 3);
}

export type ToolResultProjector = 'none' | 'json.budget' | 'text.middle';

export interface ToolResultProjectionMeta {
    projector: ToolResultProjector;
    originalTokens: number;
    keptTokens: number;
    originalBytes: number;
}

export interface ToolResultProjection {
    content: string;
    meta: ToolResultProjectionMeta;
    /** 发生投影/截断：调用方应落盘原文并附引用脚注。 */
    needsOffload: boolean;
}

export interface ProjectToolOutputOptions {
    budgetTokens?: number;
    /** 任务关键词来源：Goal 陈述 + Task 标题 + 本轮工具参数等。 */
    taskText?: string;
}

/** 落盘的原文引用（由 tool-result-store 生成）。 */
export interface ToolResultReference {
    path: string;
    bytes: number;
    sha256: string;
}

const MIN_BUDGET_TOKENS = 256;
/** 小于该 token 数的子树原样保留，避免把有用的小记录拆碎。 */
const SMALL_NODE_TOKENS = 200;
const MAX_ARRAY_ITEMS = 8;
const MAX_KEYWORDS = 32;
/** 单个子树占比超过该比例且无任务相关性时优先剪掉。 */
const BIG_SUBTREE_SHARE = 0.25;
const MAX_SHRINK_ROUNDS = 32;
const MAX_DEPTH = 8;
/** 只对短子树做关键词全文匹配，避免大文本反复扫描。 */
const KEYWORD_SCAN_MAX_CHARS = 4000;

const STOP_WORDS = new Set([
    'the',
    'and',
    'for',
    'with',
    'from',
    'that',
    'this',
    'when',
    'what',
    'how',
    'are',
    'was',
    'will',
    'can',
    'not',
    'request',
    'response',
]);

/** 与任务无关的常见噪声字段（规范化后比较；含子串命中）。 */
const DROPPED_KEYS = new Set([
    'astronomy',
    'request',
    'trace',
    'stack',
    'stacktrace',
    'headers',
    'cookies',
    'iconurl',
    'weathericonurl',
    'image',
    'images',
    'blob',
    'html',
    'script',
    'style',
    'raw',
    'payload',
]);

const DROPPED_KEY_PATTERN = /debug|iconurl|base64|stacktrace|inlineimage/;

function isDroppedKey(key: string): boolean {
    const normalized = normalizeKey(key);
    return DROPPED_KEYS.has(normalized) || DROPPED_KEY_PATTERN.test(normalized);
}

/** 跨领域的关键字段白名单：即使没有命中任务关键词也保留。 */
const KEY_WHITELIST = new Set([
    'date',
    'time',
    'timestamp',
    'temp',
    'tempc',
    'mintempc',
    'maxtempc',
    'avgtempc',
    'feelslikec',
    'humidity',
    'precipmm',
    'chanceofrain',
    'windspeedkmph',
    'winddirdegree',
    'uvindex',
    'weatherdesc',
    'weathercode',
    'weather',
    'hourly',
    'daily',
    'days',
    'forecast',
    'current',
    'currentcondition',
    'conditions',
    'location',
    'city',
    'area',
    'areaName',
    'latitude',
    'longitude',
    'lat',
    'lon',
    'price',
    'amount',
    'currency',
    'total',
    'count',
    'quantity',
    'status',
    'state',
    'error',
    'message',
    'code',
    'url',
    'href',
    'link',
    'title',
    'name',
    'description',
    'summary',
    'text',
    'value',
    'result',
    'type',
    'id',
    'data',
    'results',
    'items',
    'records',
]);

interface KeywordContext {
    keywords: string[];
    budgetTokens: number;
}

interface TreeNode {
    value: unknown;
    tokens: number;
    serialized: string;
}

function annotate(value: unknown): TreeNode {
    const serialized = JSON.stringify(value) ?? 'null';
    return { value, tokens: fastTokens(serialized), serialized };
}

function normalizeKey(key: string): string {
    return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 关键词只取字母/数字串与连续中文片段，去重、去停用词、限量。 */
function keywordsOf(text: string): string[] {
    const tokens = text.toLowerCase().match(/[a-z0-9]{2,}|[\u4e00-\u9fa5]{2,}/g) ?? [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const token of tokens) {
        if (out.length >= MAX_KEYWORDS) break;
        if (STOP_WORDS.has(token) || seen.has(token)) continue;
        seen.add(token);
        out.push(token);
    }
    return out;
}

/** 字段得分：3 = 任务命中，2 = 关键字段，1 = 普通。 */
function keyScore(key: string, serialized: string, ctx: KeywordContext): number {
    const normalized = normalizeKey(key);
    for (const keyword of ctx.keywords) {
        if (normalized.includes(keyword) || keyword.includes(normalized)) return 3;
    }
    if (KEY_WHITELIST.has(key) || KEY_WHITELIST.has(normalized)) return 2;
    if (serialized.length <= KEYWORD_SCAN_MAX_CHARS) {
        const lower = serialized.toLowerCase();
        for (const keyword of ctx.keywords) {
            if (lower.includes(keyword)) return 3;
        }
    }
    return 1;
}

function containsKeyword(value: unknown, ctx: KeywordContext): boolean {
    const serialized = JSON.stringify(value) ?? '';
    if (serialized.length > KEYWORD_SCAN_MAX_CHARS) return false;
    const lower = serialized.toLowerCase();
    return ctx.keywords.some((keyword) => lower.includes(keyword));
}

function sampleArray(values: readonly unknown[], ctx: KeywordContext): unknown[] {
    if (values.length <= MAX_ARRAY_ITEMS) return [...values];
    const keep = new Set<number>();
    for (let index = 0; index < values.length; index += 1) {
        if (containsKeyword(values[index], ctx)) keep.add(index);
    }
    keep.add(0);
    keep.add(values.length - 1);
    const sorted = [...keep].sort((a, b) => a - b);
    if (sorted.length < MAX_ARRAY_ITEMS) {
        const room = MAX_ARRAY_ITEMS - sorted.length;
        const step = Math.max(1, Math.floor(values.length / (room + 1)));
        for (let index = step; index < values.length - 1; index += step) {
            if (keep.has(index)) continue;
            keep.add(index);
            if (keep.size >= MAX_ARRAY_ITEMS) break;
        }
    }
    const finalIndices = [...keep].sort((a, b) => a - b);
    if (finalIndices.length > MAX_ARRAY_ITEMS) {
        const head = finalIndices[0] as number;
        const tail = finalIndices[finalIndices.length - 1] as number;
        const middle = finalIndices.filter((index) => index !== head && index !== tail);
        const room = MAX_ARRAY_ITEMS - 2;
        const picked: number[] = [];
        const step = Math.max(1, Math.floor(middle.length / Math.max(1, room)));
        for (let i = 0; i < middle.length && picked.length < room; i += step) {
            picked.push(middle[i] as number);
        }
        return [...new Set([head, ...picked, tail])]
            .sort((a, b) => a - b)
            .map((index) => values[index]);
    }
    return finalIndices.map((index) => values[index]);
}

function pruneValue(value: unknown, ctx: KeywordContext, depth: number): unknown {
    if (depth > MAX_DEPTH) return value;
    const node = annotate(value);
    if (node.tokens <= SMALL_NODE_TOKENS) return value;

    if (Array.isArray(value)) {
        return sampleArray(value, ctx).map((item) => pruneValue(item, ctx, depth + 1));
    }
    if (value !== null && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
            const childNode = annotate(child);
            const share = childNode.tokens / Math.max(1, node.tokens);
            const score = keyScore(key, childNode.serialized, ctx);
            if (isDroppedKey(key) && score < 3) continue;
            if (share > BIG_SUBTREE_SHARE && score <= 1) continue;
            out[key] = pruneValue(child, ctx, depth + 1);
        }
        return out;
    }
    return value;
}

interface ShrinkCandidate {
    path: (string | number)[];
    kind: 'halve' | 'drop' | 'truncate';
    tokens: number;
    score: number;
}

const MAX_SHRINK_DEPTH = 6;

/**
 * 收集可缩小点：优先砍「体积大且无任务相关性」的字段，其次对长数组折半，
 * 再次截断超长字符串；保证每次 shrink 都严格变小。
 */
function collectShrinkCandidates(
    value: unknown,
    ctx: KeywordContext,
    path: (string | number)[],
    depth: number,
    out: ShrinkCandidate[],
): void {
    if (depth > MAX_SHRINK_DEPTH) return;
    if (Array.isArray(value)) {
        if (value.length > 2) {
            out.push({
                path: [...path],
                kind: 'halve',
                tokens: fastTokens(JSON.stringify(value) ?? 'null'),
                score: 3,
            });
        }
        value.forEach((item, index) => {
            collectShrinkCandidates(item, ctx, [...path, index], depth + 1, out);
        });
        return;
    }
    if (value === null || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        const tokens = fastTokens(JSON.stringify(child) ?? 'null');
        const score = keyScore(key, typeof child === 'string' ? child : '', ctx);
        if (score <= 1 && tokens > 100) {
            out.push({ path: [...path, key], kind: 'drop', tokens, score });
            continue;
        }
        if (typeof child === 'string' && tokens > 800) {
            out.push({ path: [...path, key], kind: 'truncate', tokens, score });
            continue;
        }
        collectShrinkCandidates(child, ctx, [...path, key], depth + 1, out);
    }
}

function halveArray(values: readonly unknown[]): unknown[] {
    const target = Math.max(2, Math.ceil(values.length / 2));
    const indices = new Set<number>([0, values.length - 1]);
    const step = Math.max(1, Math.floor(values.length / target));
    for (let index = step; index < values.length - 1 && indices.size < target; index += step) {
        indices.add(index);
    }
    return [...indices].sort((a, b) => a - b).map((index) => values[index]);
}

function applyShrink(root: unknown, candidate: ShrinkCandidate): unknown {
    const clone = JSON.parse(JSON.stringify(root)) as unknown;
    let parent = clone as { [key: string]: unknown };
    const path = candidate.path;
    for (let index = 0; index < path.length - 1; index += 1) {
        const next = parent[String(path[index])];
        if (next === null || typeof next !== 'object') return clone;
        parent = next as { [key: string]: unknown };
    }
    const key = String(path[path.length - 1]);
    const current = parent[key];
    if (candidate.kind === 'halve' && Array.isArray(current)) {
        parent[key] = halveArray(current);
        return clone;
    }
    if (candidate.kind === 'truncate' && typeof current === 'string') {
        parent[key] = `${current.slice(0, Math.max(1, Math.floor(current.length / 2)))}…`;
        return clone;
    }
    if (Array.isArray(parent)) {
        parent.splice(Number(key), 1);
    } else {
        delete parent[key];
    }
    return clone;
}

function shrinkOnce(value: unknown, ctx: KeywordContext): unknown | undefined {
    const candidates: ShrinkCandidate[] = [];
    collectShrinkCandidates(value, ctx, [], 0, candidates);
    const halve = candidates
        .filter((candidate) => candidate.kind === 'halve')
        .sort((a, b) => b.tokens - a.tokens)[0];
    if (halve !== undefined) return applyShrink(value, halve);
    const drops = candidates
        .filter((candidate) => candidate.kind === 'drop')
        .sort((a, b) => b.tokens - a.tokens);
    if (drops[0] !== undefined) return applyShrink(value, drops[0]);
    const truncate = candidates
        .filter((candidate) => candidate.kind === 'truncate')
        .sort((a, b) => b.tokens - a.tokens)[0];
    if (truncate !== undefined) return applyShrink(value, truncate);
    return undefined;
}

/** 反复剪枝直到装进预算；无法再剪时返回 undefined（调用方降级为文本截断）。 */
function fitBudget(value: unknown, ctx: KeywordContext): unknown | undefined {
    let current = value;
    for (let round = 0; round < MAX_SHRINK_ROUNDS; round += 1) {
        const tokens = fastTokens(JSON.stringify(current) ?? 'null');
        if (tokens <= ctx.budgetTokens) return current;
        const next = shrinkOnce(current, ctx);
        if (next === undefined) return undefined;
        current = next;
    }
    return undefined;
}

function tryParseJson(text: string): unknown | undefined {
    const trimmed = text.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
    try {
        return JSON.parse(trimmed) as unknown;
    } catch {
        return undefined;
    }
}

/** 保头 60% / 保尾 40%，中间用省略标记替代；只用于非 JSON 或 JSON 仍装不下的情况。 */
function truncateMiddle(text: string, budgetTokens: number): string {
    const totalTokens = fastTokens(text);
    const charsPerToken = Math.max(0.5, text.length / Math.max(1, totalTokens));
    const budgetChars = Math.floor(budgetTokens * charsPerToken * 0.95);
    const headChars = Math.floor(budgetChars * 0.6);
    const tailChars = budgetChars - headChars;
    if (headChars + tailChars >= text.length) return text;
    const head = text.slice(0, headChars);
    const tail = text.slice(text.length - tailChars);
    const droppedTokens = fastTokens(text.slice(headChars, text.length - tailChars));
    return `${head}\n…（中间 ${droppedTokens} tokens 已省略）…\n${tail}`;
}

/**
 * 投影一条工具结果。低于预算原样返回；大 JSON 走 json.budget；其余走 text.middle。
 * 只要发生投影/截断，needsOffload 即为 true，调用方应保存原文并附引用。
 */
export function projectToolOutput(
    output: string,
    options: ProjectToolOutputOptions = {},
): ToolResultProjection {
    const originalBytes = Buffer.byteLength(output, 'utf8');
    const originalTokens = fastTokens(output);
    const budgetTokens = Math.max(
        MIN_BUDGET_TOKENS,
        options.budgetTokens ?? DEFAULT_TOOL_RESULT_BUDGET_TOKENS,
    );

    const metaOf = (projector: ToolResultProjector, content: string): ToolResultProjectionMeta => ({
        projector,
        originalTokens,
        keptTokens: fastTokens(content),
        originalBytes,
    });

    if (originalTokens <= budgetTokens) {
        return { content: output, meta: metaOf('none', output), needsOffload: false };
    }

    const ctx: KeywordContext = { keywords: keywordsOf(options.taskText ?? ''), budgetTokens };
    const parsed = tryParseJson(output);
    if (parsed !== undefined) {
        const pruned = fitBudget(pruneValue(parsed, ctx, 0), ctx);
        if (pruned !== undefined) {
            const text = JSON.stringify(pruned);
            if (typeof text === 'string' && fastTokens(text) <= budgetTokens) {
                return { content: text, meta: metaOf('json.budget', text), needsOffload: true };
            }
        }
    }

    const text = truncateMiddle(output, budgetTokens);
    return { content: text, meta: metaOf('text.middle', text), needsOffload: true };
}

/**
 * 给投影内容追加落盘引用脚注：投影器、token 压缩比、原文路径、字节数与短 hash。
 * 路径对模型可见，可用 fs.read 分段回读。
 */
export function withOffloadReference(
    content: string,
    meta: ToolResultProjectionMeta,
    reference: ToolResultReference,
): string {
    return `${content}\n\n[tool output ${meta.projector}: ${meta.originalTokens} → ${meta.keptTokens} tokens · ${reference.bytes}B · full: ${reference.path} · sha256 ${reference.sha256.slice(0, 12)}]`;
}
