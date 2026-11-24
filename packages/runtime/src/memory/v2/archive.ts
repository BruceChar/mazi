/**
 * memory/v2/archive.ts —— 冷档案（JSONL，按天分文件，只追加）。
 *
 * 上游纪律：档案先于 DB 写入，永不阻塞；档案本身是最终真相源。
 * 行格式见实施设计 §4.1；char_range 是 `text` 字段内的 Unicode 码点偏移。
 */

import { createHash } from 'node:crypto';
import {
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { ArchiveTurn, TombstoneSource } from './contract.js';
import { redactText } from './deletion.js';

export interface ArchiveSegment {
    readonly archivePath: string;
    readonly lineStart: number;
    readonly lineEnd: number;
    readonly sessionId: string;
    readonly turnIds: readonly string[];
    readonly lastAt: Date;
    readonly archivedAt: Date;
}

export interface ArchiveAppendResult {
    readonly segments: readonly ArchiveSegment[];
    readonly appended: number;
    readonly skipped: number;
}

export interface ArchiveLine {
    readonly lineNo: number;
    readonly path: string;
    readonly turn: ArchiveTurn;
    readonly archivedAt: Date;
    readonly textHash: string;
}

export interface ArchiveRun {
    readonly archivePath: string;
    readonly lineStart: number;
    readonly lineEnd: number;
    readonly sessionId: string;
    readonly turnIds: readonly string[];
    readonly lastAt: Date;
    readonly archivedAt: Date;
}

interface StoredLine {
    readonly v: number;
    readonly turn_id: string;
    readonly session_id: string;
    readonly seq?: number;
    readonly role: 'user' | 'assistant' | 'system';
    readonly at: string;
    readonly archived_at: string;
    readonly text: string;
    readonly tool_calls: readonly unknown[];
    readonly meta?: Record<string, unknown>;
}

export interface ColdArchiveOptions {
    readonly dir: string;
    readonly now?: () => Date;
}

function textHash(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}

function codePointLength(text: string): number {
    return Array.from(text).length;
}

function lineKey(sessionId: string, turnId: string): string {
    return `${sessionId}\u0000${turnId}`;
}

function dayOf(at: Date): string {
    return at.toISOString().slice(0, 10);
}

function monthOf(day: string): string {
    return day.slice(0, 7);
}

function dateOf(value: string): Date {
    return new Date(value);
}

/** 单文件互斥：append 与 rewrite 不能交错（单进程内可控）。 */
class FileMutex {
    private tail: Promise<void> = Promise.resolve();

    async run<T>(fn: () => Promise<T>): Promise<T> {
        const previous = this.tail;
        let release: () => void = () => {};
        this.tail = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await fn();
        } finally {
            release();
        }
    }
}

export class ColdArchive {
    private readonly now: () => Date;
    /** turn 键 → 文本哈希：同 key 同文本跳过，同 key 异文本视为调用方 bug。 */
    private readonly seen = new Map<string, string>();
    private readonly lineCounts = new Map<string, number>();
    private readonly mutex = new FileMutex();

    constructor(private readonly options: ColdArchiveOptions) {
        this.now = options.now ?? (() => new Date());
    }

    get dir(): string {
        return this.options.dir;
    }

    async open(): Promise<void> {
        mkdirSync(this.options.dir, { recursive: true });
        for (const path of this.listFiles()) {
            const raw = readFileSync(path, 'utf8');
            const lines = raw.split('\n');
            let count = 0;
            for (const line of lines) {
                if (line.trim().length === 0) continue;
                count += 1;
                const parsed = this.parseLine(line, path, count);
                const key = lineKey(parsed.turn.sessionId, parsed.turn.turnId);
                const existing = this.seen.get(key);
                if (existing !== undefined && existing !== parsed.textHash) {
                    // 已存在的 turn 被改写为不同文本：幂等键失效，必须显式处理。
                    throw new Error(
                        `archive turn_id collision with different text: ${parsed.turn.turnId}`,
                    );
                }
                this.seen.set(key, parsed.textHash);
            }
            this.lineCounts.set(path, count);
        }
    }

    /**
     * 追加一批 turn。按 `at` 的 UTC 日期分文件；跨天会拆成多个段。
     * 重复 (session_id, turn_id) + 同文本 → 跳过，不产出段。
     */
    async append(turns: readonly ArchiveTurn[]): Promise<ArchiveAppendResult> {
        return this.mutex.run(async () => {
            const groups = new Map<string, ArchiveTurn[]>();
            for (const turn of turns) {
                if (turn.text.length === 0) {
                    throw new Error('archive turn text must not be empty');
                }
                const day = dayOf(turn.at);
                const path = this.pathForDay(day);
                const group = groups.get(path);
                if (group === undefined) groups.set(path, [turn]);
                else group.push(turn);
            }

            const segments: ArchiveSegment[] = [];
            let appended = 0;
            let skipped = 0;

            for (const [path, group] of groups) {
                mkdirSync(dirname(path), { recursive: true });
                if (!existsSync(path)) this.lineCounts.set(path, 0);
                let count = this.lineCounts.get(path) ?? 0;
                const archivedAt = this.now();
                const lines: string[] = [];
                const written: ArchiveTurn[] = [];

                for (const turn of group) {
                    const key = lineKey(turn.sessionId, turn.turnId);
                    const hash = textHash(turn.text);
                    const previous = this.seen.get(key);
                    if (previous !== undefined) {
                        if (previous !== hash) {
                            throw new Error(
                                `archive turn_id collision with different text: ${turn.turnId}`,
                            );
                        }
                        skipped += 1;
                        continue;
                    }
                    this.seen.set(key, hash);
                    const stored: StoredLine = {
                        v: 1,
                        turn_id: turn.turnId,
                        session_id: turn.sessionId,
                        ...(turn.seq !== undefined ? { seq: turn.seq } : {}),
                        role: turn.role,
                        at: turn.at.toISOString(),
                        archived_at: archivedAt.toISOString(),
                        text: turn.text,
                        tool_calls: [],
                        ...(turn.meta !== undefined ? { meta: turn.meta } : {}),
                    };
                    lines.push(JSON.stringify(stored));
                    written.push(turn);
                }

                if (written.length > 0) {
                    const fd = openSync(path, 'a');
                    try {
                        writeSync(fd, `${lines.join('\n')}\n`);
                        fsyncSync(fd);
                    } finally {
                        closeSync(fd);
                    }
                }
                count += written.length;
                this.lineCounts.set(path, count);
                appended += written.length;
                if (written.length > 0) {
                    segments.push({
                        archivePath: path,
                        lineStart: count - written.length + 1,
                        lineEnd: count,
                        sessionId: group[0]?.sessionId ?? '',
                        turnIds: written.map((turn) => turn.turnId),
                        lastAt: written[written.length - 1]?.at ?? archivedAt,
                        archivedAt,
                    });
                }
            }

            return { segments, appended, skipped };
        });
    }

    /**
     * 区间改写：只动 text，按码点倒序替换；区间越界/缺失则整行删除。
     * 写临时文件 → fsync → rename，失败不会留下半截文件。
     */
    async rewrite(
        path: string,
        targets: ReadonlyMap<number, readonly (readonly [number, number])[] | null>,
        marker: string,
    ): Promise<{ readonly linesRemoved: number; readonly lossFlag: boolean }> {
        return this.mutex.run(async () => {
            const raw = readFileSync(path, 'utf8');
            const kept: string[] = [];
            let linesRemoved = 0;
            let lossFlag = false;

            for (const [index, line] of raw.split('\n').entries()) {
                if (line.trim().length === 0) continue;
                const lineNo = index + 1;
                const ranges = targets.get(lineNo);
                if (ranges === undefined) {
                    kept.push(line);
                    continue;
                }
                const parsed = JSON.parse(line) as Record<string, unknown>;
                const text = typeof parsed.text === 'string' ? parsed.text : null;
                if (ranges === null || text === null || !rangesValid(text, ranges)) {
                    linesRemoved += 1;
                    lossFlag = true;
                    continue;
                }
                parsed.text = redactText(text, ranges, marker);
                kept.push(JSON.stringify(parsed));
            }

            const tmp = `${path}.rewrite-${process.pid}-${Date.now()}.tmp`;
            const fd = openSync(tmp, 'w');
            try {
                writeSync(fd, kept.length > 0 ? `${kept.join('\n')}\n` : '');
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            renameSync(tmp, path);
            this.seen.clear();
            this.lineCounts.clear();
            await this.open();
            return { linesRemoved, lossFlag };
        });
    }

    /** scope=all：清空档案文件（deletion_log 保留）。 */
    async clear(): Promise<void> {
        return this.mutex.run(async () => {
            for (const path of this.listFiles()) rmSync(path, { force: true });
            this.seen.clear();
            this.lineCounts.clear();
        });
    }

    /** 1-based 闭区间读取。 */
    async readRange(path: string, lineStart: number, lineEnd: number): Promise<ArchiveLine[]> {
        const all = await this.readFile(path);
        return all.filter((line) => line.lineNo >= lineStart && line.lineNo <= lineEnd);
    }

    /** 会话全部 turn，跨文件按 turn 时间与 seq 排序。 */
    async sessionTurns(sessionId: string): Promise<ArchiveLine[]> {
        const result: ArchiveLine[] = [];
        for (const path of this.listFiles()) {
            for (const line of await this.readFile(path)) {
                if (line.turn.sessionId === sessionId) result.push(line);
            }
        }
        return result.sort(compareLines);
    }

    async sessionBounds(
        sessionId: string,
    ): Promise<{ firstAt: Date; lastArchivedAt: Date } | undefined> {
        const lines = await this.sessionTurns(sessionId);
        const first = lines[0];
        const last = lines[lines.length - 1];
        if (first === undefined || last === undefined) return undefined;
        let lastArchivedAt = last.archivedAt;
        for (const line of lines) {
            if (line.archivedAt.getTime() > lastArchivedAt.getTime())
                lastArchivedAt = line.archivedAt;
        }
        return { firstAt: first.turn.at, lastArchivedAt };
    }

    async lastArchivedAt(sessionId: string): Promise<Date | undefined> {
        const lines = await this.sessionTurns(sessionId);
        let latest: Date | undefined;
        for (const line of lines) {
            if (latest === undefined || line.archivedAt.getTime() > latest.getTime()) {
                latest = line.archivedAt;
            }
        }
        return latest;
    }

    async sessions(): Promise<string[]> {
        const sessions = new Set<string>();
        for (const path of this.listFiles()) {
            for (const line of await this.readFile(path)) sessions.add(line.turn.sessionId);
        }
        return [...sessions].sort();
    }

    /** 逐文件把同会话连续行聚合为 run（补登记/调度用）。 */
    async listRuns(): Promise<ArchiveRun[]> {
        const runs: ArchiveRun[] = [];
        for (const path of this.listFiles()) {
            const lines = await this.readFile(path);
            let current: typeof lines = [];
            const flush = (): void => {
                const first = current[0];
                const last = current[current.length - 1];
                if (first === undefined || last === undefined) return;
                let archivedAt = last.archivedAt;
                for (const line of current) {
                    if (line.archivedAt.getTime() > archivedAt.getTime())
                        archivedAt = line.archivedAt;
                }
                runs.push({
                    archivePath: path,
                    lineStart: first.lineNo,
                    lineEnd: last.lineNo,
                    sessionId: first.turn.sessionId,
                    turnIds: current.map((line) => line.turn.turnId),
                    lastAt: last.turn.at,
                    archivedAt,
                });
            };
            for (const line of lines) {
                const previous = current[0];
                if (previous !== undefined && previous.turn.sessionId !== line.turn.sessionId) {
                    flush();
                    current = [];
                }
                current.push(line);
            }
            flush();
        }
        return runs;
    }

    /** 会话在冷档案中的全部源（行级），供删除级联与墓碑预计算。 */
    async sessionLineSources(sessionId: string): Promise<TombstoneSource[]> {
        const sources: TombstoneSource[] = [];
        for (const path of this.listFiles()) {
            for (const line of await this.readFile(path)) {
                if (line.turn.sessionId === sessionId) {
                    sources.push({ archive_path: path, line_no: line.lineNo });
                }
            }
        }
        return sources;
    }

    listFiles(): string[] {
        if (!existsSync(this.options.dir)) return [];
        const files: string[] = [];
        for (const month of readdirSync(this.options.dir).sort()) {
            const monthDir = join(this.options.dir, month);
            if (!statSync(monthDir).isDirectory()) continue;
            for (const file of readdirSync(monthDir).sort()) {
                if (file.endsWith('.jsonl')) files.push(join(monthDir, file));
            }
        }
        return files;
    }

    async readFile(path: string): Promise<ArchiveLine[]> {
        if (!existsSync(path)) return [];
        const raw = readFileSync(path, 'utf8');
        const result: ArchiveLine[] = [];
        const lines = raw.split('\n');
        for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index] ?? '';
            if (line.trim().length === 0) continue;
            result.push(this.parseLine(line, path, index + 1));
        }
        return result;
    }

    private parseLine(raw: string, path: string, lineNo: number): ArchiveLine {
        const stored = JSON.parse(raw) as StoredLine;
        if (stored.v !== 1 || typeof stored.text !== 'string') {
            throw new Error(`invalid archive line ${path}:${lineNo}`);
        }
        return {
            lineNo,
            path,
            turn: {
                turnId: stored.turn_id,
                sessionId: stored.session_id,
                role: stored.role,
                at: dateOf(stored.at),
                text: stored.text,
                ...(stored.seq !== undefined ? { seq: stored.seq } : {}),
                ...(stored.meta !== undefined ? { meta: stored.meta } : {}),
            },
            archivedAt: dateOf(stored.archived_at),
            textHash: textHash(stored.text),
        };
    }

    private pathForDay(day: string): string {
        return join(this.options.dir, monthOf(day), `${day}.jsonl`);
    }
}

function compareLines(left: ArchiveLine, right: ArchiveLine): number {
    const byTime = left.turn.at.getTime() - right.turn.at.getTime();
    if (byTime !== 0) return byTime;
    const bySeq = (left.turn.seq ?? 0) - (right.turn.seq ?? 0);
    if (bySeq !== 0) return bySeq;
    return left.lineNo - right.lineNo;
}

/** text 的码点长度；证据定位与区间改写共用。 */
function rangesValid(text: string, ranges: readonly (readonly [number, number])[]): boolean {
    const length = codePointLength(text);
    return ranges.every(
        ([start, end]) =>
            Number.isInteger(start) &&
            Number.isInteger(end) &&
            start >= 0 &&
            start <= end &&
            end <= length,
    );
}

export function archiveTextLength(text: string): number {
    return codePointLength(text);
}
