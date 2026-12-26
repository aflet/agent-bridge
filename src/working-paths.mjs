import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export function localPath(value) {
  return typeof value === 'string' && path.isAbsolute(value) && !/[\p{Cc}\p{Cf}]/u.test(value) &&
    (process.platform !== 'win32' || (/^[a-z]:[\\/]/i.test(value) && !/[:*?"<>|]/.test(value.slice(2))));
}

export function within(root, value) {
  const relative = path.relative(root, value);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function existing(value) {
  if (!localPath(value)) throw new Error('请使用本机绝对路径。');
  const actual = realpathSync.native(value);
  if (!localPath(actual)) throw new Error('请选择本机目录或文件。');
  accessSync(actual, constants.R_OK);
  return actual;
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
      if ((primary || !within(task.workspace, actual)) && actual !== task.workspace && actual !== path.parse(actual).root) {
        suggestions.add(actual);
      }
    } catch { /* Missing required inputs are reported at confirmation. */ }
  };
  if (task.suggestedWorkspace) add(task.suggestedWorkspace, true);
  for (const value of task.inputPaths ?? []) if (localPath(value)) add(value, false);
  for (const value of mentioned(task.plan)) add(value, false);
  // A single outside file can also identify the project. Keep this
  // optional and never widen to a shared ancestor of multiple inputs.
  if (!suggestions.size && folders.size === 1) suggestions.add([...folders][0]);
  return { suggestions: [...suggestions], inputs: [...inputs] };
}

export function readScope(values) {
  return values.map(value => {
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
    if (expected && resolved !== expected) throw new Error();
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

export function preflight(task, probe = true) {
  if (projectDirectory(task.workspace) !== task.workspace) throw new Error('工作目录指向已变更，请重新选择。');
  for (const entry of task.readScope ?? []) {
    const [now] = readScope([entry.path]);
    if (now.path !== entry.path || now.directory !== entry.directory) throw new Error('附加路径指向已变更，请重新确认。');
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
  return outputAccess(task.outputDirectory, probe, task.realOutput);
}
