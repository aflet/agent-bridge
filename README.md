# Agent Bridge for Antigravity

[中文安装与使用](Agent%20Bridge%20安装与使用.md) · [MIT](LICENSE) · Windows · Node.js 22+

Antigravity plans a change and reviews the result. Choose **OpenCode**, **DeepSeek Harness** or **Claude Code** to edit files, run the agreed checks and report back to the same conversation. Antigravity talks to the local MCP server. Agent Bridge 5.0 uses the [official ACP SDK](https://github.com/agentclientprotocol/typescript-sdk) for every engine, including retries.

![Agent Bridge showing OpenCode, DeepSeek Harness and Claude Code, with a global Claude model on the left and a project override on the right](docs/agent-bridge-5.0.0.png)

*In this example, only the selected project uses Opus. Other projects inherit Sonnet. A fresh install defaults to OpenCode. [View the Harness and OpenCode model selectors](docs/agent-bridge-4.4.1.png).*

Choose **简体中文** or **English** next to the plugin name. The plugin listing stays in English and its overview includes a Chinese introduction. The preference is saved locally. Switching languages uses no model tokens. Task instructions, model reports and raw logs keep their original text. Existing cards pick up the change on their next refresh.

## What happens during a task

Antigravity handles read-only questions directly, including searches across multiple modules, debugging advice and code reviews. Ask for a change, build, test run or saved file to hand work to the selected engine. You can also explicitly request background analysis with `/opencode-execute`. The engine can still search and read files while implementing a plan.

Suppose a CSV export corrupts Chinese characters. You want the encoding fixed, the file names preserved and the existing tests run.

1. **Plan.** Antigravity decides what to change, which constraints to preserve and what to check. It calls `opencode_execute_plan` once. Reusing the same request ID in the same workspace and conversation returns the existing ticket.
2. **Confirm and execute.** For each new task or retry, check the working folder and choose the executor, model, reasoning effort and permission mode in the chat card. Project settings take priority over global defaults. Only **Confirm and run** starts the task. Cancel or leave it unanswered for 30 minutes and nothing runs. The selected engine works in the project directory. The card shows progress and a stop button. The host waits in the background via `opencode_await_result`, so Antigravity doesn't spend model turns polling for updates.
3. **Review.** Antigravity receives the reported changes, checks, exit status and outstanding questions. If the tests only check encoding, preserving the file names still needs evidence. A successful process exit alone can't settle that question.

Tasks in the same directory queue up. You can set a concurrency limit across projects, retry failed runs and choose an engine, model, effort level, agent teams and output limit globally, per project or per conversation. Conversation settings inherit from project and global defaults and can be overridden from the sidebar for one chat window. For deterministic checks, the runner can reuse a prior pass when the command, working directory and declared inputs and outputs still match.

### Confirm the working folder

OpenCode, DeepSeek Harness and Claude Code show the working folder, permission mode and delivery location on the confirmation card. When the plan identifies a target project, the card fills in that folder and loads its project defaults. Choose **Adjust** to change the folder, permissions or extra read access. Review any check commands for the new folder, then choose **Confirm and run**. The change applies to this run only. Results return to the original chat.

For example, a chat in `D:\Project` can request a PDF at `D:\Reports\table.pdf`. If the plan names no project and all deliverables share one verified existing external folder, the card can prefill `D:\Reports` for a simple delivery. Paths in free text, reference files and conflicting destinations do not trigger a switch. Prefilling a folder grants no extra permissions.

When preparing a plan, put the target project in `suggestedWorkspace` and list each standalone deliverable in `plan.outputPaths`. Reserve `plan.inputPaths` for required existing inputs. Omit folders used only for saving files.

For a report based on `D:\Project\data.csv` and saved to `D:\Reports\table.pdf`, the card can preselect the exact input file for reading and `D:\Reports` as the working folder. Review the checked inputs and delivery path, then confirm once. A folder grant includes subfolders. Prefer a single file when that is all the task needs. The card leaves sensitive paths, drive roots, redirected junctions and paths mentioned only in prose unchecked.

### Manage project permissions

In Smart mode, select **Remember the selected read permissions for this project** to save the checked inputs when you confirm. This option starts unchecked. Paths entered manually under **Adjust** apply to one run.

During a task, eligible requests offer **Always allow** and **Always deny**. File and folder read rules apply across all three executors within the same project. A command rule matches the working project, executor, shell tool and full command. For example, remembering `git status` does not cover `git status --short`. Only specific commands support reuse. Review project scripts before saving a build or test command.

Open **Settings → Permissions** to filter rules by project or type. Choose **Revoke**, then **Confirm revoke**. A matching block takes priority over an allow rule. After removing a block, choose **Recheck permissions** on the pending card, review the inputs and confirm.

Agent Bridge stores decisions locally and replies to individual ACP requests. These rules leave native executor and operating system permissions unchanged. Operations handled directly by the executor may produce no card.

### Configure a conversation

Open **Settings → Conversation settings** and check the title, workspace and ID at the top. Each panel uses its own conversation ID. If Antigravity supplies no ID or passes conflicting IDs, select a conversation manually. Recent activity only affects list order. If the host sends no notification when you switch chats, the panel keeps its previous target. Use `/bridge-session` in the chat to check the full ID when titles match.

Settings save automatically. The one-time card always starts with project or global defaults for the three selectors. Choose **Use saved chat settings** to bring in a saved conversation selection. Confirming a task never writes these choices back to settings. In chat, requests to switch engines, change models or pause delegation open a preview. Confirm to apply the change, cancel to keep your settings, or undo after applying.

## Download and update

**Upgrading from v5.3.0 or earlier?** Install the release ZIP manually once. Older updaters only accept the previous repository address. Starting with v5.3.1, in-app updates use the new repository.

Download `Agent-Bridge-<version>.zip` from [GitHub Releases](https://github.com/aflet/antigravity-agent-bridge/releases/latest). Wait for active tasks to finish, extract the ZIP and run `agy plugin validate . --strict` and `agy plugin install .` inside the extracted `opencode-executor` folder. Reload your client when ready. The automatically generated source archives require a build.

Click the version beside **Agent Bridge** to check for updates, read the notes or select **Stable** or **Beta**. The first settings visit each day checks this repository's public releases unless you turn off automatic checks. No model is called and no project or task data is sent. Click the new version badge, choose **Update now** and confirm. When **Reload needed** appears, reload the window to activate the update.

![Update badge in a narrow Chinese sidebar and release notes in English, using sample version numbers](docs/agent-bridge-4.4.2.png)

Confirm the version to download the ZIP. The updater verifies the published SHA-256, contents and plugin identity, backs up the installed plugin and its data under `%USERPROFILE%\.gemini\plugin_backups`, and attempts rollback on failure. Protect backups like your local task history. Queued and running tasks block installation. The app stays open until you reload it. After an in-app upgrade, open Settings again. The sidebar confirms the change once the running version matches the installed package. Use manual installation for source checkouts and custom plugin locations.

## Install from source

Use Windows with PowerShell, Git, Node.js 22 or newer and npm. Sign in to Antigravity Desktop or the Google Antigravity extension for VS Code. Install the [Antigravity CLI](https://antigravity.google/docs/plugins/) and configure at least one engine.

| Engine | Requirements |
| --- | --- |
| [Claude Code](https://code.claude.com/docs/en/setup) | Install CLI 2.1.327+ and the [ACP adapter](https://github.com/agentclientprotocol/claude-agent-acp) with `npm.cmd install -g @agentclientprotocol/claude-agent-acp@0.118.1`. Check `where.exe claude-agent-acp` and `claude auth status`. |
| [OpenCode](https://opencode.ai/docs/) (default) | A configured provider and CLI with `opencode acp` support. |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md) | For the tested CLI, install Node.js `^24.22.3 \|\| >=26.13.1` and run `npm.cmd install -g @deepseek-ai/dsh@0.3.0-rc.2`. Check `dsh --profile acp --dump-config` locally. Migrate provider settings from a separate headless profile if needed. Keep configuration dumps private. Its default API route uses `DEEPSEEK_API_KEY` and ignores desktop sign-ins. |

Run in PowerShell from the directory where you want to clone the repository.

```powershell
git clone https://github.com/aflet/antigravity-agent-bridge.git
Set-Location antigravity-agent-bridge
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

Restart Antigravity or reload the VS Code window. Open **插件 → Agent Bridge**. Choose an engine under **设置 → 全局默认 → 执行引擎** or override it for a workspace under **项目配置** or one chat window under **会话配置**. A short tip below the selector explains when to use the selected engine. Inherited settings show their tip. Run **环境自检** to check the selected CLI locally. **Orchestrator模式** is off on a fresh install. Enable it in a trusted workspace and try this request in a new conversation.

> /opencode-execute Create a UTF-8 file called greeting.txt in the workspace containing exactly 你好世界. Read it back once and report the path and observed text.

**Max output tokens** defaults to `128000` per request for each engine. Set it in [global settings](docs/agent-bridge-4.5.0.png), or override it for a project or conversation. Leave the override blank to inherit from the parent scope. Model and provider limits still apply. The context window and reasoning effort are unchanged.

Select **Claude Code** to load models and reasoning effort levels from your local ACP adapter. Choose a listed model or enter an alias or full ID under **Custom model ID**. Global, project and conversation settings can inherit or override the model and effort. Changing models resets effort to the model default. Refresh the list after changing providers. Catalog reads use a temporary ACP session without submitting a prompt. Manage sign-in and provider credentials in Claude Code.

Each task opens a fresh ACP session, sends one prompt and accepts a final report only after `end_turn`. Stops use `session/cancel`. Missing ACP support or a failed task requires your attention. Agent Bridge never retries via a legacy CLI command or silently changes engines. CLI metadata queries still populate the model picker and diagnostics.

Claude Code uses `acceptEdits` for Smart and Strict, and `default` for Ask each time. Use trusted workspaces only. Use authorized managed checks for build and test commands. The adapter receives task-local settings and the output limit through `CLAUDE_CODE_MAX_OUTPUT_TOKENS`. Model caps still apply.

When you select **DeepSeek Harness**, choose a **Model**, **Reasoning effort** and **Agent teams**. Each can inherit the parent setting or be overridden per project and conversation. The model menu shows names and full provider/model IDs from the local ACP profile. Refresh the list after changing providers. Models that require an online lookup may only be available through **Harness default**.

**Agent teams** is an on/off switch. When on, Harness decides whether to delegate and how to divide the work. The lead can finish a task alone. When off, Agent Bridge blocks delegation. Until you change the switch, it follows your ACP profile. Both Auto and Required from v4.6.0 carry over as On.

**Activity** stays open in the chat, including after completion. A tree shows the lead, the number of subagents, their assignments and current status. Older tasks without team records show an unavailable count.

When the plan forbids writing test code, all engines check for inline simulations and assertions as well as test files. Activity shows blocked attempts. This is a pattern-based check. Existing authorized test commands and syntax checks remain available.

Each task keeps its explicit model selection on retry. A missing selection stops execution before the prompt is sent. If you choose **Harness default**, the current ACP model applies at launch. A task-specific patch leaves the desktop profile and OpenCode choices unchanged. Team mode can increase token usage.

## Fix a failed environment check

Open **环境自检** and check the global settings or enter a project path. Expand **解决步骤** on a failed check. Model and directory issues link to the relevant settings. For missing tools, Agent Bridge first looks for an existing installation. Review the proposed path or download, then select **确认修复** to proceed. The plugin checks the result once. No model call is required.

The panel shows the current repair step and elapsed time. The first download may take a few minutes. You can switch tabs during a repair and return to **环境自检** to see the latest progress or the recheck result.

[View the confirmation panel for a simulated missing Harness command](docs/environment-repair.png)

If necessary, Agent Bridge can install a private copy of [OpenCode CLI](https://opencode.ai/terminal) 2.5.1 or [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 0.3.0-rc.2 using npm. Local tools and path selections live in the plugin data directory under `repair`. The system PATH, global npm installations, model choices and project files stay unchanged. For Node.js upgrades, account setup or reinstalling a damaged plugin, follow the instructions in the panel. If the panel cannot start, check the runtime requirements above and reinstall the full package.

When the credential service is explicitly disabled in the official Harness ACP profile, Agent Bridge checks for `DEEPSEEK_API_KEY` in the launch environment, the selected project's `.env` and the Harness home `.env`, in that order. For pi-ai providers such as Magpie, the check uses the active provider's explicit `apiKeyEnv` setting. A blank value masks later entries. A global check skips the project file. A known missing key stops the task before any prompt is sent. When Agent Bridge detects the Harness credential service, it shows an informational note outside the pass count. Unknown credential sources still show a review notice. Neither case blocks execution or offers credential repair. The check makes no inference request and cannot validate a key or an account balance.

**AI repair** is optional and uses Antigravity tokens. Preview the redacted issue and any proposed local action before selecting **Send to Antigravity**. The current chat can use a single-use authorization for the displayed path fix or CLI installation, followed by one local recheck. It expires within five minutes. Other issues receive guidance only. For a missing or blank Harness credential, **AI troubleshooting tips** offers guidance only. On hosts without chat messaging, **Copy repair request** copies the redacted text for manual review. Copying sends no message, uses no tokens and grants no permission to make local changes. No engine receives a task.

**重试任务** starts with the previous run's working folder. To switch engines for one retry, open the failure card or **任务历史**, choose a different engine for the retry, and confirm. This sends the same plan to the selected engine using its current conversation, project or global settings. Check for partial edits first. Keeping the same folder preserves the output directory and authorized checks. Switching folders reloads project defaults and requires a fresh review of local check commands.

In the original chat, **Retry and review** sends the new ticket and a fixed review request to Antigravity. The host waits for that attempt and can post a new review using model tokens. The earlier reply stays in the conversation. Reopening the card follows the latest retry without sending a message. Use **Request review** for an existing retry, or **Copy review request** in History and paste it in the original conversation. Neither action runs the task again.

Agent Bridge was previously called OpenCode Executor. The plugin ID, MCP tools, data directory and slash command stay the same for existing conversations. Harness uses a task-local overlay to disable the extra title generation request.

## Local data and permissions

- All engines can edit files and run commands under your account. Review the plan and only enable project commands you trust. Harness retains its native workspace write policy. Execution and review use your configured model providers and may incur charges.
- Before each run, review the working folder, checked inputs and delivery paths. Confirming the run grants the displayed read access, including paths you added manually. The plugin checks declared inputs and the output folder locally. Busy folders and concurrency limits can cause a queue.
- In **Global defaults** choose **Smart**, **Strict** or **Ask each time**. Smart accepts routine single-file reads in scope, a limited set of tool location queries such as `Get-Command python`, and operations covered by saved allow rules. Smart also recognizes structured requests to create a new, confirmed delivery file in the workspace or a supported temporary file in the current task’s verified scratch folder. This grants no permission to overwrite a file, execute a script or expand the sandbox. Strict declines extra requests. Ask each time prompts for supported requests. Project blocks still apply.
- Smart also recognizes PowerShell checks for the confirmed working folder, top-level directory listings and queries for `OPENCODE_TASK_TEMP`, `TEMP`, `TMP` and `TMPDIR`. Use `-LiteralPath` with the absolute working folder. A combined check passes automatically only when every statement matches a supported read-only form. Other directories, recursion and extra commands still go through normal permission handling. No new project grant is saved.
- Smart recognizes direct and quoted forms such as `Write-Output "OPENCODE_TASK_TEMP=$env:OPENCODE_TASK_TEMP"`. The Bash tool supports `echo` and `printf` with quoted task temp variables. The label must match the variable. A supported `Get-Command` query may use one `Format-Table`, `Format-List` or `Select-Object` step to display names, paths, versions or command types. Extra operations still go through the normal checks.
- In the chat card or **Task Manager**, deny an operation or allow it once. Eligible requests also offer task and project choices in Smart mode. Task grants expire before a retry. While waiting, the task holds its slot. After five minutes, an unanswered request is denied.
- Task history and logs live under `PLUGIN_DATA` or `%USERPROFILE%\.gemini\antigravity\plugin_data\opencode-executor`. Logs may contain prompts, file paths and command output. Redact them before sharing. The default cleanup period for completed task logs is 30 days.
- On Windows, Agent Bridge keeps the task card open while waiting for your initial confirmation or an extra permission decision. When the Antigravity desktop app exposes its local DevTools connection, mouse and keyboard actions cannot collapse the pending group. After you confirm, cancel or let the choice expire, you can fold and reopen the status card to check progress.
- Tasks without standalone deliverables can omit `[FILE]`. Agent Bridge also recognizes explicit empty lists such as `[FILE] None` in inline reports. A requested file delivery still requires valid paths to the actual files.
- Without that connection, the desktop app and VS Code use a Windows PowerShell helper to identify the pending confirmation through Windows UI Automation. The host may briefly hide the card before the helper reopens the group. If the host exposes no accessible toggle, open **Worked for** on the confirmation message. Only **Confirm and run** starts the task. To disable automatic expansion, set `OPENCODE_CONVERSATION_CARDS` to `"0"` in the installed `mcp_config.json` and restart the host.

## Development

After `npm.cmd ci`, run `npm.cmd run build` and `npm.cmd test`. The tests use temporary workspaces, the official SDK and simulated ACP peers for all three engines. Chrome or Edge enables the layout test. No model account is needed for the suite.

For a release, update the version and add notes under `docs/releases/`. Push a matching `vX.Y.Z` tag to trigger the [release workflow](.github/workflows/release.yml). It tests the source and the extracted Windows package before publishing the ZIP, checksum and update manifest. Numbered `-beta.N` and `-rc.N` tags publish prereleases.

If a tag push did not start a run, open **Actions → Publish Agent Bridge → Run workflow** on `main` and enter the existing version tag. The workflow checks out that tag and keeps an already published package intact.

| Component | Source |
| --- | --- |
| Handoff rules and file delivery | [Rules](rules/opencode-delegation.md) · [Hook](src/file-delivery-hook.mjs) |
| MCP tools and background execution | [Server](src/server.mjs) · [Worker](src/worker.mjs) · [Queue](src/queue.mjs) |
| Execution engines | [ACP client](src/acp.mjs) · [OpenCode](src/opencode.mjs) · [DeepSeek Harness](src/dsh.mjs) · [Claude Code](src/claude.mjs) |
| Verification and reporting | [Checks](src/planned-checks.mjs) · [Report](src/report.mjs) |
| Conversation card and sidebar | [Card](src/card.mjs) · [Panel](src/panel.mjs) |

Released under the [MIT License](LICENSE). The build generates [third-party notices](THIRD_PARTY_NOTICES.txt) from the dependencies included in the bundles.
