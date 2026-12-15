import { engineName } from './engines.mjs';
import { t } from './i18n.mjs';

function control(text, className) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = text;
  return button;
}

// Never offer a switch to an older host that might ignore the engine argument.
export function retryOptions(host, original, job, valid, submit) {
  const hint = document.createElement('span');
  hint.textContent = t('重试沿用原方案和配置。请先检查上次留下的改动。',
    'Retry uses the original plan and settings. Check previous changes first.');
  host.replaceChildren(hint);
  const target = job.retryEngine;
  if (target !== (job.engine === 'dsh' ? 'opencode' : 'dsh')) return;

  const name = engineName(target);
  const choose = control(t('改用 ' + name + ' 重试', 'Retry with ' + name), 'retry-switch');
  host.append(choose);
  let pending;
  choose.addEventListener('click', () => {
    if (pending || original.disabled || host.hidden || !valid()) return;
    const confirm = control(t('确认重试', 'Confirm retry'), 'primary');
    const cancel = control(t('取消', 'Cancel'), 'utility');
    const note = document.createElement('span');
    note.textContent = t('仅本次改用 ' + name + '，使用该引擎当前的项目或全局设置。保留原方案和产物目录，不修改默认引擎。',
      'Use ' + name + ' for this retry with its current project or global settings. The plan, output folder and default engine stay unchanged.');
    pending = confirm;
    original.disabled = true;
    host.replaceChildren(note, confirm, cancel);
    cancel.focus();
    function close() {
      if (pending !== confirm || host.hidden || !valid()) return false;
      pending = undefined;
      original.disabled = false;
      host.replaceChildren(hint, choose);
      return true;
    }
    confirm.addEventListener('click', () => { if (close()) return submit(target); });
    cancel.addEventListener('click', () => { if (close()) choose.focus(); });
  });
}

export async function retryJob(request, ticket, engine) {
  const retry = await request('opencode_job_retry', { ticket, ...(engine && { engine }) });
  if (!retry.ticket || retry.ticket === ticket || (engine && retry.engine !== engine)) {
    throw new Error(t('未确认重试任务或所选引擎，请先在任务历史中核对结果。', 'Could not confirm the retry or engine. Check task history first.'));
  }
  return retry.ticket;
}
