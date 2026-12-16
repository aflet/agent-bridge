import { isEnglish } from './i18n.mjs';

// Match plugin-owned notices only. Never translate a plan, model report or log.
const notices = new Map([
  ['请从侧栏重新打开 Agent Bridge。', 'Reopen Agent Bridge from the sidebar.'],
  ['请填写本机项目的绝对路径。', 'Enter the full path to a local project.'],
  ['当前工作路径不是项目目录。', 'The workspace path is not a folder.'],
  ['请填写项目工作目录。', 'Enter the project folder.'],
  ['请提供要保存的项目配置。', 'Provide the project settings to save.'],
  ['无法读取模型列表。请确认本机 OpenCode CLI 和供应商配置可用，再重新加载列表。', 'Check the local OpenCode CLI and provider settings, then reload the model list.'],
  ['无法读取模型列表。请确认本机 DeepSeek Harness CLI 和 Headless 配置可用，再重新加载列表。', 'Check the DeepSeek Harness CLI and headless profile, then reload the model list.'],
  ['只能重试启动失败或执行失败的任务。', 'Only failed tasks can be retried.'],
  ['Orchestrator模式已关闭。请在执行器设置中开启后重试。', 'Enable Orchestrator mode in Settings before retrying.'],
  ['该项目已暂停执行，请在项目配置中恢复后重试。', 'Resume this project in Project settings before retrying.'],
  ['未找到原始交接方案，请重新委托。', 'The original plan is missing. Start a new handoff.'],
  ['Orchestrator模式已关闭。请由当前 Antigravity 会话按自身权限直接完成任务和验证，完成后汇报结果。', 'Orchestrator mode is off. The current Antigravity chat will handle this task.'],
  ['该项目已暂停委托。请由当前 Antigravity 会话按自身权限执行并验证。', 'Handoffs are paused for this project. The current Antigravity chat will handle this task.'],
  ['执行进程暂时没有响应，请稍后刷新。', 'The process is not responding. Refresh later.'],
  ['执行器中断，启动进程仍在运行。', 'Execution was interrupted but the launcher is still running.'],
  ['执行进程已中断，未收到最终结果。请检查项目改动和任务日志。', 'Execution was interrupted before a final result arrived. Check the project changes and log.'],
  ['最终执行报告过长，请查看任务日志。', 'The final report was too long. Check the task log.'],
  ['处理执行结果时发生异常，请查看任务日志。', 'Could not process the result. Check the task log.'],
  ['未收到明确的完成报告，请查看任务记录。', 'No clear completion report. Check the task record.'],
  ['未收到独立产物的文件路径，无法核对交付。', 'No output path was reported. Delivery could not be verified.'],
  ['交付清单中缺少有效的本机绝对路径。', 'The delivery list lacks a valid absolute local path.'],
  ['交付文件超出工作区，请按任务指定的工作区内路径保存。', 'The output is outside the workspace. Save it at the requested workspace location.'],
  ['产物仍在执行器任务目录内，请将文件移至交付位置。', 'The output is still in the task folder. Move it to the delivery location.'],
  ['未找到 DeepSeek Harness CLI，请先将 dsh 加入 PATH。', 'DeepSeek Harness CLI not found. Add dsh to PATH.'],
  ['DeepSeek Harness 模型选项无效。', 'Invalid DeepSeek Harness model.'],
  ['无法读取 DeepSeek Harness 的 headless 配置。', 'Could not load the Harness headless profile.'],
  ['所选 Harness 模型不在当前 Headless 模型列表中，请刷新列表并重新选择。', 'The selected Harness model is no longer listed. Refresh the list and choose another model.'],
  ['无法核对所选 Harness 模型，请检查 Headless 配置后重试。', 'Could not verify the selected Harness model. Check the headless profile and try again.'],
  ['无法读取 DeepSeek Harness 版本，请检查 dsh --version。', 'Could not read the Harness version. Check dsh --version.'],
  ['无法保留 DeepSeek Harness 当前模型或团队配置，请检查 headless 配置或改用引擎默认设置。', 'Cannot preserve the Harness model or team settings. Check the headless profile or use the engine defaults.'],
  ['无法核实强制协作，请检查 Harness 是否加载了团队事件记录。', 'Cannot verify required collaboration. Check Harness team event support.'],
  ['已要求强制协作，但 Harness 未启动子智能体。请重试或选择自动模式。', 'Collaboration was required but Harness started no subagent. Retry or choose Auto.'],
  ['强制协作未完成，请检查子智能体的执行状态。', 'Required collaboration was incomplete. Check the subagent statuses.'],
  ['团队协作已关闭，但检测到子智能体启动。', 'A subagent started while teams were disabled.'],
  ['检测到已执行的工具违反禁写测试代码要求，请检查任务日志。', 'A tool ran despite the test code restriction. Check the log.'],
  ['项目验收已停止。', 'Project verification stopped.'],
  ['项目验收超时，已请求结束命令。', 'Project verification timed out. A stop was requested.'],
  ['无法完成本机验收命令，请查看任务日志。', 'The local check could not finish. See the task log.'],
]);

export function notice(message) {
  if (!isEnglish() || !message || typeof message !== 'string') return message;
  if (notices.has(message)) return notices.get(message);
  return message
    .replace(/^此任务已用 (OpenCode|DeepSeek Harness) 重试，请在任务历史中查看重试记录。$/, 'Already retried with $1. See History.')
    .replace(/^本机核对 (\d+) 项，全部通过。$/, 'All $1 local checks passed.')
    .replace(/^项目验收通过 (\d+) 项。$/, 'Project checks passed · $1')
    .replace(/^项目验收命令退出码 (-?\d+)。$/, 'Project check exit code $1.')
    .replace(/^(OpenCode|DeepSeek Harness) 已退出，未收到可确认执行的事件。$/, '$1 exited without reporting execution events.')
    .replace(/^(OpenCode|DeepSeek Harness) 报告未完成。/, '$1 reported incomplete work. ')
    .replace(/^未找到交付文件 /, 'Output not found · ')
    .replace(/^无法读取交付文件 /, 'Cannot read output · ')
    .replace(/^交付文件为空或路径指向目录 /, 'Empty file or directory · ')
    .replace(/MISSING_CREDENTIAL · (DeepSeek 官方接口缺少 DEEPSEEK_API_KEY|当前供应商缺少凭据)。请在本机配置后重启宿主再重试，或改用已配置的执行引擎。$/,
      (_, detail) => 'MISSING_CREDENTIAL · Missing ' + (detail.includes('DEEPSEEK_API_KEY') ? 'DEEPSEEK_API_KEY' : 'provider credential') +
        '. Configure it locally and restart the host, or retry with a configured engine.')
    .replace(/MISSING_CREDENTIAL · (当前供应商凭据|DEEPSEEK_API_KEY) 为空。请移除或替换空值，避免覆盖其他配置。$/,
      'MISSING_CREDENTIAL · Remove or replace the blank credential that overrides other settings.');
}
