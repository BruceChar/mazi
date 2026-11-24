/**
 * memory/v2/distill/prompt.ts —— 蒸馏 prompt（类型白名单 + 合并规则）。
 *
 * prompt 只描述“要什么”，不描述“怎么写库”：校验与偏移计算全在 pipeline，
 * 模型给出的 char_range/quote_hash 一律不采信（实施设计 §4.3）。
 */

import type { ArchiveTurn, DistillInput, DistillKind, MemoryType } from '../contract.js';

export const DISTILL_PROMPT_VERSION = 'memory-v2-distill@1';

const IMMEDIATE_TYPES: readonly MemoryType[] = ['fact_state', 'fact_durable', 'behavior'];
const DEFERRED_TYPES: readonly MemoryType[] = ['episodic'];

export function allowedTypes(kind: DistillKind): readonly MemoryType[] {
    return kind === 'immediate' ? IMMEDIATE_TYPES : DEFERRED_TYPES;
}

const SYSTEM_RULES = `你是长期记忆蒸馏器。只输出 JSON，不输出解释、Markdown 或代码围栏。

任务：从给定对话轮次中抽取值得跨会话记住的记忆，并给出逐字证据。

硬性规则：
1. 每条记忆必须带 evidence，quote 必须是对应 turn 原文的连续子串，不得改写、补全、翻译。
2. quote 在同一 turn 内必须唯一出现；做不到就换更长的 quote。
3. 同一 quote 集合、同一 type 的多个命题必须合并为一条，content 用“；”连接。
4. 不要产出 causal / trait / fact_constant：Phase1 不产出这三类。
5. 只抽取用户明确表达或可稳定观察到的信息；模型推测的 evidence_level 必须是 llm_inferred。
6. conditions 用 \`k=v;k=v\` 格式描述适用场景；没有条件就省略。

输出结构：
{"memories":[{"type":"...","content":"...","conditions":"...","entity":"...","topic":"...","emotion":"...","ttlHint":"...","observedAt":"ISO-8601","evidenceLevel":"user_explicit|behavioral|llm_inferred|third_party","evidence":[{"turnId":"...","quote":"..."}],"classificationReason":"...","importance":0.5}]}`;

function formatTurn(turn: ArchiveTurn): string {
    return `[${turn.turnId}] ${turn.role} ${turn.at.toISOString()}\n${turn.text}`;
}

export interface BuiltPrompt {
    readonly system: string;
    readonly user: string;
    readonly promptVersion: string;
}

export function buildPrompt(input: DistillInput): BuiltPrompt {
    const types = allowedTypes(input.kind);
    const ttlRule =
        input.kind === 'immediate'
            ? 'ttlHint：fact_state ∈ {days,weeks}；fact_durable ∈ {months,durable}；behavior 固定 until_event。'
            : 'ttlHint：episodic 固定 until_event。';

    const user = [
        `会话：${input.sessionId}`,
        `任务类型：${input.kind}`,
        `允许的 type：${types.join(' / ')}`,
        ttlRule,
        input.kind === 'immediate'
            ? '抽取事实、稳定偏好与行为反馈；不要产出 episodic。'
            : '把整段会话压缩为一条 episodic；覆盖全部用户轮次，不要产事实条目。',
        '',
        '对话轮次：',
        ...input.turns.map(formatTurn),
    ].join('\n');

    return { system: SYSTEM_RULES, user, promptVersion: DISTILL_PROMPT_VERSION };
}

/** 去掉代码围栏，尽量容忍模型多包一层 ```json。 */
export function stripCodeFence(text: string): string {
    const trimmed = text.trim();
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
    return fenced?.[1]?.trim() ?? trimmed;
}
