/**
 * V2 运行时接线验收：配置解析、懒打开、冷档案、调度 tick、个人记忆管理面。
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeConfig } from '../src/config.js';
import { RuntimeResources } from '../src/harness/resources.js';
import { AsyncMemoryV2 } from '../src/memory/v2/async-runtime.js';
import { FakeDistiller } from '../src/memory/v2/distill/fake.js';
import { LocalHashingEmbedding } from '../src/memory/v2/embedding.js';
import { MemoryV2PersonalService } from '../src/memory/v2/personal.js';
import { MemoryV2Runtime, memoryV2ConfigFor } from '../src/memory/v2/runtime.js';

const dirs: string[] = [];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mazi-memory-v2-'));
    dirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('memory v2 runtime wiring', () => {
    it('legacy 是缺省模式，v2 才解析出 PGlite/冷档案路径', () => {
        const base = tempDir();
        const legacy: RuntimeConfig = { providers: [], tools: [] };
        expect(memoryV2ConfigFor(legacy)).toBeUndefined();

        const v2 = memoryV2ConfigFor({
            providers: [],
            tools: [],
            memory: { mode: 'v2', dataDir: join(base, 'pg'), archiveDir: join(base, 'cold') },
        });
        expect(v2?.enabled).toBe(true);
        expect(v2?.dataDir).toBe(join(base, 'pg'));
        expect(v2?.archiveDir).toBe(join(base, 'cold'));
    });

    it('remember → 冷档案 → scheduler tick → recall/all', async () => {
        const base = tempDir();
        const embedding = new LocalHashingEmbedding('hashing-768@v1');
        const runtime = new AsyncMemoryV2(() =>
            MemoryV2Runtime.open({
                dataDir: join(base, 'pg'),
                archiveDir: join(base, 'cold'),
                embedding,
                distiller: new FakeDistiller(),
                tickMs: 3_600_000,
            }),
        );
        await runtime.remember([
            {
                id: 'turn-1',
                kind: 'turn',
                role: 'user',
                text: '我喜欢喝美式咖啡',
                createdAt: Date.now(),
                conversationId: 'session-1',
            },
        ]);
        const core = await runtime.ensure();
        await core.scheduler.tick();

        expect(await runtime.all()).toEqual(
            expect.arrayContaining([expect.objectContaining({ text: '我喜欢喝美式咖啡' })]),
        );
        expect(await runtime.recall({ queryText: '我喜欢喝美式咖啡' })).toEqual(
            expect.arrayContaining([expect.objectContaining({ text: '我喜欢喝美式咖啡' })]),
        );

        const month = readdirSync(join(base, 'cold'))[0];
        expect(month).toBeDefined();
        const file = readdirSync(join(base, 'cold', month!))[0];
        expect(file).toMatch(/\.jsonl$/u);
        expect(readFileSync(join(base, 'cold', month!, file!), 'utf8')).toContain('美式咖啡');
        await runtime.close();
    });


    it('RuntimeResources 按 mode=v2 懒打开并关闭', async () => {
        const base = tempDir();
        const config: RuntimeConfig = {
            providers: [],
            tools: [],
            dbPath: join(base, 'mazi.db'),
            memory: {
                mode: 'v2',
                dataDir: join(base, 'pg'),
                archiveDir: join(base, 'cold'),
                distiller: 'fake',
            },
        };
        const resources = new RuntimeResources(config);
        await resources.views.memoryManager.remember([
            {
                id: 'turn-2',
                kind: 'turn',
                role: 'user',
                text: '我习惯早上喝一杯咖啡',
                createdAt: Date.now(),
                conversationId: 'session-2',
            },
        ]);
        expect(resources.memoryV2).toBeDefined();
        const core = await resources.memoryV2!.ensure();
        await core.scheduler.tick();
        expect(await resources.views.personalMemory.list({ status: 'all' })).toEqual(
            expect.arrayContaining([expect.objectContaining({ text: '我习惯早上喝一杯咖啡' })]),
        );
        await resources.close();
    });

    it('个人记忆管理面：显式写入、候选确认、纠正、删除', async () => {
        const base = tempDir();
        const embedding = new LocalHashingEmbedding('hashing-768@v1');
        const runtime = new AsyncMemoryV2(() =>
            MemoryV2Runtime.open({
                dataDir: join(base, 'pg'),
                archiveDir: join(base, 'cold'),
                embedding,
                distiller: new FakeDistiller(),
                tickMs: 3_600_000,
            }),
        );
        const service = new MemoryV2PersonalService(() => runtime.requireRuntime(), embedding);

        const explicit = await service.rememberExplicit({
            kind: 'preference',
            text: '我偏好深色主题',
            userId: 'u1',
        });
        expect(explicit).toMatchObject({ kind: 'behavior', status: 'active' });

        const causal = await service.rememberExplicit({
            kind: 'causal',
            text: '父目录不存在时直接打开 PGlite 会失败，因此建库前必须先创建 dataDir',
            userId: 'u1',
        });
        expect(causal).toMatchObject({ kind: 'causal', tags: ['causal'] });

        const candidate = await service.rememberCandidate({
            kind: 'fact',
            text: '我可能下周去上海',
            userId: 'u1',
        });
        expect(candidate.provenance?.confidence).toBe('pending_confirmation');
        const confirmed = await service.confirm(candidate.id);
        expect(confirmed?.provenance?.confidence).toBe('confirmed');

        const corrected = await service.correct(explicit.id, '我偏好浅色主题');
        expect(corrected?.text).toBe('我偏好浅色主题');
        expect(corrected?.version).toBe(2);
        expect(explicit.version).toBe(1);

        const forgotten = await service.forget(corrected!.id);
        expect(forgotten?.status).toBe('tombstoned');
        const rows = await service.list({ status: 'all' });
        expect(rows.some((row) => row.id === corrected!.id)).toBe(false);
        await runtime.close();
    });

    it('非 UUID 业务 key 不直接落主键：生成 UUID 并保留 legacy 溯源', async () => {
        const base = tempDir();
        const embedding = new LocalHashingEmbedding('hashing-768@v1');
        const runtime = new AsyncMemoryV2(() =>
            MemoryV2Runtime.open({
                dataDir: join(base, 'pg'),
                archiveDir: join(base, 'cold'),
                embedding,
                distiller: new FakeDistiller(),
                tickMs: 3_600_000,
            }),
        );
        const service = new MemoryV2PersonalService(() => runtime.requireRuntime(), embedding);

        const written = await service.rememberExplicit({
            id: 'preference:local:displayName',
            kind: 'preference',
            text: '称呼：小马',
            userId: 'local',
        });
        expect(written.id).toMatch(UUID_PATTERN);
        const core = await runtime.requireRuntime();
        const row = await core.repository.findById(written.id);
        expect(row?.sourceRef).toMatchObject({
            legacy: { store: 'api_memory', id: 'preference:local:displayName' },
        });

        const passedUuid = randomUUID();
        const kept = await service.rememberExplicit({
            id: passedUuid,
            kind: 'fact',
            text: '主键已是 UUID 时原样保留',
            userId: 'local',
        });
        expect(kept.id).toBe(passedUuid);
        await runtime.close();
    });
});
