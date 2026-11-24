/**
 * memory/v2/distill/llm.ts —— 真实 provider 蒸馏器。
 *
 * 只负责“调用模型 + 返回原始 JSON 结构”；证据定位、类型白名单、去重与入库
 * 全由 DistillPipeline / schema 负责。解析失败抛错，job 记 failed 并重试，
 * 不在这一层静默产出空结果。
 */
import type { LLMProvider } from '@mazi/core';
import type {
    DistilledMemoryDraft,
    DistillerPort,
    DistillInput,
    DistillOutput,
} from '../contract.js';
import { buildPrompt, DISTILL_PROMPT_VERSION, stripCodeFence } from './prompt.js';

export interface LlmDistillerOptions {
    readonly model?: string;
    readonly maxTokens?: number;
    readonly temperature?: number;
}

interface RawOutput {
    readonly memories?: readonly DistilledMemoryDraft[];
}

export class LlmDistiller implements DistillerPort {
    readonly promptVersion = DISTILL_PROMPT_VERSION;
    private readonly model: string | undefined;
    private readonly maxTokens: number;
    private readonly temperature: number;

    constructor(
        private readonly provider: LLMProvider,
        options: LlmDistillerOptions = {},
    ) {
        this.model = options.model ?? provider.defaultModel ?? provider.models[0]?.id;
        if (this.model === undefined) {
            throw new Error(`memory.v2 distiller: provider ${provider.id} 没有可用模型`);
        }
        this.maxTokens = options.maxTokens ?? 2000;
        this.temperature = options.temperature ?? 0.2;
    }

    async distill(input: DistillInput): Promise<DistillOutput> {
        const prompt = buildPrompt(input);
        const reply = await this.provider.ask({
            model: this.model,
            system: prompt.system,
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
            temperature: this.temperature,
            maxTokens: this.maxTokens,
        });
        const text = reply.content
            .map((block) => (block.type === 'text' ? block.text : ''))
            .join('\n')
            .trim();
        if (text.length === 0) throw new Error('memory.v2 distiller: 模型返回空文本');
        const parsed = JSON.parse(stripCodeFence(text)) as RawOutput;
        if (!Array.isArray(parsed.memories)) {
            throw new Error('memory.v2 distiller: 输出缺少 memories 数组');
        }
        return {
            // pipeline 的 schema 会逐条校验，这里只做结构搬运。
            memories: parsed.memories,
            promptVersion: prompt.promptVersion,
            model: reply.model,
        };
    }
}
