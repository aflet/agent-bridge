import { statSync } from 'node:fs';
import path from 'node:path';

const windows = process.platform === 'win32';

export function findCli(name, env = process.env) {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter);
  for (const dir of dirs) {
    const root = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(root) || /["\r\n]/.test(root)) continue;
    for (const bin of windows ? [name + '.exe', name + '.cmd'] : [name]) {
      const file = path.join(root, bin);
      try {
        if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
      } catch { /* Skip unreadable PATH entries. */ }
    }
  }
  return '';
}

// Native executables receive an argv array. For npm .cmd shims keep paths
// out of cmd.exe's command text and expand quoted variables only once.
export function cliCommand(file, args, env) {
  const options = { env, windowsHide: true };
  if (!windows || !file.endsWith('.cmd')) return { file, args, options };
  const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  options.windowsVerbatimArguments = true;
  options.env = { ...env };
  const line = [file, ...args].map((arg, index) => {
    if (index && /^[a-z0-9_-]+$/i.test(arg)) return arg;
    if (/["\r\n\0]/.test(arg)) throw new Error('无效的 CLI 参数。');
    const key = 'AGENT_BRIDGE_ARG_' + index;
    options.env[key] = arg;
    return '"%' + key + '%"';
  });
  return { file: cmd, args: ['/d', '/v:off', '/s', '/c', '"' + line.join(' ') + '"'], options };
}
