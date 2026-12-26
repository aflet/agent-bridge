import { localPath, samePath } from './working-paths.mjs';

// Only literal executable lookups. Never execute a binary to discover its
// version and never infer safety from a tool's title or description.
const toolName = /^(?:python(?:3)?|py|node|npm|npx|pwsh|powershell|git|java|dotnet|gcc|clang|make|cmake|pandoc|weasyprint|wkhtmltopdf|soffice|msedge|chrome|firefox|magick|ffmpeg)(?:\.exe)?$/i;
const browser = /^[a-z]:\\Program Files(?: \(x86\))?\\(?:Microsoft\\Edge\\Application\\msedge|Google\\Chrome\\Application\\chrome|Mozilla Firefox\\firefox)\.exe$/i;

function literalList(value, pattern) {
  return value.split(',').every(item => {
    const name = item.trim();
    const literal = /^(['"])([^'"]+)\1$/.exec(name);
    if (pattern === browser && !literal) return false;
    return pattern.test(literal ? literal[2] : name);
  });
}

export function environmentProbe(command) {
  if (command.length > 4096 || /[\r\n\p{Cc}\p{Cf}]/u.test(command)) return false;
  const query = /^Get-Command +(?:-Name +)?(.+?)(?: +-ErrorAction +SilentlyContinue)?$/i.exec(command);
  if (query) return literalList(query[1], toolName);
  const lookup = /^(?:where(?:\.exe)?|command +-v|which) +([^ ]+)$/i.exec(command);
  if (lookup) return toolName.test(lookup[1]);
  const test = /^Test-Path +(?:-LiteralPath +)?(['"])([^'"]+)\1$/i.exec(command);
  if (test) return browser.test(test[2]);

  // Common PDF tool inventory. Match the whole script, including its fixed
  // output expressions. The only variable data are two lists of literals.
  const tools = /^\$tools *= *([^;]+); *foreach *\( *\$t +in +\$tools *\) *\{ *\$c *= *Get-Command +\$t +-ErrorAction +SilentlyContinue *; *if *\( *\$c *\) *\{ *Write-Output +"\$t`t\$\(\$c\.Source\)" *\} *else *\{ *Write-Output +"\$t`tNOT_FOUND" *\} *\} *(?:; *|$)/i.exec(command);
  if (!tools || !literalList(tools[1], toolName)) return false;
  const rest = command.slice(tools[0].length);
  if (!rest) return true;
  const paths = /^\$paths *= *@\( *([^;]+)\) *; *foreach *\( *\$x +in +\$paths *\) *\{ *if *\( *Test-Path +-LiteralPath +\$x *\) *\{ *Write-Output +"EXE`t\$x" *\} *\} *;?$/i.exec(rest);
  return Boolean(paths && literalList(paths[1], browser));
}

// These operations still require explicit consent before reuse. Match the
// whole single command, in one project, for one executor and shell only.
const repeatable = /^(?:Get-Location|Get-Date|pwd|git (?:status(?: --short| --porcelain)?|diff(?: --stat| --name-only| --check)?|rev-parse --show-toplevel)|(?:npm|pnpm|yarn) (?:test|run (?:build|test|lint|typecheck|check))|cargo (?:check|test|build)|go test \.\/\.\.\.|dotnet (?:build|test))$/;
export function commandPolicy(call, job, command) {
  if (call.kind !== 'execute' || !command ||
      call.locations?.some(loc => !localPath(loc.path) || !samePath(loc.path, job.workspace))) return;
  const input = call.rawInput;
  if (!input || typeof input !== 'object' || input.command !== command ||
      Object.keys(input).some(key => !['command', 'description', 'reason', 'timeout', 'cwd', 'workdir'].includes(key))) return;
  for (const dir of [input.cwd, input.workdir]) {
    if (dir !== undefined && (!localPath(dir) || !samePath(dir, job.workspace))) return;
  }
  const name = call._meta?.claudeCode?.toolName ?? call.name ?? call.title;
  const tool = typeof name === 'string' && name.toLowerCase();
  if (!['powershell', 'pwsh', 'shell', 'bash'].includes(tool)) return;
  if (environmentProbe(command)) return { automatic: true };
  if (repeatable.test(command)) return { kind: 'execute', value: command, engine: job.engine, tool };
}
