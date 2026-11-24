# 重复模式 → Skill 候选（MVP）

## 目标

从历史 run 轨迹里挖出**重复的“工具用法族”**，蒸馏成可评审的 Skill 候选包；
**不自动安装、不自动激活、不在聊天流里弹提示**。安装仍走设置 → Skills 的挂载流程。

非目标：语义级“任意工作流都识别成 Skill”、自动写业务脚本、自动改权限、跨用户共享候选。

## 流水线

```
GoalStore invocations + conversations.json
        │
        ▼
signature 归一（工具序列 + 参数形状 + 数据源 host）
        │
        ▼
阈值过滤（≥3 run、≥2 会话、成功率 ≥70%、≤8 次工具调用）
        │
        ▼
候选评分 + 风险标签 + 输出字段草案
        │
        ▼
$MAZI_HOME/skill-candidates/<id>.json         （候选，只读展示）
        │  用户点“生成候选包”
        ▼
$MAZI_HOME/skill-candidates/<id>/bundle/      （staging，不写入 skills 根）
```

## Signature

一条 run 的 signature：

1. 取所有 invocation 参数里的 URL host，倒序找**最后一个非通用 host**（跳过 `ipinfo.io`、`localhost` 等），
   记为 `<host>`；
2. 过滤通用本地工具（`fs.read` / `rg` / `fd` / `ls` / `cat` / `bat` / `eza` / `shell.run`），保留数据工具；
3. 有 host → `net:<host>|<数据工具名去重>`，例如 `net:wttr.in|xh`；
4. 无 host → `local:<工具名(参数键)>...` 的形状签名；
5. 全是通用本地工具、或 invocation 超过 8 次的 run 不参与挖掘。

同一 signature 下才比较复现度。`wttr.in` 这类 host 比“工具序列”更稳定：
同一类任务常夹杂 `date`、`ipinfo` 之类的前置步骤，但数据源不变。

候选 id = `sha1(signature)` 前 12 位，重复挖掘幂等。

## 候选字段

| 字段 | 说明 |
|---|---|
| `signature` / `title` | 分组键与展示名（host 或工具链） |
| `recurrence` | run 数、会话数、成功/失败数 |
| `tools` | 每个工具出现次数与参数键 |
| `evidence` | 最多 8 条 run：会话、rootGoalId、输入、工具+参数预览、输出字段 |
| `schemaDraft` | 从历史 JSON 输出推断的顶层字段与类型；required=出现率 ≥80% |
| `risk` | `network` / `shell` / `writes` |
| `score` | 复现 45 + 会话 15 + 成功率 25 + 效率 15（0–100） |
| `status` | `candidate` / `generated` / `dismissed` |

证据里的参数只留预览：URL 去 userinfo、query 里的 `key/token/signature` 等参数替换为 `***`，
字符串截断 200 字；不落完整正文。

## 生成候选包

`generate` 在 staging 目录写四个文件，**不写 skills 根**：

```
SKILL.md          frontmatter + 何时使用 / 步骤 / 输出契约 / 注意事项 + provenance
schema.json       结构化提取包草案
policy.json       权限、副作用、缓存 TTL（MVP 为 0）、风险
eval/cases.jsonl  历史输入到工具轨迹的 case 草案（无 golden 值）
```

SKILL.md 明确标注“自动蒸馏、未经影子回放，不要直接挂载”。挂载后是否生效仍由现有
`SkillRuntime` 扫描/挂载逻辑决定，候选服务不碰 `skills.json`。

## API

```
GET  /api/skill-candidates              列表 + 统计
POST /api/skill-candidates/mine         重新挖掘（保留已生成/已忽略状态）
GET  /api/skill-candidates/:id          详情（含完整 evidence）
POST /api/skill-candidates/:id/generate 生成 staging 候选包
POST /api/skill-candidates/:id/dismiss  忽略（幂等）
```

## 展示

设置 → Skills：
- 「候选」分区，卡片展示标题、signature、复现、风险、状态；
- 展开详情：证据 run、schema 草案、候选包文件树；
- 操作：生成候选包 / 忽略 / 重新挖掘。

聊天流不提示；右侧 Trace 暂不标注（后续可把 candidate signature 写进 run 的观测元数据）。

## 不变量

- 挖掘只读：不改 GoalStore、conversations.json、skills 根。
- 生成只写 `$MAZI_HOME/skill-candidates/<id>/bundle`，权限 0700/0600。
- 候选状态 `generated` / `dismissed` 在重新挖掘时保留，不被覆盖。
- 所有排序、阈值是确定性纯函数，测试用固定时钟与夹具轨迹。
