/**
 * memory/v2/distill/fake.ts —— 确定性假蒸馏器（M3/M4 测试与本地演练）。
 *
 * 不调用模型：按固定线索抽取事实/偏好/一段会话摘要，quote 一律用整段原文，
 * 保证证据可唯一定位。真实 provider 接入前，它是 pipeline 的默认替身。
 */

import type {
    DistilledMemoryDraft,
    DistillerPort,
    DistillInput,
    DistillOutput,
} from '../contract.js';
import { DISTILL_PROMPT_VERSION } from './prompt.js';

const USER_HINT = /我|喜欢|不喜欢|需要|希望|记住/iu;

interface Cue {
    readonly pattern: RegExp;
    readonly type: 'fact_state' | 'fact_durable' | 'behavior';
    readonly ttlHint: 'days' | 'weeks' | 'months' | 'durable' | 'until_event';
}

const CUES: readonly Cue[] = [
    {
        pattern: /我叫|我的名字|我是.{0,12}(工程师|老师|医生|设计师)/u,
        type: 'fact_durable',
        ttlHint: 'durable',
    },
    { pattern: /入职|上班|deadline|截止|下周|明天|后天/u, type: 'fact_state', ttlHint: 'weeks' },
    {
        pattern: /我喜欢|我不喜欢|我习惯|我偏好|别用|改用/u,
        type: 'behavior',
        ttlHint: 'until_event',
    },
];

export class FakeDistiller implements DistillerPort {
    readonly promptVersion: string;

    constructor(promptVersion: string = DISTILL_PROMPT_VERSION) {
        this.promptVersion = promptVersion;
    }

    async distill(input: DistillInput): Promise<DistillOutput> {
        const memories = input.kind === 'immediate' ? this.immediate(input) : this.episodic(input);
        return { memories, model: 'fake-distiller@1', promptVersion: this.promptVersion };
    }

    private immediate(input: DistillInput): DistilledMemoryDraft[] {
        const drafts: DistilledMemoryDraft[] = [];
        for (const turn of input.turns) {
            if (turn.role !== 'user' || !USER_HINT.test(turn.text)) continue;
            const cue = CUES.find((item) => item.pattern.test(turn.text));
            if (cue === undefined) continue;
            drafts.push({
                type: cue.type,
                content: turn.text.trim(),
                ttlHint: cue.ttlHint,
                observedAt: turn.at,
                evidenceLevel: cue.type === 'behavior' ? 'user_explicit' : 'user_explicit',
                evidence: [{ turnId: turn.turnId, quote: turn.text }],
                classificationReason:
                    cue.type === 'behavior' ? '用户明确表达偏好/习惯' : '用户明确陈述的事实',
                importance: cue.type === 'fact_durable' ? 0.7 : cue.type === 'behavior' ? 0.5 : 0.6,
            });
        }
        return drafts;
    }

    private episodic(input: DistillInput): DistilledMemoryDraft[] {
        const userTurns = input.turns.filter((turn) => turn.role === 'user');
        if (userTurns.length === 0) return [];
        return [
            {
                type: 'episodic',
                content: `会话：${userTurns.map((turn) => turn.text.trim()).join('；')}`,
                ttlHint: 'until_event',
                observedAt: userTurns[0]?.at ?? input.now,
                evidenceLevel: 'user_explicit',
                evidence: userTurns.map((turn) => ({ turnId: turn.turnId, quote: turn.text })),
                classificationReason: '整段会话摘要',
                importance: 0.45,
            },
        ];
    }
}
