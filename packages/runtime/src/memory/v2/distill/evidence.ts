/**
 * memory/v2/distill/evidence.ts —— 证据定位与 quote_hash 计算。
 *
 * 偏移统一为 Unicode 码点，与 deletion.ts 的 char_range 语义一致；
 * quote_hash 与冷档案 textHash 同算法，保证按 quote 删除能命中整行墓碑。
 */

import { createHash } from 'node:crypto';

export interface QuoteLocation {
    readonly charRange: readonly [number, number];
    readonly occurrences: number;
}

export function quoteHash(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}

/** 返回首次命中的码点区间与出现次数；找不到返回 undefined。 */
export function locateQuote(text: string, quote: string): QuoteLocation | undefined {
    if (quote.length === 0) return undefined;
    const haystack = Array.from(text);
    const needle = Array.from(quote);
    if (needle.length > haystack.length) return undefined;

    let first = -1;
    let occurrences = 0;
    for (let i = 0; i + needle.length <= haystack.length; i += 1) {
        let matched = true;
        for (let j = 0; j < needle.length; j += 1) {
            if (haystack[i + j] !== needle[j]) {
                matched = false;
                break;
            }
        }
        if (!matched) continue;
        if (first === -1) first = i;
        occurrences += 1;
    }
    if (first === -1) return undefined;
    return { charRange: [first, first + needle.length] as const, occurrences };
}
