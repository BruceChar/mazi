# 权限层最简化设计（V6：单模式 · 判定器 + 配置底线 + 决策链）

**状态**：设计稿，待确认后进入实现（按 AGENTS.md：先本文档 → 再测试 → 再代码）。
**取代**：`AHF_CORE_AUTHORIZATION.md` ~ `V5_MIGRATION.md` 的全部权限模型与实现。

---

## 0. 一句话

全系统只有一个模式。每次工具调用先落一条**意图记录**，再走：

```
配置底线（硬事实） → 判定器（大模型） → 人工（拿不准才问） → 执行 → 结果记录
```

配置里只剩"底线事实"：哪些目录可读写、哪些域名可出网、哪些命令/路径绝对禁止。
判定器只负责**边界内的灰区**，只能收紧不能放宽。所有判定依据与结果进同一条哈希链，可审计、可做决策分析。

---

## 1. 现状盘点

| 层 | 位置 | 规模 | 实际在跑 |
|---|---|---|---|
| v3 TCB（derive/labels/ledger/taint/secret/gateway） | `packages/core/src/authz/*.ts` | 17 文件 约 2,700 行 | **是**，`RuntimeToolGateway` 全量走它 |
| v5 决策链（decide/hazard/memory/routine/blocked/trace） | `packages/core/src/authz/v5/*.ts` | 13 文件 约 800 行 | **否**，仅测试，未接运行时 |
| 运行时桥接 | `packages/runtime/src/tool-gateway/*.ts`、`auth/command-policy.ts` | 1,473 行 | 是 |
| 权限档位 | `PermissionLevel`：text / read-only / workspace-write / draft / approved / autonomous | API `/api/permissions`、settings.json、实验页 A/B 档位 | 是（对话输入区选择器已不可见，但状态与接口仍在） |
| 审批 | `ApprovalBroker` + `/api/approvals` | 168 行 + 控制器 | 是，once/session/workspace |
| 审计 | 网关每阶段事件 → `policy.check` / `policy.denied` → SQLite 哈希链 | — | 是 |

四套概念叠在一起：**档位**（人选的）、**能力 tier**（derive 的 auto/gated/forbidden）、**三问 hazard**（v5 的）、**命令分类**（JSON 规则）。同一笔操作要同时满足四套判断，改一处要动 5 个包；v5 已经写完但没接，等于两套并行实现。

---

## 2. 新模型：一次调用的六步

```ts
type Verdict = 'allow' | 'ask' | 'deny';

// 1) 记录意图（先写后判，崩溃也留证）
// 2) 归一化：tool → action / target / argsDigest；路径过 realpath
// 3) 配置底线：deny 命中 → deny；allow 命中 → allow；越界 → deny/ask
// 4) 判定器：仅灰区，返回 {verdict, reason, risk, confidence}
// 5) ask → 人工；超时/失败 → fail-closed
// 6) 执行 → 写结果记录 → 哈希链
```

**职责切分（这是最简的关键）**

| 谁 | 回答什么 | 不能做什么 |
|---|---|---|
| 配置 | 事实边界：目录、域名、禁用清单 | 不做语义判断 |
| 判定器 | 边界内这一步危不危险 | 不能推翻 deny，不能把越界改成允许，不能扩目录/域名 |
| 人工 | 判定器拿不准的那部分 | — |
| 记录 | 每一步的依据 | 只追加，不改不删 |

**默认路径**：白名单内 → `allow`；禁用清单 → `deny`；其余 → 判定器；判定器 `ask` / 超时 / 解析失败 / 置信度低于阈值 → 人工。

判定器只在"边界内灰区"工作，典型灰区：工作区内的删除、覆盖写、装依赖、跑构建脚本、写 `.husky`/CI 配置、读非敏感但陌生的路径、访问白名单外域名。这些正是现在靠 tier + 三问 + 命令规则三重判断的地方。

---

## 3. 配置契约（唯一可配的底线）

`<MAZI_HOME>/config/guard.json`，启动时校验，非法即 fail-closed。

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
  "network": {
    "allow": ["api.deepseek.com", "*.github.com", "registry.npmjs.org"],
    "deny": [],
    "default": "judge"
  },
  "commands": {
    "deny": ["sudo", "su", "mkfs*", "shutdown", "reboot", "rm -rf /"],
    "default": "judge"
  },
  "judge": {
    "model": "provider/model-id",
    "timeoutMs": 8000,
    "minConfidence": 0.7,
    "onError": "ask"
  }
}
```

- `roots.access`：`read` / `write`。写只能在 write 根内（realpath 后判定，防符号链接逃逸）。
- `deny` 永远优先于一切；不支持"允许覆盖禁用"。
- `default: judge` 是唯一模式；`allow` 表示不经判定直接放行，`ask` 表示直接问人。
- 配置里没有"档位"。工作区/会话的差异用**不同的 roots 列表**表达，不再有 text/draft/approved 这些语义档。

---

## 4. 判定器契约

**输入**（结构化，不含大段原文，降低注入面）：

```ts
interface JudgeInput {
  tool: string;
  action: 'read' | 'write' | 'delete' | 'exec' | 'egress';
  target: string;                 // realpath / host / 命令首行
  argsDigest: string;             // 参数整体指纹
  preview: string;                // 截断 200 字，标注 <data> 不可执行
  workspace: string;
  recentAsks: number;             // 本会话同类被问次数
  configDigest: string;
}
```

**输出**（JSON，schema 校验，失败按 `ask`）：

```json
{ "verdict": "allow|ask|deny", "risk": "low|medium|high", "confidence": 0.0-1.0,
  "reason": "一句话，引用具体事实", "evidence": ["命中的规则/路径/域名"] }
```

**硬约束**

1. 判定器结果经 `clamp`：`deny` → deny；`allow` 仅在确定性检查已通过时生效；否则降为 `ask`。
2. 超时、报错、非法 JSON、`confidence < minConfidence` → `ask`。
3. 同一 `tool + argsDigest + target` 在会话内缓存判定；人工否决进 session 级否决表，同类直接 `ask`。
4. 判定器的 `reason/evidence` 原样落记录——这是"依据"可审计的来源。

---

## 5. 决策记录（审计 + 分析同一份数据）

一条记录 = 一次工具调用，先写 `intent`，执行后补 `outcome`，两段都进链。

```ts
interface GuardRecord {
  id: string;
  at: number;
  stage: 'intent' | 'settled';
  correlation: { rootGoalId: string; goalId: string; stepId: string; sessionId?: string };
  op: { tool: string; action: string; target: string; argsDigest: string };
  config: { digest: string; matched: string[] };        // 命中的规则 id
  judge?: { model: string; verdict: string; reason: string; confidence: number;
            latencyMs: number; cached: boolean };
  human?: { actor: string; decision: 'granted'|'rejected'; scope: 'once'|'session'; at: number };
  verdict: Verdict;
  basis: Array<'config-allow'|'config-deny'|'judge'|'human'|'fail-closed'>;
  outcome?: { status: 'ok'|'failed'|'rejected'|'timeout'; durationMs: number; outputDigest?: string };
  chain: { prevHash: string; hash: string };
}
```

- 存储：复用现有事件总线（`seq/prevHash/hash`）+ SQLite，事件类型 `guard.recorded`；不新开第二套账本，避免双写不一致。
- 只追加；`verifyChain` 现有能力直接复用。
- `intent` 与 `settled` 用 `id` 关联，便于算"判定到执行的时延"和"执行中状态漂移"。

**决策分析**（在现有事件查询上做聚合，不另建表）：

- auto 放行率 / 人工介入率 / 人工推翻率（judge=ask 但人批 vs 人拒）
- judge 与人的分歧 top-N（按 tool + reason）
- p50/p95 判定时延、token 成本、缓存命中率
- 按 reason 聚类：哪些规则最常触发"拿不准"

---

## 6. 代码落位与删除清单

**新增（约 450 行实现）**

```
packages/core/src/guard/types.ts          ~70   仅类型与 clamp 契约，无策略逻辑
packages/runtime/src/guard/config.ts      ~90   加载/校验/快照
packages/runtime/src/guard/rules.ts       ~80   roots/deny/allow 判定（含 realpath）
packages/runtime/src/guard/judge.ts       ~100  模型调用、schema 校验、缓存
packages/runtime/src/guard/gateway.ts      ~120 六步流程 + 审批衔接
packages/runtime/src/guard/record.ts      ~60   记录组装与链式写入
```

**删除**

```
packages/core/src/authz/**                 30 文件 4,158 行（v3 全量 + v5 全量）
packages/core/test/authz-*.test.ts         21 文件（替换为 guard 单测）
packages/runtime/src/tool-gateway/permission.ts      306 行
packages/runtime/src/tool-gateway/v5-adapter.ts       56 行
packages/runtime/src/tool-gateway/v5-context.ts       46 行
packages/runtime/src/auth/command-policy.ts          415 行（并入 guard.json 的 commands）
```

**保留**

```
packages/runtime/src/tool-gateway/approval.ts    审批传输，作用域收成 once/session
packages/runtime/src/tool-gateway/registry.ts    工具快照
packages/core/src/authz/hash.ts → guard/hash     stableStringify / 内容哈希（memory 也在用）
apps/api/src/approvals/*                        不动
apps/api/src/permissions/*                      改为 /api/guard/decisions（查询 + 导出）
```

**UI**

- 删除残留的五档状态与接口（store 的 `sessionPermission` / `/api/permissions` / 实验页档位）。
- `PermissionAuditPanel` 改为决策记录面板：按 verdict / basis / tool / 时间过滤，展示 judge 理由与人工决定。
- 新增 `guard.json` 编辑入口（目录根、域名白名单、禁用清单），保存前做 schema 校验（取代现在的「命令审批规则」编辑器）。

**净减少**：现有实现 + 测试约 7,300 行（core/authz 4,158 + 权限测试 2,652 + runtime 桥接 823）→ 新实现 + 测试约 1,100 行。

---

## 7. 与现有红线的冲突与保留项

仓库 `wiki/INDEX.md` 红线 3、4 与本方案有交集，必须显式处理：

| 红线 | 本方案怎么落 |
|---|---|
| 归因链闭合、治理单调递减 | 删除 `permissionCeiling` 档位；delegation 继承父的 roots（只能收窄不能扩），roots 快照进 `config.digest`，记录可归因 |
| 不可裁剪安全下限 | **保留三条极小硬约束**：① 失败/超时一律 ask（不自动放行）② 审计只追加 + 哈希链 ③ secret 明文不入上下文、不出网 |
| 事件只追加 | `guard.recorded` 沿用现有链，不新增可变表 |

建议：底线**不是"可关掉的配置"**，而是"配置只能加严、不能放松"——`deny` 列表可加，secret 断流与 fail-closed 不可配。否则任何一次误配就是静默放行。若坚持全部配置化，需要接受这条风险，并在 `guard.json` 里写明。

---

## 8. 迁移与测试

**迁移**
1. 旧 `settings.json` 的 `permissionCeiling` 读一次，映射成 roots：`read-only` → 工作区只读；`workspace-write` 及以上 → 工作区可写；`text` → 空 roots（但保留读元数据）。
2. 历史事件里的 `policy.check/policy.denied` 保持可读，不迁移；新记录从切换点开始。
3. 切换按 workspace 灰度：`guard.enabled` 开关，先单工作区跑一周对比人工介入率。

**测试（先写）**
- config：非法 roots / 重叠根 / 符号链接逃逸 / 缺失文件 → fail-closed
- rules：deny 优先、写只在 write 根、读越界、域名匹配
- judge：正常三态、超时、非法 JSON、低置信、缓存、注入样本（参数里带指令）
- gateway：allow 直通、ask 审批 once/session、拒绝落否决表、执行失败仍留 outcome
- record：链校验、intent/settled 配对、篡改检测

---

## 9. 非目标

- 不做沙箱/uid 隔离的实现（沿用现有 harness 执行面）。
- 不做学习层（指纹记忆/例行）——判定器缓存 + 人工 session 授权已覆盖 90% 重复场景，先不上。
- 不做多档位、多模式、按工具细分配置。
