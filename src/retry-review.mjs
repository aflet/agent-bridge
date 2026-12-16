export const reviewHeader = '【Agent Bridge 重试审查】';
export const reviewHeaderEn = '[Agent Bridge retry review]';

// Only the retry ID goes into chat. The read-only result tool supplies the
// evidence, never a plan, command or report interpolated into a user message.
export function reviewRequest(ticket, english) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ticket)) return '';
  return english
    ? reviewHeaderEn + '\nCall opencode_await_result once with ticket ' + ticket +
      '. Review this retry against the original request. Post an updated conclusion in this chat when the result arrives. Do not delegate or run the task again.'
    : reviewHeader + '\n请用重试编号 ' + ticket + ' 调用一次 opencode_await_result。收到结果后，对照原要求在本会话追加更新后的审查结论。不要重新委托或执行任务。';
}
