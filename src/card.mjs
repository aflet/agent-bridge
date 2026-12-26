import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import pkg from '../package.json' with { type: 'json' };
import { updateView } from './update-view.mjs';
import { showPermission } from './access-view.mjs';
import { renderActivity, labels, live, setText, statusLabel } from './activity-view.mjs';
import { retryDelay, visiblePoll } from './poll.mjs';
import { createPanelTools } from './panel.mjs';
import { modelPicker } from './model-view.mjs';
import { reportLevels, reportPrefix } from './report.mjs';
import { defaultOutputTokens, engineIds, engineName, outputTokenKey } from './engines.mjs';
import { retryJob, retryOptions, retryReview } from './retry-view.mjs';
import { showExecutionChoice } from './execution-choice-view.mjs';
import { claudePicker, claudeSelection, sameClaude } from './claude-view.mjs';
import { dshPicker, dshSelection } from './dsh-view.mjs';
import { t, locale, setLanguage } from './i18n.mjs';
import { templateLabels } from './interface-text.mjs';
import { renderEngineTip } from './engine-tip.mjs';
import { notice } from './notice-view.mjs';
import { sessionConfigView } from './session-card.mjs';

const translateTemplate = templateLabels();
const languageChoice = document.getElementById('ui-language');
const app = new App({ name: 'Agent Bridge', version: pkg.version });
const updates = updateView(request);
const toggle = document.getElementById('auto-execute');
const modeHint = document.getElementById('hint');
const permissionChoice = document.getElementById('permission-mode');
const permissionFeedback = document.getElementById('permission-feedback');
let confirmedPermission = 'smart';
const engineChoice = document.getElementById('execution-engine');
const engineOptions = engineIds.map(id => [id, document.getElementById('engine-' + id)]);
const claude = claudePicker('execution', request, refreshPanel);
const engineFeedback = document.getElementById('engine-feedback');
const harness = dshPicker('execution', refreshPanel, request);
const modelChoice = modelPicker({
  onChange: (model) => refreshPanel({ model }),
});
const refreshModelsButton = document.getElementById('refresh-models');
const modelFeedback = document.getElementById('model-feedback');
const tokenInput = document.getElementById('execution-output-tokens');
const tokenFeedback = document.getElementById('token-feedback');
let confirmedTokens;
const outputDirectoryInput = document.getElementById('output-directory');
const outputFeedback = document.getElementById('output-feedback');
const last = document.getElementById('last');
const feedback = document.getElementById('feedback');
const controls = document.getElementById('panel-controls');
const title = document.getElementById('status-title');
const planView = document.getElementById('handoff-plan');
const planText = document.getElementById('handoff-plan-text');
const reviewStatus = document.getElementById('review-status');
const chat = {
  supported: () => Boolean(app.getHostCapabilities?.()?.message?.text && typeof app.sendMessage === 'function'),
  send: (text) => app.sendMessage({ role: 'user', content: [{ type: 'text', text }] }, { timeout: 15_000 }),
};
const retryReviewView = retryReview(document.getElementById('retry-review'), chat);
const resultView = document.getElementById('run-result');
const refreshRunButton = document.getElementById('refresh-run');
const stopButton = document.getElementById('stop-run');
const retryButton = document.getElementById('retry-run');
const retryNote = document.getElementById('retry-note');
const stopFeedback = document.getElementById('stop-feedback');
const runConfigSource = document.getElementById('run-config-source');
const choiceHost = document.getElementById('execution-choice');
let choiceToken;
const reportLabels = () => ({ success: t('成功', 'Success'), warning: t('警告', 'Warning'), error: t('错误', 'Error') });
let panel;
let runTicket;
let runExecution;
let lastRunJob;
let hostContext = {};
let panelConversationId;
let toolFinished = false;
let successor;
let retryWithReview = false;
const poll = visiblePoll();
let settingsVisible = false;
let readingPanel = false;
let panelFailures = 0;
let renderedResult;
let generation = 0;
let catalogGeneration = 0;
let confirmedEnabled = false;
let confirmedEngine = 'opencode';
let confirmedDsh = dshSelection();
let confirmedClaude = claudeSelection();
let confirmedModel = '';
let confirmedOutputDirectory = '';
let outputDirectorySupported = false;
let panelReady = false;
let saving = false;
let loadingModels = false;

function applyLanguage(language) {
  languageChoice.value = language === 'en' ? 'en' : 'zh-CN';
  if (locale() === languageChoice.value) return;
  setLanguage(languageChoice.value);
  translateTemplate();
  sessionCard?.relocalize();
  if (lastRunJob) renderRunConfigSource(lastRunJob);
  if (!panel) return;
  harness.relocalize();
  claude.relocalize();
  updates.relocalize();
  modelChoice.relocalize();
  panelTools.relocalize();
}

function applyHostStyle(context) {
  if (context && typeof context === 'object') {
    hostContext = { ...hostContext, ...context };
    if (context.theme) applyDocumentTheme(context.theme);
    if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  }
}

function isAuxPaneContext(context, depth = 0) {
  if (!context || typeof context !== 'object' || depth > 4) return false;
  if (context.auxPane === true || context.aux_pane === true || context.isAuxPane === true) return true;
  for (const key of ['entrypoint', 'entrypointType', 'entrypoint_type', 'container', 'surface', 'pane', 'slot',
    'placement', 'view', 'type', 'mode', 'hostMode', 'location']) {
    if (typeof context[key] === 'string' && context[key].toLowerCase() === 'aux_pane') return true;
  }
  for (const key of ['hostContext', 'context', 'ui', 'metadata', 'meta', 'entrypointInfo']) {
    if (context[key] && typeof context[key] === 'object' && isAuxPaneContext(context[key], depth + 1)) return true;
  }
  return false;
}

function configSourceText(source) {
  if (source === 'once') return t('仅本次执行', 'This run only');
  if (source === 'conversation') return t('会话配置', 'Conversation settings');
  if (source === 'project') return t('项目配置', 'Project settings');
  if (source === 'global') return t('全局默认', 'Global defaults');
  return '';
}

function renderRunConfigSource(job) {
  const label = !panel && job ? configSourceText(job.configSource) : '';
  if (runConfigSource) {
    runConfigSource.textContent = label ? t('配置来源：', 'Config source: ') + label : '';
    runConfigSource.hidden = !label;
    if (label) runConfigSource.dataset.source = job.configSource;
    else delete runConfigSource.dataset.source;
  }
}

function resultLine(text, level) {
  const row = document.createElement('div');
  row.className = 'result-line';
  if (level) {
    row.dataset.level = level;
    const label = document.createElement('span');
    label.className = 'result-label';
    label.textContent = '[' + reportLabels()[level] + ']';
    row.append(label, ' ');
  }
  row.append(text);
  return row;
}

function showPlan({ plan, planOmitted, engine } = {}) {
  let text = '';
  if (planOmitted === true) {
    text = t('已把任务要求交给 ', 'Task requirements sent to ') + engineName(engine) + t('。', '.');
  } else if (typeof plan === 'string') {
    text = plan.trim();
  }
  if (planText.textContent !== text) planText.textContent = text;
  planView.hidden = !text;
}

function resultLines({ engine, status, summary, problem, cleanupWarning, logError, acceptance, reviewOwner, artifacts }) {
  const lines = summary?.split(/\r?\n/).map((line) => {
    const marker = line.match(reportPrefix);
    if (!marker) return resultLine(line);
    const level = reportLevels[marker[1].toUpperCase()];
    const text = line.slice(marker[0].length);
    if (level === 'success' && (reviewOwner || status !== 'done' || acceptance?.status === 'reported')) return resultLine(engineName(engine) + t(' 报告 · ', ' report · ') + text);
    return resultLine(text, level);
  }) ?? [];
  if (reviewOwner && artifacts?.length) {
    lines.unshift(...artifacts.map((file) => resultLine(t('交付文件 · ', 'Output · ') + file)));
  }
  const reason = problem || (status !== 'done' && acceptance?.message);
  if (reason) lines.unshift(resultLine(notice(reason), status === 'unknown' ? 'warning' : 'error'));
  if (cleanupWarning) lines.push(resultLine(cleanupWarning, 'warning'));
  if (logError) lines.push(resultLine(t('记录写入异常。', 'Log write failed. ') + logError, 'warning'));
  return lines;
}

function showStatus(job) {
  const { status, exitCode } = job;
  // A temporary polling failure has no new events. Keep the last known
  // activity visible while the status and retry notice indicate the outage.
  if (!job.retry || job.activity) renderActivity(job);
  const text = (panel && status === 'pending' ? t('暂无记录', 'No tasks yet') : statusLabel(job, labels))
    + (Number.isInteger(exitCode) && (exitCode !== 0 || (status === 'done' && !panel && !job.acceptance)) ? t(' · 退出码 ', ' · Exit code ') + exitCode : '');
  const reason = notice(job.acceptance?.message ?? '');
  if (last.title !== reason) last.title = reason;
  if (last.dataset.assurance !== (job.acceptance?.status ?? '')) last.dataset.assurance = job.acceptance?.status ?? '';
  const badgeState = job.permission ? 'awaiting_confirmation' : status;
  if (last.dataset.state !== badgeState) last.dataset.state = badgeState;
  setText(last, text);
  retryReviewView.show(panel ? undefined : job, runTicket);
  reviewStatus.hidden = Boolean(panel || job.retryOf) || status !== 'done' || job.reviewOwner !== 'antigravity';
  setText(reviewStatus, reviewStatus.hidden ? '' : t('由 Antigravity 在本会话审查', 'Antigravity reviews results in this chat'));
  const fields = [locale(), status, job.engine, job.summary, job.problem, job.cleanupWarning, job.logError,
    job.acceptance?.message, job.reviewOwner, job.artifacts?.join('\n')];
  if (!renderedResult || fields.some((value, i) => value !== renderedResult[i])) {
    renderedResult = fields;
    const lines = resultLines(job);
    resultView.replaceChildren(...lines);
    resultView.hidden = lines.length === 0;
  }
  feedback.hidden = true;
}

function showError(message, status = 'unknown', retry = false) {
  showStatus({ status, retry });
  feedback.textContent = message;
  feedback.dataset.level = status === 'startup_failed' ? 'error' : 'warning';
  feedback.hidden = false;
}

async function request(name, args, options) {
  const result = await app.callServerTool({ name, arguments: args }, options);
  if (result.isError || !result.structuredContent) {
    throw new Error(notice(result.content?.find((item) => item.type === 'text')?.text) ?? t('无法读取执行状态。', 'Could not read task status.'));
  }
  return result.structuredContent;
}

const sessionCard = sessionConfigView({
  request,
  onViewChange(visible) {
    const status = document.getElementById('status-view');
    if (!status) return;
    if (visible) controls.hidden = true;
    status.hidden = visible;
  },
});

// Mirror the selection on the group so a failed save restores the radios.
function displayEngine(value) {
  engineChoice.value = value;
  for (const [id, radio] of engineOptions) radio.checked = id === value;
}

function updatePanelControls() {
  languageChoice.disabled = toggle.disabled = !panelReady || saving;
  modeHint.hidden = !panelReady;
  setText(modeHint, confirmedEnabled ? t('Antigravity 分析和审查，所选引擎负责实施。', 'Antigravity handles analysis and review. The selected engine implements changes.') : t('新任务由 Antigravity 直接处理。', 'Antigravity handles new tasks directly.'));
  permissionChoice.disabled = engineChoice.disabled = !panelReady || saving;
  renderEngineTip('engine-tip', panelReady && engineChoice.value);
  const opencode = panelReady && engineChoice.value === 'opencode';
  document.getElementById('execution-opencode').hidden = !opencode;
  harness.display(panelReady && engineChoice.value === 'dsh', saving);
  claude.display(panelReady && engineChoice.value === 'claude', saving);
  tokenInput.disabled = !panelReady || saving || confirmedTokens == null;
  document.getElementById('execution-token-field').hidden = !panelReady || confirmedTokens == null;
  modelChoice.setDisabled(!opencode || saving || loadingModels);
  refreshModelsButton.disabled = !opencode || saving || loadingModels;
  outputDirectoryInput.disabled = !panelReady || saving || !outputDirectorySupported;
  refreshModelsButton.setAttribute('aria-busy', String(loadingModels));
}

function showSettingsFeedback(element, message, level = '') {
  if (element.textContent !== message) element.textContent = message;
  element.dataset.level = level;
  element.hidden = !message;
}

async function refreshModelCatalog(force = false) {
  if (loadingModels || confirmedEngine !== 'opencode' || !panelReady) return;
  const current = ++catalogGeneration;
  loadingModels = true;
  showSettingsFeedback(modelFeedback, force ? t('正在刷新模型…', 'Refreshing models…') : '');
  updatePanelControls();
  try {
    const catalog = await request('opencode_list_models', { panel, ...(force && { refresh: true }) });
    if (current !== catalogGeneration) return;
    if (!Array.isArray(catalog.models) || catalog.models.some((id) => typeof id !== 'string')) {
      throw new Error(t('模型列表格式有误。', 'Invalid model list.'));
    }
    modelChoice.render(confirmedModel, catalog);
    showSettingsFeedback(modelFeedback, catalog.models.length ? '' : t('OpenCode 暂未列出可用模型。', 'OpenCode has no available models.'));
  } catch (error) {
    if (current !== catalogGeneration) return;
    showSettingsFeedback(modelFeedback, t('读取模型列表失败。', 'Could not load models. ') + (error.message || String(error)), 'error');
  } finally {
    if (current === catalogGeneration) {
      loadingModels = false;
      updatePanelControls();
    }
  }
}

async function refreshPanel(changes = {}) {
  const current = ++generation;
  poll.cancel();
  readingPanel = true;
  let wait = 15_000;
  const { enabled, engine, model, outputDirectory, dshModel, dshEffort, dshTeam, claudeModel, claudeEffort, language } = changes;
  const savingClaude = claudeModel !== undefined || claudeEffort !== undefined;
  const savingDsh = dshModel !== undefined || dshEffort !== undefined || dshTeam !== undefined;
  const tokenKey = outputTokenKey(confirmedEngine);
  const savingTokens = changes[tokenKey] !== undefined;
  saving = Object.keys(changes).length > 0;
  updatePanelControls();
  if (engine !== undefined || savingDsh || savingClaude) showSettingsFeedback(engineFeedback, t('正在保存…', 'Saving…'));
  if (model !== undefined) showSettingsFeedback(modelFeedback, t('正在保存…', 'Saving…'));
  if (savingTokens) showSettingsFeedback(tokenFeedback, t('正在保存…', 'Saving…'));
  if (outputDirectory !== undefined) showSettingsFeedback(outputFeedback, t('正在保存…', 'Saving…'));
  try {
    const state = await request('opencode_switch', { panel, ...changes });
    if (current !== generation) return;
    if ((changes.permissionMode && state.permissionMode !== changes.permissionMode)
      || (language !== undefined && state.language !== language)
      || (engine !== undefined && state.engine !== engine)
      || (dshModel !== undefined && (state.dshModel || null) !== dshModel)
      || (dshEffort !== undefined && (state.dshEffort ?? null) !== dshEffort)
      || (dshTeam !== undefined && (state.dshTeam ?? null) !== dshTeam)
      || (claudeModel !== undefined && (state.claudeModel ?? null) !== claudeModel)
      || (claudeEffort !== undefined && (state.claudeEffort ?? null) !== claudeEffort)
      || (model !== undefined && state.model !== model)
      || (savingTokens && state[tokenKey] !== changes[tokenKey])
      || (outputDirectory !== undefined && state.outputDirectory !== outputDirectory)) {
      throw new Error(t('请重载窗口后重试保存。', 'Reload the window and save again.'));
    }
    applyLanguage(state.language);
    panelFailures = 0;
    if (live.has(state.last?.status) || (state.last?.status === 'unknown' && !state.last.acceptance)) wait = 2500;
    confirmedEnabled = toggle.checked = state.enabled;
    confirmedPermission = permissionChoice.value = state.permissionMode || 'smart';
    if (changes.permissionMode) showSettingsFeedback(permissionFeedback, '');
    showSettingsFeedback(document.getElementById('switch-feedback'), '');
    setText(document.getElementById('plugin-current'), 'v' + (state.pluginVersion || pkg.version));
    const nextEngine = state.engine ?? 'opencode';
    const loadCatalog = !panelReady || confirmedEngine !== nextEngine;
    confirmedEngine = nextEngine;
    displayEngine(nextEngine);
    confirmedModel = state.model ?? confirmedModel;
    confirmedDsh = dshSelection(state);
    harness.render(confirmedDsh);
    const nextClaude = claudeSelection(state);
    if (loadCatalog || savingClaude || !sameClaude(confirmedClaude, nextClaude)) claude.render(nextClaude);
    confirmedClaude = nextClaude;
    if (confirmedEngine === 'claude') void claude.load(panel);
    confirmedTokens = state[outputTokenKey(confirmedEngine)];
    if (loadCatalog || savingTokens || document.activeElement !== tokenInput) {
      tokenInput.value = String(confirmedTokens ?? defaultOutputTokens);
    }
    if (loadCatalog || savingTokens) showSettingsFeedback(tokenFeedback, '');
    panelTools.syncGlobal(confirmedEngine, confirmedModel, confirmedDsh, state);
    if (modelChoice.value() !== confirmedModel) modelChoice.render(confirmedModel);
    if (Object.keys(changes).some((key) => key !== 'language')) panelTools.syncConversation();
    outputDirectorySupported = typeof state.outputDirectory === 'string';
    if (outputDirectorySupported) {
      confirmedOutputDirectory = state.outputDirectory;
      if (outputDirectoryInput.value !== confirmedOutputDirectory &&
          (outputDirectory !== undefined || document.activeElement !== outputDirectoryInput)) {
        outputDirectoryInput.value = confirmedOutputDirectory;
      }
    } else {
      showSettingsFeedback(outputFeedback, t('重载窗口后可设置默认产物目录。', 'Reload the window to set the output folder.'));
    }
    panelReady = true;
    if (loadCatalog) {
      if (confirmedEngine === 'dsh') void harness.load(panel);
      else if (confirmedEngine === 'opencode') void refreshModelCatalog();
    }
    if (engine !== undefined || savingDsh || savingClaude) showSettingsFeedback(engineFeedback, '');
    if (model !== undefined) showSettingsFeedback(modelFeedback, '');
    if (outputDirectory !== undefined) showSettingsFeedback(outputFeedback, '');
    setText(title, t('最近一次执行', 'Latest task') + (state.last ? ' · ' + engineName(state.last.engine) : ''));
    showStatus(state.last ?? { status: 'pending' });
  } catch (error) {
    if (current !== generation) return;
    wait = retryDelay(++panelFailures);
    languageChoice.value = locale();
    toggle.checked = confirmedEnabled;
    displayEngine(confirmedEngine);
    harness.render(confirmedDsh);
    claude.render(confirmedClaude);
    if (modelChoice.value() !== confirmedModel) modelChoice.render(confirmedModel);
    const message = error.message || String(error);
    if (changes.permissionMode) {
      permissionChoice.value = confirmedPermission;
      showSettingsFeedback(permissionFeedback, t('保存失败。', 'Could not save. ') + message, 'error');
    } else if (savingTokens) {
      tokenInput.value = String(confirmedTokens);
      showSettingsFeedback(tokenFeedback, t('保存失败。', 'Could not save. ') + message, 'error');
    } else if (outputDirectory !== undefined) {
      outputDirectoryInput.value = confirmedOutputDirectory;
      showSettingsFeedback(outputFeedback, t('保存失败。', 'Could not save. ') + message, 'error');
    } else if (language !== undefined) showSettingsFeedback(document.getElementById('switch-feedback'),
      t('语言设置未保存。', 'Could not save language. ') + message, 'error');
    else if (engine !== undefined) showSettingsFeedback(engineFeedback, t('引擎切换失败。', 'Could not change engine. ') + message, 'error');
    else if (savingDsh) showSettingsFeedback(engineFeedback, t('Harness 设置未保存。', 'Could not save Harness settings. ') + message, 'error');
    else if (savingClaude) showSettingsFeedback(engineFeedback, t('Claude Code 设置未保存。', 'Could not save Claude Code settings. ') + message, 'error');
    else if (model !== undefined) showSettingsFeedback(modelFeedback, t('保存失败。', 'Could not save. ') + message, 'error');
    else if (enabled !== undefined) showSettingsFeedback(document.getElementById('switch-feedback'), t('模式切换失败。', 'Could not change mode. ') + message, 'error');
    else showError(message);
  } finally {
    if (current === generation) {
      saving = false;
      readingPanel = false;
      updatePanelControls();
      if (settingsVisible) poll.schedule(() => refreshPanel(), wait);
    }
  }
}

function setStopAvailable(available, queued = false) {
  stopButton.hidden = !available;
  stopButton.disabled = !available;
  setText(stopButton, queued ? t('取消排队', 'Cancel queued task') : t('停止执行', 'Stop'));
}

function closeChoice() {
  choiceToken = undefined;
  last.className = '';
  choiceHost.hidden = true;
  choiceHost.replaceChildren();
}

function renderChoice(job) {
  const prompt = job.permission ?? (job.status === 'awaiting_confirmation' && job.choice);
  if (!prompt) return closeChoice();
  const { token, conversationId } = prompt;
  const contextId = hostContext.conversationId || app.getHostContext?.()?.conversationId;
  if (conversationId && contextId && conversationId !== String(contextId).toLowerCase()) {
    closeChoice();
    showError(t('这项任务属于另一个会话，请回到原会话确认。', 'Return to the original chat to confirm this task.'));
    return;
  }
  if (choiceToken === token) return;
  choiceToken = token;
  const ticket = runTicket;
  // Advertise an accessibility anchor only for a live confirmation.
  // The host can replay the original receipt long after the task started.
  last.className = 'agent-bridge-' + ticket;
  if (job.permission) return showPermission(choiceHost, request, { ...job, ticket }, () => {
    if (ticket === runTicket && token === choiceToken) void refreshRun(ticket);
  });
  showExecutionChoice(choiceHost, request, job, () => choiceToken === token && ticket === runTicket, () => {
    closeChoice();
    void refreshRun(ticket);
  });
}

function showRun(job) {
  if (job.language) applyLanguage(job.language);
  lastRunJob = job;
  showPlan(job);
  showStatus(job);
  renderChoice(job);
  renderRunConfigSource(job);
  successor = job.retryTicket;
  retryWithReview = !successor && job.canRetry && job.reviewOwner === 'antigravity' && chat.supported();
  retryButton.hidden = !job.canRetry && !successor;
  retryButton.disabled = false;
  setText(retryButton, retryLabel());
  retryNote.hidden = !job.canRetry || Boolean(successor);
  if (!retryNote.hidden) {
    const ticket = runTicket;
    retryOptions(retryNote, retryButton, job, () => runTicket === ticket && !successor, retryRun, retryWithReview);
  }
  setText(title, job.status === 'awaiting_confirmation' || job.cancelledBeforeStart && !job.pluginVersion
    ? t('本次会话配置', 'Settings for this run')
    : engineName(job.engine) + (job.retryOf ? t(' 重试状态', ' retry status') : t(' 执行状态', ' status')) +
    (job.pluginVersion ? ' · v' + job.pluginVersion : ''));
  const canStop = job.canStop === true && live.has(job.status) && job.status !== 'stopping';
  setStopAvailable(canStop, job.status === 'queued');
  refreshRunButton.hidden = job.status !== 'unknown' || Boolean(job.acceptance);
  if (canStop && job.stopProblem) {
    stopFeedback.textContent = job.stopProblem;
    stopFeedback.hidden = false;
  } else if (!canStop) stopFeedback.hidden = true;
}

function scheduleRunRefresh(target, status, failures = 0) {
  if (!failures && !live.has(status) && status !== 'awaiting_confirmation') return;
  const current = generation;
  const delay = failures ? retryDelay(failures) : status === 'awaiting_confirmation' ? 5000 : 1000;
  poll.schedule(() => {
    if (current === generation) return refreshRun(target, failures);
  }, delay);
}

async function refreshRun(target, failures = 0, visited = new Set()) {
  const current = ++generation;
  poll.cancel();
  refreshRunButton.disabled = true;
  try {
    const job = await request('opencode_job_status', typeof target === 'string' ? { ticket: target } : { execution: target });
    if (current !== generation) return;
    if (job.ticket && typeof target !== 'string') {
      runTicket = job.ticket;
      runExecution = undefined;
    }
    // A remounted card receives the original receipt. Follow existing retry
    // links without issuing another job or posting another chat message.
    if (job.reviewOwner === 'antigravity' && job.retryTicket && !visited.has(job.retryTicket)) {
      visited.add(runTicket);
      runTicket = job.retryTicket;
      return refreshRun(runTicket, 0, visited);
    }
    showRun(job);
    scheduleRunRefresh(runTicket ?? target, job.status, job.retry ? failures + 1 : 0);
  } catch (error) {
    if (current !== generation) return;
    setStopAvailable(false);
    retryButton.hidden = retryNote.hidden = true;
    stopFeedback.hidden = true;
    refreshRunButton.hidden = false;
    showError(t('暂时无法查询任务，将自动重试。', 'Task status unavailable. Retrying automatically. ') + (error.message || String(error)), 'unknown', true);
    scheduleRunRefresh(target, 'unknown', failures + 1);
  } finally {
    if (current === generation) refreshRunButton.disabled = false;
  }
}

function retryLabel() {
  if (successor) return t('查看重试', 'View retry');
  return retryWithReview ? t('重试并审查', 'Retry and review') : t('重试任务', 'Retry');
}

async function retryRun(engine) {
  if (!runTicket || retryButton.hidden || retryButton.disabled) return;
  const current = ++generation;
  poll.cancel();
  retryNote.hidden = true;
  retryButton.disabled = true;
  retryButton.textContent = successor ? t('正在读取…', 'Loading…')
    : lastRunJob?.confirmRetry ? t('待确认', 'Awaiting confirmation') : t('正在重试…', 'Retrying…');
  stopFeedback.hidden = true;
  try {
    const previous = runTicket;
    const retry = successor ? { ticket: successor } : await retryJob(request, previous, engine, retryNote, () => current === generation);
    if (current !== generation) return;
    if (!retry) return showRun(lastRunJob);
    const { ticket } = retry;
    runTicket = ticket;
    successor = undefined;
    retryButton.hidden = retryNote.hidden = true;
    showStatus({ status: 'starting' });
    if (retryWithReview && retry.created && retry.retryOf === previous && retry.reviewOwner === 'antigravity') {
      void retryReviewView.send(ticket);
    }
    await refreshRun(ticket);
  } catch (error) {
    if (current !== generation) return;
    retryButton.textContent = retryLabel();
    retryButton.disabled = false;
    retryNote.hidden = Boolean(successor);
    stopFeedback.textContent = error.message || String(error);
    stopFeedback.hidden = false;
  }
}

async function stopRun() {
  const ticket = runTicket;
  if (!ticket || stopButton.hidden || stopButton.disabled) return;
  const current = ++generation;
  poll.cancel();
  stopButton.disabled = true;
  stopButton.textContent = t('正在停止…', 'Stopping…');
  stopFeedback.hidden = true;
  let status = last.dataset.state;
  try {
    const job = await request('opencode_job_stop', { ticket });
    if (current !== generation) return;
    showRun(job);
    status = job.status;
  } catch (error) {
    if (current !== generation) return;
    setStopAvailable(true, status === 'queued');
    stopFeedback.textContent = t('停止失败。', 'Could not stop the task. ') + (error.message || String(error));
    stopFeedback.hidden = false;
  }
  scheduleRunRefresh(ticket, status);
}

refreshRunButton.addEventListener('click', () => {
  const target = runTicket ?? runExecution;
  if (target && !refreshRunButton.disabled) void refreshRun(target);
});

const panelTools = createPanelTools({
  request, labels, feedback: showSettingsFeedback, resultLines,
  openLink: (url) => app.openLink({ url }),
  chat,
  refreshModels: () => confirmedEngine === 'dsh' ? harness.load(panel, undefined, true)
    : confirmedEngine === 'claude' ? claude.load(panel, undefined, true)
    : confirmedEngine === 'opencode' && refreshModelCatalog(true),
  describeModel: modelChoice.describe,
  onSection(section) {
    settingsVisible = section === 'settings';
    updates.setVisible(settingsVisible);
    poll.cancel();
    if (settingsVisible && !readingPanel) return poll.schedule(() => refreshPanel());
  },
  refreshGlobal: () => refreshPanel(),
});
stopButton.addEventListener('click', stopRun);
retryButton.addEventListener('click', () => retryRun());
languageChoice.addEventListener('change', () => refreshPanel({ language: languageChoice.value }));
permissionChoice.addEventListener('change', () => refreshPanel({ permissionMode: permissionChoice.value }));
toggle.addEventListener('change', () => refreshPanel({ enabled: toggle.checked }));
engineChoice.addEventListener('change', (event) => {
  const engine = event?.target.value ?? engineChoice.value;
  if (engineChoice.disabled || !engineOptions.some(([id]) => id === engine)) return;
  displayEngine(engine);
  return refreshPanel({ engine });
});
refreshModelsButton.addEventListener('click', () => refreshModelCatalog(true));
tokenInput.addEventListener('change', () => {
  if (tokenInput.disabled) return;
  const value = Number(tokenInput.value);
  if (!Number.isSafeInteger(value) || value <= 0) {
    tokenInput.value = String(confirmedTokens);
    return showSettingsFeedback(tokenFeedback, t('请输入正整数。', 'Enter a positive whole number.'), 'error');
  }
  showSettingsFeedback(tokenFeedback, '');
  if (value !== confirmedTokens) return refreshPanel({ [outputTokenKey(confirmedEngine)]: value });
});
tokenInput.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) tokenInput.blur();
});
outputDirectoryInput.addEventListener('change', () => {
  const outputDirectory = outputDirectoryInput.value.trim();
  if (outputDirectory !== confirmedOutputDirectory) void refreshPanel({ outputDirectory });
});
outputDirectoryInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) outputDirectoryInput.blur();
});
app.ontoolinput = ({ arguments: input } = {}) => {
  if (toolFinished || panel || runTicket || runExecution || !Array.isArray(input?.plan?.steps)) return;
  showStatus({ status: 'awaiting_confirmation' });
  if (typeof input.workspace !== 'string' || !input.workspace.trim() ||
      typeof input.requestId !== 'string' || !input.requestId.trim()) return;
  const execution = { workspace: input.workspace, requestId: input.requestId };
  if (input.conversationId) execution.conversationId = input.conversationId;
  runExecution = execution;
  poll.schedule(() => refreshRun(execution));
};
app.ontoolcancelled = () => {
  if (toolFinished || panel) return;
  toolFinished = true;
  closeChoice();
  ++generation;
  poll.cancel();
  refreshRunButton.disabled = false;
  refreshRunButton.hidden = !(runTicket || runExecution);
  showError(t('已取消后台结果回传，可在任务管理查看本机执行状态。', 'Result delivery was cancelled. Check local progress in Tasks.'));
};
app.ontoolresult = (result) => {
  toolFinished = true;
  ++generation;
  ++catalogGeneration;
  poll.cancel();
  const configMeta = result._meta?.opencodeSessionConfig ??
    (result.structuredContent?.sessionToken && result.structuredContent.conversation?.conversationId
      ? result.structuredContent : null);
  if (configMeta) {
    closeChoice();
    panel = undefined;
    runTicket = undefined;
    runExecution = undefined;
    lastRunJob = undefined;
    successor = undefined;
    retryButton.hidden = retryNote.hidden = true;
    refreshRunButton.hidden = true;
    refreshRunButton.disabled = false;
    setStopAvailable(false);
    stopFeedback.hidden = true;
    last.className = '';
    settingsVisible = false;
    readingPanel = saving = loadingModels = false;
    panelFailures = 0;
    harness.reset();
    claude.reset();
    panelTools.reset();
    sessionCard.reset();
    const language = result.structuredContent?.language ?? result._meta?.uiLanguage;
    if (language) applyLanguage(language);
    document.body.dataset.view = 'session-config';
    controls.hidden = true;
    sessionCard.open({
      ...(result.structuredContent ?? {}),
      ...(configMeta.sessionToken && !result.structuredContent?.sessionToken
        ? { sessionToken: configMeta.sessionToken } : {}),
    });
    updates.reset();
    return;
  }
  sessionCard.reset();
  lastRunJob = undefined;
  renderRunConfigSource();
  const previousTicket = runTicket;
  const receipt = ['accepted', 'skipped', 'awaiting_confirmation', 'cancelled'].includes(result.structuredContent?.status)
    ? result.structuredContent : result._meta?.opencodeRun;
  const sameRun = previousTicket && previousTicket === receipt?.ticket;
  runTicket = undefined;
  runExecution = undefined;
  successor = undefined;
  retryButton.hidden = retryNote.hidden = true;
  refreshRunButton.hidden = true;
  refreshRunButton.disabled = false;
  setStopAvailable(false);
  stopFeedback.hidden = true;
  if (!sameRun) {
    closeChoice();
    planView.open = false;
    showPlan();
  }
  panel = result._meta?.opencodePanel;
  settingsVisible = Boolean(panel);
  readingPanel = saving = loadingModels = false;
  panelFailures = 0;
  harness.reset();
  claude.reset();
  panelTools.reset(panel);
  if (result._meta?.uiLanguage) applyLanguage(result._meta.uiLanguage);
  controls.hidden = !panel;
  document.body.dataset.view = panel ? 'panel' : 'conversation';
  if (!sameRun) title.textContent = panel ? t('最近一次执行', 'Latest task') : t('执行状态', 'Task status');
  if (panel) {
    panelReady = false;
    confirmedEngine = 'opencode';
    displayEngine(confirmedEngine);
    confirmedDsh = dshSelection();
    harness.render(confirmedDsh);
    confirmedClaude = claudeSelection();
    confirmedModel = '';
    confirmedEnabled = false;
    confirmedOutputDirectory = '';
    outputDirectorySupported = false;
    toggle.checked = false;
    document.getElementById('plugin-current').textContent = 'v' + pkg.version;
    showStatus({ status: 'pending' });
    confirmedTokens = undefined;
    outputDirectoryInput.value = '';
    showSettingsFeedback(engineFeedback, '');
    showSettingsFeedback(outputFeedback, '');
    modelChoice.render('', { models: [] });
    const host = app.getHostContext?.() ?? hostContext;
    const focus = result._meta?.focusConversationId;
    const contextId = host?.conversationId;
    // Only an explicit conversation ID from this panel can bind it. Never
    // substitute an MCP session, workspace, title, or last active job.
    const conflict = focus && contextId && String(focus).toLowerCase() !== String(contextId).toLowerCase();
    panelConversationId = conflict ? '' : (focus || contextId || '');
    void refreshPanel();
    if (panelConversationId || conflict || isAuxPaneContext(host)) {
      void panelTools.bindConversation(panelConversationId, focus && !conflict ? result._meta.focusWorkspace : '', true);
    }
  } else if (result.isError && !receipt?.ticket) {
    const message = result.content?.find((item) => item.type === 'text')?.text ?? t('执行引擎启动失败。', 'Engine failed to start.');
    showError(notice(message), 'startup_failed');
  } else if (receipt) {
    runTicket = receipt.ticket;
    if (!runTicket || runTicket !== previousTicket) {
      showStatus({ status: receipt.status === 'awaiting_confirmation' ? receipt.status : runTicket ? 'starting' : 'pending' });
    }
    if (runTicket) poll.schedule(() => refreshRun(runTicket));
    else if (receipt.message) {
      feedback.textContent = notice(receipt.message);
      feedback.dataset.level = '';
      feedback.hidden = false;
    }
  } else {
    showError(t('无法读取本次交接的状态。', 'Could not read the handoff status.'));
  }
  updates.reset(panel);
};
app.onteardown = async () => {
  closeChoice();
  retryReviewView.show();
  updates.reset();
  harness.reset();
  claude.reset();
  sessionCard.reset();
  lastRunJob = undefined;
  panelTools.reset();
  ++generation;
  panelConversationId = undefined;
  ++catalogGeneration;
  poll.cancel();
  runTicket = undefined;
  runExecution = undefined;
  return {};
};
app.onhostcontextchanged = context => {
  applyHostStyle(context);
  if (!panel && (lastRunJob?.choice || lastRunJob?.permission) && context && Object.hasOwn(context, 'conversationId')) {
    showStatus(lastRunJob);
    renderChoice(lastRunJob);
  }
  // Context notifications can be partial (for example theme-only).
  if (!panel || !context || !Object.hasOwn(context, 'conversationId')) return;
  const next = context.conversationId || '';
  if (next === panelConversationId) return;
  panelConversationId = next;
  void panelTools.bindConversation(next);
};
app.connect()
  .then(() => {
    const context = app.getHostContext?.();
    if (context) applyHostStyle(context);
  })
  .catch((error) => showError(error.message || String(error)));
