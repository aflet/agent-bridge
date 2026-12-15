---
name: opencode-execute
description: 在 Orchestrator模式下，由 OpenCode 或 DeepSeek Harness 后台执行 Antigravity 制定的方案，完成后由 Antigravity 审查。
---

# Orchestrator模式

由 Antigravity 确定目标、实施步骤和设计决策。用真实工作目录 `workspace` 和本轮唯一的 `requestId` 调用一次 `opencode-executor_runner` 的 `opencode_execute_plan`。在 `plan` 写清 `goal`、`steps`、`constraints` 和 `checks`，保留用户指定的文件名、交付路径、格式、禁止项和允许的构建测试命令。由插件按项目设置选择引擎，按方案搜索、编辑、构建和测试，无需另行调用 CLI。

保留必要的编译和功能测试。有明确命令和授权的检查填 `managedChecks`，或用 `useProjectCheck` 运行已授权的项目配置命令。已交给执行器的检查无需写入 `checks`。确认已有基线满足目标、配置、工具链和依赖要求时用项目原生增量，否则用已授权的完整检查。命令、目录、目标配置和输入版本一致时复用可靠结果；只有清楚确定性检查的完整输入与必要产物时才设置 `reuse`。交接和报告只带关键结果和必要路径，工具原始输出留在任务日志。

交接返回 `accepted` 时，原会话卡片显示所选引擎和进度。用返回的 `ticket` 调用同一服务器的 `opencode_await_result` 一次，宿主登记后台等待后即可结束本轮。收到完工通知时，由 Antigravity 对照原方案直接审查一次，说明结论、依据和未核实项。复用执行期间已有的证据，只补必要的只读核对。不要轮询、安排定时检查、自动返工或重复提交。

交接返回 `skipped` 时由当前 Antigravity 会话按自身权限实施和验证。用户指定其他执行者、仅要方案或暂缓时遵从当次要求。
