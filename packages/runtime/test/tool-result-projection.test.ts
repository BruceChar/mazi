import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    DEFAULT_TOOL_RESULT_BUDGET_TOKENS,
    projectToolOutput,
    withOffloadReference,
} from '../src/harness/tool-result-projection.js';
import { storeToolResult } from '../src/harness/tool-result-store.js';

function weatherLikePayload(): string {
    const hourly = (day: number, temp: number) =>
        Array.from({ length: 8 }, (_, index) => ({
            time: String(index * 300),
            tempC: String(temp + index),
            FeelsLikeC: String(temp + index - 1),
            weatherDesc: [{ value: index < 4 ? 'Smoky haze' : 'Clear' }],
            chanceofrain: String((day + index) % 90),
            precipMM: '0.0',
            windspeedKmph: String(2 + index),
            winddirDegree: String(index * 45),
            uvIndex: String(index),
            weatherIconUrl: [{ value: `https://example.test/icon-${index}.png` }],
            extraDebugPayload: 'x'.repeat(64),
        }));
    return JSON.stringify({
        current_condition: [
            {
                temp_C: '5',
                FeelsLikeC: '3',
                humidity: '66',
                weatherDesc: [{ value: 'Smoky haze' }],
                windspeedKmph: '4',
                precipMM: '0.0',
                uvIndex: '0',
                observation_time: '04:20 PM',
            },
        ],
        nearest_area: [{ areaName: [{ value: 'Hangzhou' }], latitude: '30.29' }],
        request: [{ query: 'Hangzhou,+China', type: 'City' }],
        weather: Array.from({ length: 3 }, (_, day) => ({
            date: `2026-11-${25 + day}`,
            mintempC: String(4 + day),
            maxtempC: String(13 + day),
            avgtempC: String(8 + day),
            astronomy: [
                { sunrise: '06:32 AM', sunset: '05:01 PM', moonrise: '02:00 PM' },
            ],
            hourly: hourly(day, 5 + day),
        })),
        hugeIrrelevantBlob: 'z'.repeat(20_000),
    });
}

const tempDirs: string[] = [];

afterEach(() => {
    delete process.env.MAZI_HOME;
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
});

describe('projectToolOutput', () => {
    it('passes small outputs through untouched', () => {
        const result = projectToolOutput('晴，5°C', { budgetTokens: 4000 });
        expect(result.meta.projector).toBe('none');
        expect(result.content).toBe('晴，5°C');
        expect(result.needsOffload).toBe(false);
    });

    it('projects large JSON into a smaller valid JSON document', () => {
        const raw = weatherLikePayload();
        const result = projectToolOutput(raw, {
            budgetTokens: 1200,
            taskText: '杭州 什么时候天晴 Hangzhou',
        });
        expect(result.meta.projector).toBe('json.budget');
        expect(result.needsOffload).toBe(true);
        expect(result.meta.originalTokens).toBeGreaterThan(DEFAULT_TOOL_RESULT_BUDGET_TOKENS);
        expect(result.meta.keptTokens).toBeLessThan(result.meta.originalTokens);
        expect(result.meta.keptTokens).toBeLessThanOrEqual(1200);
        expect(() => JSON.parse(result.content)).not.toThrow();

        const parsed = JSON.parse(result.content) as Record<string, unknown>;
        // 体积无关字段被剪掉，天气字段与任务相关字段保留。
        expect(parsed).not.toHaveProperty('hugeIrrelevantBlob');
        const day = (parsed.weather as Array<Record<string, unknown>>)[0];
        expect(day).toHaveProperty('date');
        expect(day).toHaveProperty('maxtempC');
        expect((day.hourly as unknown[]).length).toBeLessThan(8);
    });

    it('keeps keyword-hit fields even when they are large', () => {
        const raw = JSON.stringify({
            result: { summary: '杭州明日多云转晴', payload: 'a'.repeat(30_000) },
            noise: { blob: 'b'.repeat(30_000) },
        });
        const result = projectToolOutput(raw, { budgetTokens: 800, taskText: '杭州 天晴' });
        expect(result.content).toContain('杭州明日多云转晴');
        expect(result.meta.projector).toBe('json.budget');
    });

    it('falls back to text middle truncation for non-JSON output', () => {
        const lines = Array.from({ length: 2000 }, (_, index) => `line-${index}`);
        const raw = lines.join('\n');
        const result = projectToolOutput(raw, { budgetTokens: 800 });
        expect(result.meta.projector).toBe('text.middle');
        expect(result.content.startsWith('line-0')).toBe(true);
        expect(result.content).toContain('tokens 已省略');
        expect(result.content.trimEnd().endsWith('line-1999')).toBe(true);
        expect(result.meta.keptTokens).toBeLessThan(result.meta.originalTokens);
    });

    it('is deterministic for identical input', () => {
        const raw = weatherLikePayload();
        const a = projectToolOutput(raw, { budgetTokens: 1200, taskText: '杭州 天晴' });
        const b = projectToolOutput(raw, { budgetTokens: 1200, taskText: '杭州 天晴' });
        expect(a.content).toBe(b.content);
        expect(a.meta).toEqual(b.meta);
    });
});

describe('storeToolResult', () => {
    it('writes the original text with hash metadata under MAZI_HOME', () => {
        const home = mkdtempSync(join(tmpdir(), 'mazi-tool-result-'));
        tempDirs.push(home);
        process.env.MAZI_HOME = home;

        const raw = weatherLikePayload();
        const ref = storeToolResult({
            goalId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
            callId: 'call-1',
            content: raw,
        });

        expect(ref.path).toContain(join('tool-results', '01ARZ3NDEKTSV4RRFFQ69G5FAV'));
        expect(existsSync(ref.path)).toBe(true);
        expect(readFileSync(ref.path, 'utf8')).toBe(raw);
        expect(ref.bytes).toBe(Buffer.byteLength(raw, 'utf8'));
        expect(ref.sha256).toBe(createHash('sha256').update(raw).digest('hex'));
    });

    it('is idempotent for the same goal/call', () => {
        const home = mkdtempSync(join(tmpdir(), 'mazi-tool-result-'));
        tempDirs.push(home);
        process.env.MAZI_HOME = home;
        const first = storeToolResult({ goalId: 'g', callId: 'c', content: 'v1' });
        const second = storeToolResult({ goalId: 'g', callId: 'c', content: 'v2' });
        expect(second.path).toBe(first.path);
        expect(readFileSync(second.path, 'utf8')).toBe('v2');
    });
});

describe('withOffloadReference', () => {
    it('appends projector, token ratio, path and short hash', () => {
        const raw = weatherLikePayload();
        const result = projectToolOutput(raw, { budgetTokens: 1200, taskText: '杭州' });
        const text = withOffloadReference(result.content, result.meta, {
            path: '/tmp/tool-results/g/c.txt',
            bytes: Buffer.byteLength(raw, 'utf8'),
            sha256: createHash('sha256').update(raw).digest('hex'),
        });
        expect(text).toContain('json.budget');
        expect(text).toContain(`${result.meta.originalTokens} → ${result.meta.keptTokens}`);
        expect(text).toContain('/tmp/tool-results/g/c.txt');
        expect(text).toContain('sha256');
    });
});
