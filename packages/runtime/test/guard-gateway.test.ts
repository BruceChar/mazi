import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { HarnessEvent } from '@mazi/core';
import { guard } from '@mazi/core';

import type { ToolCallResult, ToolConfig } from '../src/config.js';
import { GuardApprovalMemory } from '../src/guard/approval-memory.js';
import { defaultGuardConfig, guardConfigDigest } from '../src/guard/config.js';
import { GuardGateway } from '../src/guard/gateway.js';

function tempDir(): string {
    return mkdtempSync(join(tmpdir(), 'mazi-guard-gateway-'));
}

function tool(partial: Partial<ToolConfig> & Pick<ToolConfig, 'name'>): ToolConfig {
    return {
        description: partial.name,
        parameters: {},
        minPermission: 'read-only',
        sideEffects: [],
        ...partial,
    };
}

function build(options: {
    config?: guard.GuardConfig;
    judge?: guard.GuardJudge;
    approval?: guard.GuardApprovalPort;
    memory?: GuardApprovalMemory;
    tools?: ToolConfig[];
}) {
    const root = tempDir();
    const config = options.config ?? defaultGuardConfig({ home: tempDir(), workspaceRoot: root });
    const events: HarnessEvent[] = [];
    const calls: Record<string, unknown>[] = [];
    const tools = options.tools ?? [
        tool({ name: 'fs.write', sideEffects: ['fs'] }),
        tool({ name: 'shell.run', sideEffects: ['fs', 'net'], irreversible: true }),
        tool({ name: 'delete', sideEffects: ['fs'], irreversible: true }),
    ];
    const gateway = new GuardGateway({
        config,
        configDigest: guardConfigDigest(config),
        tools,
        workspaceRoot: root,
        identifiers: { rootGoalId: 'r', goalId: 'g', taskId: 'g' },
        sessionId: 's',
        ...(options.judge !== undefined ? { judge: options.judge } : {}),
        ...(options.approval !== undefined ? { approval: options.approval } : {}),
        ...(options.memory !== undefined ? { approvalMemory: options.memory } : {}),
        emit: (event) => events.push(event),
        execute: async (_tool, args) => {
            calls.push(args);
            return { ok: true, content: 'done' } as ToolCallResult;
        },
    });
    return { gateway, root, events, calls };
}

describe('guard gateway', () => {
    it('allows ordinary writes, executes once, and records intent + settled', async () => {
        const { gateway, events, calls } = build({});
        const result = await gateway.invoke('fs.write', { path: 'src/a.ts', content: 'x' });
        expect(result).toMatchObject({ ok: true, content: 'done' });
        expect(calls).toHaveLength(1);
        expect(events.map((event) => event.type)).toEqual(['guard.recorded', 'guard.recorded']);
        const settled = events[1]?.payload as guard.GuardRecord;
        expect(settled).toMatchObject({
            stage: 'settled',
            verdict: 'allow',
            basis: ['config-allow'],
            outcome: { status: 'ok' },
        });
    });

    it('denies writes outside the write root without executing', async () => {
        const { gateway, events, calls } = build({});
        const result = await gateway.invoke('fs.write', { path: '/tmp/outside.txt' });
        expect(result.ok).toBe(false);
        expect(calls).toHaveLength(0);
        const settled = events[1]?.payload as guard.GuardRecord;
        expect(settled).toMatchObject({ verdict: 'deny', basis: ['config-deny'] });
    });

    it('uses the judge for ordinary commands and records its reason', async () => {
        const { gateway, events } = build({
            judge: {
                id: 'stub/model',
                assess: async () => ({
                    verdict: 'allow',
                    risk: 'low',
                    confidence: 0.9,
                    reason: '工作区内构建',
                    evidence: ['workspace'],
                }),
            },
        });
        const result = await gateway.invoke('shell.run', { command: 'pnpm build' });
        expect(result.ok).toBe(true);
        const settled = events[1]?.payload as guard.GuardRecord;
        expect(settled).toMatchObject({
            verdict: 'allow',
            basis: ['judge'],
            judge: { model: 'stub/model', reason: '工作区内构建', confidence: 0.9 },
        });
    });

    it('asks a human when the judge is uncertain', async () => {
        const { gateway, events } = build({
            judge: {
                id: 'stub/model',
                assess: async () => ({
                    verdict: 'ask',
                    risk: 'medium',
                    confidence: 0.8,
                    reason: '新目标',
                    evidence: [],
                }),
            },
            approval: {
                request: async () => ({ decision: 'granted', scope: 'once' }),
            },
        });
        const result = await gateway.invoke('shell.run', { command: 'pnpm install' });
        expect(result.ok).toBe(true);
        const settled = events[1]?.payload as guard.GuardRecord;
        expect(settled).toMatchObject({
            verdict: 'allow',
            basis: ['judge', 'human'],
            human: { decision: 'granted', scope: 'once' },
        });
    });

    it('fails closed when the judge asks but no approval seam exists', async () => {
        const { gateway, events } = build({});
        const result = await gateway.invoke('shell.run', { command: 'pnpm install' });
        expect(result.ok).toBe(false);
        const settled = events[1]?.payload as guard.GuardRecord;
        expect(settled).toMatchObject({ verdict: 'deny', basis: ['fail-closed'] });
    });

    it('never auto-allows delete: it always goes to a human', async () => {
        const { gateway, events } = build({
            approval: { request: async () => ({ decision: 'rejected', reason: '不动' }) },
        });
        const result = await gateway.invoke('delete', { path: 'tmp/a.txt' });
        expect(result.ok).toBe(false);
        const settled = events[1]?.payload as guard.GuardRecord;
        expect(settled).toMatchObject({
            verdict: 'deny',
            basis: ['config-ask', 'human'],
            human: { decision: 'rejected' },
        });
    });

    it('reuses a session grant only for the exact same operation', async () => {
        const memory = new GuardApprovalMemory();
        let requests = 0;
        const { gateway } = build({
            memory,
            approval: {
                request: async () => {
                    requests += 1;
                    return { decision: 'granted', scope: 'session' };
                },
            },
        });
        await gateway.invoke('delete', { path: 'tmp/a.txt' });
        await gateway.invoke('delete', { path: 'tmp/a.txt' });
        await gateway.invoke('delete', { path: 'tmp/b.txt' });
        expect(requests).toBe(2);
    });

    it('records the digest of the config used for the decision', async () => {
        const { gateway, events } = build({});
        await gateway.invoke('fs.write', { path: 'src/a.ts' });
        const intent = events[0]?.payload as guard.GuardRecord;
        expect(intent.config.digest).toMatch(/^[0-9a-f]{64}$/);
        expect(intent.op.argsDigest.length).toBeGreaterThan(0);
    });

    it('treats a missing tool as a registered-surface error', async () => {
        const { gateway, calls } = build({});
        await expect(gateway.invoke('nope', {})).resolves.toMatchObject({
            ok: false,
        });
        expect(calls).toHaveLength(0);
    });
});
