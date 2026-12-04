# 实时语音助手：开源方案与选型调研

> 调研日期：2026-11-29。范围：**语音对话闭环**（听见 → 理解 → 回答 → 说出来），不含纯语音输入（见 `asr.md`）与纯 TTS 配音。
> 目标读者：mazi 维护者。结论用于 [`docs/web/语音助手设计.md`](../../web/语音助手设计.md)，两文冲突时以设计文档为准。
> 方法：项目官方文档 / GitHub / 论文 / 2026 年第三方横评；星数与版本为 2026-11 抓取，会持续变化。无法核实处标「未核实」。

---

## 0. 结论先行

| 决策点 | 结论 | 一句话理由 |
| --- | --- | --- |
| 编排层 | **mazi 自建 TS 轻量编排（参考 Micdrop 协议），不把核心生命周期托管给 Python 框架** | 单用户本地应用、已有 Node/Fastify/ASR 链路；引入 Pipecat/LiveKit 会多一层 Python 服务与媒体面 |
| 备选编排 | Pipecat（BSD-2）做「专业语音管线」sidecar；LiveKit Agents（Apache-2.0）仅在需要 WebRTC 多端/SIP 时启用 | 两者是 2026 最成熟的开源方案，但都要求 Python 或媒体服务器 |
| 架构 | **级联流式（STT → LLM → TTS）为默认；端到端 S2S 只作可选低延迟模式** | 自托管 S2S 目前仍不实用；级联可做到 ~755ms 首个音频包且支持函数调用 |
| 轮次检测 | Silero VAD + **Smart Turn v3.2**（BSD-2，8M，23 语含中文，CPU <100ms） | 纯 VAD 会截断长句；语义端点显著更自然，许可干净 |
| 本地 ASR | 流式 Paraformer/Zipformer 出 partial + SenseVoice 收尾 | mazi 已有 SenseVoice；流式模型补 partial 与打断检测 |
| 本地 TTS | **Qwen3-TTS 0.6B（Apache-2.0，97ms 首包，3 秒克隆，声音设计）** | 在 0.6B 级、许可允许商用的开源模型里，它是目前最均衡的选择 |
| CPU / 无 GPU 回退 | Kokoro（Apache-2.0，82M）或 Piper（MIT） | 快、稳、可离线；但不能克隆 |
| 克隆备选 | CosyVoice 3（Apache-2.0，0.5B，跨语种/情感克隆） | 中文方言与情感克隆强，流式延迟略高于 Qwen3-TTS |
| 明确不选 | Fish Speech、IndexTTS2、F5-TTS、Higgs Audio、Voxtral TTS 作商业默认 | 许可为研究/非商用或附加限制，不能进默认分发包 |
| 端到端开源 | Moshi（7B，全双工 ~200ms）只作研究原型 | 推理能力弱、**不支持函数调用**，无法承载 mazi 的工具/审批体系 |
| 云端 S2S | 豆包 Seeduplex Realtime / Qwen-Omni Realtime 可作「低延迟可选模式」 | 豆包已规模化：全双工、~700ms 级、支持语义打断、克隆音色与工具；但与「默认不上传音频」冲突，必须显式开启 |

**一句话**：mazi 应该做的是「**本地级联流式 + 可插拔 TTS 音色**」，而不是接一个开箱即用的语音助手 App。开源框架里 Pipecat/LiveKit 值得学、Micdrop 最适合抄协议；真正决定「像真人」的不是框架，而是**端点检测、打断、首包延迟、短句口语化、音色与韵律**这五件事。

---

## 1. 评选维度

按 mazi 的约束排序（权重从高到低）：

1. **默认不出公网**：音频、转写、TTS 都在本机完成；云端只作显式可选项。
2. **首包延迟**：从用户说完到听见第一个字，目标 p50 < 1.5s，尽量 < 1s。
3. **可打断 / 轮次自然**：能判断「说完了」还是「在换气」，TTS 播放中可被语音打断。
4. **音色可定制**：预置音色、文字描述生成音色、3–10 秒参考音频克隆；可替换模型。
5. **许可可商用**：代码与权重都能进默认分发，不要求闭源或额外商业授权。
6. **与 mazi 技术栈兼容**：Node 24 / TypeScript / Fastify / Vue；不强制 Python 或媒体服务器。
7. **成熟度**：有持续发布、生产案例、测试与可观测性。
8. **运维复杂度**：单机可跑，不引入 SFU、电话网关、容器编排。

---

## 2. 开源语音助手系统横向对比

### 2.1 编排框架

| 项目 | 语言 / 传输 | 许可 | 成熟度（2026-11） | 适合 mazi 的点 | 主要代价 |
| --- | --- | --- | --- | --- | --- |
| **LiveKit Agents** | Python + Node；WebRTC（LiveKit SFU）+ SIP | Apache-2.0；**turn detector 另有 Model License**，只能配合本框架使用 | 最高：15,180★，1.6.7→1.8.2 连续发布，原生 SIP、dispatch、评测 | Node SDK 可直接进 mazi；WebRTC AEC/多端/SIP 一次到位 | 必须部署 LiveKit server；房间模型重；turn 模型许可需单独审 |
| **Pipecat** | Python；传输可插拔（Daily / SmallWebRTC / WS / LiveKit） | BSD-2；Smart Turn 同为 BSD-2 | 最高：17,201★，v1.15.0；300+ 集成 | 管线看得最清楚；Smart Turn 许可干净；研究/调参最佳 | 只有 Python；Node 侧要再加一个服务；运维面变大 |
| **TEN Framework** | C++ core + Python/Go/TS 扩展；Agora RTC / WS | Apache-2.0 **with additional restrictions** | 中高：0.11.69；图式扩展 | 多语言、图编排、嵌入式 | 学习曲线陡；默认绑 Agora；许可需逐条读 |
| **Micdrop** | **TypeScript**；WebSocket；浏览器 + Node | **MIT** | 新（2026），生态小但 API 清晰 | 与 mazi 同栈；自带 VAD/播放/打断/状态；有 Qwen3-TTS 集成 | 项目年轻；无电话/多端；打断依赖浏览器 AEC |
| **Vocode** | Python / TS；WS | MIT | **已停止维护**（第三方横评） | 历史参考 | 不再选 |
| **Dograh** | Python；WebRTC/WS；Docker | BSD-2 | 中：基于固定 Pipecat fork 的应用平台 | 想直接要「可视化 + 电话」时可参考 | 是应用不是库；二次改造成本高 |
| **Bolna** | Python；WS；印度线路 | MIT | 中 | 外呼场景 | 与 mazi 场景不符 |
| **Jambonz** | Node；SIP/WS | MIT | 高（电信级） | 纯电话机器人 | 不是 AI 管线 |
| **OpenAI Agents SDK** | Node/Python；WS/WebRTC | MIT（代码） | 高 | 接 Realtime API 最省事 | 模型闭源、按量计费、音频出公网 |

**怎么读这张表**：

- **LiveKit / Pipecat 是「语音产品级」框架**，解决的是并发会话、媒体传输、电话、监控；mazi 是单用户本地应用，直接用会为不需要的能力付复杂度。
- **Micdrop 是「Web 应用里加语音」的框架**，和 mazi 的形态最接近；它的价值主要在协议设计、浏览器采集/播放、打断状态机，可以直接借鉴甚至作为依赖。
- **TEN 的许可不是纯 Apache-2.0**，默认分发前必须逐条确认，不建议作默认。
- **Vocode 已停更**，不要因为「老牌」选它。

### 2.2 端到端语音模型（S2S）

| 模型 | 形态 | 延迟 | 函数调用 | 自托管 | 许可 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| **Moshi**（Kyutai） | 7B，全双工，边听边说 | ~200ms（L4） | ❌ | ✅ 单卡 16GB 级 | CC-BY | 全双工体验最好，但推理弱、不能调工具；只作研究原型 |
| **Mini-Omni2** | 小参数 S2S | ~300–400ms | ❌ | ✅ | MIT | 资源友好，质量与稳定性有限 |
| **Qwen3-Omni / Qwen3.5-Omni** | Thinker-Talker，语音进语音出 | 云端 Realtime ~702ms；本地 vLLM 只开 Thinker；本地 Transformers 全管线 ~146s | 云端支持 | ⚠️ 云端可，**本地实时不可用** | 开放权重但自托管实时性未解决 | 只能作云端可选模式 |
| **Step-Audio / GLM-4-Voice / Kimi-Audio** | 文本 LLM + 语音编解码 | 未核实稳定实时数字 | 有限 | 研究级 | 各自许可 | 不作生产默认 |
| **Ultravox** | 语音理解 + 文本输出（偏理解） | ~350–500ms | 弱 | ✅ | CC-BY-4.0 | 适合语音理解，不适合完整对话 |

**关键事实**：2026-03 的实测论文结论仍然是——**完全自托管的端到端 S2S 还不可用**；云端 Qwen3-Omni 可到 ~702ms，但本地全管线 146s。级联管线（Deepgram + vLLM + ElevenLabs）实测 **TTFA 755ms（最好 729ms）**，且完整支持函数调用。([arXiv 2603.05413](https://arxiv.org/html/2603.05413))

对 mazi 的含义：**默认级联**，S2S 只作为「云端低延迟模式」或「本地实验开关」，不能承担工具调用/审批/Goal 执行。

### 2.3 轮次检测与 VAD

| 组件 | 许可 | 能力 | 备注 |
| --- | --- | --- | --- |
| **Silero VAD** | MIT | 语音/非语音二分类，CPU 实时 | 只解决「有没有人说话」，不解决「说完了没有」 |
| **Smart Turn v3.2** | **BSD-2** | 8M 参数，Whisper-Tiny 编码器，输入最后 8s，输出「轮次是否结束」概率；23 语含中文；CPU <100ms | 许可干净、体积小、可 ONNX/CoreML；Pipecat 默认轮次策略 |
| LiveKit turn detector | LiveKit Model License | 语义端点，效果好 | **只能配合 LiveKit Agents 使用**，不能单独拿去用 |
| TEN Turn Detection | 随 TEN | 文本级 Qwen2.5-7B | 依赖 LLM，延迟与成本高 |
| 纯能量 VAD | 无 | 最低成本 | 嘈杂/长句容易误切，只能做兜底 |

**推荐**：Silero VAD 做门控 + Smart Turn v3.2 做端点；两者都本地 ONNX。中文准确率第三方表约 88.6%（945 条，误报 4.76%、漏报 6.67%），足够作第一版，仍要用真实中文对话调阈值。([Smart Turn 语言表](https://cloud.soniqo.audio/guides/turn)、[Pipecat 文档](https://docs.pipecat.ai/server/utilities/turn-detection/smart-turn-overview))

### 2.4 唤醒词（真正「全天候」才需要）

| 方案 | 许可 / 费用 | 特点 |
| --- | --- | --- |
| **openWakeWord** | Apache-2.0 | 1.3MB ONNX，自定义唤醒词，RK3566 单核 3–5% CPU；社区实测误接受 ~0.3/h（调阈值后） |
| Porcupine | 商业，Starter 约 $6,000/年 | 成熟、误报低；自定义词需付费档；模型不可导出 |
| microWakeWord | 开源 | 面向 MCU / TFLite Micro |
| Snowboy | 已停更 | 不选 |

浏览器内唤醒词只能在本页面前台运行，且常驻推理耗电；**真正 7×24 常驻必须落到桌面壳/原生端**。([openWakeWord](https://pypi.org/project/openwakeword/0.6.0/)、[横评](https://outspoken.cloud/blog/best-wake-word-tools))

---

## 3. 级联管线怎么做到「像真人」

### 3.1 延迟预算（目标值，需实测）

| 阶段 | 目标 p50 | 目标 p95 | 说明 |
| --- | --- | --- | --- |
| 采集帧 | 20ms | 20ms | AudioWorklet，16kHz mono |
| VAD 起始 | 150ms | 250ms | 连续语音超阈值才触发 |
| ASR 首个 partial | 320ms | 600ms | 流式 chunk 320ms 起 |
| 端点判定 | 500ms | 800ms | Smart Turn + 兜底静默阈值 |
| LLM 首 token | 300ms | 800ms | 本地/近端 provider；短系统提示 |
| 首句缓冲 | 150ms | 300ms | 标点/最小字数触发 |
| TTS 首包 | 150ms | 400ms | Qwen3-TTS MLX 0.6B；CPU 回退会翻倍 |
| 播放起播 | 50ms | 100ms | 抖动缓冲 100–200ms |
| **合计（说完→听见）** | **~1.2s** | **~2.2s** | 不含用户说话时间 |

要做到 <1s，只有三条路：① 云端 S2S（~700ms）；② 预测式回复/填充词（先播「嗯，我看一下」）；③ 极短首句 + 本地小模型。**不要承诺「电话级全双工」**，除非上 WebRTC + S2S 或专门优化。

### 3.2 句子缓冲

- 从 `llm.stream_event` 取增量文本；按中文标点（。！？；、换行）与英文句号切句。
- 首句优先短：≥6 字或遇到第一个标点就发 TTS；后续 15–40 字一段。
- 去掉 Markdown、代码块、表格、URL；代码/长数字改为「我放在屏幕上了」。
- 维护 `utteranceId` 与 `sentenceIndex`；打断时丢弃未播队列。
- 句间 20–40ms crossfade，避免爆音；TTS 采样率统一 24kHz/16kHz 再重采样到播放设备。

### 3.3 打断（barge-in）

| 级别 | 条件 | 行为 |
| --- | --- | --- |
| 全双工（目标） | 浏览器 AEC 生效；耳机或实测无自激 | TTS 播放中保持 ASR；VAD 命中 >200ms 且 partial 非空 → 立即停播、取消 TTS 队列、按需 abort 当前 LLM |
| 半双工（保守默认） | 无 AEC / 外放 / 蓝牙 | TTS 时暂停 ASR；用户按键/空格/点按钮打断 |
| 无打断（降级） | 嘈杂/ASR 不稳 | TTS 播完再听 |

**AEC 是硬前提**：`getUserMedia({audio:{echoCancellation:true, noiseSuppression:true, autoGainControl:true}})`；WebRTC 的 AEC3 通常比浏览器默认更强，电话/多端场景应上 LiveKit/Pipecat 的 WebRTC 传输。([Micdrop 文档](https://micdrop.dev/docs/getting-started))

### 3.4 语音自然度的工程点（比换模型更重要）

1. **短句口语化**：系统提示要求「一次说 1–2 句、先结论、不要念列表/代码」。
2. **填充与承接**：允许「嗯」「对」「我看一下」；但不要每句都加，按延迟动态使用。
3. **韵律与情绪**：Qwen3-TTS 支持 instruct（「语速稍快、语气轻松」）；CosyVoice 支持参考音频情感克隆。
4. **呼吸/停顿**：句间 80–150ms，段落 300ms；不要机械等长。
5. **自适应端点**：用户语速慢/思考时延长静默阈值；检测到「嗯……」继续等。
6. **不抢话**：Smart Turn 判「未说完」时保持沉默；用户停顿 <300ms 不接话。
7. **打断后不重复**：从被打断的句子继续，而不是从头念。
8. **回声/自我打断**：TTS 期间提高 VAD 阈值，AEC 参考信号对齐。
9. **多轮记忆**：复用 mazi conversation history；语音与文字共享同一会话。
10. **声音一致性**：同一 voiceProfile 跨会话固定；情绪/语速参数单独存。
11. **错误可听化**：工具失败说「这一步没成功，我在屏幕上留了原因」，不要静默。
12. **主动播报**：后台任务完成时只播一句摘要，详情留屏幕。

---

## 4. TTS / 声音定制选型

### 4.1 许可与能力矩阵

| 模型 | 参数 | 许可 | 商业默认 | 克隆 | 流式首包 | 中文 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Qwen3-TTS** | 0.6B / 1.7B | **Apache-2.0** | ✅ | 3 秒参考；另有 VoiceDesign 文字造声 | 97ms（0.6B）/ 101ms（1.7B），官方测试条件 | ✅ 10 语 + 方言 | MLX 0.6B 在 M 系约 0.7–0.8 RTF；PyTorch MPS 明显慢 |
| **CosyVoice 3** | ~0.5B | **Apache-2.0** | ✅ | 零样本、跨语种、情感克隆 | CosyVoice2 流式 150ms（论文口径） | ✅ 9 语 + 18 方言 | 情感/方言强；工程栈偏 Python |
| **Kokoro** | 82M | Apache-2.0 | ✅ | ❌ 预置音色 | <300ms（CPU） | ⚠️ 中文音色有限 | 无 GPU 的稳妥回退 |
| **Piper** | 15–20M | MIT | ✅ | ❌ 训练音色 | <100ms（CPU） | ✅ 有中文 | 最轻，音质一般 |
| **Chatterbox** | ~300M | MIT | ✅（需复核） | 10 秒参考 | <200ms | ⚠️ 英文优先 | 英文场景可试 |
| IndexTTS2 | ~560M | **Bilibili 自定义许可**，含「不得用于改进其他模型」 | ❌ | ✅ | 未核实 | ✅ | 情感/时长控制强，但许可不适合默认 |
| Fish Speech S2 Pro | ~5B | **Fish Audio Research License** | ❌ | ✅ | 未核实 | ✅ | 商用需单独授权 |
| F5-TTS | — | 代码 MIT，**权重 CC-BY-NC** | ❌ | ✅ | 未核实 | ✅ | 训练数据 Emilia 导致非商用 |
| Higgs Audio v3 | 4B | **研究/非商用** | ❌ | ✅ | 未核实 | 未核实 | 商用需单独许可 |
| Voxtral TTS | 4B | **CC-BY-NC 4.0** | ❌ | ✅ | 70ms（GPU） | 未核实 | 盲测偏好高，但不能商用 |

**结论**：默认分发只允许 **Qwen3-TTS / CosyVoice 3 / Kokoro / Piper**。其余模型可以作为「用户自行安装的第三方引擎」，但必须在下载前展示许可、默认关闭。

### 4.2 部署形态

- **Qwen3-TTS 0.6B + MLX（Apple Silicon）**：`mlx-audio` 提供本地服务，0.6B 约 0.7–0.8 RTF，内存 4–6GB；适合 mazi 的主要平台 macOS。([MLX 实测](https://pypi.org/project/qwen-tts-cli/)、[Swift 压缩方案](https://atomgradient.github.io/swift-qwen3-tts/))
- **Qwen3-TTS + vLLM / PyTorch（NVIDIA）**：多用户/更高并发；单机 4090 级即可实时。
- **CosyVoice 3**：Python 服务，适合已有 GPU 的部署；流式接口需按官方实现。
- **Kokoro / Piper**：ONNX Runtime，CPU 即可；作为无 GPU / 低配回退。
- **不建议**把 TTS 放进 API 主进程：模型加载、显存、崩溃域都应隔离到 child process / 本地 sidecar。

### 4.3 声音定制（「换声纹」）

先把两件事分开：

| 概念 | 英文 | 是什么 | 默认策略 |
| --- | --- | --- | --- |
| **音色定制** | voice / timbre profile | 助手说话的声音：预置、文字描述生成、参考音频克隆 | ✅ 做；这是用户说的「替换声纹」 |
| **声纹识别** | speaker verification / voiceprint | 判断「说话的人是谁」，生物识别 | ⚠️ 不做默认；涉及敏感个人信息，单列可选且本地 |

**VoiceProfile 设计**（详见设计文档）：

- `kind`: `preset`（内置 9 音色）/ `design`（文字描述生成）/ `clone`（3–30 秒参考音频）。
- 克隆必须记录：参考音频来源、被克隆人同意声明、用途、保留期限；默认只存本机、加密、可一键删除。
- **优先 voice design**：用文字造一个不存在的声音，避免克隆真人带来的肖像/声音权风险。
- 克隆真人必须「本人同意 + 活体检测/口令」；禁止克隆公众人物；输出可加不可感知水印（AudioSeal 类方案，许可需核对）。
- 参考音频质量：10–30 秒、安静、单人、无背景音乐；Qwen3-TTS 最低 3 秒，但 10 秒更稳。

### 4.4 声纹识别（如果确实要做）

- 模型：**cam++（7.2M）/ WeSpeaker / 3D-Speaker**，Apache-2.0 生态；本地 embedding + 余弦相似度。
- 用途：区分「我 / 家人 / 陌生人」，做个性化称呼或隐私门控；**不能当密码/审批凭证**（可录音回放）。
- 合规：PIPL 敏感个人信息，单独同意、最小必要、可删除；默认关闭；不写入日志/事件。
- 防重放：随机口令 + 声纹 + 设备绑定；高敏操作仍要屏幕点击。

---

## 5. 各方案在 mazi 的适配结论

| 方案 | 适配度 | 结论 |
| --- | --- | --- |
| **自建 TS 编排 + Micdrop 协议参考 + sherpa/SenseVoice + Qwen3-TTS** | ★★★★★ | **默认**：同栈、可离线、许可干净、单机可跑 |
| Pipecat sidecar | ★★★★ | **P1/P2 可选**：想要成熟 VAD/轮次/多传输/电话时接入；Node 只做网关与会话 |
| LiveKit Agents + LiveKit server | ★★★ | **P3**：需要 WebRTC 多端、SIP 电话、并发会话时再上 |
| Micdrop 直接作为核心依赖 | ★★★★ | 可先 PoC；但核心会话/事件/审批仍需 mazi 自己掌控，建议只借鉴协议 |
| TEN | ★★ | 许可与栈都不匹配，不选 |
| Moshi / 本地 S2S | ★★ | 研究开关，不承载工具与审批 |
| 云端 Omni Realtime / 豆包 Seeduplex | ★★★★ | 显式可选的「低延迟/高自然度」模式，默认关闭；豆包是当前最接近「真人通话」的托管方案 |

---

## 6. 对照：豆包语音聊天是怎么做的（公开资料）

> 以下全部来自官方博客、火山引擎文档与公开报道，加上合理推断；不代表内部实现细节。

### 6.1 三代产品

| 时间 | 模型 | 形态 | 关键变化 |
| --- | --- | --- | --- |
| 2025-01 | 豆包实时语音大模型 | 端到端 S2S，半双工 | 面向亿级用户规模化；官方称裸模型 ~700ms，可打断 |
| 2026-04 | **Seeduplex** | 原生全双工语音 LLM | 「边听边说」；判停延迟 -250ms、打断响应 -300ms、误回复/误打断 -50%、抢话 -40% |
| 2026-08 | **SeedRealtime** | 音视频全双工 | 声音 + 画面 + 文本统一建模；官方称对话节奏问题比级联少一半 |

关键点：豆包不是「ASR → LLM → TTS」拼接，而是**一个模型同时做语音理解与语音生成**。上一代还依赖外置 VAD 判停；Seeduplex 起把声学特征和语义上下文交给同一个 LLM 决策，**不再靠独立 VAD 机械切分**。

### 6.2 它为什么听起来像真人

| 能力 | 做法（公开描述） | 效果 |
| --- | --- | --- |
| **全双工** | 输出语音的同时继续接收麦克风输入流；模型在「继续说 / 停下听 / 不回应」之间实时决策 | 不再是一问一答的步话机 |
| **动态判停** | 联合语音与语义判断「你是说完了还是在思考」；停顿、结巴、改口都能等 | 抢话减少 40%，判停 MOS +8% |
| **抗干扰** | 持续理解整个声学环境，区分主用户、旁人闲聊、背景噪声 | 误回复/误打断减半 |
| **语义打断** | 不是「有声音就停」，而是理解「等一下」「我先记一下」的意图 | 打断响应快 ~300ms |
| **副语言** | 保留语气、情绪、停顿、笑声；支持「嗯」「好的」等承接语 | 对话流畅度 MOS +12% |
| **声音控制** | 自然语言控制情绪、语速、音量、声线、风格；支持唱歌、方言 | 表现力接近真人 |

### 6.3 对外接入方式

火山引擎把同一套能力开放为 **豆包实时语音模型 3.0（Seeduplex）**：

- WebSocket + 纯 JSON 文本帧；音频 Base64 内嵌；
- 输入 PCM/Opus，单声道 16kHz、int16，推荐 20ms 一包（640B）；
- 事件语义：`session.create`、`input_audio_buffer.append`、`conversation.item.create`、`response.cancel`；下行 `response.output_audio.delta`、`response.done`；
- `extension` 透传克隆音色、热词、工具调用、上下文初始化；
- 官方定位：低延迟、多模态、S2S 实时对话。

**这意味着**：如果接受音频出网，接火山引擎 Realtime 3.0 就能拿到接近豆包 App 的体验，不需要自己复现 Seeduplex。

### 6.4 「声纹识别」到底是哪一个？

这里最容易混淆。至少有三件不同的事：

| 名称 | 做什么 | 输入/输出侧 | 豆包 App | 火山引擎 B2B |
| --- | --- | --- | --- | --- |
| **声音复刻**（voice cloning） | 让 AI **用你的音色说话** | 输出侧：音色 | ✅ 设置 → 声音 →「克隆我的声音」；最短 5s | ✅ 5s 1:1 复刻；另有文字/图片生成音色 |
| **声纹识别**（speaker verification / identification） | 判断**现在说话的人是谁** | 输入侧：身份 | ❌ 截至 2026-12 的公开客服口径仍是「暂未支持」，用户一直在提这个诉求 | ✅ `VoicePrint.Mode=2`；注册 5–30s；1–3 个 ID；AI 认主/家庭成员 |
| **声纹降噪**（target speaker extraction） | 只保留注册用户的声音，过滤旁人 | 输入侧：降噪 | 未核实是否用于 App 通话 | ✅ `VoicePrint.Mode=1`；只保留目标说话人 |

补充事实：

- 豆包隐私政策明确：**PICO 语音唤醒只识别关键词，不收集声纹**；豆包会议的「声纹特征」只用于**匿名说话人聚类**，不关联身份。
- 豆包 App 里你能看到的「克隆我的声音」是**声音复刻**，不是声纹识别。
- 真正的「区分谁在说话」在火山引擎的**实时对话式 AI / 大模型 ASR** 里：注册声纹后，可做 AI 认主、家庭成员识别、声纹降噪，甚至按说话人召回不同长期记忆。

**所以**：你看到的「声纹识别」大概率是「声音复刻」的营销说法，或者是在火山引擎文档里看到的 B2B 能力；豆包 App 本身还没有把「声纹识别」做成面向用户的默认功能。

### 6.5 对 mazi 的启示

1. **豆包证明了端到端全双工是体验上限**，但它依赖超大模型 + GPU 集群 + 高并发工程；mazi 本地单机复现不了。
2. **本地默认仍是级联**：Smart Turn + barge-in + 流式 TTS 能做到「自然可用」，但做不到豆包的「边听边说、抗旁人干扰」。
3. **如果允许音频出网**：豆包 Realtime 3.0 是 mazi 最短的「近真人」路径，且自带克隆音色、热词、工具调用；应作为 P3 可选 provider，而不是默认。
4. **声纹识别不要混进「音色定制」**：mazi 的 `VoiceProfile` 只解决「助手用什么声音」；「谁在说话」是另一条敏感生物识别链路，默认关闭。

---

## 7. 未核实 / 需实测清单

| # | 事项 | 现状 | 验证方式 |
| --- | --- | --- | --- |
| R1 | Qwen3-TTS 0.6B 在 M1/M2/M3/M4 的首包延迟与 RTF | 官方 97ms 是服务端 GPU 条件；MLX 约 0.7–0.8 RTF | 本机跑 100 句中文，测首包 p50/p95、RTF、内存 |
| R2 | CosyVoice 3 流式首包与中文自然度 | 论文口径 150ms 是 CosyVoice2 | 同 R1 |
| R3 | Smart Turn v3.2 中文准确率 | 第三方表 88.6%，样本 945 | 100 句中文多轮对话，人工标注端点 |
| R4 | 浏览器 AEC 对外放 TTS 的抑制效果 | 依赖设备/浏览器 | Chrome/Safari/Edge + MacBook 外放/耳机，测自打断率 |
| R5 | 本地流式 ASR 中文 CER / 首 partial | 现有 14M 模型偏弱 | 换 Paraformer streaming / 更大 zipformer 对比 |
| R6 | 唤醒词中文误唤醒 | openWakeWord 中文模型需自训 | 8 小时环境音 + 电视/人声，统计 FA/h |
| R7 | 豆包 Realtime 3.0 / Seeduplex 的国内可用性、价格、并发与合规 | 火山引擎已开放 WebSocket；价格与配额见官方 | 申请试用，测首包、打断、克隆音色与工具调用 |
| R8 | 克隆水印的可听性与鲁棒性 | AudioSeal 类方案许可/效果未核实 | 离线测试 + 法务确认 |
| R9 | macOS 后台/锁屏时的麦克风与定时器行为 | 浏览器明确会挂起 | Tauri 壳实测 |
| R10 | 多会话并发时 TTS/ASR 的 CPU/GPU 争抢 | 单用户假设 | 2 路并发压测 |

---

## 8. 参考资料

**框架**
- LiveKit Agents 与 Pipecat 官方对比：https://livekit.com/blog/best-open-source-voice-and-video-ai-agent-frameworks
- 2026 横评（LiveKit 15,180★ / Pipecat 17,201★，2026-11-11）：https://agentpedia.codes/blog/livekit-agents-vs-pipecat
- Pipecat vs LiveKit 许可细节（turn detector Model License）：https://meetrix.io/blogs/livekit-agents-vs-pipecat/
- TEN / Pipecat / LiveKit 三方对比：https://builderai.tools/blog/building-voice-agents-ten-pipecat-livekit
- 2026 开源语音框架总表（含 Micdrop / Dograh / Vocode）：https://micdrop.dev/blog/open-source-voice-agent-frameworks
- Micdrop 文档（TS / WS / Nest / 打断与 AEC）：https://micdrop.dev/docs/getting-started
- Micdrop Qwen3-TTS 集成（mlx-audio server）：https://micdrop.dev/docs/ai-integration/provided-integrations/qwen-tts

**端到端 / 延迟**
- 企业级实时语音 Agent 教程（级联 755ms、Qwen3-Omni 自托管 146s）：https://arxiv.org/html/2603.05413
- Moshi 全双工与限制：https://www.sevenlabs.site/blogs/best-open-source-real-time-voice-agent-models-2026
- Qwen3-Omni / Qwen3.5-Omni Realtime（云端语义打断、声音克隆、工具调用）：https://help.aliyun.com/zh/model-studio/s2s-model/

**豆包 / 火山引擎**
- 2025 豆包实时语音大模型（端到端 S2S，裸模型 ~700ms）：https://team.doubao.com/en/special/realtime_voice
- Seeduplex 全双工语音 LLM（判停 -250ms、打断 -300ms、误回复/误打断 -50%）：https://research.doubao.com/en/blog/introducing-seed-full-duplex-speech-llm-attentive-listening-robust-interference-suppression-enabling-more-natural-interaction
- SeedRealtime 音视频全双工（2026-08 豆包 App 全量）：https://seed.bytedance.com/zh/SeedRealtime
- 豆包实时语音模型 3.0（Seeduplex）接入协议（WS/JSON/16k/20ms）：https://docs.volcengine.com/docs/doubao-voice/access-must-read?lang=en
- 豆包声音复刻（最短 5s、跨语种）与音色设计：https://www.volcengine.com/docs/6561/163032?lang=zh
- 实时对话式 AI 声纹配置（Mode 1 降噪 / Mode 2 识别）：https://www.volcengine.com/docs/6348/2122016?lang=zh
- 大模型 ASR 声纹匹配 / 说话人分离：https://docs.volcengine.com/docs/doubao-voice/speaker-separation?lang=zh
- 声纹注册/管理接口（5–30s，1–3 个 ID）：https://docs.volcengine.com/docs/doubao-voice/voice-print-registration-management-api?lang=zh
- 豆包隐私政策（会议匿名声纹聚类、PICO 唤醒不收集声纹）：https://www.doubao.com/legal/privacy?external=true

**轮次 / VAD / 唤醒**
- Smart Turn v3.2（BSD-2，23 语含中文，8M，<100ms）：https://cloud.soniqo.audio/guides/turn
- Pipecat Smart Turn 文档：https://docs.pipecat.ai/server/utilities/turn-detection/smart-turn-overview
- Silero VAD：https://github.com/snakers4/silero-vad
- openWakeWord：https://pypi.org/project/openwakeword/0.6.0/
- 唤醒词横评（Porcupine / openWakeWord / Snowboy）：https://outspoken.cloud/blog/best-wake-word-tools

**ASR**
- FunASR 流式 Paraformer（chunk [5,10,5] = 600ms 前瞻）：https://www.funasr.com/quickstart.html
- FunASR 模型表（SenseVoice 234M / Paraformer 220M / cam++ 7.2M）：https://www.funasr.com/models.html
- 端侧 ASR 性能（SenseVoice CPU ~17x 实时）：https://www.mininglamp.com/news/8444/
- sherpa-onnx：https://github.com/k2-fsa/sherpa-onnx

**TTS / 声音**
- Qwen3-TTS 开源（Apache-2.0，0.6B/1.7B，97/101ms，3 秒克隆，VoiceDesign）：https://qwen.ai/blog?id=qwen3tts-0115
- Qwen3-TTS 技术报告：https://arxiv.org/html/2601.15621v1
- Qwen3-TTS MLX 实测（0.6B ~0.7–0.8 RTF）：https://pypi.org/project/qwen-tts-cli/
- Apple Silicon 压缩/RTF：https://atomgradient.github.io/swift-qwen3-tts/
- CosyVoice 3（Apache-2.0，跨语种/情感克隆）：https://github.com/FunAudioLLM/CosyVoice
- 开源 TTS 许可矩阵（IndexTTS2 / Fish / F5 / Chatterbox）：https://instavar.com/blog/ai-production-stack/Open_Source_TTS_Architecture_Comparison_Fine_Tuning_2026
- 本地克隆许可坑（F5 CC-BY-NC、Higgs 非商用）：https://bigbangindex.com/blog/local-ai-voice-cloning-setup-2026
- Kokoro / Piper / Chatterbox 对比：https://insiderllm.com/guides/voice-chat-local-llms-whisper-tts/
- IndexTTS 论文：https://arxiv.org/pdf/2502.05512

**合规**
- 《个人信息保护法》：http://www.npc.gov.cn/npc/c2/c30834/202108/t20210820_313088.html
- GDPR Art.5（数据最小化）：https://gdpr-info.eu/art-5-gdpr/
