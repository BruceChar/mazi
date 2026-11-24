/**
 * memory/v2/deletion.ts —— 冷档案区间改写的纯函数（V2 §8.4 ③）。
 *
 * 关键纪律：
 * 1) 禁止对原始行文本做子串替换（会破坏 JSON 结构）；
 * 2) char_range 是“JSON 解码后文本字段内的 Unicode 码点偏移”，不是字节/code unit；
 * 3) 同一字段多区间先取并集，再按起始偏移倒序替换。
 */

import type { SourceRef, TombstoneSource } from './contract.js';

export type CharRange = readonly [number, number];

function assertRange(range: CharRange, limit: number): void {
    const [start, end] = range;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end) {
        throw new Error(`invalid range: [${start}, ${end})`);
    }
    if (end > limit) {
        throw new Error(`range out of bounds: [${start}, ${end}) exceeds text length ${limit}`);
    }
}

/** 区间并集（保持升序，相邻不合并，重叠/包含合并）。 */
export function unionRanges(ranges: readonly CharRange[]): CharRange[] {
    if (ranges.length === 0) return [];
    const sorted = [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
    const merged: [number, number][] = [];
    for (const range of sorted) {
        const [start, end] = range;
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end) {
            throw new Error(`invalid range: [${start}, ${end})`);
        }
        const last = merged[merged.length - 1];
        if (last !== undefined && start <= last[1]) {
            last[1] = Math.max(last[1], end);
            continue;
        }
        merged.push([start, end]);
    }
    return merged.map(([start, end]) => [start, end] as const);
}

/**
 * 按码点偏移替换。区间越界抛错，由调用方决定“整行删除 + loss_flag”
 * （本函数绝不静默吞掉越界区间）。
 */
export function redactText(text: string, ranges: readonly CharRange[], marker: string): string {
    const codePoints = Array.from(text);
    const merged = unionRanges(ranges);
    if (merged.length === 0) return text;
    for (const range of merged) assertRange(range, codePoints.length);

    let result = codePoints;
    // 倒序替换：后一次替换不会让前一次的高位偏移失效。
    for (const [start, end] of [...merged].sort((left, right) => right[0] - left[0])) {
        result = [...result.slice(0, start), ...Array.from(marker), ...result.slice(end)];
    }
    return result.join('');
}

/**
 * JSONL 行内改写：只动 text 字段，其余字段与行结构保持不变。
 * text 缺失/非字符串 → 抛错（不产出无法审计的半行）。
 */
export function redactJsonlLine(
    line: string,
    ranges: readonly CharRange[],
    marker: string,
): string {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (typeof parsed.text !== 'string') {
        throw new Error('archive line text field must be a string');
    }
    parsed.text = redactText(parsed.text, ranges, marker);
    return JSON.stringify(parsed);
}

/**
 * refs 与墓碑源集是否相交：
 * - {"all":true} 命中一切（空 refs 仍为 false，避免无源记忆被误封锁）；
 * - quote_hash 命中即交集（同源不同命题保守封锁）；
 * - (archive_path, line_no) 命中即交集。
 */
export function sourcesIntersect(
    refs: readonly SourceRef[],
    sources: readonly TombstoneSource[],
): boolean {
    if (refs.length === 0) return false;
    for (const source of sources) {
        if (source.all === true) return true;
        if (
            source.quote_hash !== undefined &&
            refs.some((ref) => ref.quoteHash === source.quote_hash)
        ) {
            return true;
        }
        if (
            source.archive_path !== undefined &&
            source.line_no !== undefined &&
            refs.some(
                (ref) => ref.archivePath === source.archive_path && ref.lineNo === source.line_no,
            )
        ) {
            return true;
        }
    }
    return false;
}
