import { existsSync, linkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readJson, writeWorkerJson } from './jobs.mjs';
import { inScope, localPath } from './working-paths.mjs';
import { writesTestCode } from '../skills/opencode-execute/guard/test-writes.mjs';

const pendingFile = directory => path.join(directory, 'permission.json');
const decisionFile = (directory, token) => path.join(directory, 'permission-' + token + '.json');
const cancelled = { outcome: { outcome: 'cancelled' } };
const selected = option => ({ outcome: { outcome: 'selected', optionId: option.optionId } });
const secret = /(?:\b(?:bearer|token|secret|password|api[ _-]?key|authorization)\b|(?:sk-|ghp_|github_pat_)[\w-]{8,}|:\/\/[^/\s]*@)/i;
const sensitive = /(?:^|[\\/])(?:\.[^\\/]+|credentials?|secrets?|id_[a-z0-9_]+|AppData(?![\\/]Local[\\/]Temp[\\/])|Windows|ProgramData)(?:[.\\/]|$)|\.(?:pem|key|pfx|kdbx|p12)$/i;

// Harness emits generic "other" tool events. Keep the original arguments
// for guard checks and recognize only known file and command operations.
function operation(call, engine) {
  if (engine !== 'dsh' || call.kind !== 'other') return call;
  const name = call.title?.toLowerCase();
  const kind = name === 'str_replace_editor' ? (call.rawInput?.command === 'view' ? 'read' : 'edit')
    : ['pwsh', 'powershell', 'bash', 'shell'].includes(name) ? 'execute'
    : ['read', 'read_file'].includes(name) ? 'read'
    : ['write', 'write_file', 'edit'].includes(name) ? 'edit'
    : ['grep', 'glob'].includes(name) ? 'search' : 'other';
  return { ...call, kind };
}

function display(value) {
  if (typeof value !== 'string' || secret.test(value)) return '';
  return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 320);
}

// A location alone is not proof of a read. Only a single structured, existing,
// non-sensitive file is eligible for reuse. Never cache writes, searches or shells.
function readKey(call) {
  const input = call.rawInput;
  const view = call.title === 'str_replace_editor' && input?.command === 'view';
  const keys = view ? ['path', 'command', 'view_range'] : ['file_path', 'filePath', 'path', 'offset', 'limit', 'pages'];
  if (call.kind !== 'read' || !input || typeof input !== 'object' ||
      Object.keys(input).some(key => !keys.includes(key))) return;
  const tool = call._meta?.claudeCode?.toolName;
  if (tool && tool.toLowerCase() !== 'read') return;
  const paths = [input.file_path, input.filePath, input.path].filter(value => value !== undefined);
  if (paths.length !== 1 || !localPath(paths[0]) || sensitive.test(paths[0])) return;
  try {
    const file = realpathSync.native(paths[0]);
    if (!localPath(file) || sensitive.test(file) || !statSync(file).isFile() ||
        call.locations?.some(loc => !localPath(loc.path) || realpathSync.native(loc.path) !== file)) return;
    return file;
  } catch { /* A nonexistent file cannot receive a reusable grant. */ }
}

function describe(call, job) {
  const input = call.rawInput ?? {};
  const kind = call.kind || 'other';
  const paths = [...new Set([input.file_path, input.filePath, input.path, input.cwd, input.workdir, input.directory,
    ...(Array.isArray(input.patterns) ? input.patterns : []),
    ...(call.locations ?? []).map(loc => loc.path)].filter(value => typeof value === 'string' && value))];
  const command = call.title === 'str_replace_editor' ? ''
    : input.command ?? input.cmd ?? (kind === 'execute' && typeof input === 'string' ? input : '');
  const text = Array.isArray(command) ? JSON.stringify(command) : command;
  const title = display(call.title);
  const reason = display(input.description ?? input.reason);
  // Fail closed on truncated, obscured or credential-bearing commands.
  if (typeof text !== 'string' || text.length > 8192 || /[\p{Cf}\0]/u.test(text) || secret.test(text)
      || paths.length > 24 || paths.some(file => /[\p{Cc}\p{Cf}]/u.test(file) || file.length > 2048 || secret.test(file))) return;
  if (!title && !paths.length && !text) return;
  if (kind === 'execute' && !text && (!title || /^(?:pwsh|powershell|shell|bash|execute)$/i.test(title))) return;
  return { kind, title, reason, command: text, paths, workspace: job.workspace };
}

export function pendingPermission(directory) {
  try {
    const file = pendingFile(directory);
    if (!existsSync(file) || existsSync(path.join(directory, 'result.json')) || existsSync(path.join(directory, 'stop.request'))) return;
    const request = readJson(file);
    if (request.expiresAt > Date.now() && !existsSync(decisionFile(directory, request.token))) return request;
  } catch { /* No usable request during teardown. */ }
}

// Publish a fully written answer once, even when two MCP processes race.
// A new operation has a different nonce and cannot consume a previous answer.
export function decidePermission(job, { token, decision, conversationId }) {
  const current = pendingPermission(job.directory);
  if (!current || current.token !== token || (job.conversationId ?? '') !== (conversationId ?? '') ||
      (decision === 'task' && !current.reusable)) throw new Error('授权已处理、已失效或不属于当前会话。');
  const answer = decisionFile(job.directory, token);
  // Share the exclusive staging name across windows. The worker can consume
  // and remove the first answer while a second window is still submitting.
  const staging = answer + '.tmp';
  try {
    writeFileSync(staging, JSON.stringify({ token, decision }), { flag: 'wx' });
    try {
      if (pendingPermission(job.directory)?.token !== token) throw new Error();
      linkSync(staging, answer);
    } finally { rmSync(staging, { force: true }); }
  } catch { throw new Error('未能提交授权，请刷新确认当前请求。'); }
}

export function permissionController(job, { lifetime = 300_000 } = {}) {
  const allowed = new Set();
  let tail = Promise.resolve();
  let problem = '';
  async function handle({ toolCall, options }, signal) {
    if (signal.aborted || !job.directory || existsSync(job.stopRequest)) return cancelled;
    const accept = options.filter(option => option.kind === 'allow_once');
    const reject = options.find(option => option.kind === 'reject_once');
    const call = operation(toolCall, job.engine);
    const info = describe(call, job);
    const deny = why => {
      const target = info?.paths[0];
      problem = why + (target ? ' · ' + target : '') + '。请检查工作目录和权限模式 · ' + job.workspace;
      return reject ? selected(reject) : cancelled;
    };
    if (job.permissionMode === 'strict') return deny('严格模式已拒绝额外授权');
    if (accept.length !== 1) return deny('执行器没有提供唯一的单次允许选项');
    if (!info) return deny('权限请求包含敏感内容或无法完整展示');
    const guardTool = call.title === 'str_replace_editor' ? call.title : info.command ? 'shell' : call.kind;
    if (job.noTestCode && writesTestCode(guardTool, call.rawInput, job.scratch)) {
      return deny('已拦截禁止的测试代码操作');
    }
    const key = readKey(call);
    const smart = job.permissionMode === 'smart';
    if (smart && key && (inScope(job, key) || allowed.has(key))) return selected(accept[0]);
    const token = randomUUID();
    const expiresAt = Date.now() + lifetime;
    const reusable = Boolean(smart && key);
    const file = pendingFile(job.directory);
    const answer = decisionFile(job.directory, token);
    writeWorkerJson(file, { ...info, token, expiresAt, reusable, conversationId: job.conversationId });
    try {
      while (!signal.aborted && !existsSync(job.stopRequest)) {
        if (Date.now() >= expiresAt) return deny('等待权限确认超时，已拒绝本次操作');
        if (existsSync(answer)) {
          const response = readJson(answer);
          if (response.token !== token || !['once', 'task'].includes(response.decision)) return deny('用户已拒绝本次操作');
          if (key && readKey(call) !== key) return deny('文件指向已变更');
          if (response.decision === 'task') {
            if (!reusable) return deny('此操作只支持单次确认');
            allowed.add(key);
          }
          return selected(accept[0]);
        }
        await delay(150, undefined, { signal }).catch(() => {});
      }
      return cancelled;
    } finally {
      for (const target of [file, answer]) {
        try { rmSync(target, { force: true }); } catch { /* Expiry and result checks invalidate a stale file. */ }
      }
    }
  }
  return {
    request(params, signal) {
      const result = tail.then(() => handle(params, signal)).catch(() => {
        problem = '未能处理权限请求，已拒绝本次操作。';
        return cancelled;
      });
      tail = result;
      return result;
    },
    settled: () => tail,
    problem: () => problem,
  };
}
