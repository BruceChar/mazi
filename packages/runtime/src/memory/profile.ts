/**
 * memory/profile.ts —— 会话启动画像投影。
 *
 * 与检索注入分离：称呼、回答风格、代码风格、工具偏好属于“稳定协作默认”，
 * 不应依赖语义相似度碰运气召回。这里只做确定性筛选与排序，产出独立
 * system prompt 片段；普通行为陈述（如“排查先看端口”）不纳入画像。
 */
import type { MemoryItem } from './store.js';

const PREFERENCE_LABELS = ['称呼', '代码风格', '回答风格', '偏好工具'] as const;
const LABEL_RANK = new Map<string, number>(
    PREFERENCE_LABELS.map((label, index) => [label, index]),
);
const MAX_ITEMS = 8;
const MAX_CONTENT_CODE_POINTS = 240;

export interface SessionProfile {
    /** 有内容时注入 system prompt；空投影不产生空片段。 */
    readonly fragment?: string;
    /** 已进入画像的记忆 id，供检索块排除，避免重复注入。 */
    readonly ids: readonly string[];
}

interface Candidate {
    readonly item: MemoryItem;
    readonly label?: string;
}

/** 只接受已确认、仍在生效的记忆；模型推断/待确认内容不进入启动画像。 */
function isConfirmed(item: MemoryItem): boolean {
    return item.provenance?.confidence === 'confirmed';
}

function isActive(item: MemoryItem): boolean {
    return (item.status ?? 'active') === 'active';
}

/** 从“标签：内容”文本中识别偏好键；其它文本不做猜测。 */
function preferenceLabel(text: string): string | undefined {
    const separator = text.search(/[：:]/u);
    if (separator <= 0) return undefined;
    const label = text.slice(0, separator).trim();
    return LABEL_RANK.has(label) ? label : undefined;
}

/**
 * 画像来源：显式 preference / trait，或兼容带“称呼：”等标签的已确认事实。
 * behavior 只有带标签时才纳入，避免把所有工作习惯都升级成用户画像。
 */
function profileCandidate(item: MemoryItem): Candidate | undefined {
    if (!isActive(item) || !isConfirmed(item)) return undefined;
    const label = preferenceLabel(item.text);
    if (label !== undefined) return { item, label };
    if (item.kind === 'preference' || item.kind === 'profile') return { item };
    return undefined;
}

function rankOf(candidate: Candidate): number {
    if (candidate.label !== undefined) return LABEL_RANK.get(candidate.label) ?? 99;
    return candidate.item.kind === 'preference' ? 90 : 91;
}

function truncate(text: string): string {
    const codePoints = Array.from(text.trim());
    if (codePoints.length <= MAX_CONTENT_CODE_POINTS) return codePoints.join('');
    return `${codePoints.slice(0, MAX_CONTENT_CODE_POINTS).join('')}…`;
}

function dedupKey(text: string): string {
    return text.trim().replace(/\s+/gu, ' ');
}

export function projectSessionProfile(
    items: readonly MemoryItem[],
): SessionProfile {
    const byText = new Map<string, Candidate>();
    for (const item of items) {
        const candidate = profileCandidate(item);
        if (candidate === undefined) continue;
        const key = dedupKey(item.text);
        const existing = byText.get(key);
        if (
            existing === undefined ||
            rankOf(candidate) < rankOf(existing) ||
            (rankOf(candidate) === rankOf(existing) &&
                (candidate.item.importance ?? 0) >= (existing.item.importance ?? 0))
        ) {
            byText.set(key, candidate);
        }
    }

    const selected = [...byText.values()]
        .sort(
            (left, right) =>
                rankOf(left) - rankOf(right) ||
                (right.item.importance ?? 0) - (left.item.importance ?? 0) ||
                right.item.createdAt - left.item.createdAt ||
                left.item.id.localeCompare(right.item.id),
        )
        .slice(0, MAX_ITEMS);
    if (selected.length === 0) return { ids: [] };

    const lines = selected.map((candidate) => `- ${truncate(candidate.item.text)}`);
    const fragment = [
        '## 用户画像（会话启动投影）',
        '- 以下偏好来自本地已确认记忆，仅用于称呼与协作方式；与用户当前明确指令冲突时，以当前指令为准。',
        ...lines,
    ].join('\n');
    return { ids: selected.map((candidate) => candidate.item.id), fragment };
}
