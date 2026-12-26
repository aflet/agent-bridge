import { engineIds, engineName } from './engines.mjs';
import { t, isEnglish } from './i18n.mjs';
import { reviewRequest } from './retry-review.mjs';
import { showExecutionChoice } from './execution-choice-view.mjs';

function control(text, className) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = text;
  return button;
}

// Never offer a switch to an older host that might ignore the engine argument.
export function retryOptions(host, original, job, valid, submit, withReview = false) {
  const hint = document.createElement('span');
  hint.textContent = job.confirmRetry ? t('重试前可重新选择本次配置。请先检查上次留下的改动。',
    'Choose settings before retrying. Check previous changes first.') : t('重试沿用原方案和配置。请先检查上次留下的改动。',
    'Retry uses the original plan and settings. Check previous changes first.');
  const reviewHint = withReview ? t('将向本会话发送重试编号，请 Antigravity 审查，消耗模型用量。',
    'Sends the retry ID to this chat for Antigravity review. Uses model tokens.') : '';
  if (reviewHint) hint.textContent += ' ' + reviewHint;
  host.replaceChildren(hint);
  if (job.confirmRetry) return;
  const targets = Array.isArray(job.retryEngines) ? job.retryEngines : [job.retryEngine];
  const choices = [];
  let pending;
  for (const target of engineIds) {
    if (target === (job.engine ?? 'opencode') || !targets.includes(target)) continue;
    const name = engineName(target);
    const choose = control(t('改用 ' + name + ' 重试', 'Retry with ' + name), 'retry-switch');
    choices.push(choose);
    choose.addEventListener('click', () => {
      if (pending || original.disabled || host.hidden || !valid()) return;
      const confirm = control(withReview ? t('确认重试并审查', 'Confirm retry and review') : t('确认重试', 'Confirm retry'), 'primary');
      const cancel = control(t('取消', 'Cancel'), 'utility');
      const note = document.createElement('span');
      note.textContent = t('仅本次改用 ' + name + '，使用该引擎当前的项目或全局设置。保留原方案和产物目录，不修改默认引擎。',
        'Use ' + name + ' for this retry with its current project or global settings. The plan, output folder and default engine stay unchanged.');
      if (reviewHint) note.textContent += ' ' + reviewHint;
      pending = confirm;
      original.disabled = true;
      host.replaceChildren(note, confirm, cancel);
      cancel.focus();
      function close() {
        if (pending !== confirm || host.hidden || !valid()) return false;
        pending = undefined;
        original.disabled = false;
        host.replaceChildren(hint, ...choices);
        return true;
      }
      confirm.addEventListener('click', () => { if (close()) return submit(target); });
      cancel.addEventListener('click', () => { if (close()) choose.focus(); });
    });
  }
  host.append(...choices);
}

export async function retryJob(request, ticket, engine, host, valid) {
  const retry = await request('opencode_job_retry', { ticket, ...(engine && { engine }) });
  if (retry.status === 'awaiting_confirmation') {
    if (!valid()) return;
    return new Promise(resolve => {
      showExecutionChoice(host, request, retry, valid, result => {
        host.hidden = true;
        host.replaceChildren();
        resolve(result.cancelledBeforeStart ? undefined : result);
      });
    });
  }
  if (!retry.ticket || retry.ticket === ticket || (engine && retry.engine !== engine)) {
    throw new Error(t('未确认重试任务或所选引擎，请先在任务历史中核对结果。', 'Could not confirm the retry or engine. Check task history first.'));
  }
  return retry;
}

export function copyReviewRequest(ticket) {
  const text = reviewRequest(ticket, isEnglish());
  const copy = control(t('复制审查请求', 'Copy review request'), 'utility');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = t('已复制，请粘贴到原会话', 'Copied. Paste in the original chat.');
    } catch {
      const field = document.createElement('textarea');
      field.readOnly = true;
      field.className = 'ai-preview';
      field.value = text;
      field.setAttribute('aria-label', t('复制后粘贴到原会话', 'Copy and paste in the original chat'));
      copy.replaceWith(field);
      field.focus();
      field.select();
    }
  });
  return copy;
}

// A retry starts through the app, outside the original one-shot background
// subscription. Only an explicit chat action may request another subscription.
export function retryReview(host, chat) {
  let active;
  let delivery;
  function render() {
    host.hidden = !active;
    host.replaceChildren();
    if (!active) return;
    const { ticket, returned } = active;
    const state = delivery?.ticket === ticket && delivery.state;
    const note = document.createElement('span');
    host.append(note);
    if (returned) {
      note.textContent = t('Antigravity 已读取重试结果。审查结论见本会话的新回复。',
        'Antigravity retrieved the retry result. Check this chat for the updated review.');
    } else if (state === 'sending') {
      note.textContent = t('正在请求审查重试结果…', 'Requesting review of this retry…');
    } else if (state === 'sent') {
      note.textContent = t('已向本会话发送审查请求，请留意新回复。',
        'Review requested in this chat. Look for a new reply.');
    } else {
      note.textContent = state === 'unknown'
        ? t('未确认是否发送。请先核对会话，避免重复请求。', 'Delivery uncertain. Check this chat before sending again.')
        : state === 'rejected'
          ? t('宿主拒绝了审查请求。重试结果已保留。', 'The host declined the review request. Your retry result is saved.')
          : t('旧结论仅对应上一次执行。补发审查只读取重试结果，会使用模型额度。',
            'The prior review covers the previous attempt. Requesting a review uses model tokens without rerunning the task.');
      if (chat.supported() && !state) {
        const button = control(t('补发审查', 'Request review'), 'primary');
        button.addEventListener('click', () => {
          if (active?.ticket === ticket && !active.returned) return send(ticket);
        });
        host.append(button);
      } else {
        host.append(copyReviewRequest(ticket));
      }
    }
  }
  async function send(ticket) {
    const text = reviewRequest(ticket, isEnglish());
    if (!text || !chat.supported() || delivery?.ticket === ticket) return;
    const pending = { ticket, state: 'sending' };
    delivery = pending;
    render();
    try {
      const result = await chat.send(text);
      pending.state = !result || typeof result !== 'object' ? 'unknown' : result.isError ? 'rejected' : 'sent';
    } catch {
      pending.state = 'unknown';
    }
    if (delivery === pending && active?.ticket === ticket) render();
  }
  return {
    send,
    show(job, ticket) {
      const next = job?.retryOf && job.reviewOwner === 'antigravity' && reviewRequest(ticket)
        ? { ticket, returned: job.reviewReturned } : undefined;
      if (next?.ticket === active?.ticket && next?.returned === active?.returned && host.hidden === !next) return;
      active = next;
      render();
    },
  };
}
