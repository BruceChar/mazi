import { describe, expect, it } from 'vitest';
import {
    normalizeResearchPlan,
    researchPlanToolConfig,
    type ResearchPlan,
} from '../src/harness/research-plan.js';

const PLAN_INPUT = {
    question: '2025 年 AI Agent 行业格局',
    dimensions: [
        {
            id: 'market_size',
            need: '整体市场规模与增速',
            queries: ['"AI agent" market size 2025'],
            sites: ['https://example.com/report'],
            docType: 'research',
            timeWindow: '2024-2026',
        },
        {
            id: 'players',
            need: '主要玩家与份额',
            queries: ['AI agent market share', '-site:example.com AI agent vendor'],
        },
    ],
    budget: { maxQueries: 10, pagesPerDimension: 3 },
};

describe('normalizeResearchPlan', () => {
    it('归一维度、裸域名与预算，planId 稳定', () => {
        const plan = normalizeResearchPlan(PLAN_INPUT) as ResearchPlan;
        expect(typeof plan).not.toBe('string');
        expect(plan.planId).toMatch(/^[a-f0-9]{12}$/);
        expect(plan.dimensions[0]?.sites).toEqual(['example.com']);
        expect(plan.budget).toEqual({ maxQueries: 10, pagesPerDimension: 3 });
        const again = normalizeResearchPlan(PLAN_INPUT) as ResearchPlan;
        expect(again.planId).toBe(plan.planId);
    });

    it('拒绝重复维度 id、空 need、超量 query 与非法站点', () => {
        expect(
            normalizeResearchPlan({
                ...PLAN_INPUT,
                dimensions: [PLAN_INPUT.dimensions[0], PLAN_INPUT.dimensions[0]],
            }),
        ).toContain('duplicate dimension id');
        expect(
            normalizeResearchPlan({
                ...PLAN_INPUT,
                dimensions: [{ ...PLAN_INPUT.dimensions[1], need: '   ' }],
            }),
        ).toContain('non-empty need');
        expect(
            normalizeResearchPlan({
                ...PLAN_INPUT,
                dimensions: [
                    {
                        id: 'x',
                        need: 'n',
                        queries: ['a', 'b', 'c', 'd'],
                    },
                ],
            }),
        ).toContain('too many queries');
        expect(
            normalizeResearchPlan({
                ...PLAN_INPUT,
                dimensions: [{ id: 'x', need: 'n', queries: ['q'], sites: ['bad site!'] }],
            }),
        ).toContain('invalid site');
    });

    it('总 query 与单条 query 长度受预算约束', () => {
        const many = Array.from({ length: 8 }, (_, index) => ({
            id: `d${index}`,
            need: 'n',
            queries: ['q1', 'q2', 'q3'],
        }));
        expect(normalizeResearchPlan({ ...PLAN_INPUT, dimensions: many })).toContain(
            'at most 16 queries',
        );
        expect(
            normalizeResearchPlan({
                ...PLAN_INPUT,
                dimensions: [{ id: 'x', need: 'n', queries: ['x'.repeat(129)] }],
            }),
        ).toContain('128');
    });
});

describe('research.plan 工具', () => {
    it('返回冻结后的计划与执行约束', async () => {
        const tool = researchPlanToolConfig();
        const result = await tool.impl?.(PLAN_INPUT);
        expect(result?.ok).toBe(true);
        const content = String(result?.content);
        expect(content).toContain('研究计划已冻结（planId：');
        expect(content).toContain('- market_size｜整体市场规模与增速');
        expect(content).toContain('· "AI agent" market size 2025');
        expect(content).toContain('总 query ≤ 10');
        expect(content).toContain('不要重复检索');
    });

    it('校验失败直接回错误，不产生计划', async () => {
        const tool = researchPlanToolConfig();
        const result = await tool.impl?.({ question: '', dimensions: [] });
        expect(result?.ok).toBe(false);
        expect(result?.error).toContain('question is required');
    });
});
