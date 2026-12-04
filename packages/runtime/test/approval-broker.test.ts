import { describe, expect, it } from 'vitest';

import type { HarnessEvent } from '@mazi/core';

import { ApprovalBroker } from '../src/tool-gateway/approval.js';

function request(invocationId: string) {
    return {
        invocationId,
        tool: 'shell.run',
        action: 'exec' as const,
        target: 'pnpm build',
        summary: 'shell.run · exec · pnpm build',
        allowedScopes: ['once', 'session'] as const,
        correlation: { rootGoalId: 'rg', goalId: 'g', stepId: 's' },
    };
}

describe('ApprovalBroker', () => {
    it('emits approval.requested and resolves on settle', async () => {
        const events: HarnessEvent[] = [];
        const broker = new ApprovalBroker({
            emit: (event) => events.push(event),
            timeoutMs: 1000,
            now: () => 100,
        });
        const promise = broker.request(request('inv-1'));
        expect(broker.pending()).toHaveLength(1);
        expect(events[0].type).toBe('approval.requested');
        expect(events[0].payload).toMatchObject({ invocationId: 'inv-1' });

        expect(broker.settle('inv-1', { decision: 'granted', scope: 'session' })).toBe(true);
        await expect(promise).resolves.toEqual({ decision: 'granted', scope: 'session' });
        expect(events.map((event) => event.type)).toEqual([
            'approval.requested',
            'approval.granted',
        ]);
        expect(broker.pending()).toHaveLength(0);
    });

    it('fails closed on TTL expiry', async () => {
        const broker = new ApprovalBroker({ emit: () => {}, timeoutMs: 5 });
        await expect(broker.request(request('inv-2'))).resolves.toEqual({ decision: 'cancelled' });
    });

    it('supports rejection and cancelAll', async () => {
        const events: HarnessEvent[] = [];
        const broker = new ApprovalBroker({ emit: (event) => events.push(event), timeoutMs: 1000 });
        const rejected = broker.request(request('a'));
        broker.settle('a', { decision: 'rejected', reason: 'no' });
        await expect(rejected).resolves.toEqual({ decision: 'rejected', reason: 'no' });

        const cancelled = broker.request(request('b'));
        broker.cancelAll();
        await expect(cancelled).resolves.toEqual({ decision: 'cancelled' });
        const cancelledEvents = events.filter((event) => event.type === 'approval.cancelled');
        expect(cancelledEvents).toHaveLength(2);
        expect(cancelledEvents[0].payload).toMatchObject({ decision: 'rejected', reason: 'no' });
    });

    it('returns false for an unknown invocation', () => {
        const broker = new ApprovalBroker({ emit: () => {} });
        expect(broker.settle('missing', { decision: 'cancelled' })).toBe(false);
    });
});
