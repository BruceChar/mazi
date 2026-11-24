/**
 * Skill 候选接口（docs/runtime/SKILL_CANDIDATES.md）：
 * 只读候选列表 / 触发挖掘 / 生成 staging 能力包 / 忽略；安装仍走 /api/capabilities。
 */
import 'reflect-metadata';
import type { SkillCandidate } from '@mazi/runtime';
import { Controller, Get, Param, Post } from '@nestjs/common';
import { SkillCandidatesService } from './skill-candidates.service.js';

@Controller('skill-candidates')
export class SkillCandidatesController {
    constructor(private readonly candidates: SkillCandidatesService) {}

    /** GET /api/skill-candidates：候选列表与状态汇总（按评分降序）。 */
    @Get()
    list(): {
        candidates: SkillCandidate[];
        summary: { total: number; candidate: number; generated: number; dismissed: number };
    } {
        return this.candidates.snapshot();
    }

    /** POST /api/skill-candidates/mine：重新挖掘；保留已生成/已忽略状态。 */
    @Post('mine')
    async mine(): Promise<{
        candidates: SkillCandidate[];
        summary: { total: number; candidate: number; generated: number; dismissed: number };
    }> {
        return this.candidates.mine();
    }

    /** GET /api/skill-candidates/:id：候选详情（含证据与 schema 草案）。 */
    @Get(':id')
    detail(@Param('id') id: string): SkillCandidate {
        return this.candidates.detail(id);
    }

    /** POST /api/skill-candidates/:id/generate：生成 staging 候选包，不写入 skills 根。 */
    @Post(':id/generate')
    generate(@Param('id') id: string): SkillCandidate {
        return this.candidates.generate(id);
    }

    /** POST /api/skill-candidates/:id/dismiss：忽略候选（幂等）。 */
    @Post(':id/dismiss')
    dismiss(@Param('id') id: string): SkillCandidate {
        return this.candidates.dismiss(id);
    }
}
