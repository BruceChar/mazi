import { describe, expect, it } from 'vitest';
import { goalFromRunSettings, runSettings, saveRunSettings } from '../src/scripts/run-settings.ts';

describe('run settings (global GoalContract defaults)', () => {
    it('starts from the documented defaults', () => {
        // 与执行器默认一致（50）：该值已真正写入契约，默认过小会截断复杂任务
        expect(runSettings.maxSteps).toBe(50);
        expect(runSettings.loopMode).toBe('default');
    });

    it('applies partial updates in memory', () => {
        saveRunSettings({ maxSteps: 12, loopMode: 'dynamic' });
        expect(runSettings.maxSteps).toBe(12);
        expect(runSettings.loopMode).toBe('dynamic');
    });

    it('carries run defaults onto the GoalContract payload', () => {
        saveRunSettings({ budgetUsd: 1.5, maxSteps: 20, loopMode: 'default' });
        expect(goalFromRunSettings('hello')).toMatchObject({
            statement: 'hello',
            maxCostUsd: 1.5,
            maxSteps: 20,
            loopMode: 'default',
        });
    });
});
