import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { renderActivity, labels, live, setText, statusLabel } from './activity-view.mjs';
import { retryDelay, visiblePoll } from './poll.mjs';
import { createPanelTools } from './panel.mjs';
import { modelPicker } from './model-view.mjs';
import { reportLevels, reportPrefix } from './report.mjs';
import { engineName } from './engines.mjs';
import { dshPicker, dshSelection } from './dsh-view.mjs';

const app = new App({ name: 'Agent Bridge', version: '4.2.0' });
const toggle = document.getElementById('auto-execute');
const modeHint = document.getElementById('hint');
const engineChoice = document.getElementById('execution-engine');
const engineFeedback = document.getElementById('engine-feedback');
const harness = dshPicker('execution', refreshPanel);
const modelChoice = modelPicker({
  onChange: (model) => refreshPanel({ model }),
});
const refreshModelsButton = document.getElementById('refresh-models');
const modelFeedback = document.getElementById('model-feedback');
const outputDirectoryInput = document.getElementById('output-directory');
const outputFeedback = document.getElementById('output-feedback');
const last = document.getElementById('last');
const feedback = document.getElementById('feedback');
const controls = document.getElementById('panel-controls');
const title = document.getElementById('status-title');
const planView = document.getElementById('handoff-plan');
const planText = document.getElementById('handoff-plan-text');
const reviewStatus = document.getElementById('review-status');
const resultView = document.getElementById('run-result');
const refreshRunButton = document.getElementById('refresh-run');
const stopButton = document.getElementById('stop-run');
const retryButton = document.getElementById('retry-run');
const retryNote = document.getElementById('retry-note');
const stopFeedback = document.getElementById('stop-feedback');
const reportLabels = { success: '成功', warning: '警告', error: '错误' };
let panel;
let runTicket;
let runExecution;
let toolFinished = false;
let successor;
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
let confirmedModel = '';
let confirmedOutputDirectory = '';
let outputDirectorySupported = false;
let panelReady = false;
let saving = false;
let loadingModels = false;

function applyHostStyle({ theme, styles } = {}) {
  if (theme) applyDocumentTheme(theme);
  if (styles?.variables) applyHostStyleVariables(styles.variables);
}

function resultLine(text, level) {
  const row = document.createElement('div');
  row.className = 'result-line';
  if (level) {
    row.dataset.level = level;
    const label = document.createElement('span');
    label.className = 'result-label';
    label.textContent = '[' + reportLabels[level] + ']';
    row.append(label, ' ');
  }
  row.append(text);
  return row;
}

function showPlan({ plan, planOmitted, engine } = {}) {
  let text = '';
  if (planOmitted === true) {
    text = '已把任务要求交给 ' + engineName(engine) + '。';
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
    if (level === 'success' && (reviewOwner || status !== 'done' || acceptance?.status === 'reported')) return resultLine(engineName(engine) + ' 报告 · ' + text);
    return resultLine(text, level);
  }) ?? [];
  if (reviewOwner && artifacts?.length) {
    lines.unshift(...artifacts.map((file) => resultLine('交付文件 · ' + file)));
  }
  const reason = problem || (status !== 'done' && acceptance?.message);
  if (reason) lines.unshift(resultLine(reason, status === 'unknown' ? 'warning' : 'error'));
  if (cleanupWarning) lines.push(resultLine(cleanupWarning, 'warning'));
  if (logError) lines.push(resultLine('记录写入异常。' + logError, 'warning'));
  return lines;
}

function showStatus(job) {
  const { status, exitCode } = job;
  renderActivity(job);
  const text = (panel && status === 'pending' ? '暂无记录' : statusLabel(job, labels))
    + (Number.isInteger(exitCode) && (exitCode !== 0 || (!panel && !job.acceptance)) ? ' · 退出码 ' + exitCode : '');
  if (last.title !== (job.acceptance?.message ?? '')) last.title = job.acceptance?.message ?? '';
  if (last.dataset.assurance !== (job.acceptance?.status ?? '')) last.dataset.assurance = job.acceptance?.status ?? '';
  if (last.dataset.state !== status) last.dataset.state = status;
  setText(last, text);
  reviewStatus.hidden = Boolean(panel) || status !== 'done' || job.reviewOwner !== 'antigravity';
  setText(reviewStatus, reviewStatus.hidden ? '' : '由 Antigravity 在本会话审查');
  const fields = [status, job.engine, job.summary, job.problem, job.cleanupWarning, job.logError,
    job.acceptance?.message, job.reviewOwner, job.artifacts?.join('\n')];
  if (!renderedResult || fields.some((value, i) => value !== renderedResult[i])) {
    renderedResult = fields;
    const lines = resultLines(job);
    resultView.replaceChildren(...lines);
    resultView.hidden = lines.length === 0;
  }
  feedback.hidden = true;
}

function showError(message, status = 'unknown') {
  showStatus({ status });
  feedback.textContent = message;
  feedback.dataset.level = status === 'startup_failed' ? 'error' : 'warning';
  feedback.hidden = false;
}

async function request(name, args, options) {
  const result = await app.callServerTool({ name, arguments: args }, options);
  if (result.isError || !result.structuredContent) {
    throw new Error(result.content?.find((item) => item.type === 'text')?.text ?? '无法读取执行状态。');
  }
  return result.structuredContent;
}

function updatePanelControls() {
  toggle.disabled = !panelReady || saving;
  modeHint.hidden = !panelReady;
  setText(modeHint, confirmedEnabled ? 'Antigravity 编排和审查，所选引擎后台执行。' : '新任务由 Antigravity 直接处理。');
  engineChoice.disabled = !panelReady || saving;
  const opencode = panelReady && engineChoice.value === 'opencode';
  document.getElementById('execution-opencode').hidden = !opencode;
  harness.display(panelReady && engineChoice.value === 'dsh', saving);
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
  showSettingsFeedback(modelFeedback, force ? '正在刷新模型…' : '');
  updatePanelControls();
  try {
    const catalog = await request('opencode_list_models', { panel, ...(force && { refresh: true }) });
    if (current !== catalogGeneration) return;
    if (!Array.isArray(catalog.models) || catalog.models.some((id) => typeof id !== 'string')) {
      throw new Error('模型列表格式有误。');
    }
    modelChoice.render(confirmedModel, catalog);
    showSettingsFeedback(modelFeedback, catalog.models.length ? '' : 'OpenCode 暂未列出可用模型。');
  } catch (error) {
    if (current !== catalogGeneration) return;
    showSettingsFeedback(modelFeedback, '读取模型列表失败。' + (error.message || String(error)), 'error');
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
  const { enabled, engine, model, outputDirectory, dshEffort, dshTeam } = changes;
  const savingDsh = dshEffort !== undefined || dshTeam !== undefined;
  saving = savingDsh || enabled !== undefined || engine !== undefined || model !== undefined || outputDirectory !== undefined;
  updatePanelControls();
  if (engine !== undefined || savingDsh) showSettingsFeedback(engineFeedback, '正在保存…');
  if (model !== undefined) showSettingsFeedback(modelFeedback, '正在保存…');
  if (outputDirectory !== undefined) showSettingsFeedback(outputFeedback, '正在保存…');
  try {
    const state = await request('opencode_switch', { panel, ...changes });
    if (current !== generation) return;
    if ((engine !== undefined && state.engine !== engine)
      || (dshEffort !== undefined && (state.dshEffort ?? null) !== dshEffort)
      || (dshTeam !== undefined && (state.dshTeam ?? null) !== dshTeam)
      || (model !== undefined && state.model !== model)
      || (outputDirectory !== undefined && state.outputDirectory !== outputDirectory)) {
      throw new Error('请重载窗口后重试保存。');
    }
    panelFailures = 0;
    if (live.has(state.last?.status) || (state.last?.status === 'unknown' && !state.last.acceptance)) wait = 2500;
    confirmedEnabled = toggle.checked = state.enabled;
    showSettingsFeedback(document.getElementById('switch-feedback'), '');
    setText(document.getElementById('plugin-version'), state.pluginVersion ? 'v' + state.pluginVersion : '版本未报告');
    const nextEngine = state.engine ?? 'opencode';
    const loadCatalog = nextEngine === 'opencode' && (!panelReady || confirmedEngine !== nextEngine);
    confirmedEngine = engineChoice.value = nextEngine;
    confirmedModel = state.model ?? confirmedModel;
    confirmedDsh = dshSelection(state);
    harness.render(confirmedDsh);
    panelTools.setGlobalSelection(confirmedEngine, confirmedModel, confirmedDsh);
    if (modelChoice.value() !== confirmedModel) modelChoice.render(confirmedModel);
    outputDirectorySupported = typeof state.outputDirectory === 'string';
    if (outputDirectorySupported) {
      confirmedOutputDirectory = state.outputDirectory;
      if (outputDirectoryInput.value !== confirmedOutputDirectory &&
          (outputDirectory !== undefined || document.activeElement !== outputDirectoryInput)) {
        outputDirectoryInput.value = confirmedOutputDirectory;
      }
    } else {
      showSettingsFeedback(outputFeedback, '重载窗口后可设置默认产物目录。');
    }
    panelReady = true;
    if (loadCatalog) void refreshModelCatalog();
    if (engine !== undefined || savingDsh) showSettingsFeedback(engineFeedback, '');
    if (model !== undefined) showSettingsFeedback(modelFeedback, '');
    if (outputDirectory !== undefined) showSettingsFeedback(outputFeedback, '');
    setText(title, '最近一次执行' + (state.last ? ' · ' + engineName(state.last.engine) : ''));
    showStatus(state.last ?? { status: 'pending' });
  } catch (error) {
    if (current !== generation) return;
    wait = retryDelay(++panelFailures);
    toggle.checked = confirmedEnabled;
    engineChoice.value = confirmedEngine;
    harness.render(confirmedDsh);
    if (modelChoice.value() !== confirmedModel) modelChoice.render(confirmedModel);
    const message = error.message || String(error);
    if (outputDirectory !== undefined) {
      outputDirectoryInput.value = confirmedOutputDirectory;
      showSettingsFeedback(outputFeedback, '保存失败。' + message, 'error');
    } else if (engine !== undefined) showSettingsFeedback(engineFeedback, '引擎切换失败。' + message, 'error');
    else if (savingDsh) showSettingsFeedback(engineFeedback, 'Harness 设置未保存。' + message, 'error');
    else if (model !== undefined) showSettingsFeedback(modelFeedback, '保存失败。' + message, 'error');
    else if (enabled !== undefined) showSettingsFeedback(document.getElementById('switch-feedback'), '模式切换失败。' + message, 'error');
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
  setText(stopButton, queued ? '取消排队' : '停止执行');
}

function showRun(job) {
  showPlan(job);
  showStatus(job);
  successor = job.retryTicket;
  retryButton.hidden = !job.canRetry && !successor;
  retryButton.disabled = false;
  setText(retryButton, successor ? '查看重试' : '重试任务');
  retryNote.hidden = !job.canRetry;
  setText(title, engineName(job.engine) + (job.retryOf ? ' 重试状态' : ' 执行状态') +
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
  if (!failures && !live.has(status)) return;
  const current = generation;
  const delay = failures ? retryDelay(failures) : 1000;
  poll.schedule(() => {
    if (current === generation) return refreshRun(target, failures);
  }, delay);
}

async function refreshRun(target, failures = 0) {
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
    showRun(job);
    scheduleRunRefresh(runTicket ?? target, job.status, job.retry ? failures + 1 : 0);
  } catch (error) {
    if (current !== generation) return;
    setStopAvailable(false);
    retryButton.hidden = retryNote.hidden = true;
    stopFeedback.hidden = true;
    refreshRunButton.hidden = false;
    showError('暂时无法查询任务，将自动重试。' + (error.message || String(error)));
    scheduleRunRefresh(target, 'unknown', failures + 1);
  } finally {
    if (current === generation) refreshRunButton.disabled = false;
  }
}

async function retryRun() {
  if (!runTicket || retryButton.hidden || retryButton.disabled) return;
  const current = ++generation;
  poll.cancel();
  retryButton.disabled = true;
  retryButton.textContent = successor ? '正在读取…' : '正在重试…';
  stopFeedback.hidden = true;
  try {
    const ticket = successor || (await request('opencode_job_retry', { ticket: runTicket })).ticket;
    if (current !== generation) return;
    runTicket = ticket;
    successor = undefined;
    retryButton.hidden = retryNote.hidden = true;
    showStatus({ status: 'starting' });
    await refreshRun(ticket);
  } catch (error) {
    if (current !== generation) return;
    retryButton.textContent = successor ? '查看重试' : '重试任务';
    retryButton.disabled = false;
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
  stopButton.textContent = '正在停止…';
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
    stopFeedback.textContent = '停止失败。' + (error.message || String(error));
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
  refreshModels: () => refreshModelCatalog(true),
  describeModel: modelChoice.describe,
  onSection(section) {
    settingsVisible = section === 'settings';
    poll.cancel();
    if (settingsVisible && !readingPanel) return poll.schedule(() => refreshPanel());
  },
});
stopButton.addEventListener('click', stopRun);
retryButton.addEventListener('click', retryRun);
toggle.addEventListener('change', () => refreshPanel({ enabled: toggle.checked }));
engineChoice.addEventListener('change', () => refreshPanel({ engine: engineChoice.value }));
refreshModelsButton.addEventListener('click', () => refreshModelCatalog(true));
outputDirectoryInput.addEventListener('change', () => {
  const outputDirectory = outputDirectoryInput.value.trim();
  if (outputDirectory !== confirmedOutputDirectory) void refreshPanel({ outputDirectory });
});
outputDirectoryInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) outputDirectoryInput.blur();
});
app.ontoolinput = ({ arguments: input } = {}) => {
  if (toolFinished || panel || runTicket || runExecution || !Array.isArray(input?.plan?.steps)) return;
  showStatus({ status: 'starting' });
  if (typeof input.workspace !== 'string' || !input.workspace.trim() ||
      typeof input.requestId !== 'string' || !input.requestId.trim()) return;
  const execution = { workspace: input.workspace, requestId: input.requestId };
  runExecution = execution;
  poll.schedule(() => refreshRun(execution));
};
app.ontoolcancelled = () => {
  if (toolFinished || panel) return;
  toolFinished = true;
  ++generation;
  poll.cancel();
  refreshRunButton.disabled = false;
  refreshRunButton.hidden = !(runTicket || runExecution);
  showError('已取消后台结果回传，可在任务管理查看本机执行状态。');
};
app.ontoolresult = (result) => {
  toolFinished = true;
  ++generation;
  ++catalogGeneration;
  poll.cancel();
  const previousTicket = runTicket;
  const receipt = result.structuredContent?.status === 'accepted' || result.structuredContent?.status === 'skipped'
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
    planView.open = false;
    document.getElementById('run-activity').open = false;
    showPlan();
  }
  panel = result._meta?.opencodePanel;
  settingsVisible = Boolean(panel);
  readingPanel = saving = loadingModels = false;
  panelFailures = 0;
  panelTools.reset(panel);
  controls.hidden = !panel;
  document.body.dataset.view = panel ? 'panel' : 'conversation';
  if (!sameRun) title.textContent = panel ? '最近一次执行' : '执行状态';
  if (panel) {
    panelReady = false;
    confirmedEngine = engineChoice.value = 'opencode';
    confirmedDsh = dshSelection();
    harness.render(confirmedDsh);
    confirmedModel = '';
    confirmedEnabled = false;
    confirmedOutputDirectory = '';
    outputDirectorySupported = false;
    toggle.checked = false;
    document.getElementById('plugin-version').textContent = '';
    showStatus({ status: 'pending' });
    outputDirectoryInput.value = '';
    showSettingsFeedback(engineFeedback, '');
    showSettingsFeedback(outputFeedback, '');
    modelChoice.render('', { models: [] });
    void refreshPanel();
  } else if (result.isError && !receipt?.ticket) {
    const message = result.content?.find((item) => item.type === 'text')?.text ?? '执行引擎启动失败。';
    showError(message, 'startup_failed');
  } else if (receipt) {
    runTicket = receipt.ticket;
    if (!runTicket || runTicket !== previousTicket) showStatus({ status: runTicket ? 'starting' : 'pending' });
    if (runTicket) poll.schedule(() => refreshRun(runTicket));
    else if (receipt.message) {
      feedback.textContent = receipt.message;
      feedback.dataset.level = '';
      feedback.hidden = false;
    }
  } else {
    showError('无法读取本次交接的状态。');
  }
};
app.onteardown = async () => {
  panelTools.reset();
  ++generation;
  ++catalogGeneration;
  poll.cancel();
  runTicket = undefined;
  runExecution = undefined;
  return {};
};
app.onhostcontextchanged = applyHostStyle;
app.connect()
  .then(() => applyHostStyle(app.getHostContext()))
  .catch((error) => showError(error.message || String(error)));
