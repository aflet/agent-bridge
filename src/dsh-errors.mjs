import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';

export function dshMissingCredential(officialKey = false) {
  const issue = officialKey
    ? 'DeepSeek 官方接口缺少 DEEPSEEK_API_KEY。'
    : '当前供应商缺少凭据。';
  return 'MISSING_CREDENTIAL · ' + issue + '请在本机配置后重启宿主再重试，或改用已配置的执行引擎。';
}

// Only known provider codes and fixed guidance leave the worker. Raw error
// messages can include request headers, environment values or provider URLs.
const advice = new Map([
  [['INVALID_CREDENTIAL', 'AUTH', 'HTTP_401'], '供应商认证失败，请检查当前凭据是否有效。'],
  [['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID'], '当前供应商需要重新登录，请检查 Harness 的账号授权。'],
  [['NO_CREDENTIAL_STORE'], '当前供应商的凭据存储不可用，请检查 Harness 的 headless 配置。'],
  [['HTTP_403'], '供应商拒绝访问，请检查账号和模型权限。'],
  [['QUOTA', 'ACCOUNT_QUOTA', 'HTTP_402'], '可用额度或余额不足，请检查当前供应商的用量和额度。'],
  [['RATE_LIMIT', 'HTTP_429'], '供应商限制了请求频率，请稍后重试或降低并发数。'],
  [['TIMEOUT', 'HTTP_408', 'HTTP_504'], '请求超时，请检查网络和代理设置后重试。'],
  [['TRANSPORT', 'STREAM_CLOSED'], '模型连接失败或中断，请检查网络、代理和服务地址。'],
  [['SERVER', 'HTTP_500', 'HTTP_502', 'HTTP_503'], '模型服务暂时异常，请稍后重试。'],
  [['UNKNOWN_MODEL', 'MODEL_UNSUPPORTED', 'NO_ADAPTER'], '当前模型不可用，请检查 Harness 的供应商和模型设置。'],
  [['UNSUPPORTED_REASONING_EFFORT'], '模型不支持所选推理等级，请调整等级后重试。'],
  [['CONTEXT_WINDOW_EXCEEDED'], '超出模型上下文长度，请缩短任务或选用更大上下文的模型。'],
  [['INVALID_CONFIG'], 'Harness 配置无效，请检查 headless 配置。'],
  [['CLIENT_UPGRADE_REQUIRED'], '供应商要求升级 Harness，请更新 CLI 后重试。'],
  [['CONTENT_REFUSED'], '供应商拒绝了请求内容，请检查任务要求。'],
].flatMap(([codes, detail]) => codes.map(code => [code, detail])));

// The normal stream carries reason.error.code. Older launchers may only
// produce a top-level error message or "dsh: CODE: message" on stderr.
function issueCode(code, text) {
  if (advice.has(code) || code === 'MISSING_CREDENTIAL') return code;
  const prefix = text.match(/^[ \t]*(?:dsh:[ \t]*)?([A-Z][A-Z0-9_]+)(?=[:\s]|$)/m)?.[1];
  if (advice.has(prefix)) return prefix;
  if (/\b(?:no API key|no credential|missing API key|MISSING_CREDENTIAL)\b/i.test(text)) return 'MISSING_CREDENTIAL';
  if (/\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|request timed out)\b/i.test(text)) return 'TIMEOUT';
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed)\b/i.test(text)) return 'TRANSPORT';
  const status = text.match(/\bHTTP(?:\/[\d.]+)?\s+([45]\d\d)\b/i)?.[1];
  return status ? 'HTTP_' + status : '';
}

export function dshIssue(error) {
  const text = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : '';
  const code = issueCode(error?.code, text);
  if (code === 'MISSING_CREDENTIAL') {
    return dshMissingCredential(/\bdeepseek-official\b/i.test(text) && /\bDEEPSEEK_API_KEY\b/.test(text));
  }
  return advice.has(code) ? code + ' · ' + advice.get(code) : '';
}

// Keep ordinary JSONL lines (including tool evidence) intact. Error envelopes
// are duplicated across turn_end, final and stderr, with arbitrary payloads.
export function dshLogLine(event, line) {
  if (event.type === 'error') {
    return JSON.stringify({ type: 'error', message: dshIssue(event.error) || dshIssue(event) || '执行异常。' });
  }
  if ((event.type === 'status' || event.type === 'final') && (event.reason?.kind === 'error' || event.reason?.error)) {
    const message = dshIssue(event.reason.error) || '模型请求失败。';
    return JSON.stringify({ type: event.type, ...(event.phase === 'turn_end' && { phase: 'turn_end' }),
      reason: { kind: 'error', error: { message } } });
  }
  return line;
}

const recent = new Map();

// v4.2.0 kept only the generic reason in result.json. Recover a matching final
// from a small log tail, without rewriting records or returning log contents.
export function legacyDshIssue(job, state) {
  if (job.engine !== 'dsh' || job.pluginVersion !== '4.2.0' || state.status !== 'failed' ||
      state.problem !== 'DeepSeek Harness · 任务未完成，结束原因 error。' ||
      typeof state.session !== 'string' || !state.session) return '';
  try {
    if (!lstatSync(job.directory).isDirectory()) return '';
    const info = lstatSync(job.logPath);
    if (!info.isFile() || !info.size) return '';
    const key = [job.logPath, state.session, info.ino, info.mtimeMs, info.size].join('\0');
    if (recent.has(key)) return recent.get(key);
    const fd = openSync(job.logPath, 'r');
    let tail;
    try {
      const current = fstatSync(fd);
      if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev) return '';
      const buffer = Buffer.alloc(Math.min(info.size, 8192));
      const length = readSync(fd, buffer, 0, buffer.length, info.size - buffer.length);
      tail = buffer.toString('utf8', 0, length).split(/\r?\n/);
      if (info.size > buffer.length) tail.shift();
    } finally { closeSync(fd); }
    let message = '';
    for (const line of tail.reverse()) {
      if (!line.startsWith('{')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type !== 'final') continue;
      if (event.sessionId === state.session && event.reason?.kind === 'error') {
        const detail = dshIssue(event.reason.error);
        if (detail) message = 'DeepSeek Harness · ' + detail;
      }
      break;
    }
    if (recent.size >= 64) recent.delete(recent.keys().next().value);
    recent.set(key, message);
    return message;
  } catch { return ''; } // Missing, rotated or unreadable logs are optional.
}
