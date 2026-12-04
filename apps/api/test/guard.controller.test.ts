import { describe, expect, it } from 'vitest';

import type { guard } from '@mazi/core';
import { buildGuardRecordEvent } from '@mazi/runtime';

import type { ApiRuntimeService } from '../src/common/runtime.service.js';
import type { ConversationsService } from '../src/conversations/conversations.service.js';
import { GuardController } from '../src/guard/guard.controller.js';

function record(over: Partial<guard.GuardRecord> = {}): guard.GuardRecord {
    return {
        id: over.id ?? 'rec-1',
        at: over.at ?? 1000,
        stage: over.stage ?? 'settled',
        correlation: over.correlation ?? {
            rootGoalId: 'rg',
            goalId: 'g',
            taskId: 'g',
            stepId: 's',
        },
        op: over.op ?? {
            tool: 'fs.write',
            action: 'write',
            targetKind: 'path',
            target: '/ws/a.ts',
            preview: '{"path":"/ws/a.ts"}',
            argsDigest: 'a'.repeat(16),
        },
        config: over.config ?? { digest: 'b'.repeat(64), matched: [] },
        verdict: over.verdict ?? 'allow',
        basis: over.basis ?? ['config-allow'],
        ...(over.judge !== undefined ? { judge: over.judge } : {}),
        ...(over.detail !== undefined ? { detail: over.detail } : {}),
    };
}

function controllerFor(records: guard.GuardRecord[]): GuardController {
    const events = records.map((item) => buildGuardRecordEvent(item));
    const runtime = {
        harness: () => ({ eventBus: { replayAll: () => events } }),
    } as unknown as ApiRuntimeService;
    const conversations = {
        runContext: () => ({ conversationId: 'c1', projectId: 'p1' }),
    } as unknown as ConversationsService;
    return new GuardController(runtime, conversations);
}

describe('GuardController decisions', () => {
    it('merges intent and settled by record id and attaches conversation context', () => {
        const controller = controllerFor([
            { ...record({ stage: 'intent' }), verdict: undefined, basis: undefined },
            record({ stage: 'settled', detail: '配置允许' }),
        ]);
        const result = controller.decisions('rg');
        expect(result.records).toHaveLength(1);
        expect(result.records[0]).toMatchObject({
            id: 'rec-1',
            stage: 'settled',
            verdict: 'allow',
            conversationId: 'c1',
            projectId: 'p1',
            detail: '配置允许',
        });
    });

    it('filters by verdict, tool and keyword', () => {
        const controller = controllerFor([
            record({ id: 'a', verdict: 'allow' }),
            record({
                id: 'b',
                verdict: 'deny',
                op: {
                    tool: 'shell.run',
                    action: 'exec',
                    targetKind: 'command',
                    target: 'rm -rf build',
                    preview: '{"command":"rm -rf build"}',
                    argsDigest: 'c'.repeat(16),
                },
                detail: '疑似删除产物',
            }),
        ]);
        expect(controller.decisions('rg', undefined, undefined, 'deny').records).toHaveLength(1);
        expect(controller.decisions('rg', undefined, undefined, undefined, 'shell.run').records).toHaveLength(1);
        expect(
            controller.decisions('rg', undefined, undefined, undefined, undefined, '删除').records,
        ).toHaveLength(1);
        expect(controller.decisions('rg', undefined, undefined, undefined, undefined, '不存在').records).toHaveLength(0);
    });

    it('scopes by rootGoalId', () => {
        const controller = controllerFor([
            record({ id: 'a' }),
            record({
                id: 'b',
                correlation: { rootGoalId: 'other', goalId: 'g', taskId: 'g', stepId: 's' },
            }),
        ]);
        expect(controller.decisions('rg').records).toHaveLength(1);
    });
});
