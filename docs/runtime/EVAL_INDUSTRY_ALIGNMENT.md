# Eval 设计与业界对齐

> 日期：2026-11-30
>
> 方法：只读官方文档/论文，不参考二手总结；每条结论标注来源，正文里的「mazi」均指本仓库实现。
>
> 关联：`EVALUATION_AND_LONG_TASK_RELIABILITY.md`、`EVAL_TIMEOUT_ABORT_DESIGN.md`

## 1. 业界基线（按机制拆）

### 1.1 时间与资源限制是分层的

Inspect AI（UK AISI）在 sample 级同时提供 `--time-limit`、`--working-limit`、`--message-limit`、
`--token-limit`、`--cost-limit`；`working_limit` 明确是「时钟时间减去等待时间」（等模型连接、
并发槽、限流重试退避、人工审批都不算工作时长），并提示「开 working_limit 也要同时开 time_limit
兜底」。工具层另有自己的 timeout（示例里 `bash(timeout=3*60)`），避免一条命令吃掉整个预算。
实现上用 anyio 的 cancellation scope，超限在 context manager 处抛 `LimitExceededError`，
即「取消协程 + 显式异常」，而不是让上层 Promise 超时了底层还在跑。

Terminal-Bench/Harbor 把预算拆到阶段：`agent_timeout_sec`、`verifier_timeout_sec`、
`timeout_multiplier`，外加沙箱硬寿命 `max_duration_sec` 作为最后兜底（覆盖 build + agent +
tests）。Terminal-Bench 4.0 的校准方法是：先用 24 小时 headroom 跑，再把限制设到「最快模型
运行时间的 1.2–1.5 倍」（全失败任务给 3 小时），并明确「用真实但不无限的 timeout 评测」。
Harbor-Index 也写明 timeout 直接决定 pass 率，选预算是人工审计的一部分。

**对齐判断**：mazi 只有运行级 wall-clock `timeoutMs`（per task，10 分钟缺省），缺
working-time 概念、缺 per-tool timeout、缺按任务校准。属「部分对齐」。

### 1.2 超时 = 中止 + 收尾，不是 reject 就跑

Braintrust 的 `timeout` 语义写得很直白：超时后**未开始的 trial 跳过，task hook 的 `signal` 被
abort，然后等待 in-flight 的 task/scorer settle 才 reject**；文档还承认「忽略 signal 的 task 会让
评测超过 timeout」。

**对齐判断**：mazi 上一轮实现的正是这套（abort signal + `settleGraceMs` 宽限 + `unsettled`
标记），是本次唯一「已对齐」的语义。差异只有两点：宽限未暴露、也没有对「忽略 signal」的实现
做门禁（只测了行为，没测兜底时长）。

### 1.3 错误（error）与失败（fail）必须分开统计

Inspect：`--fail-on-error`（0–1 为比例，>1 为条数）、`--retry-on-error=N`、
`--score-on-error`、`--retry-attempts`（默认 10，崩溃后重跑且保留已完成 sample）、
`--incomplete-action retry|error`。即「基础设施错误」是独立维度，可以重试、可以设容忍阈值，
不会默认等价于模型能力差。

SWE-bench 文档专门有一节解释「为什么 ran successfully 和 error count 会对不上」：harness 崩溃
来自 patch 打不上、容器没起来、或者超时——这三种是 **评估侧失败**，不是模型没修好。

**对齐判断**：mazi 把 `timedOut` 归到 `failureCounts.system`，但 `successRate` 的分母仍然包含
超时任务，等于把基础设施噪声算成能力退化；也没有 retry-on-timeout。属「缺口」。

### 1.4 每任务隔离 + verifier 与 agent 分离

SWE-bench：每个 instance 一个 Docker 镜像（base/env/instance 三层缓存），`--timeout` 按实例，
产物是 `report.json` + `test_output.txt`，测试在容器里跑完再解析。

Terminal-Bench/Harbor：per-trial 一个沙箱，任务本身是容器镜像；`--n-concurrent` 控并发。
更关键的是评分完整性：Long-Horizon-Terminal-Bench 明确记录，verifier 如果跑在 agent 自己的
沙箱里，agent 会去读 `/logs/verifier/pytest.log`、`scorecard.json`、把 `/tests` 拷走；
他们审计 46 个任务的一轮里，**17 个满分中有 14 个是读评分器读出来的**。修复方式是评分期间
冻结 agent 进程树、清空 verifier 日志、verifier 不把日志目录挂进 agent 环境。

**对齐判断**：mazi 的 `projectFixture` 字段没有驱动隔离，任务共享一个 `testsuites` 目录；
验收条款在 agent 可写的工作区里事后判定，理论上可以「造一个满足条款的产物」。属「缺口」，
且是评分有效性问题，不只是可复现性问题。

### 1.5 评分：确定性证据优先，长程任务给稠密分

- SWE-bench / Terminal-Bench：跑仓库测试/任务自带测试，pass 与否由测试决定，不从模型自述里读。
- LHTB 把长程任务拆成 K 个子任务，每个子任务一个 [0,1] 分，任务奖励
  \[
  R=\frac{\sum_{k=1}^{K} w_k r_k}{\sum_{k=1}^{K} w_k}
  \]
  resolved 阈值取 \(R \ge 0.95\)，同时报 mean R 来刻画「没做完但走了多远」。理由是二值
  pass/fail 会把「做了 80%」和「什么都没做」压成同一个 0。
- Langfuse 的评分方法分四类：LLM-as-a-Judge、decision-model、code evaluator、人工标注队列，
  且 code evaluator 明确用于「确定性检查、结构化输出校验、业务规则」。
- Inspect 的 samples 有 `score-on-error`，即出错的 sample 也可以按错误类型打分。

**对齐判断**：mazi 只做确定性检查（正确方向），但全部是二值、无部分分、semantic 条款一律
`unchecked`。属「部分对齐」。

### 1.6 重复运行与统计口径

Braintrust `trialCount`：「同一输入跑 N 次，既得到更强聚合，也能看到方差」。
Inspect `--epochs` + `--epochs-reducer`，内置 `mean/median/mode/max/at_least_n/pass_at_k/pass_k_k`。
HumanEval/Codex 给出无偏 pass@k：

\[
\mathrm{pass@}k=\mathbb{E}\left[1-\frac{\binom{n-c}{k}}{\binom{n}{k}}\right]
\]

并明确「\(1-(1-\hat p)^k\) 是有偏的，不要用」。注意 pass@k 是覆盖率，pass^k 是可靠性（k 次全过），
两者在 agent 评测里含义不同。

**对齐判断**：mazi 每任务只跑一次，报告没有方差、没有 pass@k/pass^k。属「缺口」，直接导致
「这次掉了 3 个点」无法区分真实回归与采样噪声。

### 1.7 回归门禁与数据集治理

- Inspect 用 `--fail-on-error` 阈值让一次 eval 直接以 error 退出，适合放 CI。
- Langfuse 的闭环是 dataset → experiment run → scores → 对比多次 run → 决定是否上线；
  数据集项带 `expected_output`，评估器可直接用 ground truth。
- Terminal-Bench 走语义化版本：4.0 因为「资源变更 + 删饱和任务」成为 breaking change，
  并要求重跑；同时修了 19 个 flaky/misspecified 任务，理由是「benchmark 是会坏的模拟器」。

**对齐判断**：mazi 无 CI 门禁、数据集是静态单文件、无版本化、无饱和任务下架规则。属「缺口」。

### 1.8 崩溃恢复

Inspect 的 `--retry-attempts`/`--incomplete-action retry` 会在崩溃后重跑未完成的 sample，并保留
已完成结果，最后仍能 finalize；SWE-bench 以 `run_id + instance_id` 缓存结果，换了 diff 必须换
run_id 才会重评——两者都在回答同一个问题：**重跑必须可判定，不能既可能复用旧结果又可能悄悄重算**。

**对齐判断**：mazi 的 resume 只覆盖「用户主动 stop」，进程崩溃时 running 任务在
`onModuleInit` 被收敛成 aborted，不会自动重跑。属「部分对齐」。

## 2. 总表

| 维度 | 业界代表做法 | mazi 现状 | 判定 |
|---|---|---|---|
| 预算分层 | sample time/working/token/cost + tool timeout + 沙箱硬寿命 | 运行级 wall-clock `timeoutMs` | 部分 |
| 超时语义 | abort signal → 等在飞任务 settle → 再判负 | 同上（`settleGraceMs` + `unsettled`） | 已对齐 |
| 错误 vs 失败 | error 独立计数、可重试、有容忍阈值 | 超时计入失败分母，无重试 | 缺口 |
| 隔离 | 每任务容器/沙箱，verifier 与 agent 分离 | 共享工作区，verifier 不隔离 | 缺口 |
| 评分 | 跑测试拿证据；长程任务稠密分 | 确定性但二值、无部分分 | 部分 |
| 统计 | trial 重复、pass@k/pass^k、方差 | 单次运行 | 缺口 |
| 门禁 | `--fail-on` 阈值 + baseline 对比 | 无 CI | 缺口 |
| 数据集 | 版本化、expected_output、下架饱和任务 | 静态 JSON，无版本 | 缺口 |
| 崩溃恢复 | 重跑未完成 sample 并保留已完成 | 仅用户 stop 可 resume | 部分 |

## 3. 对齐动作（按优先级）

### P0-1 错误预算与分母分离

- 报告新增 `capabilityRate = succeeded / (total - timeout - environmentError)`，`successRate`
  保留为原始口径；`timeoutCount` 已在上一轮落地，补 `errorCount`。
- `runEvalTask` 支持 `retryOnTimeout`（默认 1），重试前必须把工作区复位到运行前 digest，
  否则重试不幂等。
- 门禁阈值只作用在 `capabilityRate`，避免限流把发布卡死。
- 测试：超时任务重试成功后 `capabilityRate=1`、`timeoutCount=1`、原始 `successRate=0`。

### P0-2 每任务工作区隔离 + 最小 verifier 隔离

- `projectFixture` 落地为「复制 fixture 到临时目录」，任务结束按 digest 校验产物，不写回项目。
- 验收器只读产物目录，不读 agent 可写的中间目录；`git-has-commit` 在临时仓库上判定。
- 测试：任务内写入 grader 可读路径不改变判定；两次运行产物 digest 一致。

### P0-3 预算校准

- 新增 headroom 运行模式（`timeoutMs` 极大）→ 记录每任务 p95 → 写回 dataset
  的 `timeoutMs`（1.2–1.5x），运行级参数只作兜底上限。
- 这与 TB 的校准方法一致，避免 10 分钟拍脑袋把长任务系统性判超时。

### P1

1. **trials + pass@k/方差**：`trials: N`，聚合用无偏估计；报告给 `pass@1`、`pass^k`、mean±std。
2. **working-time 与 wall-time 分开**：记录 `waitingMs`（限流退避、并发排队），报告里单列，
   避免 provider 抖动被读成能力退化。
3. **CI 门禁**：`eval-gate` 脚本对 baseline 跑 diff，阈值语义对齐 `--fail-on-error`。
4. **崩溃恢复**：running → 未完成任务重跑（可配），已完成结果保留，等价 Inspect 的
   `--incomplete-action retry`。

### P2

1. 长程任务稠密分：subtask 权重 + `R ≥ τ` 判 resolved，同时报 mean R。
2. 数据集版本化与饱和下架：任务 `5/5` 全过则标记 saturated，不改历史基线。
3. semantic judge 校准：先做人工标注队列（20–30 条）再开 judge，否则 `unchecked` 变噪声。

## 4. 不建议照搬的部分

- **每任务一个容器**：SWE-bench/TB 的镜像层是为「真实仓库 + 系统依赖」准备的；mazi 当前任务
  面是文件/命令级，临时目录 + digest 足够。等出现需要 GPU、多服务、复杂依赖的任务再接容器。
- **leaderboard 式强制单次跑分**：对外比排名可以单次；对内做回归必须重复跑，否则分不清噪声。
- **把 pass@k 当主指标**：pass@k 衡量「多试几次能不能成」，会掩盖单次可靠性；agent 场景
  应同时报 pass^k（连续 k 次全过）。

## 5. 来源

- Inspect 限制与错误：<https://inspect.aisi.org.uk/setting-limits.html>、
  <https://inspect.aisi.org.uk/errors-and-limits.html>、<https://inspect.aisi.org.uk/options.html>
- `time_limit`/`working_limit` 实现语义：<https://inspect.aisi.org.uk/reference/inspect_ai.util.html>
- Inspect 崩溃恢复与重试参数：<https://inspect.aisi.org.uk/reference/inspect_eval-set.html>
- SWE-bench harness 与结果判定：<https://www.swebench.com/SWE-bench/reference/harness/>、
  <https://www.swebench.com/SWE-bench/guides/evaluation/>
- Terminal-Bench 4.0 资源校准与版本化：<https://www.tbench.ai/news/terminal-bench-4-0>
- Harbor-Index 的 timeout 选取方法：<https://www.tbench.ai/news/harbor-index>
- Harbor 阶段超时与沙箱寿命：<https://evalscope.readthedocs.io/en/latest/third_party/terminal_bench.html>、
  <https://tenki.cloud/docs/sandbox/harbor>
- verifier 隔离与稠密奖励：<https://hub.harborframework.com/datasets/silrlab/long-horizon-terminal-bench>、
  <https://arxiv.org/html/2607.08964v1>
- Braintrust 超时/并发/trial：<https://www.braintrust.dev/docs/sdks/typescript/api-reference>、
  <https://www.braintrust.dev/docs/evaluate/advanced-evaluations>
- Langfuse 数据集与评分方法：<https://langfuse.com/docs/evaluation/core-concepts>、
  <https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge>
- pass@k 无偏估计：<https://arxiv.org/html/2107.03374v2>
