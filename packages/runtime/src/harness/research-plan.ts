/**
 * research.plan —— 检索前冻结研究规格，避免「边搜边改词」导致的内容漂移。
 *
 * 设计取舍：工具本身无状态（不持有 per-session 计划），只做校验、归一与 planId 冻结。
 * 强制力来自三处：planId 进入审计轨迹；web.search 要求每条 query 标注 dimension；
 * 搜索输出给出维度覆盖率，模型只补缺口。跨轮持久化计划留给后续证据账本。
 */
import { createHash } from 'node:crypto';
import type { ToolCallResult, ToolConfig } from '../config.js';

const MAX_DIMENSIONS = 8;
const MAX_QUERIES_PER_DIMENSION = 3;
const MAX_TOTAL_QUERIES = 16;
const MAX_QUERY_CHARS = 128;
const MAX_QUESTION_CHARS = 128;
const MAX_NEED_CHARS = 160;
const MAX_SITES_PER_DIMENSION = 4;

export interface ResearchDimension {
    id: string;
    need: string;
    queries: string[];
    sites?: string[];
    docType?: string;
    timeWindow?: string;
}

export interface ResearchPlan {
    planId: string;
    question: string;
    dimensions: ResearchDimension[];
    budget: { maxQueries: number; pagesPerDimension: number };
}

function clipText(value: unknown, maxLength: number): string {
    return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function parseSites(value: unknown): string[] | string {
    if (value === undefined) return [];
    if (!Array.isArray(value)) return 'sites must be an array of bare domains';
    const sites: string[] = [];
    for (const item of value) {
        if (typeof item !== 'string' || item.trim().length === 0) {
            return 'every site must be a non-empty bare domain';
        }
        const site = item
            .trim()
            .replace(/^https?:\/\//i, '')
            .replace(/\/.*$/, '');
        if (!/^[a-z0-9][a-z0-9.-]*$/i.test(site)) {
            return `invalid site "${item}"; pass a bare domain such as reuters.com`;
        }
        if (!sites.includes(site)) sites.push(site);
        if (sites.length > MAX_SITES_PER_DIMENSION) {
            return `at most ${MAX_SITES_PER_DIMENSION} sites per dimension`;
        }
    }
    return sites;
}

function parseDimensions(value: unknown): ResearchDimension[] | string {
    if (!Array.isArray(value) || value.length === 0) {
        return 'dimensions must be a non-empty array';
    }
    if (value.length > MAX_DIMENSIONS) {
        return `at most ${MAX_DIMENSIONS} dimensions`;
    }
    const dimensions: ResearchDimension[] = [];
    const ids = new Set<string>();
    for (const item of value) {
        if (item === null || typeof item !== 'object') {
            return 'every dimension must be an object';
        }
        const raw = item as Record<string, unknown>;
        const id = clipText(raw.id, 32);
        if (!/^[a-z][a-z0-9_-]*$/i.test(id)) {
            return 'dimension id must start with a letter and use letters/digits/_-';
        }
        if (ids.has(id)) return `duplicate dimension id "${id}"`;
        ids.add(id);
        const need = clipText(raw.need, MAX_NEED_CHARS);
        if (need.length === 0) return `dimension "${id}" needs a non-empty need`;
        if (!Array.isArray(raw.queries) || raw.queries.length === 0) {
            return `dimension "${id}" needs 1-${MAX_QUERIES_PER_DIMENSION} queries`;
        }
        if (raw.queries.length > MAX_QUERIES_PER_DIMENSION) {
            return `dimension "${id}" has too many queries (max ${MAX_QUERIES_PER_DIMENSION})`;
        }
        const queries: string[] = [];
        for (const query of raw.queries) {
            const text = clipText(query, MAX_QUERY_CHARS + 1);
            if (text.length === 0) return `dimension "${id}" has an empty query`;
            if (text.length > MAX_QUERY_CHARS) {
                return `query exceeds ${MAX_QUERY_CHARS} characters: ${text.slice(0, 40)}…`;
            }
            if (queries.includes(text)) return `dimension "${id}" repeats query "${text}"`;
            queries.push(text);
        }
        const sites = parseSites(raw.sites);
        if (typeof sites === 'string') return sites;
        const docType = clipText(raw.docType, 32);
        const timeWindow = clipText(raw.timeWindow, 32);
        dimensions.push({
            id,
            need,
            queries,
            ...(sites.length > 0 ? { sites } : {}),
            ...(docType.length > 0 ? { docType } : {}),
            ...(timeWindow.length > 0 ? { timeWindow } : {}),
        });
    }
    return dimensions;
}

/** 关键词列表保持稳定：planId 只由语义内容决定，与对象键顺序无关。 */
function canonicalize(plan: Omit<ResearchPlan, 'planId'>): string {
    return JSON.stringify(plan);
}

/** 校验并冻结研究规格；失败返回可直接回给模型的错误文案。 */
export function normalizeResearchPlan(input: unknown): ResearchPlan | string {
    if (input === null || typeof input !== 'object') return 'plan input must be an object';
    const raw = input as Record<string, unknown>;
    const question = clipText(raw.question, MAX_QUESTION_CHARS);
    if (question.length === 0) return 'question is required (<=128 chars)';
    const dimensions = parseDimensions(raw.dimensions);
    if (typeof dimensions === 'string') return dimensions;
    const totalQueries = dimensions.reduce((sum, item) => sum + item.queries.length, 0);
    if (totalQueries > MAX_TOTAL_QUERIES) {
        return `at most ${MAX_TOTAL_QUERIES} queries across all dimensions`;
    }
    const budgetRaw =
        raw.budget !== null && typeof raw.budget === 'object'
            ? (raw.budget as Record<string, unknown>)
            : {};
    const maxQueries = Math.min(
        typeof budgetRaw.maxQueries === 'number' && Number.isFinite(budgetRaw.maxQueries)
            ? Math.max(1, Math.floor(budgetRaw.maxQueries))
            : totalQueries,
        MAX_TOTAL_QUERIES,
    );
    const pagesPerDimension = Math.min(
        typeof budgetRaw.pagesPerDimension === 'number' &&
            Number.isFinite(budgetRaw.pagesPerDimension)
            ? Math.max(1, Math.floor(budgetRaw.pagesPerDimension))
            : 5,
        10,
    );
    const core = { question, dimensions, budget: { maxQueries, pagesPerDimension } };
    const planId = createHash('sha256').update(canonicalize(core)).digest('hex').slice(0, 12);
    return { planId, ...core };
}

function formatPlan(plan: ResearchPlan): string {
    const lines: string[] = [
        `研究计划已冻结（planId：${plan.planId}）`,
        `问题：${plan.question}`,
        `维度（${plan.dimensions.length}）：`,
    ];
    for (const dimension of plan.dimensions) {
        const meta = [
            dimension.docType !== undefined ? `文档：${dimension.docType}` : undefined,
            dimension.timeWindow !== undefined ? `时间：${dimension.timeWindow}` : undefined,
            dimension.sites !== undefined ? `站点：${dimension.sites.join(',')}` : undefined,
        ].filter((value): value is string => value !== undefined);
        lines.push(
            `- ${dimension.id}｜${dimension.need}${meta.length > 0 ? `｜${meta.join('｜')}` : ''}`,
        );
        for (const query of dimension.queries) lines.push(`  · ${query}`);
    }
    lines.push(
        `预算：总 query ≤ ${plan.budget.maxQueries}，每维度打开正文 ≤ ${plan.budget.pagesPerDimension} 页。`,
        '约束：web.search 的每条 query 必须属于本计划并标注对应 dimension；输出里标记「已覆盖」的维度不要重复检索；只有「偏弱/缺口」才允许补搜。需要改目标或新增维度时，先重新提交 research.plan，再检索。',
    );
    return lines.join('\n');
}

/**
 * 检索规划工具。无状态校验器：冻结维度、查询矩阵、信源与预算，返回 planId 供审计引用。
 */
export function researchPlanToolConfig(): ToolConfig {
    return {
        name: 'research.plan',
        description:
            'Freeze a research plan BEFORE any web search: enumerate 1-8 dimensions (market size, players, funding, policy, technology, adoption, risk...), give each a concrete need and 1-3 queries, optional site/docType/timeWindow constraints and a query budget. Returns a planId and the normalized plan. Then call web.search once with all planned queries, each tagged with its dimension. Re-plan explicitly instead of silently drifting to new queries.',
        parameters: {
            type: 'object',
            properties: {
                question: { type: 'string', description: 'User question, <=128 chars' },
                dimensions: {
                    type: 'array',
                    description: '1-8 research dimensions',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'string', description: 'Stable id, e.g. market_size' },
                            need: {
                                type: 'string',
                                description: 'What this dimension must establish',
                            },
                            queries: {
                                type: 'array',
                                description: '1-3 concrete queries (<=128 chars each)',
                                items: { type: 'string' },
                            },
                            sites: {
                                type: 'array',
                                description: 'Optional bare domains to prioritize',
                                items: { type: 'string' },
                            },
                            docType: {
                                type: 'string',
                                description:
                                    'Preferred document type, e.g. official/research/media',
                            },
                            timeWindow: { type: 'string', description: 'e.g. 2024-2026' },
                        },
                        required: ['id', 'need', 'queries'],
                    },
                },
                budget: {
                    type: 'object',
                    properties: {
                        maxQueries: { type: 'number', description: 'Total query budget (<=16)' },
                        pagesPerDimension: {
                            type: 'number',
                            description: 'Max pages to open per dimension (<=10)',
                        },
                    },
                },
            },
            required: ['question', 'dimensions'],
        },
        minPermission: 'read-only',
        sideEffects: [],
        impl: async (args): Promise<ToolCallResult> => {
            const plan = normalizeResearchPlan(args);
            if (typeof plan === 'string') return { ok: false, error: plan };
            return { ok: true, content: formatPlan(plan) };
        },
    };
}
