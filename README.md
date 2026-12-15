# Agent Bridge for Antigravity

[中文安装与使用](Agent%20Bridge%20安装与使用.md) · [MIT](LICENSE) · Windows · Node.js 22+

Antigravity plans a change and reviews the result. Choose **OpenCode** or **DeepSeek Harness** to edit files, run the agreed checks and report back to the same conversation. This independent Windows plugin connects both engines through a local MCP server.

![Harness reasoning effort and team controls beside a live task card showing the handoff plan and three execution events](docs/orchestrator.png)

*The settings panel and conversation card use Simplified Chinese. This simulated example shows DeepSeek Harness with Max reasoning and team mode enabled for an export fix. OpenCode remains the default on installation.*

## What happens during a task

Suppose a CSV export corrupts Chinese characters. You want the encoding fixed, the file names preserved and the existing tests run.

1. **Plan.** Antigravity decides what to change, which constraints to preserve and what to check. It calls `opencode_execute_plan` once. Reusing the same request ID in the same workspace returns the existing ticket.
2. **Execute.** The selected engine works in the project directory. The card shows progress and a stop button. The host waits in the background via `opencode_await_result`, so Antigravity doesn't spend model turns polling for updates.
3. **Review.** Antigravity receives the reported changes, checks, exit status and outstanding questions. If the tests only check encoding, preserving the file names still needs evidence. A successful process exit alone can't settle that question.

Tasks in the same directory queue up. You can set a concurrency limit across projects, retry failed runs and choose an OpenCode provider, model and effort level globally or per project. For deterministic checks, the runner can reuse a prior pass when the command, working directory and declared inputs and outputs still match.

## Install from source

Use Windows with PowerShell, Git, Node.js 22 or newer and npm. Sign in to Antigravity Desktop or the Google Antigravity extension for VS Code. Install the [Antigravity CLI](https://antigravity.google/docs/plugins/) and configure at least one engine.

| Engine | Requirements |
| --- | --- |
| [OpenCode](https://opencode.ai/docs/) (default) | A configured provider and CLI with `opencode run --standalone` support. |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.md) | For the tested CLI, install Node.js `^24.22.3 \|\| >=26.13.1` and run `npm.cmd install -g @deepseek-ai/dsh@0.3.0-rc.2`. Configure the headless profile separately. Its default API route uses `DEEPSEEK_API_KEY` and ignores desktop sign-ins. |

Run in PowerShell from the directory where you want to clone the repository.

```powershell
git clone https://github.com/aflet/antigravity-opencode-executor.git
Set-Location antigravity-opencode-executor
npm.cmd ci
npm.cmd run package
```

The package script builds the plugin, runs the test suite against the source and the extracted plugin, and writes a ZIP to the parent directory. Unpack it into a fresh directory and install the plugin folder.

```powershell
$version = (Get-Content -Raw package.json | ConvertFrom-Json).version
$dest = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
Expand-Archive -LiteralPath "..\Agent-Bridge-$version-安装包.zip" -DestinationPath $dest
Set-Location (Join-Path $dest 'opencode-executor')
agy plugin validate . --strict
agy plugin install .
agy plugin list
```

Restart Antigravity or reload the VS Code window. Open **插件 → Agent Bridge**. Choose an engine under **设置 → 全局默认 → 执行引擎** or override it for a workspace under **项目配置**. Run **环境自检** to check the selected CLI locally. **Orchestrator模式** is off on a fresh install. Enable it in a trusted workspace and try this request in a new conversation.

> /opencode-execute Create a UTF-8 file called greeting.txt in the workspace containing exactly 你好世界. Read it back once and report the path and observed text.

When you select **DeepSeek Harness**, choose **推理等级** (Off, Low, High, Max or follow Harness) and **智能体团队协作** (on, off or follow Harness). You can override either setting per project. Each task keeps the choices it had at handoff, including on retry. Selecting an override triggers a local configuration read and a task-specific patch. It does not change the desktop profile. Team mode makes collaboration tools available and may increase model usage.

## Fix a failed environment check

Open **环境自检** and check the global settings or enter a project path. Expand **解决步骤** on a failed check. Model and directory issues link to the relevant settings. For missing tools, Agent Bridge first looks for an existing installation. Review the proposed path or download, then select **确认修复** to proceed. The plugin checks the result once. No model call is required.

[View the confirmation panel for a simulated missing Harness command](docs/environment-repair.png)

If necessary, Agent Bridge can install a private copy of [OpenCode CLI](https://opencode.ai/terminal) 2.5.1 or [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 0.3.0-rc.2 using npm. Local tools and path selections live in the plugin data directory under `repair`. The system PATH, global npm installations, model choices and project files stay unchanged. For Node.js upgrades, account setup or reinstalling a damaged plugin, follow the instructions in the panel. If the panel cannot start, check the runtime requirements above and reinstall the full package.

Agent Bridge was previously called OpenCode Executor. The plugin ID, MCP tools, data directory and slash command stay the same for existing conversations. Each task keeps its selected engine through queueing and retries. If that engine fails, the plugin reports the failure without resubmitting to the other engine. Harness uses its own headless provider and model. A task-local overlay disables the extra title generation request. The plugin keeps your OpenCode model and effort choices for the next time you switch back.

## Local data and permissions

- Both engines can edit files and run commands under your account. Review the plan and only enable project commands you trust. Harness runs with workspace write access and rejects requests that need interactive approval. Execution and review use your configured model providers and may incur charges.
- Task history and logs live under `PLUGIN_DATA` or `%USERPROFILE%\.gemini\antigravity\plugin_data\opencode-executor`. Logs may contain prompts, file paths and command output. Redact them before sharing. The default cleanup period for completed task logs is 30 days.
- On the Windows desktop app, an optional helper uses the host's existing loopback DevTools connection to keep handoff cards expanded. To disable it, set `OPENCODE_CONVERSATION_CARDS` to `"0"` in the installed `mcp_config.json` and restart the host. You can expand the card manually or use the task panel.

## Development

After `npm.cmd ci`, run `npm.cmd run build` and `npm.cmd test`. The tests use temporary workspaces and simulated OpenCode and Harness CLIs. Chrome or Edge enables the layout test. No model account is needed for the suite.

| Component | Source |
| --- | --- |
| Handoff rules and file delivery | [Rules](rules/opencode-delegation.md) · [Hook](src/file-delivery-hook.mjs) |
| MCP tools and background execution | [Server](src/server.mjs) · [Worker](src/worker.mjs) · [Queue](src/queue.mjs) |
| Execution engines | [OpenCode](skills/opencode-execute/scripts/run-opencode.ps1) · [DeepSeek Harness](src/dsh.mjs) |
| Verification and reporting | [Checks](src/planned-checks.mjs) · [Report](src/report.mjs) |
| Conversation card and sidebar | [Card](src/card.mjs) · [Panel](src/panel.mjs) |

Released under the [MIT License](LICENSE). The build generates [third-party notices](THIRD_PARTY_NOTICES.txt) from the dependencies included in the bundles.
