import 'reflect-metadata';
import type { guard } from '@mazi/core';
import type { DefaultEventBus } from '@mazi/runtime';
import {
    extractGuardRecords,
    loadGuardConfig,
    maziHome,
    maziPaths,
    saveGuardConfig,
    settleGuardRecords,
} from '@mazi/runtime';
import { BadRequestException, Body, Controller, Get, Put, Query } from '@nestjs/common';

import { ApiRuntimeService } from '../common/runtime.service.js';
import { ConversationsService } from '../conversations/conversations.service.js';

interface PutConfigBody {
    config?: unknown;
}

interface ScopedGuardRecord extends guard.GuardRecord {
    conversationId?: string;
    projectId?: string;
}

interface GuardConfigResponse {
    file: string;
    digest: string;
    config: guard.GuardConfig;
}

/**
 * 单模式权限层端点：
 * - GET  /api/guard/decisions  读取决策记录（intent/settled 按 id 合并后的全集）
 * - GET  /api/guard/config     读取当前边界配置与指纹
 * - PUT  /api/guard/config     校验后整体替换（非法配置返回 400，不落盘）
 *
 * 记录只读；配置写入是唯一改边界的入口，且必须先过 validateGuardConfig。
 */
@Controller('guard')
export class GuardController {
    constructor(
        private readonly runtime: ApiRuntimeService,
        private readonly conversations: ConversationsService,
    ) {}

    @Get('decisions')
    decisions(
        @Query('rootGoalId') rootGoalId?: string,
        @Query('projectId') projectId?: string,
        @Query('conversationId') conversationId?: string,
        @Query('verdict') verdict?: string,
        @Query('tool') tool?: string,
        @Query('keyword') keyword?: string,
        @Query('from') from?: string,
        @Query('to') to?: string,
    ): { records: ScopedGuardRecord[] } {
        const bus = this.runtime.harness().eventBus as DefaultEventBus;
        const settled = settleGuardRecords(extractGuardRecords(bus.replayAll()));

        type RunContext = ReturnType<ConversationsService['runContext']>;
        const contextCache = new Map<string, RunContext>();
        const resolve = (id: string): RunContext | undefined => {
            let ctx = contextCache.get(id);
            if (ctx === undefined) {
                ctx = this.conversations.runContext(id);
                contextCache.set(id, ctx);
            }
            return ctx;
        };

        const scoped: ScopedGuardRecord[] = settled.map((record) => {
            const ctx = resolve(record.correlation.rootGoalId);
            return {
                ...record,
                ...(ctx?.conversationId ? { conversationId: ctx.conversationId } : {}),
                ...(ctx?.projectId ? { projectId: ctx.projectId } : {}),
            };
        });

        const fromMs = from === undefined ? undefined : Number(from);
        const toMs = to === undefined ? undefined : Number(to);
        const needle = keyword?.trim().toLowerCase();

        const records = scoped.filter((record) => {
            if (rootGoalId !== undefined && record.correlation.rootGoalId !== rootGoalId) {
                return false;
            }
            if (projectId !== undefined && record.projectId !== projectId) return false;
            if (conversationId !== undefined && record.conversationId !== conversationId) {
                return false;
            }
            if (verdict !== undefined && record.verdict !== verdict) return false;
            if (tool !== undefined && record.op.tool !== tool) return false;
            if (fromMs !== undefined && record.at < fromMs) return false;
            if (toMs !== undefined && record.at > toMs) return false;
            if (needle !== undefined && needle.length > 0) {
                const haystack = [
                    record.op.tool,
                    record.op.target,
                    record.op.preview,
                    record.detail ?? '',
                ]
                    .join(' ')
                    .toLowerCase();
                if (!haystack.includes(needle)) return false;
            }
            return true;
        });

        return { records };
    }

    @Get('config')
    config(): GuardConfigResponse {
        const loaded = loadGuardConfig({
            home: maziHome(),
            file: maziPaths().guardConfigFile,
        });
        return {
            file: loaded.file,
            digest: loaded.digest,
            config: loaded.config,
        };
    }

    @Put('config')
    updateConfig(@Body() body: PutConfigBody): GuardConfigResponse {
        if (body?.config === undefined) {
            throw new BadRequestException('缺少 config');
        }
        try {
            const saved = saveGuardConfig(body.config, {
                home: maziHome(),
                file: maziPaths().guardConfigFile,
            });
            return { file: saved.file, digest: saved.digest, config: saved.config };
        } catch (error) {
            throw new BadRequestException((error as Error).message);
        }
    }
}
