import { randomUUID } from 'node:crypto';

// The panel receives a short-lived reference, never a command or an executable path to submit.
const lifetime = 5 * 60_000;
const expired = '修复方案已失效，请重新运行自检。';
const changed = '自检范围或执行引擎已改变，请重新运行自检。';

export function repairController({ tools, context, inspect, invalidate, now = Date.now }) {
  const sessions = new Map();
  let busy = false;

  function current(panel, session) {
    return sessions.get(panel) === session && session.expires > now();
  }

  async function check(panel, workspace) {
    for (const [key, entry] of sessions) if (!current(key, entry)) sessions.delete(key);
    // A new inspection supersedes even an older inspection that is still running.
    const session = { workspace, expires: now() + lifetime, actions: new Map() };
    sessions.set(panel, session);
    if (sessions.size > 64) sessions.delete(sessions.keys().next().value);
    const scope = context(workspace);
    const report = await inspect(scope);
    if (scope.issue || !current(panel, session)) return report;
    session.engine = scope.engine;
    session.directory = scope.project?.workspace;
    const failed = (id) => report.checks.some((item) => item.id === id && item.status === 'error');
    for (const item of report.checks) {
      if (item.status !== 'error' || !['cli', 'shell'].includes(item.id)) continue;
      // Avoid offering installation for a failure caused by a missing prerequisite.
      if (item.id === 'cli' && (failed('runtime') || failed('workspace') ||
        (scope.engine === 'opencode' && (failed('shell') || failed('files'))))) continue;
      try {
        const plan = await tools.plan(scope.engine, item.id);
        if (!plan || !current(panel, session)) continue;
        if (plan.kind === 'guide') {
          item.guide = [plan.detail, item.guide].filter(Boolean).join(' ');
        } else if (['install', 'path'].includes(plan.kind) && plan.label && plan.detail) {
          const token = randomUUID();
          session.actions.set(token, { plan, id: item.id });
          item.repair = { token, label: plan.label, detail: plan.detail };
        }
      } catch {
        item.guide = [item.guide, '未能生成自动修复方案，请按说明手动处理后复检。'].filter(Boolean).join(' ');
      }
    }
    return report;
  }

  async function repair({ panel, token, workspace, confirm }) {
    const session = sessions.get(panel);
    const action = session?.actions.get(token);
    if (confirm !== true || !action || !current(panel, session)) throw new Error(expired);
    if (busy) throw new Error('正在修复环境，请等待完成后再检查。');
    // Consume before any await. A retry requires a fresh report and a new confirmation.
    sessions.delete(panel);
    if (workspace !== session.workspace) throw new Error(changed);
    const scope = context(workspace);
    if (scope.issue || scope.engine !== session.engine || scope.project?.workspace !== session.directory) {
      throw new Error(changed);
    }
    busy = true;
    sessions.clear();
    try {
      let result;
      try {
        result = await tools.apply(action.plan);
      } catch {
        result = { ok: false, message: '修复过程中出现异常，请检查权限和磁盘空间。' };
      }
      invalidate();
      let report;
      try {
        report = await check(panel, workspace);
      } catch {
        return { ok: false, message: result.message + ' 无法完成复检，请重新运行自检。' };
      }
      const matches = report.engine === session.engine && report.project?.workspace === session.directory;
      const passed = matches && report.checks.some((row) => row.id === action.id && row.status === 'ok');
      const message = result.message + (passed ? ' 该项复检已通过。'
        : matches ? ' 该项复检未通过，请查看解决步骤。' : ' 当前范围已改变，请重新检查。');
      return { ok: result.ok && passed, message, report };
    } finally {
      busy = false;
    }
  }
  return { check, repair };
}
