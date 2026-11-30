# Eval 超时中止底层运行（LR-10）

> 日期：2026-11-30
>
> 范围：`packages/runtime/src/eval`、`apps/api/src/eval`
>
> 关联：`docs/runtime/EVALUATION_AND_LONG_TASK_RELIABILITY.md` §3.1、§5 P0-6、§6 LR-10

## 1. 问题

现状 `runEvalTask` 的 `withTimeout()` 只在 Promise 外层挂一个 `setTimeout`：

```text
executor(...) ──┐
                ├─ 谁先到谁返回
setTimeout ─────┘
```

超时只 reject 外层 Promise，**不持有控制权**：

- 底层 `HarnessRuntime` 继续跑，继续调用模型、执行工具、写文件、发请求；
- 评测报告已经判负，副作用还在发生，报告与事实不一致；
- `eval.service` 调用 `runEvalTask` 时根本没传 `timeoutMs`（默认 0 = 永不超时），
  这条保护在生产里处于关闭状态。

后果与 LR-10「Eval timeout 后底层 Runtime 不再继续执行或产生副作用」直接冲突。

## 2. 目标与非目标

目标：

1. 超时必须**中止底层运行**，而不是让上层假装结束。
2. 中止是协作式的：先 `AbortSignal`，给执行器有限宽限自行收尾，再判超时。
3. 超时事实在三个地方可见：单任务观测、运行进度、聚合报告。
4. 服务层默认启用超时，并按运行持久化，resume 沿用同一预算。

非目标（属于独立任务，不在本次改动）：

- Goal/Task 级 deadline 与剩余时间预算传递（LR-1..LR-8）；
- `TaskStopReason` 增加 `timeout` 终态（需要契约层改动，见 §8）；
- Eval 任务级重试、方差重复运行。

## 3. 设计

### 3.1 取消链

`runEvalTask` 独占一个 `AbortController`，三个入口都收敛到它：

| 入口 | 触发时机 |
|---|---|
| deadline 定时器 | `timeoutMs > 0` 且执行未结束 |
| 外部 `options.signal` | 调用方主动取消（如宿主关闭） |
| 执行器提前返回 | 正常/异常结束，清理定时器 |

signal 通过 `EvalExecutionContext.signal` 下发给执行器，执行器负责把它接到
`stopGoalTree(rootGoalId)`——沿用已有的 `AbortController → runGoalTree(signal)` 主链路。

### 3.2 收尾协议（关键）

不是「超时就 reject 返回」，而是「先中止，再有限宽限等待」：

```text
T0  执行开始
T1  deadline 到 → controller.abort(EvalTaskTimeoutError)
T2  等 executor settle，上限 settleGraceMs（默认 2000ms）
T3a 在宽限内 settle → 采用它产出的观测（保留 steps / token / 事件证据），
    但强制 ok=false、acceptance.passed=false、timedOut=true
T3b 宽限内未 settle → 合成观测，unsettled=true，证据记 runtime-settle-timeout
```

宽限存在的理由：`stopGoalTree` 是协作式的，Step 边界才生效；立即返回会把「还在
收尾」误报成「已停」。同时宽限必须有界，否则评测自己会被一个不响应 signal 的实现
挂死。

`unsettled` 是运维信号：出现它说明底层可能仍在运行，需要按 §7 排查。

### 3.3 Runtime 执行器

`createRuntimeEvalExecutor` 的三处改动：

1. **建会话前检查**：signal 已中止 → 直接返回取消观测，不建会话（不烧 token、
   不产生 Goal）。
2. **运行中响应**：注册 signal 监听，中止时对当前 `rootGoalId` 调 `stopGoalTree`；
   建会话与执行之间的窗口也要补一次 stop，避免「停止请求早于会话创建」的漏网。
3. **收尾后取快照**：`executeGoalTree` 返回后若 `isGoalRunning` 仍为真，按
   `settleGraceMs` 轮询等待，再取 `goalSnapshot`，避免把中间态写进报告。

`aborted` 判定 = signal 已中止 **或** 结果里存在 `reason === 'aborted'` 的任务。

### 3.4 数据模型

| 类型 | 新增字段 | 语义 |
|---|---|---|
| `EvalExecutionContext` | `signal?: AbortSignal` | 执行器必须响应 |
| `EvalObservation` | `timedOut?: boolean` | 本次由评测 deadline 中止 |
| | `unsettled?: boolean` | 宽限内未收尾，底层可能仍在跑 |
| `EvalTaskResult` | `timedOut?: boolean` | 从观测提升，供聚合 |
| `EvalAggregate` | `timeoutCount: number` | 超时任务计数 |
| `EvalRunRecord` | `timeoutMs?: number` | 运行级预算，resume 沿用 |
| `EvalRunTaskProgress` | `timedOut?: boolean` | 进度里直接可见 |

全部为可选/兜底值，历史记录（无 `timeoutMs`、无 `timedOut`）照旧可读。

### 3.5 参数与默认值

`POST /api/eval/runs` 接受可选 `timeoutMs`：

| 规则 | 值 |
|---|---|
| 取值范围 | `[1000, 3600000]` |
| 缺省 | `600000`（10 分钟） |
| 非法 | `400`，不启动运行 |
| resume | 沿用运行记录的 `timeoutMs`，不重新取缺省 |

### 3.6 超时与用户停止的区分

| 场景 | 任务进度 | 可 resume | 报告 |
|---|---|---|---|
| 超时 | `failed` + `error='eval-timeout'` + `timedOut` | 否（换预算重跑属于新运行） | `failureCounts.system += 1`，`timeoutCount` 计数 |
| 用户 stop | `stopped`，保留 `rootGoalId` | 是 | 不进失败统计 |

超时不算「运行被中止」：运行仍会把剩余任务跑完并生成完整报告，`run.status` 保持
`completed`。

## 4. 不变量

- **I1** 超时任务的 `success` 必须为 `false`，`acceptance.passed` 必须为 `false`。
- **I2** 超时后底层不得再推进：收尾窗口结束后 `isGoalRunning(rootGoalId)` 为 `false`，
  事件流不再新增 `step.started`。
- **I3** 晚到结果不得覆盖超时判定：单次 settle，先判定的观测为最终观测。
- **I4** 超时事实可持久化：进程重启后从 run 记录仍能读出 `timeoutMs` / `timedOut`。

## 5. 测试矩阵

| # | 层级 | 用例 | 断言 |
|---|---|---|---|
| T1 | runner | 执行器永不 resolve | signal 被 abort；`timedOut`/`unsettled`；成功为 false |
| T2 | runner | 执行器忽略 signal，100ms 后才返回成功 | 结果仍为超时，不被晚到结果翻盘（I3） |
| T3 | runner | 外部 signal 预先中止 | 执行器不被调用；取消观测；成功 false |
| T4 | runner | 执行器配合中止并在宽限内返回 | `timedOut=true` 但保留 steps；无 `unsettled` |
| T5 | 集成（真实 Runtime） | 阻塞 provider + 150ms deadline | provider 收到 abort；`isGoalRunning=false`；`run.aborted` 事件=1；`timedOut` |
| T6 | 服务 | `timeoutMs=50` + 卡住的 harness | 任务 `failed`+`timedOut`+`eval-timeout`；`stopGoalTree` 被调用；`timeoutCount=1` |
| T7 | 服务 | `timeoutMs=10`（越界） | `400`，不创建运行 |
| T8 | 服务 | resume 时沿用预算 | 新运行记录带原 `timeoutMs` |

## 6. 验收

- LR-10 达成：T5 证明超时后运行不再推进且无新增 Step。
- T2/T3 守护「超时不得被当成成功」「取消不得驱动底层」。
- `pnpm exec vitest run packages/runtime/test/eval apps/api/test/eval.controller.test.ts` 全绿。

## 7. 可观测性与排查

- `EvalObservation.unsettled` 出现 → 底层实现没有响应 signal，或工具卡在不可中断
  调用；按 `rootGoalId` 查事件流确认最后一条 `step.started` 的时间。
- `EvalRunTaskProgress.timedOut` → 直接在 Lab 进度条上看到，无需翻报告。
- `EvalAggregate.timeoutCount > 0` → 本次模型/Prompt 改动把任务拖过了预算，属于
  能力回归信号，不是随机噪声（超时是确定性事实）。

## 8. 遗留与后续

1. `TaskStopReason` 没有 `timeout`：现在超时在 Eval 层表达，Goal/Task 层仍会把
   provider timeout 折叠成 `driver-error`。补契约枚举 + 归因映射单独提 PR。
2. `settleGraceMs` 目前只在运行器内部可调，未暴露到 API；等出现真实「收尾慢」
   的样本再决定是否运行级配置。
3. 超时任务的 `rootGoalId` 仍留在进度里，但状态为 `failed`，`resume` 不会选中它；
   若需要「超时后延长预算续跑」，应作为独立特性设计（改预算 → 新运行）。
