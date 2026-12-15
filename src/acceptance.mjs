import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { toolExitCode } from './progress.mjs';
import { engineName } from './engines.mjs';

export const failed = (message) => ({ status: 'failed', message });
export const unverified = (message) => ({ status: 'unverified', message });
const passed = (message) => ({ status: 'passed', message });
const reported = (message) => ({ status: 'reported', message });
const maxFile = 4 * 1024 * 1024;

// Observe only matching commands that the engine actually ran. Never invoke a
// shell here. A later completed rerun supersedes a previous failure.
export function commandEvidence(checks = []) {
  const wanted = new Set(checks.filter((check) => check.kind === 'command').map((check) => check.target));
  const results = new Map();
  function observe(event) {
    if (!wanted.size || event.type !== 'tool_use') return;
    const part = event.part;
    if (!['shell', 'bash', 'powershell'].includes(part?.tool)) return;
    const state = part.state;
    const command = state?.input?.command;
    if (typeof command !== 'string' || !wanted.has(command.trim())) return;
    const key = command.trim();
    if (['failed', 'error'].includes(state.status)) results.set(key, failed('命令执行失败。'));
    else if (state.status === 'completed') {
      const code = toolExitCode(part);
      results.set(key, code == null ? unverified('工具未提供退出码。') :
        code === 0 ? passed('实际退出码 0。') : failed('实际退出码 ' + code + '。'));
    } else results.delete(key);
  }
  return { observe, results };
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Only verify paths explicitly named by the original brief or the single
// receipt, resolving links before reading. No crawling, network or code execution.
function fileVerifier(job, files) {
  const roots = [job.workspace, job.outputDirectory].filter(Boolean).map((root) => path.resolve(root));
  const cache = new Map();
  let remaining = 2 * maxFile;
  function check({ kind, target, text }) {
    if (target === '@') {
      if (files.length !== 1) return unverified('需要唯一的交付文件。');
      target = files[0];
    }
    if (!job.workspace || target.includes('\0') || /^[\\/]{2}/.test(target)) return unverified('无法确认本机检查路径。');
    const full = path.resolve(job.workspace, target);
    if (!roots.some((root) => inside(root, full))) return unverified('超出工作目录和产物目录，未读取。');
    let fd;
    try {
      const file = realpathSync(full);
      if (!roots.some((root) => {
        try { return inside(realpathSync(root), file); } catch { return false; }
      })) return unverified('路径指向检查范围之外。');
      const info = statSync(file);
      if (!info.isFile() || !info.size) return failed('目标不是非空文件。');
      if (kind === 'file') return passed('文件存在且非空。');
      if (!cache.has(file)) {
        if (info.size > Math.min(remaining, maxFile)) return unverified('文件超过本地文本检查上限。');
        fd = openSync(file, 'r');
        const bytes = Buffer.alloc(info.size);
        remaining -= info.size;
        if (readSync(fd, bytes, 0, info.size, 0) !== info.size || fstatSync(fd).size !== info.size) {
          return unverified('文件在检查期间有变化。');
        }
        if (bytes.includes(0)) return unverified('非普通文本，未检查内容。');
        cache.set(file, new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      }
      const found = cache.get(file).includes(text);
      return found === (kind === 'contains') ? passed('文本条件满足。') :
        failed(found ? '检测到要求排除的原文。' : '未找到指定原文。');
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return failed('未找到指定文件。');
      return unverified('文件无法读取或不是有效的 UTF-8 文本。');
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return check;
}

function evidence(text) {
  if (/^(?:未通过|不符合要求|失败|fail(?:ed)?\b)/i.test(text)) return failed(text.slice(0, 180));
  if (/^(?:未检查|未核实|未验证|无法确认|无法验证|unknown\b|unchecked\b)/i.test(text)) return unverified(text.slice(0, 180));
  if (!text || /^(?:ok|pass(?:ed)?|done|success|yes|已?(?:成功|完成|通过|检查|验证|核对|确认|实现|符合要求))[.!。！\s]*$/i.test(text)) {
    return unverified('缺少具体的自检依据。');
  }
  return reported(text.slice(0, 180));
}

export function checkDelivery(job, files, spec, notes, commands = new Map()) {
  // Older jobs have no checklist. Existing results are never reclassified.
  if (!spec.length && !job.spec && !files.length && !notes.size) return;
  const expected = spec.length ? spec : [{ kind: 'review', label: '原任务的关键要求' }];
  const verify = fileVerifier(job, files);
  const checks = expected.map((rule, i) => {
    let result;
    switch (rule.kind) {
      case 'count':
        result = files.length === rule.count ? passed('交付数量相符。') : failed('要求 ' + rule.count + ' 个产物，实际报告 ' + files.length + ' 个。');
        break;
      case 'file': case 'contains': case 'excludes': result = verify(rule); break;
      case 'command': result = commands.get(rule.target) ?? unverified('未收到指定命令的执行记录。'); break;
      case 'review': result = evidence(notes.get(i + 1)); break;
      default: result = unverified('无法解析这条验收条件。');
    }
    return { index: i + 1, label: rule.label.slice(0, 120), ...result };
  });
  const issue = checks.find((check) => check.status === 'failed') ?? checks.find((check) => check.status === 'unverified');
  if (issue) return { status: issue.status, message: '第 ' + issue.index + ' 项 · ' + issue.message, checks };
  const verified = checks.filter((check) => check.status === 'passed').length;
  const verdict = verified === checks.length
    ? passed('本机核对 ' + verified + ' 项，全部通过。')
    : reported((verified ? '本机通过 ' + verified + ' 项，' : '') + engineName(job.engine) + ' 自检 ' + (checks.length - verified) + ' 项，未独立验证。');
  return { ...verdict, checks };
}
