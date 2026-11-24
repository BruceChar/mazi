/**
 * Skill 候选接口：挖掘 / 详情 / 生成 staging 包 / 忽略（docs/runtime/SKILL_CANDIDATES.md）。
 * 夹具直接写 GoalStore 的 invocation JSON 与 conversations.json。
 */
import 'reflect-metadata';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestAppHandle } from '../src/testing/test-app.js';

interface SeedRun {
    goalId: string;
    conversationId: string;
    title: string;
    failed?: boolean;
}

function seed(home: string, runs: SeedRun[]): void {
    const dbPath = join(home, 'mazi.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE IF NOT EXISTS goal_steps (
        step_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, goal_id TEXT NOT NULL, json TEXT NOT NULL)`);
    const conversations: Array<Record<string, unknown>> = [];
    runs.forEach((run, index) => {
        let conversation = conversations.find(
            (item) => item.conversationId === run.conversationId,
        );
        if (conversation === undefined) {
            conversation = { conversationId: run.conversationId, title: run.title, runs: [] };
            conversations.push(conversation);
        }
        (conversation as { runs: unknown[] }).runs.push({
            rootGoalId: run.goalId,
            input: run.title,
            createdAt: 1_790_000_000_000,
        });
        const steps = [
            {
                kind: 'invocation',
                payload: {
                    toolName: 'xh',
                    arguments: { url: 'https://wttr.in/Hangzhou?format=j1' },
                    output: JSON.stringify({ current_condition: [], weather: [] }),
                },
                status: 'succeeded',
            },
            {
                kind: 'invocation',
                payload: { toolName: 'shell.run', arguments: { command: 'python3 parse.py' } },
                status: 'succeeded',
            },
        ];
        if (run.failed === true) steps[1].status = 'failed';
        for (const [stepIndex, step] of steps.entries()) {
            db.prepare(
                'INSERT INTO goal_steps (step_id, task_id, goal_id, json) VALUES (?, ?, ?, ?)',
            ).run(
                `${run.goalId}-${index}-${stepIndex}`,
                `${run.goalId}-task`,
                run.goalId,
                JSON.stringify({
                    stepId: `${run.goalId}-${index}-${stepIndex}`,
                    taskId: `${run.goalId}-task`,
                    goalId: run.goalId,
                    kind: step.kind,
                    payload: step.payload,
                    status: step.status,
                    startedAt: 1_790_000_000_000,
                    endedAt: 1_790_000_000_100,
                }),
            );
        }
    });
    db.close();
    writeFileSync(
        join(home, 'conversations.json'),
        JSON.stringify({ conversations }, null, 2),
        'utf8',
    );
}

describe('Skill 候选接口', () => {
    let h: TestAppHandle;

    beforeAll(async () => {
        h = await createTestApp();
        seed(h.home, [
            { goalId: 'g1', conversationId: 'c1', title: '杭州天气' },
            { goalId: 'g2', conversationId: 'c1', title: '上海天气' },
            { goalId: 'g3', conversationId: 'c2', title: '北京天气' },
            { goalId: 'g4', conversationId: 'c3', title: '查天气', failed: true },
            { goalId: 'g5', conversationId: 'c3', title: '天气怎么样' },
        ]);
    });

    afterAll(async () => {
        await h.close();
    });

    it('POST mine → 产出候选与统计；GET 详情带证据与 schema', async () => {
        const mine = await h.fastify.inject({ method: 'POST', url: '/api/skill-candidates/mine' });
        expect(mine.statusCode).toBe(200);
        const body = mine.json();
        expect(body.candidates).toHaveLength(1);
        expect(body.summary).toEqual({ total: 1, candidate: 1, generated: 0, dismissed: 0 });
        const candidate = body.candidates[0];
        expect(candidate.title).toBe('wttr.in 数据获取');
        expect(candidate.recurrence).toMatchObject({ runs: 5, conversations: 3 });
        expect(candidate.evidence.length).toBeGreaterThan(0);

        const detail = await h.fastify.inject({
            method: 'GET',
            url: `/api/skill-candidates/${candidate.id}`,
        });
        expect(detail.statusCode).toBe(200);
        expect(detail.json().schemaDraft.properties.current_condition).toEqual({
            type: 'array',
        });

        const ghost = await h.fastify.inject({
            method: 'GET',
            url: '/api/skill-candidates/nope',
        });
        expect(ghost.statusCode).toBe(404);
    });

    it('生成候选包只写 skill-candidates staging；忽略后重新挖掘保留状态', async () => {
        const list = (await h.fastify.inject({ method: 'GET', url: '/api/skill-candidates' })).json();
        expect(list.summary).toEqual({ total: 1, candidate: 1, generated: 0, dismissed: 0 });
        const id = list.candidates[0].id;
        const generated = await h.fastify.inject({
            method: 'POST',
            url: `/api/skill-candidates/${id}/generate`,
        });
        expect(generated.statusCode).toBe(200);
        const candidate = generated.json();
        expect(candidate.status).toBe('generated');
        expect(existsSync(join(candidate.bundleDir, 'SKILL.md'))).toBe(true);
        expect(readFileSync(join(candidate.bundleDir, 'schema.json'), 'utf8')).toContain(
            'current_condition',
        );
        expect(existsSync(join(h.home, 'skills', `candidate-${id}`))).toBe(false);

        const dismissed = await h.fastify.inject({
            method: 'POST',
            url: `/api/skill-candidates/${id}/dismiss`,
        });
        expect(dismissed.statusCode).toBe(200);
        expect(dismissed.json().status).toBe('dismissed');

        const remine = await h.fastify.inject({
            method: 'POST',
            url: '/api/skill-candidates/mine',
        });
        expect(remine.statusCode).toBe(200);
        expect(remine.json().summary).toEqual({ total: 1, candidate: 0, generated: 0, dismissed: 1 });
        expect(remine.json().candidates[0].status).toBe('dismissed');
    });
});
