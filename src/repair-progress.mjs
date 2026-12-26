import { formatDuration, setText } from './activity-view.mjs';
import { t } from './i18n.mjs';
import { visiblePoll } from './poll.mjs';

const stages = {
  preparing: ['正在准备本地修复…', 'Preparing the local repair…'],
  installing: ['正在通过 npm 下载并安装程序和依赖…', 'Downloading and installing the CLI and dependencies with npm…'],
  verifying: ['正在验证程序版本和可用性…', 'Checking the CLI version and compatibility…'],
  restoring: ['正在恢复插件使用的程序路径…', 'Restoring the program path for this plugin…'],
  rechecking: ['正在自动复检本机环境…', 'Rechecking the local environment…'],
  idle: ['正在等待修复结果…', 'Waiting for the repair result…'],
  unavailable: ['暂时无法获取进度，仍在等待修复结果。', 'Progress is unavailable. Waiting for the repair result.'],
};

// Only the original repair request can finish the operation. Status reads are
// optional and may be delayed or unavailable on a host with an older server.
export function repairProgress(request) {
  const box = document.getElementById('repair-progress');
  const stage = document.getElementById('repair-stage');
  const hint = document.getElementById('repair-hint');
  const elapsed = document.getElementById('repair-elapsed');
  const clock = visiblePoll();
  const poll = visiblePoll();
  let active;

  function render() {
    setText(stage, t(...stages[active.stage]));
    setText(hint, active.stage === 'installing'
      ? t('首次安装可能需要几分钟，安装后会自动复检。', 'The first install may take a few minutes. A recheck follows automatically.')
      : active.stage === 'unavailable'
        ? t('无需重复点击。修复结束后，这里会显示结果。', 'No need to retry. The result will appear here.')
        : t('可以切换标签页，稍后回到这里查看结果。', 'You can switch tabs and return here for the result.'));
  }

  function tick() {
    setText(elapsed, t('已用 ', 'Elapsed ') + formatDuration(Date.now() - active.started));
    clock.schedule(tick, 1000);
  }

  async function refresh() {
    const run = active;
    if (run.reading) return;
    run.reading = true;
    let next;
    try {
      const result = await request('opencode_repair_status', run.args, { timeout: 5000 });
      next = result.stage;
    } catch { /* A missed update does not mean that the repair failed. */ }
    run.reading = false;
    if (active !== run) return;
    run.stage = typeof next === 'string' && Object.hasOwn(stages, next) ? next : 'unavailable';
    if (run.paused) return;
    render();
    poll.schedule(refresh, run.stage === 'unavailable' ? 10_000 : 2500);
  }

  function start(panel, repair) {
    active = { args: { panel, token: repair.token }, started: Date.now(), stage: 'preparing' };
    setText(document.getElementById('repair-action'), repair.label);
    box.hidden = false;
    render();
    clock.schedule(tick);
    poll.schedule(refresh, 500);
  }

  function pause() {
    if (active) active.paused = true;
    clock.cancel();
    poll.cancel();
  }

  function resume() {
    active.paused = false;
    render();
    clock.schedule(tick);
    poll.schedule(refresh);
  }

  function stop() {
    pause();
    active = undefined;
    box.hidden = true;
  }

  return { start, pause, resume, stop, render, get active() { return Boolean(active); } };
}
