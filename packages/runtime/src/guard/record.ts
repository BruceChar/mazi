/**
 * 决策记录的写入与读取：只组装事件，不参与判定。
 *
 * 记录分 intent / settled 两条，都进事件总线；链式哈希由总线统一维护。
 */

import { createHash } from 'node:crypto';
import type { guard, HarnessEvent } from '@mazi/core';

import { newHarnessEvent } from '../events/index.js';

export interface GuardRecordMessage {
    record: guard.GuardRecord;
    event: HarnessEvent;
}

/** 结果摘要：只存指纹，避免把工具输出再复制进审计日志。 */
export function digestOfContent(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text === undefined) return undefined;
    return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

export function buildGuardRecordEvent(record: guard.GuardRecord): HarnessEvent {
    return newHarnessEvent({
        type: 'guard.recorded',
        rootGoalId: record.correlation.rootGoalId,
        goalId: record.correlation.goalId,
        taskId: record.correlation.taskId,
        stepId: record.correlation.stepId,
        ...(record.correlation.sessionId !== undefined
            ? { sessionId: record.correlation.sessionId }
            : {}),
        actor: 'harness',
        attributes: {
            'harness.guard_stage': record.stage,
            ...(record.verdict !== undefined ? { 'harness.guard_verdict': record.verdict } : {}),
            'harness.guard_action': record.op.action,
            'harness.gateway_effect_class': record.op.action,
        },
        payload: record as unknown as Record<string, unknown>,
    });
}

/** 从事件历史中抽取本系统的决策记录（只读；历史 policy 事件不在内）。 */
export function extractGuardRecords(events: readonly HarnessEvent[]): guard.GuardRecord[] {
    const records: guard.GuardRecord[] = [];
    for (const event of events) {
        if (event.type !== 'guard.recorded') continue;
        const payload = event.payload;
        if (payload === null || typeof payload !== 'object') continue;
        const record = payload as Partial<guard.GuardRecord>;
        if (
            typeof record.id !== 'string' ||
            (record.stage !== 'intent' && record.stage !== 'settled') ||
            record.correlation === undefined ||
            record.op === undefined ||
            record.config === undefined
        ) {
            continue;
        }
        records.push(record as guard.GuardRecord);
    }
    return records;
}

/** 同一调用按 id 合并 intent/settled，返回面向展示的回落顺序。 */
export function settleGuardRecords(records: readonly guard.GuardRecord[]): guard.GuardRecord[] {
    const byId = new Map<string, guard.GuardRecord>();
    for (const record of records) {
        const previous = byId.get(record.id);
        byId.set(record.id, previous === undefined ? record : { ...previous, ...record });
    }
    return [...byId.values()].sort((a, b) => a.at - b.at);
}
