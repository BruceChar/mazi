#!/usr/bin/env node
/**
 * mazi-memory-import —— V1 `memory_items` → V2 的一次性导入 CLI。
 *
 * 用法：
 *   mazi-memory-import --dry-run
 *   mazi-memory-import
 *   mazi-memory-import --db ~/.mazi/mazi.db --data-dir ~/.mazi/memory/pgdata
 *
 * 默认跳过 turn、工具执行痕迹、非 active 记录；原 V1 库只读。
 */
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { maziPaths } from '../../paths.js';
import { SqliteMemoryStore } from '../store.js';
import { LocalHashingEmbedding } from './embedding.js';
import { importV1Memory, previewV1Migration } from './migrate.js';
import { MemoryDatabase } from './pglite/client.js';
import { PgliteMemoryRepository } from './pglite/repository.js';

function printHelp(): void {
    process.stdout.write(`用法：mazi-memory-import [选项]

选项：
  --db <path>              V1 SQLite 路径（默认 $MAZI_HOME/mazi.db）
  --data-dir <path>        V2 PGlite 目录（默认 $MAZI_HOME/memory/pgdata）
  --dry-run                只预览，不写入
  --include-tool-facts     同时导入 V1 工具执行痕迹（默认跳过）
  --source-label <text>    写入 migrations.json 的来源标识（默认 db 路径）
  -h, --help               显示帮助
`);
}

async function main(): Promise<void> {
    let values: Record<string, string | boolean | undefined>;
    try {
        values = parseArgs({
            options: {
                db: { type: 'string' },
                'data-dir': { type: 'string' },
                'dry-run': { type: 'boolean' },
                'include-tool-facts': { type: 'boolean' },
                'source-label': { type: 'string' },
                help: { type: 'boolean', short: 'h' },
            },
            strict: true,
            allowPositionals: false,
        }).values;
    } catch (error) {
        process.stderr.write(`${String(error)}\n`);
        printHelp();
        process.exitCode = 1;
        return;
    }
    if (values.help === true) {
        printHelp();
        return;
    }

    const paths = maziPaths();
    const dbPath = typeof values.db === 'string' ? values.db : paths.dbPath;
    const dataDir =
        typeof values['data-dir'] === 'string'
            ? values['data-dir']
            : join(paths.home, 'memory', 'pgdata');
    const markerFile = join(dirname(dataDir), 'migrations.json');
    const includeToolFacts = values['include-tool-facts'] === true;
    const source = new SqliteMemoryStore(dbPath);
    try {
        const items = await source.all();
        if (values['dry-run'] === true) {
            const preview = previewV1Migration(items, { includeToolFacts });
            process.stdout.write(
                `${JSON.stringify(
                    {
                        mode: 'dry-run',
                        source: dbPath,
                        total: preview.total,
                        importable: preview.candidates.length,
                        skippedTurn: preview.skippedTurn,
                        skippedTool: preview.skippedTool,
                        skippedStatus: preview.skippedStatus,
                        skippedUnsupported: preview.skippedUnsupported,
                    },
                    null,
                    2,
                )}\n`,
            );
            return;
        }

        const database = await MemoryDatabase.open({ dataDir });
        const repository = new PgliteMemoryRepository(database);
        try {
            const result = await importV1Memory({
                source,
                repository,
                embedding: new LocalHashingEmbedding('hashing-768@v1'),
                markerFile,
                sourceLabel:
                    typeof values['source-label'] === 'string' ? values['source-label'] : dbPath,
                includeToolFacts,
            });
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } finally {
            await repository.close();
        }
    } finally {
        source.close();
    }
}

main().catch((error: unknown) => {
    process.stderr.write(`memory v2 import failed: ${String(error)}\n`);
    process.exitCode = 1;
});
