import { realpathSync, statSync } from 'node:fs';
import { engineName } from './engines.mjs';
import path from 'node:path';
import { reportLevels, reportPrefix } from './report.mjs';
import { requirements } from './requirements.mjs';
import { inDeliveryWorkspace } from './file-delivery.mjs';
import { localPath, samePath, within } from './working-paths.mjs';
import { checkDelivery, failed as reject, unverified } from './acceptance.mjs';

// Only an explicit, whole-field denial of errors is neutral. An empty error
// or a longer message such as "无法写入" or "NoneType ..." remains a failure.
const noError = /^(?:无|无错误|无报错|没有错误|未发现错误|none|no[ \t]+errors?(?:[ \t]+(?:found|reported))?)[。.]?$/i;

// Some agents put an explicit "no deliverables" receipt in the file slot.
// Only skip a whole negative declaration. Paths, blank fields and unspecified
// prose still go through normal validation, including required deliveries.
const noFiles = /^(?:(?:本次|本轮|当前任务)?(?:无|没有)(?:(?:独立)?(?:交付文件|交付物|产物|文件))?|none|no (?:standalone )?(?:deliverables?|files?)(?: (?:created|delivered))?)[。.]?$/i;
const noFileNote = /[ \t]*[（(](?:按约束)?(?:未创建或修改任何文件|只读(?:任务|检查)?|仅修改现有文件)(?:[，,]报告直接内联输出)?[）)](?=[。.]?$)/;

// A missing receipt for an apparent file delivery is inconclusive. Do not guess
// a path from explanatory prose, which may mention inputs or example filenames.
function expectsFile(text) {
  const action = /交付|生成|导出|输出|创建|写入|保存|deliver|generat\w*|export|creat\w*|sav\w*/i;
  const artifact = /独立产物|单文件|可直接打开的文件|HTML\b|PDF\b|\.[a-z][a-z0-9]{0,11}(?=$|[\s，。；、,;:）)\]\x60"'])/i;
  return text.split(/[\r\n。；]/).some((sentence) => action.test(sentence) && artifact.test(sentence));
}

function conciseReport(lines) {
  const receipt = [...new Set(lines)].map((line) => line.length > 224 ? line.slice(0, 223) + '…' : line);
  const report = receipt.join('\n');
  if (report.length <= 900) return report;
  const details = '更多执行细节见任务日志。';
  let remaining = 900 - details.length - 1;
  const selected = new Set();
  for (const line of [
    ...receipt.filter((row) => /^\[(?:ERROR|WARNING)\]/.test(row)),
    ...receipt.filter((row) => !/^\[(?:ERROR|WARNING)\]/.test(row)),
  ]) {
    if (line.length > remaining) continue;
    selected.add(line);
    remaining -= line.length + 1;
  }
  return [...receipt.filter((line) => selected.has(line)), details].join('\n');
}

// Only the final reply is authoritative. A failed tool may have been fixed later.
// File receipts are requested locally, never via another model turn.
export function evaluateReport(job, summary, observedExecution, commands) {
  const externalReview = job.reviewOwner === 'antigravity';
  const spec = externalReview ? [] : job.spec ?? requirements(job.plan);
  const levels = new Set();
  const files = new Set();
  const fileKeys = new Set();
  const visible = [];
  const notes = new Map();
  let standaloneSuccess = false;
  let unchecked;
  let fence;
  const report = () => conciseReport(visible);
  function problem(acceptance) {
    const artifacts = [...files].filter((file) => /^[a-z]:[\\/]/i.test(file) && !file.includes('\0'));
    return {
      status: acceptance.status === 'failed' ? 'failed' : 'unknown',
      problem: acceptance.message,
      ...(!externalReview && { acceptance }),
      summary: externalReview ? report() : artifacts.map((file) => '[FILE] ' + file).join('\n'),
      ...(artifacts.length && { artifacts }),
    };
  }
  const unknown = (reason) => problem(unverified(reason));
  const failed = (reason) => problem(reject(reason));
  // Keep the original agent report in the log. A rejected receipt must
  // not publish links to unintended files or a contradictory success badge.
  const invalidDelivery = reason => ({
    status: 'failed', problem: reason, summary: '',
    ...(!externalReview && { acceptance: reject(reason) }),
  });
  const engine = engineName(job.engine);
  if (!observedExecution) return { status: 'unknown', problem: engine + ' 已退出，未收到可确认执行的事件。' };
  for (const line of summary.split(/\r?\n/)) {
    if (externalReview) {
      const delimiter = line.trimStart().match(/^(`{3,}|~{3,})/);
      if (delimiter && (!fence || delimiter[1].startsWith(fence))) {
        fence = fence ? undefined : delimiter[1];
        continue;
      }
      if (fence) continue;
    }
    const check = line.match(/^\s*(?:[-*]\s+)?(?:\*\*)?\[(?:CHECK|自检)(?:\s+(\d+))?\](?:\*\*)?\s*(.*)$/i);
    if (check) {
      if (!externalReview) notes.set(Number(check[1] || 1), check[2].trim());
      else if (check[2].trim()) visible.push('检查 · ' + check[2].trim());
      continue;
    }
    const note = line.match(/^\s*(?:[-*]\s+)?(?:\*\*)?\[(?:UNCHECKED|未核实)(?:\s+\d+)?\](?:\*\*)?\s*(.*)$/i);
    if (note) {
      unchecked = note[1].trim().slice(0, 200) || engine + ' 无法核实关键要求。';
      if (externalReview) visible.push('[WARNING] 未核实 · ' + unchecked);
      continue;
    }
    const file = line.match(/^\s*\[(?:FILE|产物)\]\s*(.*)$/i);
    if (file) {
      const name = file[1].trim().replace(/^["\x60]|["\x60]$/g, '');
      if (noFiles.test(name.replace(noFileNote, ''))) continue;
      const key = path.win32.normalize(name).toLowerCase();
      if (!fileKeys.has(key)) files.add(name);
      fileKeys.add(key);
      continue;
    }
    const marker = line.match(reportPrefix);
    if (marker) {
      const level = reportLevels[marker[1].toUpperCase()];
      const detail = line.slice(marker[0].length).trim();
      if (level === 'error' && noError.test(detail)) continue;
      // An exact standalone marker reports completion but has no text to display.
      if (level === 'success' && line.trim().toUpperCase() === '[SUCCESS]') {
        standaloneSuccess = true;
        continue;
      }
      if (level === 'error' || detail) levels.add(level);
      if (externalReview) visible.push('[' + level.toUpperCase() + '] ' + detail);
    }
    if (!externalReview) visible.push(line);
  }
  if (levels.has('error')) {
    const error = visible.find((line) => reportLevels[line.match(reportPrefix)?.[1]?.toUpperCase()] === 'error');
    const detail = error?.replace(reportPrefix, '').trim().slice(0, 200);
    return failed(detail ? engine + ' 报告未完成。' + detail : engine + ' 最终报告包含错误，请检查结果。');
  }
  if (!levels.has('success') && !standaloneSuccess && !unchecked) {
    return unknown('未收到明确的完成报告，请查看任务记录。');
  }
  const brief = job.plan.split(/\r?\n/).filter(line => !/^\s*(?:验收(?:项|条件|要求)?|acceptance)\s*[：:]/i.test(line)).join('\n');
  if (!files.size && (job.fileDelivery || (!externalReview &&
      (spec.some((rule) => rule.count > 0 || rule.target === '@') || expectsFile(brief) || expectsFile(visible.join('\n')))))) {
    if (unchecked) return unknown(unchecked);
    return unknown('未收到独立产物的文件路径，无法核对交付。');
  }
  const received = [];
  for (const file of files) {
    if (!localPath(file) || /^[\\/]{2}/.test(file)) return unknown('交付清单中缺少有效的本机绝对路径。');
    const target = path.resolve(file);
    if (job.fileDelivery && !inDeliveryWorkspace(job.workspace, target)) {
      return invalidDelivery('交付文件超出工作区，请按任务指定的工作区内路径保存。');
    }
    const relative = path.relative(job.directory, target);
    if (!relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) {
      return invalidDelivery('产物仍在执行器任务目录内，请将文件移至交付位置。');
    }
    let info;
    try { info = statSync(target); } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return failed('未找到交付文件 ' + file);
      return unknown('无法读取交付文件 ' + file);
    }
    if (!info.isFile() || !info.size) return failed('交付文件为空或路径指向目录 ' + file);
    if (job.realOutput) {
      let actual;
      try { actual = realpathSync.native(target); }
      catch { return unknown('无法读取交付文件 ' + file); }
      // A task can explicitly name an external deliverable. Merely mentioning
      // a file or granting read access never makes it an output location.
      const expected = job.realTargets?.some(item => samePath(item, actual));
      if (!localPath(actual) || within(job.directory, actual) ||
          (!expected && !within(job.workspace, actual) && !within(job.realOutput, actual))) {
        return invalidDelivery('交付文件不在确认的工程或产物位置 · ' + file);
      }
      received.push(actual);
    }
  }
  const missing = job.realTargets?.find(item => !received.some(actual => samePath(item, actual)));
  if (missing) return invalidDelivery('未在指定位置核实交付文件 · ' + missing);
  if (externalReview) {
    if (unchecked && !levels.has('success') && !standaloneSuccess) return unknown(unchecked);
    return {
      status: 'done',
      summary: report(),
      ...(files.size && { artifacts: [...files] }),
    };
  }
  const acceptance = checkDelivery(job, [...files], spec, notes, commands);
  if (acceptance?.status === 'failed') return problem(acceptance);
  if (unchecked) return problem({ ...unverified(unchecked), ...(acceptance?.checks && { checks: acceptance.checks }) });
  if (acceptance?.status === 'unverified') return problem(acceptance);
  // Legacy records have no acceptance data when the report contains only a marker.
  if (!acceptance && !levels.has('success')) return unknown('缺少具体的自检依据。');
  const paths = [...files].map((file) => '[SUCCESS] ' + file);
  const concise = /不要解释|无需解释|不加解释|no explanation/i.test(job.plan);
  const details = concise && paths.length ? visible.filter((line) =>
    reportLevels[line.match(reportPrefix)?.[1]?.toUpperCase()] === 'warning') : visible;
  return {
    status: 'done',
    ...(acceptance && { acceptance }),
    summary: [...paths, ...details].join('\n').trim(),
    ...(files.size && { artifacts: [...files] }),
  };
}
