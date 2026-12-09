# agy（Antigravity CLI）支持评估

日期：2026-12-09。基线：main / dd352cc。本机 agy：1.5.22。

状态：完成协议探针（隔离目录，未改动正式代码）。本文件不授权实施全部方案；阶段 1 起需另行确认。

## 结论

可行。首选 `agy acp`（Agent Client Protocol，stdio 双向 JSON-RPC）作为托管通道，不用 `-p --output-format stream-json`。工作量的大头不在 agy 适配本身，而在项目目前没有统一的引擎抽象。已确认先做引擎抽象，再接 agy。

## 探针结果（`agy acp`，真实模型调用）

| 能力 | 结果 |
| --- | --- |
| 初始化 | `initialize` 返回 `loadSession`、图片/音频/嵌入上下文，以及 `resume/close/load/list/fork/additionalDirectories` 会话能力 |
| 流式输出 | token 级 `agent_message_chunk`、`agent_thought_chunk`；有 `usage_update`（上下文已用/总量）、`session_info_update`（自动标题） |
| 工具事件 | `tool_call` / `tool_call_update`，带 `kind`（edit/read/execute）、`status`、`args`、`locations` |
| 审批 | `session/request_permission`，选项只有 `allow_once` / `reject_once`；**只对 `run_command` 触发** |
| 取消 | `session/cancel` 通知，prompt 以 `stopReason: cancelled` 返回，约 2 秒内生效 |
| 恢复 | 新进程 `session/load` 成功；会按 `user_message_chunk` / `agent_message_chunk` 回放历史，且上下文保留（记住的口令能答对） |
| 会话列表 | `session/list` 可用，但返回的是全部工作目录的会话，需要按 cwd 过滤 |
| 模式 | `default` / `accept-edits` / `auto` / `plan`，对应现有的会话模式切换 |
| 用量 | 每轮 prompt 结果带 token 明细；`agy usage` 给 Gemini 与 Claude/GPT 两组的周/5 小时剩余额度，`agy models` 给模型列表 |
| 其他 | `fork`、`additionalDirectories`、斜杠命令（goal、compact、schedule 等）由 `available_commands_update` 下发 |

### 需要注意的行为

1. **默认策略下文件写入不询问，包括工作区之外的路径。** 本次探针在默认模式下写入了上级目录的文件，没有收到审批请求。网页端不能把 agy 的“默认”模式当成“每次编辑都审批”。要么在界面标明，要么在宿主侧用 `--settings` 收紧后再验证。
2. 审批没有“本会话总是允许”选项，只能逐次允许或拒绝。
3. `session/list` 不按工作目录隔离。

## 与现有项目的差距

- 引擎分支散落在各处：Go 约 70 处判断 `"codex"`，前端约 58 处；只有 `internal/server/runtime.go` 里一个 `claudeProcess` 接口。
- 两个引擎各自一整个包（`internal/claude`、`internal/codex`），包含 native 历史、搜索、fork、revert、steer、usage、附件、审批桥接。
- 供应商、环境变量注入、ccswitch 只对 Claude 有意义；agy 使用 Google 账号 OAuth，需要独立的账号与额度展示。

## 额度数据来源

额度不在本地文件里（已检查 agy 的缓存与设置目录），是 `agy usage --json` 实时联网获取，约 7 秒。结构为 `command.data.groups[].buckets[]`，每个桶有 `id`、`window`（`weekly` / `5h`）、`remaining_fraction`（0–1）和可选的 `reset_time`。分组为“Gemini 模型”和“Claude 与 GPT 模型”，组内共享额度。接入时由宿主后台定时拉取并缓存，不在请求路径上同步调用；5 小时桶在满额时没有 `reset_time`。

## agy 的模型与 API

agy 的模型列表和额度来自它自己的账号体系（`agy models`、`agy usage`）。是否有可直接调用的公开 API，本次未验证，也不建议绕过 agy 自行调用：那样等于自己实现一个能力缩水的代理，失去工具与沙箱。以 agy 作为引擎为准。

## 路线与估算

估算为单名熟悉项目的工程师的粗估工程日，不是交付承诺。

| 阶段 | 内容 | 估算 |
| --- | --- | --- |
| 0 | 协议探针（本文，已完成） | 已完成 |
| 1 | 引擎抽象：定义引擎接口与能力声明，收敛 Go 与前端的分支，保证 claude/codex 现有测试不回退 | 4–7 日 |
| 2 | agy 托管 MVP：`internal/agy`（ACP 客户端、事件映射、审批、停止、恢复、模型、额度）与前端入口 | 5–8 日 |
| 3 | 增强：附件（图片）、fork、steer、历史导入、终端模式，每项视需求 | 每项 2–5 日 |

MVP 累计约 9–15 日。首期不做：终端模式、搜索、revert、历史导入（`session/load` 回放已可覆盖多数恢复需求）。

## 阶段 1 进度

已完成（均不改变现有行为）：

- 新增 `internal/engine`：引擎注册表与能力声明（`Capabilities`），无外部依赖。store、server、terminal 中 8 处 `"claude"/"codex"` 字面量校验和两处显示名函数改为查注册表。
- `Event`、`Options`、`ProcessHooks` 迁入 `engine`，`claude` 包保留类型别名；`engine.Process`、`Starter`、`Steerer`、`Configurer` 取代 server 里的 `claudeProcess` 与匿名接口断言。
- `/api/info` 新增 `engines`（含 `capabilities`），保留 `providers`；前端新增 `engineSupports()`，宿主声明优先，旧宿主回退到内置表。`canSteer` 与会话模式切换已改为按能力判断。

待办：

- `NativeSession` 含未导出字段与 Codex/Claude 专属字段，需拆成通用部分加引擎扩展后再迁出。
- 前端其余约 50 处按引擎名分支（新建会话对话框、设置页、用量、供应商编辑等）逐步改为按能力或按注册表渲染；`Provider` 类型放宽后再加入 `agy`。
- server 中 fork、revert、历史、搜索、用量的 `if provider == "codex"` 分发，改为引擎适配器表。

## 阶段 1 的设计要点（待确认）

- 引擎接口覆盖：启动/恢复、发送、停止、审批回复、模型/模式切换、用量，以及“能力声明”，让前端按能力显示按钮，而不是按引擎名判断。
- 能力声明是关键：agy 无会话级授权、无 revert、无 steer，这些要能被明确表达为“不支持”，而不是隐藏的 `if engine == ...`。
- 先做不改行为的重构，每一步都跑全部 Go 与前端测试。

## 阶段 2 前仍需验证

1. 审批请求的挂起期间断线、重复回答、拒绝后的后续行为。
2. 并发 prompt、进程崩溃、`session/load` 后正在运行的子任务如何处理。
3. 图片输入的实际格式。
4. 在宿主账户下，agy 的 OAuth 凭据与多账号切换如何隔离。
5. 默认模式下文件写入不询问的策略，能否通过设置收紧。
