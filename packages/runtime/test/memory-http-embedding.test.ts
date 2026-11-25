/**
 * 真实 embedding 通道：OpenAI 兼容 /embeddings，维度必须与 V2 schema 的 768 对齐。
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenAICompatibleEmbedding } from '../src/memory/v2/http-embedding.js';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
    await Promise.all(
        servers.splice(0).map(
            (server) =>
                new Promise<void>((resolve, reject) => {
                    server.close((error) => (error ? reject(error) : resolve()));
                }),
        ),
    );
});

async function start(
    handler: (
        body: Record<string, unknown>,
        headers: Record<string, string | string[] | undefined>,
    ) => { status: number; body: unknown },
): Promise<string> {
    const server = createServer((request, response) => {
        let raw = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => {
            raw += chunk;
        });
        request.on('end', () => {
            const result = handler(JSON.parse(raw || '{}') as Record<string, unknown>, request.headers);
            response.statusCode = result.status;
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify(result.body));
        });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}/v1`;
}

describe('OpenAICompatibleEmbedding', () => {
    it('按 OpenAI 兼容协议请求 768 维向量并带 Bearer key', async () => {
        let seenBody: Record<string, unknown> = {};
        let seenAuth: string | string[] | undefined;
        const baseUrl = await start((body, headers) => {
            seenBody = body;
            seenAuth = headers.authorization;
            return {
                status: 200,
                body: { data: [{ embedding: Array.from({ length: 768 }, () => 0.25) }] },
            };
        });
        const embedding = new OpenAICompatibleEmbedding({
            baseUrl,
            model: 'nomic-embed-text',
            apiKey: 'test-key',
        });

        const vector = await embedding.embed('我今年几岁');
        expect(seenBody).toEqual({ model: 'nomic-embed-text', input: '我今年几岁' });
        expect(seenAuth).toBe('Bearer test-key');
        expect(vector).toHaveLength(768);
        expect(embedding.dimensions).toBe(768);
        expect(embedding.modelVersion).toContain('nomic-embed-text@768');
    });

    it('按用途添加 query / document 任务前缀', async () => {
        const seen: string[] = [];
        const baseUrl = await start((body) => {
            seen.push(String(body.input));
            return {
                status: 200,
                body: { data: [{ embedding: Array.from({ length: 768 }, () => 0.25) }] },
            };
        });
        const embedding = new OpenAICompatibleEmbedding({
            baseUrl,
            model: 'nomic-embed-text',
            queryPrefix: 'search_query: ',
            documentPrefix: 'search_document: ',
        });

        await embedding.embed('年龄', 'query');
        await embedding.embed('我今年34', 'document');
        expect(seen).toEqual(['search_query: 年龄', 'search_document: 我今年34']);
    });

    it('维度不等于 768 时拒绝，避免污染 pgvector 列', async () => {
        const baseUrl = await start(() => ({
            status: 200,
            body: { data: [{ embedding: [1, 2, 3] }] },
        }));
        const embedding = new OpenAICompatibleEmbedding({
            baseUrl,
            model: 'bad-model',
        });
        await expect(embedding.embed('x')).rejects.toThrow(/维度/);
    });

    it('非 2xx 响应抛出带状态的错误', async () => {
        const baseUrl = await start(() => ({
            status: 502,
            body: { error: { message: 'upstream down' } },
        }));
        const embedding = new OpenAICompatibleEmbedding({
            baseUrl,
            model: 'bad-model',
        });
        await expect(embedding.embed('x')).rejects.toThrow(/502/);
    });
});
