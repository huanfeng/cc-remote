# Antigravity（agy）指南

CC Remote 可以托管 Google 的 Antigravity 命令行（`agy`）。它通过 `agy acp`（Agent Client Protocol）与 agy 对话，网页上的消息、工具调用、审批和停止都由宿主转发。

## 前提

在运行宿主的同一个系统账户下安装并登录 `agy`。宿主默认从 `PATH` 查找 `agy`，也可以用启动参数 `--agy <路径>` 或环境变量 `CC_REMOTE_AGY` 指定。新建会话对话框会在找不到 agy 时标注“不可用”。

## 能做什么

- 新建托管会话，选择模型、思考强度和模式；会话中可用 `/model`、`/effort`、`/permission-mode` 调整，下一轮生效。
- 流式回复、工具调用与结果、停止、停止后继续、宿主重启后用 `session/load` 恢复同一会话。
- 命令执行前在网页审批。
- 在状态栏查看额度：页面轮询时，宿主最多每分钟运行一次 `agy usage --json`，按“Gemini”与“Claude/GPT”两组，分别显示 5 小时与每周额度。读取失败时保留上次数值并标注过期。
- 设置页的 Antigravity 分区保存新会话的默认模型、强度与模式（宿主声明支持 agy 时才显示）。

## 模型与强度

`agy models` 把每个模型与思考强度的组合列为单独的 ID，例如 `gemini-4-neon-high`。网页里选择基础模型（`gemini-4-neon`）和强度（low、medium、high、xhigh）两项；直接填写组合 ID 也会被拆开。清空后恢复 agy 启动时的默认值。

## 权限模式

| 模式 | 含义 |
| --- | --- |
| `default` | 执行命令前询问；文件编辑直接生效 |
| `accept-edits` | 工作区内的文件编辑无需询问 |
| `auto` | 自动批准编辑与安全命令，不可逆操作前询问（视为需要确认的危险模式） |
| `plan` | 先规划再执行 |

默认模式下，agy 写文件**不会**请求审批，包括工作区之外的路径；只有执行命令会。需要更严格时，请在宿主上自行收紧 agy 的设置。审批只有单次允许或拒绝，没有“本会话总是允许”。

## 暂不支持

终端模式、导入或读取 agy 自己的历史、分叉与回退、追加指令（steer）、供应商配置、图片附件、思考过程展示、用量历史。网页会明确拒绝这些入口，而不是静默忽略。

## 排错

- 新建会话提示不可用：确认 `agy --version` 在宿主账户下可运行，或设置 `CC_REMOTE_AGY`。
- 额度一直过期：在宿主上运行 `agy usage` 看是否需要重新登录。
- 想核对协议兼容性：设置 `CC_REMOTE_REAL_AGY=1` 后运行 `go test ./internal/agy -run TestRealAgy`，会对真实 agy 做一次端到端测试（消耗少量额度）。

设计与评估记录见 [agy 支持评估](design/agy-support.md)。
