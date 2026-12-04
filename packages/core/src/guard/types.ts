/**
 * Guard 契约（单模式权限层）。
 *
 * 只定义数据语义与端口，不含任何策略实现：
 * - 配置：目录根 / 网络白名单 / 命令禁用清单 / 判定器参数；
 * - 判定：结构化输入输出，模型只回答「危不危险」；
 * - 记录：一次调用的意图与结果，进事件链后可用于审计与决策分析。
 */

export type GuardAction = 'read' | 'write' | 'delete' | 'exec' | 'egress';

/** 三态结论；`ask` 交给人工，`deny` 是硬拒绝。 */
export type GuardVerdict = 'allow' | 'ask' | 'deny';

/** 依据来源：配置白名单、配置禁用、模型判定、人工决定、失败关闭。 */
export type GuardBasis =
    | 'config-allow'
    | 'config-deny'
    | 'config-ask'
    | 'judge'
    | 'human'
    | 'fail-closed'
    | 'no-judge';

export type GuardRisk = 'low' | 'medium' | 'high';

export type GuardAccess = 'read' | 'write';

export interface GuardFsRoot {
    path: string;
    access: GuardAccess;
}

export interface GuardConfig {
    version: 1;
    fs: {
        /** 允许访问的目录根；写操作只允许落在 access=write 的根内。 */
        roots: GuardFsRoot[];
        /** 绝对禁止的路径/命令模式（glob），优先于一切规则。 */
        deny: string[];
    };
    network: {
        /** 直接放行的域名/主机（支持 * 通配）。 */
        allow: string[];
        /** 绝对禁止的出站目标。 */
        deny: string[];
        /** 未命中白名单时的默认处理：judge / ask / allow。 */
        default: 'judge' | 'ask' | 'allow';
    };
    commands: {
        /** 绝对禁止的命令模式（glob）。 */
        deny: string[];
        /** 未命中禁用清单时的默认处理：judge / ask / allow。 */
        default: 'judge' | 'ask' | 'allow';
    };
    judge: {
        /** `provider/model` 形式；缺省用运行时默认模型。 */
        model?: string;
        timeoutMs: number;
        /** 低于该置信度视为「拿不准」，交给人工。 */
        minConfidence: number;
    };
    limits: {
        /** 判定器/记录里保留的参数预览长度。 */
        maxPreviewChars: number;
    };
}

export type GuardTargetKind = 'path' | 'host' | 'command' | 'none';

export interface GuardJudgeInput {
    tool: string;
    action: GuardAction;
    targetKind: GuardTargetKind;
    /** 归一化后的目标：绝对路径 / 主机 / 命令行。 */
    target: string;
    /** 截断后的参数预览，仅作证据，不执行。 */
    preview: string;
    argsDigest: string;
    workspaceRoot?: string;
    /** 配置快照指纹：判定依据可回溯到具体配置版本。 */
    configDigest: string;
    /** 本会话同类操作被问过的次数，供判定器参考。 */
    recentAsks?: number;
}

export interface GuardJudgeOutput {
    verdict: GuardVerdict;
    risk: GuardRisk;
    confidence: number;
    /** 一句话理由，引用具体事实。 */
    reason: string;
    /** 命中的规则 / 路径 / 域名等证据。 */
    evidence: string[];
}

/** 判定器端口。实现可以是模型，也可以是确定性静态规则（无模型时降级）。 */
export interface GuardJudge {
    readonly id: string;
    assess(input: GuardJudgeInput, signal?: AbortSignal): Promise<GuardJudgeOutput>;
}

/** 人工审批端口：只回答这一次调用批不批。 */
export interface GuardApprovalRequest {
    invocationId: string;
    tool: string;
    action: GuardAction;
    target: string;
    summary: string;
    /** 高危操作只允许 once。 */
    allowedScopes: readonly ('once' | 'session')[];
    correlation: {
        rootGoalId: string;
        goalId: string;
        stepId: string;
    };
}

export type GuardApprovalDecision =
    | { decision: 'granted'; scope: 'once' | 'session' }
    | { decision: 'rejected'; reason?: string }
    | { decision: 'cancelled' };

export interface GuardApprovalPort {
    request(input: GuardApprovalRequest): Promise<GuardApprovalDecision>;
}

export interface GuardCorrelation {
    rootGoalId: string;
    goalId: string;
    taskId: string;
    stepId: string;
    sessionId?: string;
}

/**
 * 决策记录：一条 intent（判定前）+ 一条 settled（执行后），用 id 关联。
 * 只承载事实与依据，不承载策略。
 */
export interface GuardRecord {
    id: string;
    at: number;
    stage: 'intent' | 'settled';
    correlation: GuardCorrelation;
    op: {
        tool: string;
        action: GuardAction;
        target: string;
        targetKind: GuardTargetKind;
        argsDigest: string;
        preview: string;
    };
    config: {
        digest: string;
        /** 命中的规则（配置串或 envelope 标记）。 */
        matched: string[];
    };
    judge?: {
        model: string;
        verdict: GuardVerdict;
        reason: string;
        confidence: number;
        risk: GuardRisk;
        latencyMs: number;
        cached: boolean;
    };
    human?: {
        actor: 'human';
        decision: 'granted' | 'rejected';
        scope?: 'once' | 'session';
        at: number;
    };
    verdict?: GuardVerdict;
    basis?: GuardBasis[];
    outcome?: {
        status: 'ok' | 'failed' | 'rejected' | 'timeout';
        durationMs: number;
        outputDigest?: string;
    };
    /** 仅记录展示；链本身由事件总线 seq/prevHash/hash 维护。 */
    detail?: string;
}

/**
 * 判定器结果钳制：判定器只能收紧，不能放宽。
 * - deny 永远保留；
 * - 低置信视为拿不准；
 * - 确定性检查不通过的 allow 降级为 ask。
 */
export function clampJudgeVerdict(
    output: GuardJudgeOutput,
    options: { allowIsSafe: boolean; minConfidence: number },
): GuardJudgeOutput {
    if (output.verdict === 'deny') return output;
    if (Number.isNaN(output.confidence) || output.confidence < options.minConfidence) {
        return { ...output, verdict: 'ask', reason: `置信度不足：${output.reason}` };
    }
    if (output.verdict === 'allow' && !options.allowIsSafe) {
        return { ...output, verdict: 'ask', reason: `边界不满足：${output.reason}` };
    }
    return output;
}
