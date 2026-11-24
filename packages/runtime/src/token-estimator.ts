/**
 * token-estimator —— 用真实 tokenizer 估算文本 token 数。
 *
 * 设计见 docs/web/观测看板设计.md §2.5：js-tiktoken 是厂商私有 tokenizer 的**近似**，
 * 仅用于暴露「runtime 估算 vs vendor 实际」的漂移，不作为计费依据。编码器进程内缓存，
 * 编码名由 RuntimeConfig.tokenizerEncoding 指定。
 *
 * 长文本按块编码：js-tiktoken 的 BPE 对超长重复串呈 O(n²)（20k 个相同字符 ~20s），
 * 而工具结果动辄数万字符；分块把最坏情况压到线性，块边界优先落在换行处。
 * 超过阈值的文本结果按内容哈希缓存，避免每轮上下文计量重复编码同一段历史输出。
 */
import { createHash } from 'node:crypto';
import { getEncoding } from 'js-tiktoken';

const DEFAULT_ENCODING = 'o200k_base';
const KNOWN_ENCODINGS = new Set(['o200k_base', 'cl100k_base']);

/** 单块字符数。越小越安全，越大越接近整段编码结果。 */
const CHUNK_CHARS = 1_000;
/** 只缓存长文本；短文本编码本身足够便宜。 */
const CACHE_MIN_CHARS = CHUNK_CHARS;
const CACHE_MAX_ENTRIES = 512;
const CACHE_MAX_CHARS = 4_000_000;

type Encoder = ReturnType<typeof getEncoding>;

const encoders = new Map<string, Encoder>();
let activeEncoding = DEFAULT_ENCODING;
let activeEncoder: Encoder | undefined;

interface CachedEstimate {
    readonly tokens: number;
    readonly chars: number;
}

const estimateCache = new Map<string, CachedEstimate>();
let cachedChars = 0;

/** 归一化编码名：未知值回落默认并告警一次。 */
function normalizeEncoding(encoding: string | undefined): string {
    if (!encoding) {
        return DEFAULT_ENCODING;
    }
    if (KNOWN_ENCODINGS.has(encoding)) {
        return encoding;
    }
    // biome-ignore lint/suspicious/noConsole: 配置告警（面向用户运行日志）
    console.warn(
        `[runtime] unknown tokenizerEncoding '${encoding}', fallback to ${DEFAULT_ENCODING}`,
    );
    return DEFAULT_ENCODING;
}

/** 取（并缓存）指定编码的 tokenizer。 */
function tokenizerFor(encoding?: string): Encoder {
    const key = normalizeEncoding(encoding);
    const cached = encoders.get(key);
    if (cached !== undefined) {
        return cached;
    }
    const encoder = getEncoding(key as Parameters<typeof getEncoding>[0]);
    encoders.set(key, encoder);
    return encoder;
}

/** 设置估算使用的默认编码（RuntimeConfig.tokenizerEncoding）。 */
export function configureTokenizer(encoding?: string): void {
    activeEncoding = normalizeEncoding(encoding);
    activeEncoder = undefined;
}

/**
 * 分块编码。块边界优先取块内最后一个换行，避免把单词/句子切成两半；
 * 分块只让计数略偏高，不改变「量级正确」的用途。
 */
function encodeChunked(encoder: Encoder, text: string): number {
    let tokens = 0;
    let start = 0;
    while (start < text.length) {
        let end = Math.min(start + CHUNK_CHARS, text.length);
        if (end < text.length) {
            const newline = text.lastIndexOf('\n', end);
            if (newline > start + CHUNK_CHARS / 2) {
                end = newline + 1;
            }
        }
        tokens += encoder.encode(text.slice(start, end)).length;
        start = end;
    }
    return tokens;
}

function cacheKey(encoding: string, text: string): string {
    const digest = createHash('sha1').update(text).digest('base64');
    return `${encoding}\u0000${digest}`;
}

function readCache(key: string): number | undefined {
    const hit = estimateCache.get(key);
    if (hit === undefined) {
        return undefined;
    }
    // Map 插入序即 LRU 序：命中后移到队尾。
    estimateCache.delete(key);
    estimateCache.set(key, hit);
    return hit.tokens;
}

function writeCache(key: string, tokens: number, chars: number): void {
    estimateCache.set(key, { tokens, chars });
    cachedChars += chars;
    while (estimateCache.size > CACHE_MAX_ENTRIES || cachedChars > CACHE_MAX_CHARS) {
        const oldest = estimateCache.keys().next();
        if (oldest.done === true) {
            break;
        }
        const evicted = estimateCache.get(oldest.value);
        estimateCache.delete(oldest.value);
        if (evicted !== undefined) {
            cachedChars -= evicted.chars;
        }
    }
}

function estimate(encoder: Encoder, encoding: string, text: string): number {
    if (text.length < CACHE_MIN_CHARS) {
        return encoder.encode(text).length;
    }
    const key = cacheKey(encoding, text);
    const hit = readCache(key);
    if (hit !== undefined) {
        return hit;
    }
    const tokens = encodeChunked(encoder, text);
    writeCache(key, tokens, text.length);
    return tokens;
}

/** 估算文本 token 数（空串 → 0）；使用配置的默认编码。 */
export function estimateTokens(text: string): number {
    if (!text) {
        return 0;
    }
    if (activeEncoder === undefined) {
        activeEncoder = tokenizerFor(activeEncoding);
    }
    return estimate(activeEncoder, activeEncoding, text);
}

/** 以显式编码估算（测试/多编码对比用）。 */
export function estimateTokensWith(text: string, encoding?: string): number {
    if (!text) {
        return 0;
    }
    const normalized = normalizeEncoding(encoding);
    return estimate(tokenizerFor(normalized), normalized, text);
}
