import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    FileSkillCandidateStore,
    generateCandidateBundle,
    mineSkillCandidates,
    signatureOf,
    type TraceRun,
} from '../src/capabilities/skill-mining.js';

function weatherRun(
    rootGoalId: string,
    conversationId: string,
    input: string,
    options: { withDate?: boolean; success?: boolean; extraCalls?: number } = {},
): TraceRun {
    const toolCalls: TraceRun['toolCalls'] = [];
    if (options.withDate) {
        toolCalls.push({
            toolName: 'shell.run',
            argKeys: ['command'],
            argsPreview: 'date',
            urlHosts: [],
        });
    }
    toolCalls.push({
        toolName: 'xh',
        argKeys: ['url'],
        argsPreview: 'https://wttr.in/Hangzhou?format=j1',
        urlHosts: ['wttr.in'],
        outputFields: [
            { name: 'current_condition', type: 'array' },
            { name: 'weather', type: 'array' },
        ],
    });
    toolCalls.push({
        toolName: 'shell.run',
        argKeys: ['command'],
        argsPreview: 'python3 -c ...',
        urlHosts: [],
    });
    for (let index = 0; index < (options.extraCalls ?? 0); index += 1) {
        toolCalls.push({
            toolName: 'fs.read',
            argKeys: ['path'],
            argsPreview: '/tmp/x',
            urlHosts: [],
        });
    }
    return {
        conversationId,
        rootGoalId,
        input,
        createdAt: 1000 + toolCalls.length,
        success: options.success ?? true,
        toolCalls,
    };
}

describe('signatureOf', () => {
    it('优先最后一个非通用 URL host，忽略 ipinfo/date 噪声', () => {
        const run = weatherRun('g1', 'c1', '杭州天气', { withDate: true });
        expect(signatureOf(run)).toBe('net:wttr.in|xh');
    });

    it('纯本地工具与超长轨迹不参与挖掘', () => {
        expect(
            signatureOf({
                conversationId: 'c',
                rootGoalId: 'g',
                input: '读文件',
                createdAt: 1,
                success: true,
                toolCalls: [
                    {
                        toolName: 'fs.read',
                        argKeys: ['path'],
                        argsPreview: '/tmp/a',
                        urlHosts: [],
                    },
                ],
            }),
        ).toBeUndefined();
        const longRun = weatherRun('g', 'c', '长任务', { extraCalls: 10 });
        expect(signatureOf(longRun)).toBeUndefined();
    });
});

describe('mineSkillCandidates', () => {
    it('按复现阈值产出候选：评分、证据、风险与 schema 草案', () => {
        const runs = [
            weatherRun('g1', 'c1', '杭州天气'),
            weatherRun('g2', 'c1', '什么时候天晴', { withDate: true }),
            weatherRun('g3', 'c2', '上海天气'),
            weatherRun('g4', 'c3', '北京天气', { success: false }),
            weatherRun('g5', 'c3', '查天气', { withDate: true }),
        ];
        const candidates = mineSkillCandidates(runs, { now: 42 });
        expect(candidates).toHaveLength(1);
        const candidate = candidates[0];
        expect(candidate?.title).toBe('wttr.in 数据获取');
        expect(candidate?.recurrence).toEqual({
            runs: 5,
            conversations: 3,
            successes: 4,
            failures: 1,
        });
        expect(candidate?.score).toBeGreaterThan(50);
        expect(candidate?.risk).toEqual({ network: true, shell: true, writes: false });
        expect(candidate?.schemaDraft.properties.current_condition).toEqual({ type: 'array' });
        expect(candidate?.schemaDraft.required).toContain('weather');
        expect(candidate?.evidence).toHaveLength(5);
        expect(candidate?.evidence.map((item) => item.input)).toContain('查天气');
    });

    it('复现不足或成功率过低不产出', () => {
        const twoRuns = [
            weatherRun('g1', 'c1', '杭州天气'),
            weatherRun('g2', 'c2', '上海天气'),
        ];
        expect(mineSkillCandidates(twoRuns, { now: 1 })).toEqual([]);
        const failing = [
            weatherRun('g1', 'c1', '杭州天气', { success: false }),
            weatherRun('g2', 'c2', '上海天气', { success: false }),
            weatherRun('g3', 'c3', '北京天气'),
        ];
        expect(mineSkillCandidates(failing, { now: 1 })).toEqual([]);
    });
});

describe('候选包生成与存储', () => {
    it('生成 SKILL.md/schema/policy/eval，且只写 staging 目录', () => {
        const home = mkdtempSync(join(tmpdir(), 'mazi-candidates-'));
        const candidates = mineSkillCandidates([weatherRun('g1', 'c1', '杭州天气')], {
            minRuns: 1,
            minConversations: 1,
            now: 7,
        });
        const candidate = candidates[0];
        expect(candidate).toBeDefined();
        const bundle = join(home, candidate?.id ?? 'x', 'bundle');
        const generated = generateCandidateBundle(candidate as never, bundle);
        expect(generated.files).toEqual(['SKILL.md', 'schema.json', 'policy.json', 'eval/cases.jsonl']);
        expect(readdirSync(home)).toEqual([candidate?.id]);
        expect(readFileSync(join(bundle, 'SKILL.md'), 'utf8')).toContain('自动蒸馏的候选 Skill');
        expect(readFileSync(join(bundle, 'SKILL.md'), 'utf8')).toContain(
            'signature `net:wttr.in|xh`',
        );
        const schema = JSON.parse(readFileSync(join(bundle, 'schema.json'), 'utf8')) as {
            properties: Record<string, unknown>;
        };
        expect(schema.properties.current_condition).toBeDefined();
        const cases = readFileSync(join(bundle, 'eval/cases.jsonl'), 'utf8').trim().split('\n');
        expect(cases).toHaveLength(1);
    });

    it('store 读写与 patch 保留状态', () => {
        const dir = mkdtempSync(join(tmpdir(), 'mazi-candidate-store-'));
        const store = new FileSkillCandidateStore(dir);
        const candidate = mineSkillCandidates([weatherRun('g1', 'c1', '杭州天气')], {
            minRuns: 1,
            minConversations: 1,
            now: 7,
        })[0];
        expect(candidate).toBeDefined();
        store.write(candidate as never);
        expect(store.list()).toHaveLength(1);
        expect(store.read(candidate?.id ?? 'x')?.status).toBe('candidate');
        expect(store.patch(candidate?.id ?? 'x', { status: 'dismissed' })?.status).toBe(
            'dismissed',
        );
    });
});
