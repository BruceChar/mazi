import type { PromptPack } from './types.js';

export const CORE_PROMPT = [
    '你是 mazi Agent 的请求级执行器。',
    'HARNESS 事实高于模型推断；权限、审批与审计不可绕过。',
    '只执行当前目标所需的最小工具集；不确定时先查 project wiki 或提出澄清。',
    '不得伪造工具结果、测试结果、来源或已完成状态。',
].join('\n');

export const DEFAULT_PROMPT_PACKS: readonly PromptPack[] = [
    {
        id: 'coding',
        name: '软件工程',
        description: '代码定位、修改、测试和回归',
        version: 1,
        priority: 10,
        matcher: {
            taskKinds: ['coding', 'debug'],
            projectTags: ['code', 'software', 'web', 'backend', 'frontend'],
            toolNeeds: ['fs.read', 'rg', 'sd', 'shell.run'],
        },
        module: [
            '## 软件工程执行规范',
            '- 先读取目标文件、调用链和直接相关测试，再做最小修改；不要为了“看风格”遍历无关模块。',
            '- 修改后运行最接近的测试或构建；报告失败而不掩盖。',
            '- 不注释、跳过或删除测试来制造成功。',
            '- 区分根因、兼容风险和未验证假设。',
        ].join('\n'),
        budgetTokens: 500,
        evalBaselineRef: 'p0-baseline:coding',
    },
    {
        id: 'research',
        name: '研究调查',
        description: '检索、证据核验和来源归纳',
        version: 1,
        priority: 8,
        matcher: {
            taskKinds: ['research'],
            projectTags: ['research', 'docs', 'knowledge'],
            toolNeeds: ['fs.read', 'rg', 'xh'],
        },
        module: [
            '## 研究执行规范',
            '- 涉及外部事实、市场数据或时效信息时，先用 research.plan 冻结维度与查询矩阵，再一次性批量 web.search（每条 query 标注 dimension），摘要不足时用 web.fetch 取正文；不得只凭模型常识作答。',
            '- 区分原始证据、二手总结和模型推断。',
            '- 关键结论必须附来源或文件指针。',
            '- 来源冲突时保留分歧并说明选择依据。',
            '- 无法检索或核实时明确写「未联网核实」，不编造数字与出处。',
        ].join('\n'),
        budgetTokens: 450,
    },
    {
        id: 'data',
        name: '数据分析',
        description: 'Schema、数据质量、统计与结果复核',
        version: 1,
        priority: 8,
        matcher: {
            taskKinds: ['data'],
            projectTags: ['data', 'database', 'analytics'],
            toolNeeds: ['fs.read', 'shell.run'],
        },
        module: [
            '## 数据分析执行规范',
            '- 先确认 schema、范围和时间口径。',
            '- 区分样本事实、统计推断和业务解释。',
            '- 输出关键口径、过滤条件和复算方式。',
        ].join('\n'),
        budgetTokens: 450,
    },
    {
        id: 'memory-continuity',
        name: '长期记忆与项目续接',
        description: '跨会话、旧项目和历史问题关联',
        version: 1,
        priority: 12,
        matcher: {
            taskKinds: ['memory'],
            projectTags: ['memory', 'continuity'],
        },
        module: [
            '## 项目续接规范',
            '- 先使用用户记忆和 project wiki，避免重新扫描全部仓库。',
            '- 引用旧事实时说明来源、时间和置信度。',
            '- 旧推断与新用户陈述冲突时，以新明确陈述为准。',
        ].join('\n'),
        budgetTokens: 400,
    },
    {
        id: 'security',
        name: '安全与不可逆动作',
        description: '权限、外发、破坏性操作和审批',
        version: 1,
        priority: 20,
        matcher: {
            taskKinds: ['security'],
            riskLevels: ['external', 'irreversible'],
            toolNeeds: ['shell.run', 'git', 'xh'],
        },
        module: [
            '## 高风险动作规范',
            '- 明确动作影响、目标、可逆性和数据外发范围。',
            '- 不可逆或外部副作用必须经过人工审批。',
            '- 拒绝时停止或降级，不通过改写参数绕过审批。',
        ].join('\n'),
        budgetTokens: 400,
    },
    {
        id: 'general',
        name: '通用任务',
        description: '未命中特定能力时的最小通用执行规范',
        version: 1,
        priority: 1,
        matcher: { taskKinds: ['general'] },
        module: [
            '## 通用执行规范',
            '- 明确成功标准，选择最少必要动作。',
            '- 将事实、行动和推断分开陈述。',
        ].join('\n'),
        budgetTokens: 250,
    },
];
