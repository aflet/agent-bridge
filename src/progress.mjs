import { engineName } from './engines.mjs';

const actions = {
  read: '读取文件', edit: '编辑文件', write: '写入文件', apply_patch: '应用修改',
  glob: '查找文件', grep: '搜索内容', list: '查看目录', bash: '运行命令',
  shell: '运行命令', powershell: '运行命令', webfetch: '读取网页', websearch: '搜索资料', task: '处理子任务',
  todowrite: '更新任务清单', question: '等待输入',
  subagent: '委派子任务', subagent_fork: '委派子任务', wait_agent: '等待子智能体',
  team_task_create: '创建团队任务', list_agents: '查看团队',
};

export function toolExitCode(part) {
  const state = part?.state;
  const meta = state?.metadata;
  const code = meta?.metadata?.exit ?? meta?.metadata?.exitCode ?? meta?.exit ??
    meta?.exitCode ?? state?.exitCode ?? state?.exit;
  if (/^-?\d+$/.test(String(code)) && Number.isSafeInteger(Number(code))) return Number(code);
}

// A completed tool call can still represent a shell command that exited unsuccessfully.
export function toolFailed(part) {
  if (['error', 'failed'].includes(part?.state?.status)) return true;
  if (!['bash', 'shell', 'powershell'].includes(part?.tool)) return false;
  return (toolExitCode(part) ?? 0) !== 0;
}

// Start after the queue slot is granted. Wall time drives the live label only.
// Use one monotonic clock and round cumulative times so the intervals add up.
export function startupTimer(activity, now = () => performance.now()) {
  const start = now();
  let previous = 0;
  const timing = activity.startup = { stage: 'prepare', since: Date.now(), durations: {} };
  return function advance(next) {
    if (timing.totalMs !== undefined) return;
    const elapsed = Math.round(now() - start);
    timing.durations[timing.stage] = elapsed - previous;
    previous = elapsed;
    if (next === 'ready' || next === 'interrupted') {
      timing.totalMs = elapsed;
      delete timing.since;
      if (next === 'ready') delete timing.stage;
    } else {
      timing.stage = next;
      timing.since = Date.now();
    }
  };
}

// Progress is derived from event types only. Never send reasoning text, tool arguments or raw output to the card.
export function activityTracker(engine) {
  const startedAt = Date.now();
  const state = { startedAt, steps: 0, tools: 0, events: [] };
  const calls = new Set();
  let stepOpen = false;
  function observe(event) {
    let label;
    let distinct = false;
    switch (event.type) {
      case 'executor_ready': label = '等待 ' + engineName(engine) + ' 响应'; break;
      case 'step_start':
        if (!stepOpen) state.steps++;
        stepOpen = true;
        label = '开始第 ' + state.steps + ' 步';
        break;
      case 'step_finish':
        if (!stepOpen) state.steps++;
        stepOpen = false;
        label = '已完成第 ' + state.steps + ' 步';
        break;
      case 'tool_use': {
        const part = event.part ?? {};
        const id = part.callID ?? part.callId ?? part.id ?? event.callID;
        if (!id || !calls.has(id)) {
          state.tools++;
          distinct = true;
          if (id) calls.add(id);
        }
        const tool = part.tool ?? event.tool;
        const action = Object.hasOwn(actions, tool) ? actions[tool] : '调用工具';
        const status = part.state?.status;
        label = toolFailed(part) ? action + '失败' : status === 'completed' ? action + '完成' : action;
        break;
      }
      case 'reasoning': label = '分析任务'; break;
      case 'text': label = '生成回复'; break;
      case 'error': label = '收到执行错误'; break;
      default: return false;
    }
    const at = Date.now();
    state.lastEventAt = at;
    state.current = label;
    if (distinct || state.events.at(-1)?.label !== label) {
      state.events.push({ at, label });
      if (state.events.length > 5) state.events.shift();
    }
    return true;
  }
  return { state, observe };
}
