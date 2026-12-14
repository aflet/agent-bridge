# OpenCode Executor for Antigravity

[中文安装与使用](OpenCode%20执行器安装与使用.md) · [MIT](LICENSE) · Windows · Node.js 22+

Antigravity plans a change and reviews the result. OpenCode edits the files, runs the agreed checks and reports back to the same conversation. This independent plugin connects the two through a local MCP server.

![Model and effort selection beside a live task card showing the handoff plan and three execution events](docs/orchestrator.png)

*The settings panel and conversation card use Simplified Chinese. The screenshot shows a simulated export fix with a fictional provider.*

## What happens during a task

Suppose a CSV export corrupts Chinese characters. You want the encoding fixed, the file names preserved and the existing tests run.

1. **Plan.** Antigravity decides what to change, which constraints to preserve and what to check. It calls `opencode_execute_plan` once. Reusing the same request ID in the same workspace returns the existing ticket.
2. **Execute.** OpenCode works in the selected directory. The card shows progress and a stop button. The host waits in the background via `opencode_await_result`, so Antigravity doesn't spend model turns polling for updates.
3. **Review.** Antigravity receives the reported changes, checks, exit status and outstanding questions. If the tests only check encoding, preserving the file names still needs evidence. A successful process exit alone can't settle that question.

Tasks in the same directory queue up. You can set a concurrency limit across projects, retry failed runs and choose an OpenCode provider, model and effort level globally or per project. For deterministic checks, the runner can reuse a prior pass when the command, working directory and declared inputs and outputs still match.

## Install from source

Use Windows with PowerShell, Git, Node.js 22 or newer and npm. Sign in to Antigravity Desktop or the Google Antigravity extension for VS Code. Install the [Antigravity CLI](https://antigravity.google/docs/plugins/) and configure a provider in [OpenCode](https://opencode.ai/docs/). The OpenCode CLI must support `opencode run --standalone`.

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
Expand-Archive -LiteralPath "..\OpenCode执行器-$version-安装包.zip" -DestinationPath $dest
Set-Location (Join-Path $dest 'opencode-executor')
agy plugin validate . --strict
agy plugin install .
agy plugin list
```

Restart Antigravity or reload the VS Code window. Open **插件 → OpenCode 执行器**. Run **环境自检** to check your setup locally. **Orchestrator模式** starts off on a fresh install. Enable it in a trusted workspace and try this request in a new conversation.

> /opencode-execute Create a UTF-8 file called greeting.txt in the workspace containing exactly 你好世界. Read it back once and report the path and observed text.

## Local data and permissions

- OpenCode can edit files and run commands under your account. Review the plan and only enable project commands you trust. Execution and review use your configured model providers and may incur charges.
- Task history and logs live under `PLUGIN_DATA` or `%USERPROFILE%\.gemini\antigravity\plugin_data\opencode-executor`. Logs may contain prompts, file paths and command output. Redact them before sharing. The default cleanup period for completed task logs is 30 days.
- On the Windows desktop app, an optional helper uses the host's existing loopback DevTools connection to keep handoff cards expanded. To disable it, set `OPENCODE_CONVERSATION_CARDS` to `"0"` in the installed `mcp_config.json` and restart the host. You can expand the card manually or use the task panel.

## Development

After `npm.cmd ci`, run `npm.cmd run build` and `npm.cmd test`. The tests use temporary workspaces and a simulated OpenCode CLI. Chrome or Edge enables the layout test. No model account is needed for the suite.

| Component | Source |
| --- | --- |
| Handoff rules and file delivery | [Rules](rules/opencode-delegation.md) · [Hook](src/file-delivery-hook.mjs) |
| MCP tools and background execution | [Server](src/server.mjs) · [Worker](src/worker.mjs) · [Queue](src/queue.mjs) |
| Verification and reporting | [Checks](src/planned-checks.mjs) · [Report](src/report.mjs) |
| Conversation card and sidebar | [Card](src/card.mjs) · [Panel](src/panel.mjs) |

Released under the [MIT License](LICENSE). The build generates [third-party notices](THIRD_PARTY_NOTICES.txt) from the dependencies included in the bundles.
