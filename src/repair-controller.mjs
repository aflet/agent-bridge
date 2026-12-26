import { randomUUID } from 'node:crypto';
import { repairPreview, repairRequest, repairOutcome } from './ai-repair.mjs';

// The panel receives a short-lived reference, never a command or an executable path to submit.
const lifetime = 5 * 60_000;
const expired = '修复方案已失效，请重新运行自检。';
const changed = '自检范围或执行引擎已改变，请重新运行自检。';

export function repairController({ tools, context, inspect, invalidate, now = Date.now }) {
  const sessions = new Map();
  let active;

  // Observing a consumed local token must never grant or refresh authorization.
  function status({ panel, token }) {
    return { stage: active?.token && active.panel === panel && active.token === token ? active.stage : 'idle' };
  }

  function current(panel, session) {
    return sessions.get(panel) === session && session.expires > now();
  }

  async function check(panel, workspace, conversationId = '') {
    for (const [key, entry] of sessions) if (!current(key, entry)) sessions.delete(key);
    // A new inspection supersedes even an older inspection that is still running.
    const session = { workspace, conversationId: conversationId || '', expires: now() + lifetime, actions: new Map(), aiActions: new Map() };
    sessions.set(panel, session);
    if (sessions.size > 64) sessions.delete(sessions.keys().next().value);
    const scope = context(workspace, conversationId || undefined);
    const report = await inspect(scope);
    if (!current(panel, session)) return report;
    session.engine = scope.engine;
    session.directory = scope.project?.workspace;
    session.issue = scope.issue?.id;
    session.language = scope.language;
    session.conversationId = scope.conversation?.conversationId || conversationId || '';
    const failed = (id) => report.checks.some((item) => item.id === id && item.status === 'error');
    for (const item of report.checks) {
      if (scope.issue || item.status !== 'error' || !['cli', 'shell'].includes(item.id)) continue;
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
    if (current(panel, session)) for (const item of report.checks) {
      const plan = session.actions.get(item.repair?.token)?.plan;
      const preview = repairPreview(scope, item, plan);
      if (!preview) continue;
      const token = randomUUID();
      session.aiActions.set(token, { id: item.id, preview, plan });
      item.aiRepair = { token, preview, ...(plan && { detail: plan.detail }) };
    }
    return report;
  }

  function consume(panel, session, action, workspace, conversationId = '') {
    if (!action || !current(panel, session)) throw new Error(expired);
    if (active) throw new Error('正在修复环境，请等待完成后再检查。');
    // Consume before any await. A retry requires a fresh report and a new confirmation.
    sessions.delete(panel);
    if (workspace !== session.workspace) throw new Error(changed);
    if ((conversationId || '') !== (session.conversationId || '')) throw new Error(changed);
    const scope = context(workspace, conversationId || undefined);
    if (scope.issue?.id !== session.issue || scope.engine !== session.engine || scope.project?.workspace !== session.directory ||
        (scope.conversation?.conversationId || '') !== (session.conversationId || '')) {
      throw new Error(changed);
    }
  }

  function prepare({ panel, token, workspace, conversationId, confirm }) {
    const session = sessions.get(panel);
    const action = confirm === true && session?.aiActions.get(token);
    consume(panel, session, action, workspace, conversationId);
    if (!action.plan) return { text: action.preview };
    // Only a confirmed path restoration or CLI installation gets a model-facing ID.
    const requestId = randomUUID();
    session.actions.clear();
    session.aiActions.clear();
    session.pending = { requestId, action };
    sessions.set(panel, session);
    return { text: repairRequest(action.preview, requestId) };
  }

  async function modelRepair(requestId) {
    for (const [panel, session] of sessions) {
      if (!session.pending || session.pending.requestId !== requestId) continue;
      const { action } = session.pending;
      const result = await apply(panel, session, action, session.workspace, session.conversationId || '');
      return repairOutcome(result, action.id, session.language);
    }
    throw new Error(expired);
  }

  async function repair({ panel, token, workspace, conversationId, confirm }) {
    const session = sessions.get(panel);
    return apply(panel, session, confirm === true && session?.actions.get(token), workspace, conversationId, token);
  }

  async function apply(panel, session, action, workspace, conversationId = session?.conversationId || '', token) {
    consume(panel, session, action, workspace, conversationId);
    const operation = { panel, token, stage: 'preparing' };
    active = operation;
    sessions.clear();
    try {
      let result;
      try {
        result = await tools.apply(action.plan, (stage) => {
          if (['installing', 'restoring', 'verifying'].includes(stage)) operation.stage = stage;
        });
      } catch {
        result = { ok: false, message: '修复过程中出现异常，请检查权限和磁盘空间。' };
      }
      operation.stage = 'rechecking';
      invalidate();
      let report;
      try {
        report = await check(panel, workspace, conversationId);
      } catch {
        return { ok: false, message: result.message + ' 无法完成复检，请重新运行自检。' };
      }
      const matches = report.engine === session.engine && report.project?.workspace === session.directory &&
        (report.conversation?.conversationId || '') === (session.conversationId || '');
      const passed = matches && report.checks.some((row) => row.id === action.id && row.status === 'ok');
      const message = result.message + (passed ? ' 该项复检已通过。'
        : matches ? ' 该项复检未通过，请查看解决步骤。' : ' 当前范围已改变，请重新检查。');
      return { ok: result.ok && passed, message, report };
    } finally {
      active = undefined;
    }
  }
  return { check, repair, prepare, modelRepair, status };
}
