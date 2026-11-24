/**
 * memory/v2/async-runtime.ts —— 运行态 V2 门面（懒打开 + fail-closed）。
 *
 * PGlite 打开是异步的，而 RuntimeResources 的 LazySlot 只能同步 open；
 * 这层把首次异步打开缓存在 Promise 中，并把运行态读失败降级为“无记忆”，
 * 避免记忆故障打断对话主流程。
 */
import type { ContextContribution } from '../../harness/context-manager.js';
import type { LongTermMemory } from '../long-term.js';
import type { MemoryItem, MemoryQuery } from '../store.js';
import type { ForgetInput, MemoryDeletionPort } from './facade.js';
import type { MemoryV2Runtime } from './runtime.js';

const EMPTY_CONTRIBUTION = (id: string): ContextContribution => ({
    id,
    systemPrompt: () => '',
});

export class AsyncMemoryV2 implements LongTermMemory, MemoryDeletionPort {
    private opening: Promise<MemoryV2Runtime> | undefined;
    private warned = false;

    constructor(
        private readonly openRuntime: () => Promise<MemoryV2Runtime>,
        private readonly onWarning: (message: string) => void = () => undefined,
    ) {}

    /** 幂等打开；失败后保持 rejected，调用方按 fail-closed 处理。 */
    ensure(): Promise<MemoryV2Runtime> {
        if (this.opening === undefined) {
            this.opening = this.openRuntime().catch((error: unknown) => {
                this.warn(`memory.v2 open failed: ${String(error)}`);
                throw error;
            });
        }
        return this.opening;
    }

    private warn(message: string): void {
        if (this.warned) return;
        this.warned = true;
        this.onWarning(message);
    }

    private async optional(): Promise<MemoryV2Runtime | undefined> {
        try {
            return await this.ensure();
        } catch {
            return undefined;
        }
    }

    async remember(items: readonly MemoryItem[]): Promise<void> {
        const runtime = await this.optional();
        if (runtime === undefined) return;
        try {
            await runtime.facade.remember(items.filter((item) => item.kind === 'turn'));
        } catch (error) {
            this.warn(`memory.v2 remember failed: ${String(error)}`);
        }
    }

    async recall(input: MemoryQuery = {}): Promise<readonly MemoryItem[]> {
        const runtime = await this.optional();
        if (runtime === undefined) return [];
        try {
            return await runtime.facade.recall(input);
        } catch (error) {
            this.warn(`memory.v2 recall failed: ${String(error)}`);
            return [];
        }
    }

    async prepareContribution(
        input: MemoryQuery = {},
        opts: { readonly id?: string } = {},
    ): Promise<ContextContribution> {
        const id = opts.id ?? 'memory:v2';
        const runtime = await this.optional();
        if (runtime === undefined) return EMPTY_CONTRIBUTION(id);
        try {
            return (
                (await runtime.facade.prepareContribution(input, { id })) ?? EMPTY_CONTRIBUTION(id)
            );
        } catch (error) {
            this.warn(`memory.v2 prepareContribution failed: ${String(error)}`);
            return EMPTY_CONTRIBUTION(id);
        }
    }

    async all(): Promise<readonly MemoryItem[]> {
        const runtime = await this.optional();
        if (runtime === undefined) return [];
        try {
            return await runtime.facade.all();
        } catch (error) {
            this.warn(`memory.v2 all failed: ${String(error)}`);
            return [];
        }
    }

    async forget(input: ForgetInput = {}): Promise<unknown> {
        const runtime = await this.ensure();
        return runtime.facade.forget(input);
    }

    /** `/api/memory` 的管理面；打开失败必须显式暴露，不返回空列表掩盖故障。 */
    async requireRuntime(): Promise<MemoryV2Runtime> {
        return this.ensure();
    }

    /** MemoryDeletionPort：供 facade.forget 回调。 */
    async delete(
        scope: Parameters<MemoryDeletionPort['delete']>[0],
        value: string | null,
    ): Promise<unknown> {
        const runtime = await this.ensure();
        return runtime.deletion.delete(scope, value);
    }

    async close(): Promise<void> {
        if (this.opening === undefined) return;
        try {
            const runtime = await this.opening;
            await runtime.close();
        } catch {
            // 打开失败无需关闭；错误已在 ensure 中记录。
        }
    }
}
