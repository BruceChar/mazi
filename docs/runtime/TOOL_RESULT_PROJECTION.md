# 工具结果投影（Tool Result Projection）

**目标**：工具返回几百 KB、实际有效内容只有几 KB 时，不让原始大文本原样长期占用模型上下文；
在进入 context 前做**确定性投影**，并把完整原文落盘、给出可回查引用。

**纪律**：文档先行 → 测试先行 → 代码。投影是"视图"，不是事实源。

---

## 1. 链路位置

```
tool-executor（单次输出上限 40,000 字符）
  → TaskExecution.observe()
      → projectToolOutput()        # 纯函数：JSON 投影 / 文本中段截断
      → storeToolResult()          # 超预算时原文落盘（$MAZI_HOME/tool-results/...）
      → withOffloadReference()     # 投影内容 + 落盘引用脚注
      → ContextManager.appendToolResults()
          → secret 断流（sensitivity=secret 时替换为 voucher）
          → provider
```

投影只决定**模型看到什么**；`invocation.payload.output` 始终保留工具真实输出（只追加事实），
观察 Step 的 `payload.projections` 记录本次投影元数据，供审计回放。

## 2. 策略

| projector | 适用 | 行为 |
| --- | --- | --- |
| `none` | 估算 token ≤ 预算 | 原样回注，不落盘、不记元数据 |
| `json.budget` | 可 `JSON.parse` 的返回（API/结构化工具） | 体积裁剪 + 数组采样 + 任务关键词加权 + 关键字段白名单，输出仍是合法 JSON |
| `text.middle` | 其他大文本（日志、HTML 片段） | 保头 60% / 保尾 40%，中间插入 `…（中间 N tokens 已省略）…` |

`json.budget` 的打分与剪枝（全部确定性、无模型调用）：

1. 子树体积：单子树 >25% 且无关键词命中/非关键字段 → 剪；
2. 数组采样：长度 >8 时保留首尾 + 等距抽样 + 关键词命中项，最多 8 个；
3. 关键词来源：Goal 陈述 + Task 标题 + 本轮工具参数（url/command 等）；
4. 关键字段白名单：`date/time/temp/humidity/precip/wind/uv/price/status/error/code/url/title/name/count/total/amount/currency/location/lat/lon/summary/description/...`；
5. 超预算兜底：逐轮删除最低分的顶层子树；仍放不下则降级 `text.middle`。

## 3. 落盘与引用

触发条件：投影或截断发生（`needsOffload = true`）且未关闭落盘。

- 路径：`$MAZI_HOME/tool-results/<goalId>/<callId>.txt`
- 目录 `0700`、文件 `0600`
- 事件/Step 记录：`sourcePath`、`bytes`、`sha256`
- 模型看到的脚注：

```
[tool output json.budget: 11335 → 945 tokens · 39136B · full: /abs/path · sha256 8f3c…]
```

原文路径对模型可见，可用 `fs.read` 分段回读（runtime 已把 `$MAZI_HOME/tool-results` 加入只读根）；
同 `callId` 重复执行是幂等覆盖。

### 3.1 为什么投影内部不用精确 tokenizer

BPE tokenizer 对长重复串是 O(n²)：实测 20,000 个重复字符耗时 22s、10,000 个重复中文 52s。
投影要逐节点估算体积，若每次调用精确 tokenizer，投影本身就会成为瓶颈。
因此投影内部用保守字符近似（CJK 1 字 ≈ 1 token，其余 3 字符 ≈ 1 token）；
context 的权威用量仍以 provider 上报为准。

## 4. 配置

`GoalExecutorDeps`：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `toolResultBudgetTokens` | 8000 | 进入 context 的估算 token 预算；`<=0` 关闭投影 |
| `toolResultProjectionExemptPrefixes` | `['fs.', 'edit.']` | 不参与投影的工具名前缀：文件/编辑内容属于任务关键事实，避免模型基于残缺文件改动 |
| `toolResultOffload` | true | 投影/截断后是否落盘原文并附引用 |

## 5. 不变量

1. **事实分层**：真实输出仍在 invocation Step；投影只影响 context；
2. **可回查**：任何被丢弃的原文都有 path + sha256，可重建；
3. **纯函数**：投影不调模型、不读全局状态，同输入同输出，可单测；
4. **只追加**：投影元数据写入观察 Step payload，不改历史；
5. **secret 边界**：投影在 ContextManager 断流之前执行，`sensitivity=secret` 的内容最终仍被 voucher 替换，不因投影泄漏。

## 6. 已知边界

- `tool-executor` 的单次 40,000 字符上限在投影之前生效；超过该上限的输出已被上游截断，
  落盘保存的是截断后的文本。后续可把原始全文直接交给落盘层。
- 领域投影器（`json.weather`、`html.readability`、`json.search`）尚未实现；当前只有
  `json.budget` 通用投影 + 文本兜底。

## 7. 验收

- `packages/runtime/test/tool-result-projection.test.ts`：小输出直通、JSON 投影仍合法且显著变小、
  文本保头保尾、确定性、落盘引用。
- `packages/runtime/test/goal-executor.test.ts`：模型看到的 tool 结果是投影版，
  invocation Step 保留原文，观察 Step 记录 `projections`。
- 回归样本：`xh https://wttr.in/Hangzhou?format=j1`（39,136 字符 / 11,335 token）——
  预算 8000 时通用投影为 19,921 字符 / 6,641 估算 token；预算 4000 时为 10,445 字符 / 3,482；
  领域投影（`json.weather`，待实现）目标 ~945 token。
