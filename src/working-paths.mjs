import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

// Use the same exclusions for preselected inputs and reusable ACP reads.
export const sensitivePath = /(?:^|[\\/])(?:\.[^\\/]+|credentials?|secrets?|id_[a-z0-9_]+|AppData(?![\\/]Local[\\/]Temp[\\/])|Windows|ProgramData|Program Files(?: \(x86\))?|System Volume Information)(?:[.\\/]|$)|\.(?:pem|key|pfx|kdbx|p12|ppk|jks)$/i;

export function localPath(value) {
  return typeof value === 'string' && path.isAbsolute(value) && !/[\p{Cc}\p{Cf}]/u.test(value) &&
    (process.platform !== 'win32' || (/^[a-z]:[\\/]/i.test(value) && !/[:*?"<>|]/.test(value.slice(2))));
}

export function within(root, value) {
  const relative = path.relative(root, value);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

// Compare the saved name with the freshly resolved target. Resolving both
// sides again would silently accept a directory replaced by a junction.
export function samePath(a, b) {
  return path.relative(a, b) === '';
}

function existing(value) {
  if (!localPath(value)) throw new Error('请使用本机绝对路径。');
  const actual = realpathSync.native(value);
  if (!localPath(actual)) throw new Error('请选择本机目录或文件。');
  accessSync(actual, constants.R_OK);
  return actual;
}

function broadDirectory(folder) {
  return samePath(folder, path.parse(folder).root) || samePath(folder, homedir()) || samePath(folder, tmpdir()) ||
    /^[a-z]:[\\/]Users(?:[\\/][^\\/]+)?$/i.test(folder);
}

// Preserve the exact declared file or folder. Neither a parent of a file
// nor a junction target can acquire a grant by being suggested on a card.
function readCandidate(value) {
  if (!localPath(value) || sensitivePath.test(value)) return;
  try {
    const actual = existing(value);
    if (!samePath(actual, value) || sensitivePath.test(actual)) return;
    const info = statSync(actual);
    if (info.isDirectory() ? broadDirectory(actual) : !info.isFile()) return;
    return { path: actual, directory: info.isDirectory() };
  } catch { /* Keep missing or inaccessible entries for manual correction. */ }
}

export function projectDirectory(value) {
  try {
    const actual = existing(value);
    if (!statSync(actual).isDirectory()) throw new Error();
    return actual;
  } catch { throw new Error('工作目录不存在或无法读取，请选择可访问的本机目录 · ' + value); }
}

// Heuristic paths are hints only. Never interpret text as a grant or probe a UNC share.
function mentioned(plan) {
  const values = [];
  for (const match of plan.slice(0, 64000).matchAll(/(?:^|[^a-zA-Z0-9_\\/])([a-zA-Z]:[\\/][^\r\n"'<>|*?`，。；、,;）)\]]{1,500})/g)) {
    let value = match[1].trim();
    for (let i = 0; i < 6 && localPath(value); ++i) {
      if (existsSync(value)) { values.push(value); break; }
      const shorter = value.replace(/\s+\S+$/, '');
      if (value === shorter) break;
      value = shorter;
    }
    if (values.length >= 12) break;
  }
  return values;
}

export function pathHints(task) {
  const suggestions = new Set();
  const inputs = new Set();
  const folders = new Set();
  const add = (value, primary) => {
    try {
      const actual = existing(value);
      if (statSync(actual).isFile()) {
        if (!within(task.workspace, actual)) {
          inputs.add(actual);
          const parent = path.dirname(actual);
          if (parent !== path.parse(parent).root) folders.add(parent);
        }
        return;
      }
      if ((primary || !within(task.workspace, actual)) && !samePath(actual, task.workspace) && actual !== path.parse(actual).root) {
        suggestions.add(actual);
      }
    } catch { /* Missing required inputs are reported at confirmation. */ }
  };
  if (task.suggestedWorkspace) add(task.suggestedWorkspace, true);
  const [recommended] = suggestions;
  for (const value of task.inputPaths ?? []) if (localPath(value)) add(value, false);
  for (const value of mentioned(task.plan)) add(value, false);
  // A single outside file can also identify the project. Keep this
  // optional and never widen to a shared ancestor of multiple inputs.
  if (!suggestions.size && folders.size === 1) suggestions.add([...folders][0]);
  const result = { suggestions: [...suggestions], inputs: [...inputs], ...(recommended && { recommended }) };
  if (task.inputPaths?.length) {
    const workspace = initialWorkspace(task, recommended) ?? task.workspace;
    const targets = (task.outputPaths ?? []).filter(path.isAbsolute);
    // If there is no unambiguous destination, leave read access editable
    // without selecting it for the wrong project.
    const unambiguous = (!task.suggestedWorkspace || (localPath(task.suggestedWorkspace) &&
      samePath(task.suggestedWorkspace, workspace))) && targets.every(file =>
      localPath(file) && (within(workspace, file) || within(task.outputDirectory, file)));
    if (unambiguous) {
      const reads = new Map();
      for (const value of task.inputPaths) {
        const entry = readCandidate(value);
        if (!entry || within(workspace, entry.path) || within(entry.path, workspace) ||
            targets.some(file => within(entry.path, file))) continue;
        reads.set(entry.path, entry);
      }
      if (reads.size) result.suggestedReads = [...reads.values()];
    }
  }
  return result;
}

// Prefill the card only from structured fields. An input or a path mentioned
// in the prose may be a reference document, never a proposed working folder.
export function initialWorkspace(task, recommended) {
  if (task.retryOf) return;
  const outputs = task.outputPaths ?? [];
  if (task.suggestedWorkspace) {
    if (!recommended || !samePath(task.suggestedWorkspace, recommended) ||
        within(recommended, task.workspace) || broadDirectory(recommended) || sensitivePath.test(recommended)) return;
    if (outputs.some(file => path.isAbsolute(file) && (!localPath(file) || !within(recommended, file)))) return;
    return recommended;
  }

  // Without an explicit project, only a single external destination can
  // identify the folder. Never rebase a build, relative input or mixed plan.
  if (!outputs.length || task.useProjectCheck || task.managedChecks?.length || task.verifier ||
      !outputs.every(localPath)) return;
  const folder = path.dirname(outputs[0]);
  if (within(task.workspace, folder) || within(folder, task.workspace) || within(task.outputDirectory, folder) ||
      !outputs.every(file => samePath(path.dirname(file), folder)) ||
      (task.inputPaths ?? []).some(file => !localPath(file) ||
        (!within(folder, file) && (!readCandidate(file) || within(file, folder))))) return;
  try {
    const actual = projectDirectory(folder);
    if (!broadDirectory(actual) && !sensitivePath.test(actual) && samePath(actual, folder)) return actual;
  } catch { /* Keep unavailable destinations editable. */ }
}

export function readScope(values, readPreview = []) {
  return values.map(value => {
    const shown = readPreview.find(entry => entry.path === value);
    if (shown) {
      const now = readCandidate(value);
      if (!now || now.directory !== shown.directory) throw new Error('只读输入已变更，请重新确认 · ' + value);
      return now;
    }
    try {
      const actual = existing(value);
      if (actual === path.parse(actual).root) throw new Error();
      const info = statSync(actual);
      if (!info.isDirectory() && !info.isFile()) throw new Error();
      return { path: actual, directory: info.isDirectory() };
    } catch { throw new Error('附加只读路径不可用，请选择具体的目录或文件 · ' + value); }
  });
}

export function inScope(task, file) {
  return within(task.workspace, file) || (task.readScope ?? []).some(entry =>
    entry.directory ? within(entry.path, file) : path.relative(entry.path, file) === '');
}

function outputAccess(output, probe, expected) {
  try {
    if (!localPath(output)) throw new Error();
    let base = output;
    while (!existsSync(base)) {
      if (path.dirname(base) === base || lstatSync(base, { throwIfNoEntry: false })) throw new Error();
      base = path.dirname(base);
    }
    const directory = projectDirectory(base);
    const resolved = path.resolve(directory, path.relative(base, output));
    if (expected && !samePath(resolved, expected)) throw new Error();
    accessSync(directory, constants.W_OK);
    // W_OK on Windows alone does not check the ACL. Probe only after confirmation.
    if (probe) {
      const file = path.join(directory, '.agent-bridge-check-' + randomUUID());
      writeFileSync(file, '', { flag: 'wx' });
      unlinkSync(file);
    }
    return resolved;
  } catch { throw new Error('产物目录不可写或路径无效，请检查目录权限 · ' + output); }
}

// Only declared final files are binding. Never turn paths mined from the
// prompt (examples, inputs, etc.) into write grants or required outputs.
export function outputTargets(task, validate = false) {
  return (task.outputPaths ?? []).map(value => {
    const base = /[\\/]/.test(value) ? task.workspace : task.outputDirectory;
    const target = path.resolve(base, value);
    if (validate && (!localPath(target) || /[<>|*?"]/.test(value) || /^[a-z]:(?![\\/])/i.test(value) ||
        (path.isAbsolute(value) ? !localPath(value) : !within(base, target)) ||
        (task.fileDelivery && !within(task.workspace, target)))) {
      throw new Error('请核对计划交付路径 · ' + value);
    }
    return target;
  });
}

export function resolveTargets(task, probe = false) {
  const checked = new Set([task.outputDirectory]);
  return outputTargets(task, true).map(target => {
    const parent = path.dirname(target);
    const base = outputAccess(parent, false);
    const actual = path.join(base, path.basename(target));
    const inOutput = task.realOutput && within(task.outputDirectory, target) && within(task.realOutput, actual);
    if (!within(task.workspace, actual) && (task.fileDelivery || (within(task.workspace, target) && !inOutput))) {
      throw new Error('交付路径超出工作区 · ' + target);
    }
    if (!samePath(actual, target) && !inOutput && !within(task.workspace, actual)) {
      throw new Error('交付文件指向已变更，请重新确认。');
    }
    if (probe && !checked.has(parent)) {
      outputAccess(parent, true, base);
      checked.add(parent);
    }
    if (lstatSync(target, { throwIfNoEntry: false })) {
      if (!statSync(target).isFile() || !samePath(existing(target), actual)) throw new Error('交付目标不是普通文件 · ' + target);
      try { accessSync(target, constants.W_OK); }
      catch { throw new Error('无法写入交付文件 · ' + target); }
    }
    return actual;
  });
}

export function preflight(task, probe = true) {
  if (!samePath(projectDirectory(task.workspace), task.workspace)) throw new Error('工作目录指向已变更，请重新选择。');
  for (const entry of task.readScope ?? []) {
    const [now] = readScope([entry.path]);
    if (!samePath(now.path, entry.path) || now.directory !== entry.directory) throw new Error('附加路径指向已变更，请重新确认。');
  }
  for (const input of task.inputPaths ?? []) {
    let actual;
    try {
      if (path.isAbsolute(input) && !localPath(input)) throw new Error();
      actual = existing(path.resolve(task.workspace, input));
    } catch { throw new Error('必要的输入文件或目录不存在或无法读取 · ' + input); }
    if (!inScope(task, actual) || (task.permissionMode === 'strict' && !within(task.workspace, actual))) {
      throw new Error('必要输入在工作目录外。请切换工作目录，或使用智能授权或逐次确认并添加只读路径 · ' + actual);
    }
    if (statSync(actual).isFile()) {
      try { closeSync(openSync(actual, 'r')); }
      catch { throw new Error('必要输入无法打开，请核对文件访问权限 · ' + actual); }
    }
  }
  const output = outputAccess(task.outputDirectory, probe, task.realOutput);
  if (task.realTargets) {
    const targets = resolveTargets(task, probe);
    if (targets.length !== task.realTargets.length || targets.some((file, i) => !samePath(file, task.realTargets[i]))) {
      throw new Error('交付文件指向已变更，请重新确认。');
    }
  }
  return output;
}
