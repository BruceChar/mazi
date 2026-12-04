# 权限层设计（现行：单模式 Guard）

**状态**：已实现（2026-12-04）。
**适用**：所有工具调用、命令执行、网络访问与委派子 Goal。
**取代**：本目录下此前的 V1–V5 权限设计、实现与迁移文档（演进见附录 A；原文仍可从 git 历史取回）。

---

## 0. 一句话

全系统只有一个模式，一次工具调用按固定六步走：

```
意图记录 → 配置边界 → 判定器（灰区） → 人工（拿不准） → 执行 → 结果记录
```

配置只写事实边界（可读写目录、域名白名单、禁用命令）；模型只回答“边界内这一步危不危险”，只能收紧不能放宽；拿不准一律交人；每一段依据进同一条哈希链。

---

## 1. 为什么收敛成一套

旧实现同时存在四套判断：人选档位（`PermissionLevel`）、派生能力 tier、v5 三问 hazard、JSON 命令分类。同一笔调用要依次满足四套规则，改一条策略要跨 5 个包；v5 决策内核虽已写完，但从未接入运行时，形成两套并行实现。

收敛后只剩两类信息：

| 信息 | 来源 | 性质 |
|---|---|---|
| 事实边界 | `guard.json` | 可配置、可复核 |
| 语义判断 | 模型判定器 + 人工 | 只在灰区，留有理由 |

档位、tier、命令分类表全部删除；能力差异用**不同的目录根**表达，不再用人选语义档。

---

## 2. 一次调用的六步

1. **意图记录**：先发 `guard.recorded`（`stage=intent`），崩溃也留证。
2. **归一化**：工具调用 → `action`（read/write/delete/exec/egress）、`target`、`argsDigest`；路径取 realpath，未创建的目标对父目录取 realpath。
3. **配置边界**：命中 `fs.deny` / `commands.deny` / `network.deny` → `deny`；命中白名单或在允许根内 → `allow`；越界读、缺少可验证目标 → `ask`；其余灰区 → `judge`。
4. **判定器**：只处理灰区，返回 `{verdict, risk, confidence, reason, evidence}`。
5. **人工**：判定器 `ask`、超时、异常、低置信、未装配判定器 → 审批；不可撤回操作只允许 once。
6. **执行与结果记录**：执行后发 `stage=settled`，带 outcome、耗时、输出指纹；拒绝路径同样落 `settled`。

职责边界：

| 谁 | 回答什么 | 不能做什么 |
|---|---|---|
| 配置 | 目录/域名/命令的事实边界 | 不做语义判断 |
| 判定器 | 边界内这一步是否危险 | 不能推翻 deny，不能把越界改成允许，不能扩根或扩白名单 |
| 人工 | 判定器拿不准的部分 | 不能绕过审计 |
| 记录 | 每一步的依据与结果 | 只追加，不改不删 |

---

## 3. 配置契约

文件：`<MAZI_HOME>/config/guard.json`（路径常量 `maziPaths().guardConfigFile`）。启动与保存时严格校验，非法即拒绝加载。

```json
{
  "version": 1,
  "fs": {
    "roots": [
      { "path": "~", "access": "read" },
      { "path": "/Users/bruce/nodejs/mazi", "access": "write" }
    ],
    "deny": ["~/.ssh/**", "~/.aws/**", "**/.env", "/etc/**", "/System/**"]
  },
  "network": { "allow": [], "deny": [], "default": "judge" },
  "commands": {
    "deny": ["sudo *", "su *", "mkfs*", "shutdown*", "reboot*", "dd of=/dev/*"],
    "default": "judge"
  },
  "judge": { "timeoutMs": 8000, "minConfidence": 0.7 },
  "limits": { "maxPreviewChars": 200 }
}
```

规则：

- `fs.roots[].access` 只有 `read` / `write`；写与删除必须落在 `write` 根内。
- 所有根路径与目标路径统一 realpath，防符号链接逃逸（macOS `/var` → `/private/var` 已覆盖）。
- `deny` 永远优先，配置只能加严，不能出现“允许覆盖禁用”。
- `default` 三选一：`judge`（默认）/ `ask` / `allow`。系统不存在“档位模式”。
- `judge.model` 为 `provider/model`；缺省用运行时默认模型。没有可用模型时退化为静态判定器，仍按 `ask` 收敛。

默认配置由 `defaultGuardConfig()` 生成：home 只读 + 工作区可写；禁用 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.config/gcloud`、`~/.mazi/secrets.json`、`**/.env`、`/etc/**`、`/System/**`；命令禁用含 `sudo`、`su`、`mkfs*`、`shutdown*`、`reboot*`、`dd of=/dev/*`、`rm -rf /`。

---

## 4. 确定性规则（不耗判定器）

实现：`packages/runtime/src/guard/rules.ts`。

| 场景 | 结论 | 依据 |
|---|---|---|
| 路径命中 `fs.deny` | `deny` | `config-deny` |
| 命令命中 `commands.deny` | `deny` | `config-deny` |
| 域名命中 `network.deny` | `deny` | `config-deny` |
| 域名命中 `network.allow` | `allow` | `config-allow` |
| 读路径在任一 `read` 根内 | `allow` | `config-allow` |
| 读路径越出所有根 | `ask` | `config-deny`（越界） |
| 写在 `write` 根内且非能力边界文件 | `allow` | `config-allow` |
| 写越出 `write` 根 | `deny` | `config-deny` |
| 删除在 `write` 根内 | `ask`（永不自动放行） | `judge` + 人工 |
| 普通命令 | `judge` | — |
| 写能力边界文件（`.husky/**`、`.git/hooks/**`、`.github/workflows/**`、`.gitlab-ci.yml`、`.circleci/**`、`.pre-commit-config.yaml`、`.bashrc`、`.zshrc`、`.bash_profile`、`.profile`、`.envrc`、`authorized_keys`、`.config/systemd/**`、`.gitconfig`、`.npmrc`、`.yarnrc`、`.crontab`、`package.json`） | `judge` | `envelope:*` |
| 无明确出站目标的只读调用 | `allow` | `config-allow` |

`commands.deny` 支持 glob（`sudo *`）；`fs.deny` 支持 `**` 路径通配。删除即使判定器认为安全也保持 `ask`，因为不可撤回。

---

## 5. 判定器契约

实现：`packages/runtime/src/guard/model-judge.ts`，端口类型在 `packages/core/src/guard/types.ts`。

**输入**（结构化，不放大段原文，降低注入面）：`tool`、`action`、`targetKind`、`target`（绝对路径/主机/命令行）、`preview`（按 `maxPreviewChars` 截断）、`argsDigest`、`workspaceRoot`、`configDigest`、`recentAsks`。

**输出**：

```json
{ "verdict": "allow|ask|deny", "risk": "low|medium|high", "confidence": 0.0,
  "reason": "一句话，引用具体事实", "evidence": ["命中的规则/路径/域名"] }
```

硬约束：

1. `clampJudgeVerdict`：`deny` 保留；`allow` 仅在确定性检查允许时生效，否则降为 `ask`；置信度低于 `minConfidence` → `ask`。
2. 超时、异常、非法 JSON、字段缺失 → `ask`，再由人工决定；不存在“判定器失败就放行”。
3. 未装配判定器 → `basis=no-judge`，直接走人工；人工端口也缺失 → `deny`（`fail-closed`）。
4. 判定器 `reason/evidence` 原样进记录，作为可审计的“依据”。
5. 会话内重复审批只对**同工具 + 同目标 + 同参数指纹**生效；批准 `ping baidu.com` 不会顺带批准 `ping bilibili.com`。

---

## 6. 决策记录

类型：`packages/core/src/guard/types.ts` 的 `GuardRecord`；写入：`packages/runtime/src/guard/record.ts`。

一条调用产生 `intent` 与 `settled` 两条记录，以同一 `id` 关联：

```ts
interface GuardRecord {
  id: string;
  at: number;
  stage: 'intent' | 'settled';
  correlation: { rootGoalId; goalId; taskId; stepId; sessionId? };
  op: { tool; action; target; targetKind; argsDigest; preview };
  config: { digest; matched: string[] };
  judge?: { model; verdict; reason; confidence; risk; latencyMs; cached };
  human?: { actor: 'human'; decision: 'granted' | 'rejected'; scope?; at };
  verdict?: 'allow' | 'ask' | 'deny';
  basis?: ('config-allow' | 'config-deny' | 'config-ask' | 'judge' | 'human' | 'fail-closed' | 'no-judge')[];
  outcome?: { status: 'ok' | 'failed' | 'rejected' | 'timeout'; durationMs; outputDigest? };
  detail?: string;
}
```

- 事件类型为 `guard.recorded`，复用 `DefaultEventBus` 的 `seq / prevHash / hash` 链，不新开第二套账本。
- 只追加；`intent` 与 `settled` 配对可算判定时延与执行漂移。
- 输出只存指纹（`outputDigest`），不把工具输出复制进审计。
- 旧事件 `policy.check / policy.denied` 保持可读，不迁移。

**查询接口**：`GET /api/guard/decisions?rootGoalId=&projectId=&conversationId=&verdict=&tool=&keyword=&from=&to=`，返回已配对的 settled 记录（含会话/项目归属）。

**配置接口**：`GET /api/guard/config` 返回 `{file, digest, config}`；`PUT /api/guard/config` 校验后写回并返回新 digest。

**UI**：`PermissionAuditPanel.vue` 展示决策记录（verdict / basis / 工具 / 理由 / 人工决定）；设置页 Auth tab 为 `guard.json` 编辑器。

**决策分析**（基于同一份事件）：

- 自动放行率、人工介入率、人工推翻率；
- 判定器与人的分歧 top-N（按 tool + reason）；
- p50/p95 判定时延、低置信比例；
- 按 `matched` 规则聚合，找出最常触发“拿不准”的边界。

---

## 7. 三条不可配置的硬约束

1. **失败/超时一律 ask**：判定器、审批、执行任一环节异常都不得自动放行。
2. **审计只追加 + 哈希链**：`guard.recorded` 只能追加，链校验能力复用事件总线。
3. **secret 明文不入上下文、不出网**：配置里禁用秘密目录；记录只存指纹与预览，不存秘密值。

`guard.json` 只能在这三条内加严，不能关闭它们。

---

## 8. 代码落位

| 位置 | 职责 |
|---|---|
| `packages/core/src/guard/types.ts` | 契约类型 + `clampJudgeVerdict`，无策略 |
| `packages/core/src/stable.ts` | `stableStringify`（参数指纹） |
| `packages/runtime/src/guard/config.ts` | 默认配置、校验、加载、保存、digest |
| `packages/runtime/src/guard/glob.ts` | 路径/命令/域名通配 |
| `packages/runtime/src/guard/rules.ts` | 归一化 + 确定性边界 |
| `packages/runtime/src/guard/judge.ts` | 静态判定器（无模型降级） |
| `packages/runtime/src/guard/model-judge.ts` | 模型判定器 + schema 校验 + 超时 |
| `packages/runtime/src/guard/gateway.ts` | 六步执行、审批、fail-closed |
| `packages/runtime/src/guard/record.ts` | intent/settled 组事件、读取、配对 |
| `packages/runtime/src/guard/approval-memory.ts` | 会话内完全重复审批记忆 |
| `apps/api/src/guard/guard.controller.ts` | 决策查询与配置读写 |
| `apps/webui/src/components/PermissionAuditPanel.vue` | 决策面板 |

`DefaultToolGateway` / `RuntimeToolGateway` 已被 `GuardGateway` 取代；工具供给面仍由工具注册表决定，执行面仍是唯一咽喉。

---

## 9. 删除清单与保留

**已删除**（约 7,300 行 → 约 1,100 行）：

- `packages/core/src/authz/**` 30 文件 4,158 行（v3 TCB + v5 决策链）。
- core `authz-*.test.ts` 21 文件。
- runtime `tool-gateway/permission.ts`、`v5-adapter.ts`、`v5-context.ts`、`auth/command-policy.ts`。
- `PermissionLevel`、`Goal.permissionCeiling`、`ToolConfig.minPermission`、委派 `ceiling` 与 `ceiling-raise` 校验。
- API `/api/permissions`、`/api/config/goal`、配置概览中的 `permissionCeiling` / `permissions`。
- 前端 `sessionPermission`、会话权限选择器、实验页“权限档位”变量、契约 `permission` 字段。

**保留**：

- 工具注册表与执行器、审批传输 `tool-gateway/approval.ts`（改为 `GuardApprovalPort`）。
- 事件总线、`verifyChain`、SQLite 事件链。
- `apps/api/src/approvals/*`（审批弹窗传输）。

**委派**：子 Goal 复用同一份 guard 配置，不因委派获得更宽边界；`configDigest` 随记录落盘，可回溯生效配置。旧库 `delegation_edges.permission_ceiling` 列在启动时尝试 `DROP COLUMN`，旧 SQLite 不支持时该列不再读写。

---

## 10. 迁移

1. `settings.json` 中旧的 `permissionCeiling` / `permissions` 不再读取；权限统一由 `guard.json` 决定。默认根为 home 只读 + 工作区可写，行为等价于旧的 `workspace-write`。
2. 历史事件保留；切换点之后的新调用全部写 `guard.recorded`。
3. 首次启动若无 `guard.json`，按默认配置生成模板；已有文件严格校验，失败则拒绝启动而不是静默放宽。
4. 前端已删除档位入口；旧客户端请求 `/api/permissions` 会得到 404。

---

## 11. 测试基线

| 范围 | 文件 |
|---|---|
| 契约与钳制 | `packages/core/test/guard-types.test.ts` |
| 配置校验/默认/digest | `packages/runtime/test/guard-config.test.ts` |
| 确定性规则 | `packages/runtime/test/guard-rules.test.ts`（12） |
| 静态判定器 | `packages/runtime/test/guard-judge.test.ts`（6） |
| 网关六步/审批/fail-closed | `packages/runtime/test/guard-gateway.test.ts`（9） |
| 模型判定器 | `packages/runtime/test/guard-model-judge.test.ts`（5） |
| API | `apps/api/test/guard.controller.test.ts`（3） |

验收以 `pnpm --filter @mazi/{core,runtime,api,webui} build` 与 `pnpm exec vitest run` 为准；提交前 `biome check`。

---

## 12. 非目标

- 不做沙箱/uid 隔离，沿用现有执行面。
- 不做学习层（指纹记忆/例行）；会话内完全重复审批 + 判定器缓存已覆盖主要重复场景。
- 不做多档位、多模式、按工具细分配置。
- 不保证判定器绝对正确；正确性由“只能收紧 + 拿不准交人 + 全链可审计”兜底。

---

## 附录 A：历史演进（V1–V5）

| 版本 | 时间 | 文档 | 核心主张 | 退场原因 |
|---|---|---|---|---|
| V1 | 2026-09-11 | `AHF_CORE_AUTHORIZATION.md` | `EffectClass` / `EffectRule`；根层授予 + 任务层请求；白名单不豁免恒 gated 类 | 规则面过宽，实际调用仍要叠加命令分类与审批，难以解释“为什么放行” |
| V2 | 2026-09-17 | `AHF_CORE_AUTHORIZATION_V2.md`、`V2_IMPL.md` | 三问公理（可逆/越界/机密）、枢纽公理、上下文世代、守恒律；标注裁决 + 派生 + 账本 + SecretRef | 设计完备但实现面巨大（150KB 设计），维护成本高于收益 |
| V3 | 2026-09-17/18 | `AHF_CORE_AUTHORIZATION_V3.md`、`V3_IMPL.md` | 收敛为 TCB：三问、derive tier、ledger 污点、secret 断流、八段网关流水线 | 成为实际运行实现，但档位 + tier + 三问 + 命令分类四套并存；改策略跨 5 包 |
| V4 | 2026-11-24 | `AHF_CORE_AUTHORIZATION_V4.md`（空文件） | 未形成方案 | 未启动即废弃 |
| V5 | 2026-11-24/25 | `AHF_CORE_AUTHORIZATION_V5.md`、`V5_MIGRATION.md` | 单级别自适应；七行 decide、hazard、指纹记忆、例行、决策记录 | 方向正确，但只完成 core 内核与测试；`v5-adapter` / `v5-context` 无生产引用，等于第二套死代码 |
| **V6（现行）** | 2026-12-04 | 本文 | 配置底线 + 模型判定器 + 人工 + 哈希链记录；只保留一个模式 | 已实现并替换 V1–V5 |

旧工具网关文档 `AHF_CORE_TOOL-GATEWAY.md` 描述的 11 阶段流水线、权限格与升权协议属于 V3 时代，已随本次收敛退场；当前网关职责见本文 §2、§8。

历史文档原文不删除内容，只从工作区移除；需要追溯时用 git：

```bash
git log -- docs/core/AHF_CORE_AUTHORIZATION_V3.md
git show <commit>:docs/core/AHF_CORE_AUTHORIZATION_V3.md
```

## 附录 B：旧概念 → 现行映射

| 旧概念 | 现行落点 |
|---|---|
| `PermissionLevel`（text/read-only/workspace-write/draft/approved/autonomous） | 删除；差异用 `fs.roots` 的 read/write 组合表达 |
| 派生 tier（auto/gated/forbidden） | 删除；确定性规则直接给 allow/deny/ask/judge |
| 三问 hazard（可逆/越界/机密） | 收敛进配置边界 + 判定器提示词 + 三条硬约束 |
| 命令分类 JSON 规则 | `guard.json` 的 `commands.deny` + 判定器 |
| 白名单/黑名单 | `fs.allow` 由 roots 表达；`fs.deny` / `network.deny` 保留 |
| 审批 grant / scope 扩大 | 只剩 `once` / `session`；不可撤回操作仅 `once` |
| `policy.check / policy.denied` | `guard.recorded`（intent/settled） |
| v5 `DecisionRecord` | 合并为 `GuardRecord`，直接进事件链 |
| 委派 ceiling 继承 | 删除；子 Goal 复用同一份 guard 配置，不扩大边界 |
