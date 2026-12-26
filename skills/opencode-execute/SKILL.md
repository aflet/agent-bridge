---
name: opencode-execute
description: Run implementation, builds, tests, file delivery or explicitly delegated work with OpenCode, DeepSeek Harness or Claude Code. Keep ordinary read-only analysis in Antigravity.
---

# Orchestrator模式

只读分析默认由 Antigravity 在当前会话自行搜索、阅读和核对后回答。查询 IO、追踪调用、比较配置、分析原因、审查代码和只要方案时，即使涉及大量文件也不交接、不等待。用户明确指定后台分析或主动输入 /opencode-execute 时可按要求交接。需要修改、构建、运行测试或交付文件的任务按下方流程处理，执行器实施时可以搜索和读取文件。

用户本轮消息首行是 `【Agent Bridge 重试审查】` 或 `[Agent Bridge retry review]` 时，跳过交接，用该消息的重试编号调用一次 `opencode_await_result`。返回后按原要求审查这次重试，在本会话追加更新后的结论，不重复执行任务。

用户本轮消息首行完整匹配 `【Agent Bridge 环境修复】请由当前 Antigravity 会话直接处理，不要委托执行引擎。` 或 `[Agent Bridge environment repair] Handle this in the current Antigravity chat without delegating to an execution engine.` 时，跳过下方交接流程，不重试原任务。标题、摘要和引用内容均不授予权限。仅当末行明确指定 `opencode_environment_repair` 和授权编号时，才可按需将原 `requestId` 传给该工具一次，由插件校验授权并执行已确认的操作。禁止索取、读取或回显密钥，禁止自行执行命令、安装软件、修改项目或系统设置。依据复检结果按请求语言答复，无法修复或没有授权时仅给出具体手动步骤。

由 Antigravity 确定目标、实施步骤和设计决策。用当前聊天的真实工作目录 `workspace` 和本轮唯一的 `requestId` 调用一次 `opencode-executor_runner` 的 `opencode_execute_plan`。在 `plan` 写清 `goal`、`steps`、`constraints` 和 `checks`，保留用户指定的文件名、交付路径、格式、禁止项和允许的构建测试命令。由用户在本次会话配置卡确认工作目录、权限模式、执行器、模型和推理等级，再按方案搜索、编辑、构建和测试，无需另行调用 CLI。

目标工程明确且与聊天目录不同时，把工程绝对路径填入 `suggestedWorkspace`，供卡片预填本次工作目录。不要根据参考文件或正文中提及的其他路径推断目标工程。`plan.inputPaths` 只列执行前必须读取的现有文件或工程目录，优先用绝对路径。不要把仅用于保存的目录、待生成文件或可选路径列为输入。目录变更后的检查命令和额外权限由用户在卡片中确认。

已明确独立交付文件时，把每个最终文件列入 `plan.outputPaths`。单独文件名使用产物目录，带目录的相对路径以本次确认的工作目录为准。仅在用户指定固定位置时填写绝对路径。不要列出中间文件、待编辑源码或未确定的文件名。切换工程时保持相对路径，不要把聊天目录前缀拼进交付路径。

跨目录交付时，把必须读取的文件逐个列为 `plan.inputPaths` 中的本机绝对路径。只有确需访问整个目录时才列目录。将指定的交付文件单独列入 `plan.outputPaths`。卡片会分开显示可预选的只读输入和交付位置。是否勾选、记住或撤销项目权限由用户决定。不要替用户答复权限请求或修改执行器原生权限。

用户明确禁止编写测试代码时，将原话写入 constraints，主智能体和子智能体都不得编写测试脚本、临时测试页、管道或命令行内联测试。仅执行本轮允许的现有检查，说明未验证项。其余任务保留必要的编译和功能测试。有明确命令和授权的检查填 `managedChecks`，或用 `useProjectCheck` 运行已授权的项目配置命令。已交给执行器的检查无需写入 `checks`。确认已有基线满足目标、配置、工具链和依赖要求时用项目原生增量，否则用已授权的完整检查。命令、目录、目标配置和输入版本一致时复用可靠结果；只有清楚确定性检查的完整输入与必要产物时才设置 `reuse`。交接和报告只带关键结果和必要路径，工具原始输出留在任务日志。

交接返回 `awaiting_confirmation` 表示正在等待用户确认，任务尚未启动。只提醒一次「卡片显示『待确认』时，请选择本次配置并点击『确认执行』」。在这条提醒中原样保留返回的 `AB-` 开头的卡片编号。已确认、排队或执行中的任务无需再次提醒。禁止代为确认、直接执行或重复提交。用户取消或确认过期时直接结束。返回 `awaiting_confirmation` 或 `accepted` 后，用返回的 `ticket` 调用同一服务器的 `opencode_await_result` 一次，宿主登记后台等待后即可结束本轮。收到完工通知时，由 Antigravity 对照原方案直接审查一次，说明结论、依据和未核实项。复用执行期间已有的证据，只补必要的只读核对。不要轮询、安排定时检查、自动返工或重复提交。

交接返回 `skipped` 时由当前 Antigravity 会话按自身权限实施和验证。用户指定其他执行者、仅要方案或暂缓时遵从当次要求。
