/**
 * memory/v2/http-embedding.ts —— OpenAI 兼容 embedding 通道。
 *
 * V2 schema 的 vector 列固定 768 维；本实现只接受 768 维结果，
 * 维度不符直接拒绝，避免把错误向量写进 pgvector 后用余弦悄悄算错。
 * 调用失败不降级为本地哈希：存储向量与查询向量必须同模型同维度。
 */
import type { EmbeddingPort, EmbeddingPurpose } from './contract.js';

export interface OpenAICompatibleEmbeddingOptions {
    readonly baseUrl: string;
    readonly model: string;
    readonly apiKey?: string;
    readonly timeoutMs?: number;
    /** 检索 query 的任务前缀，如 `search_query: `；缺省不加。 */
    readonly queryPrefix?: string;
    /** 入库文档的任务前缀，如 `search_document: `；缺省不加。 */
    readonly documentPrefix?: string;
    /** 覆盖 modelVersion；缺省由 model + 维度生成。 */
    readonly modelVersion?: string;
    readonly fetchImpl?: typeof fetch;
}

interface EmbeddingResponse {
    readonly data?: readonly { readonly embedding?: readonly number[] }[];
}

const DIMENSIONS = 768 as const;
const DEFAULT_TIMEOUT_MS = 20_000;

export class OpenAICompatibleEmbedding implements EmbeddingPort {
    readonly dimensions = DIMENSIONS;
    readonly modelVersion: string;
    private readonly url: string;
    private readonly timeoutMs: number;
    private readonly fetchImpl: typeof fetch;

    constructor(private readonly options: OpenAICompatibleEmbeddingOptions) {
        if (options.baseUrl.trim().length === 0) throw new Error('embedding.baseUrl 不能为空');
        if (options.model.trim().length === 0) throw new Error('embedding.model 不能为空');
        this.url = `${options.baseUrl.replace(/\/+$/u, '')}/embeddings`;
        this.modelVersion = options.modelVersion ?? `${options.model}@${DIMENSIONS}`;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.fetchImpl = options.fetchImpl ?? fetch;
    }

    async embed(text: string, purpose: EmbeddingPurpose = 'document'): Promise<readonly number[]> {
        const input = `${this.prefixFor(purpose)}${text}`;
        const body = JSON.stringify({ model: this.options.model, input });
        let response: Response;
        try {
            response = await this.fetchImpl(this.url, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    ...(this.options.apiKey !== undefined && this.options.apiKey.length > 0
                        ? { authorization: `Bearer ${this.options.apiKey}` }
                        : {}),
                },
                body,
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch (error) {
            throw new Error(`embedding 请求失败（${this.options.model}）：${String(error)}`);
        }
        if (!response.ok) {
            const detail = (await response.text()).slice(0, 300);
            throw new Error(
                `embedding 请求失败（${this.options.model}）：HTTP ${response.status} ${detail}`,
            );
        }
        const payload = (await response.json()) as EmbeddingResponse;
        const vector = payload.data?.[0]?.embedding;
        if (!Array.isArray(vector)) {
            throw new Error(`embedding 响应缺少 data[0].embedding（${this.options.model}）`);
        }
        if (vector.length !== DIMENSIONS) {
            throw new Error(
                `embedding 维度不符：期望 ${DIMENSIONS}，实际 ${vector.length}（${this.options.model}）`,
            );
        }
        if (!vector.every((value) => typeof value === 'number' && Number.isFinite(value))) {
            throw new Error(`embedding 含非有限数值（${this.options.model}）`);
        }
        return vector;
    }

    private prefixFor(purpose: EmbeddingPurpose): string {
        const prefix = purpose === 'query' ? this.options.queryPrefix : this.options.documentPrefix;
        return prefix ?? '';
    }
}
