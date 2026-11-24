/**
 * memory/v2/embedding.ts —— 本地确定性 embedding（无外部依赖）。
 *
 * Phase1 没有真实 embedding provider：用字符/词 n-gram 哈希到 768 维，
 * 保证同一文本稳定、字面相近文本余弦相似。模型版本写入每一行，
 * 后续接入真实模型时按 `embedding_model_version` 重建即可。
 */
import { createHash } from 'node:crypto';
import type { EmbeddingPort } from './contract.js';

const DIMENSIONS = 768 as const;

function tokensOf(text: string): string[] {
    const normalized = text.normalize('NFKC').toLowerCase();
    const tokens = new Set<string>();
    const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
    for (const word of words) {
        tokens.add(`w:${word}`);
        if (/^[\p{Script=Han}]+$/u.test(word)) {
            const chars = [...word];
            for (const char of chars) tokens.add(`c:${char}`);
            for (let i = 0; i + 1 < chars.length; i += 1) {
                tokens.add(`b:${chars[i]}${chars[i + 1]}`);
            }
            for (let i = 0; i + 2 < chars.length; i += 1) {
                tokens.add(`t:${chars[i]}${chars[i + 1]}${chars[i + 2]}`);
            }
        } else if (word.length >= 5) {
            for (let i = 0; i + 3 <= word.length; i += 1) {
                tokens.add(`g:${word.slice(i, i + 3)}`);
            }
        }
    }
    return [...tokens];
}

function bucketOf(token: string): { index: number; sign: number } {
    const digest = createHash('sha256').update(token).digest();
    const high = digest.readUInt32BE(0);
    const low = digest.readUInt32BE(4);
    return { index: high % DIMENSIONS, sign: (low & 1) === 0 ? 1 : -1 };
}

export class LocalHashingEmbedding implements EmbeddingPort {
    readonly dimensions = DIMENSIONS;

    constructor(readonly modelVersion: string) {}

    async embed(text: string): Promise<readonly number[]> {
        const vector = new Array<number>(DIMENSIONS).fill(0);
        for (const token of tokensOf(text)) {
            const { index, sign } = bucketOf(token);
            vector[index] = (vector[index] ?? 0) + sign;
        }
        let norm = 0;
        for (const value of vector) norm += value * value;
        norm = Math.sqrt(norm);
        if (norm === 0) {
            vector[0] = 1;
            return vector;
        }
        return vector.map((value) => value / norm);
    }
}
