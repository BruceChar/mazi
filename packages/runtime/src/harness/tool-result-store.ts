/**
 * 工具结果落盘：被投影/截断的原文写入 $MAZI_HOME/tool-results/<goalId>/<callId>.txt。
 *
 * 目录 0700、文件 0600；返回 path + bytes + sha256，供事件/Step 记录与模型回读。
 * 同一 goalId/callId 幂等覆盖，避免重复执行时堆积。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { maziHome } from '../paths.js';
import type { ToolResultReference } from './tool-result-projection.js';

const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

/** 目录/文件名只接受安全字符；否则用内容 hash 兜底，避免路径穿越。 */
function safeSegment(value: string): string {
    if (SAFE_SEGMENT.test(value)) return value;
    return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

export function storeToolResult(opts: {
    goalId: string;
    callId: string;
    content: string;
}): ToolResultReference {
    const directory = join(maziHome(), 'tool-results', safeSegment(opts.goalId));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${safeSegment(opts.callId)}.txt`);
    writeFileSync(path, opts.content, { encoding: 'utf8', mode: 0o600 });
    return {
        path,
        bytes: Buffer.byteLength(opts.content, 'utf8'),
        sha256: createHash('sha256').update(opts.content).digest('hex'),
    };
}
