export const readyFile = '.opencode-executor-no-test-code';

const sourceExtension = /\.(?:html?|[cm]?[jt]sx?|py|ps1|sh|bat|cmd|rb|rs|go|java|cs|cpp|cc|c|h|swift|kt|php|lua|pl)$/i;
const testDirectory = /(?:^|\/)(?:__tests__|tests?|specs?)(?:\/|$)/i;
const testName = /(?:^|[._-])(?:tests?|spec|smoke|probe|harness)(?=[._-]|$)/i;
const scratchTestName = /(?:^|[._-])(?:dbg|debug|verify|check|validation|测试|自检)(?=[._-]|$)/i;
const harnessCode = /(?:[\x22\x27](?:node:test|vitest|@jest\/globals|@playwright\/test|cypress|puppeteer\/test)[\x22\x27]|\b(?:import|from)\s+(?:pytest|unittest)\b|\b(?:describe|it|test)\s*\(\s*[\x22\x27\x60][^)\r\n]{0,180}[\x22\x27\x60]\s*,\s*(?:async\s+)?(?:function\b|\(?\s*\)?\s*=>))/i;
const toSlashes = (value) => value.replace(/\\+/g, '/').toLowerCase();

function isScratch(value, scratch) {
  const normalized = toSlashes(value);
  return Boolean(scratch && normalized.includes(toSlashes(scratch) + '/')) ||
    /(?:\$(?:env:)?\{?(?:opencode_task_temp|tmpdir|temp|tmp)\}?|%(?:opencode_task_temp|temp|tmp)%)(?![\w])/i.test(value);
}

function isTestSource(file, content, scratch) {
  if (!sourceExtension.test(file)) return false;
  const normalized = toSlashes(file);
  const name = normalized.split('/').at(-1);
  if (testDirectory.test(normalized) || harnessCode.test(content)) return true;
  if (isScratch(file, scratch)) return testName.test(name) || scratchTestName.test(name);
  // A final page called "test.html" can be a legitimate deliverable.
  return testName.test(name) && !/^test\.html?$/i.test(name);
}

const writeMethod = /\b(?:writeall(?:text|lines|bytes)|writefile(?:sync)?|appendfile(?:sync)?|write_text|write_bytes|writetext|writebytes|write_text_file|create_file)\s*\(/i;
const writeCommand = /\b(?:set-content|add-content|out-file|new-item|copy-item|move-item|tee(?:-object)?|apply_patch|set-itemproperty|copy|cp|mv)\b/i;
const redirect = /(?:^|[^=<>\s]\s*|\s)>>?\s*(?:"([^"]+)"|'([^']+)'|([$\w.%\\/][^\s;|>)]+))/g;
const pathArgument = /(?:^|[\s,=(])(?:"([^"]+)"|'([^']+)'|([^"'\x60\s;|,=()]+))/g;
const markupMention = /\.html?(?=["'\s;),]|$)|<script\b/i;
const readMethod = /\b(?:readall(?:text|lines|bytes)|readfile(?:sync)?|read_text|read_bytes|get-content)\b/i;
const insertScript = /(?:replace(?:all)?\s*\(|-replace\b|\binsert(?:before|adjacenthtml)?\s*\(|\bappend(?:child)?\s*\()/i;
const scriptProbe = /<script\b|\b(?:window\.__\w+|dispatchEvent\s*\(|console\.(?:assert|log)\s*\(|document\.title\s*=)|\.evaluate\s*\(/i;

function shellTestWrite(command, scratch) {
  const redirections = [...command.matchAll(redirect)].map(([, double, single, bare]) => double ?? single ?? bare);
  if (redirections.some((file) => isTestSource(file, '', scratch))) return true;
  const writes = writeMethod.test(command) || writeCommand.test(command);
  if (!writes && !redirections.length) return false;
  if (harnessCode.test(command)) return true;

  // Read-only checks with redirected output can mention tests or pages. Inspect
  // the writer and nearby path literals for operations that can create sources.
  for (const segment of command.split(/[;\r\n|]/)) {
    const writer = writeMethod.test(segment) || writeCommand.test(segment);
    const scratchAssignment = /^\s*\$\w+\s*=/.test(segment) && isScratch(segment, scratch);
    if (!writer && !scratchAssignment) continue;
    const paths = [...segment.matchAll(pathArgument)].map(([, double, single, bare]) => double ?? single ?? bare);
    if (paths.some((file) => isTestSource(file, '', scratch))) return true;
    if (scratchAssignment && paths.some((file) => sourceExtension.test(file) &&
        (testName.test(toSlashes(file).split('/').at(-1)) || scratchTestName.test(toSlashes(file).split('/').at(-1))))) return true;
  }

  if (!writes && !redirections.some((file) => sourceExtension.test(file))) return false;
  if (!isScratch(command, scratch)) return false;
  return markupMention.test(command) && readMethod.test(command) && insertScript.test(command) && scriptProbe.test(command);
}

export function writesTestCode(tool, input, scratch) {
  if (!input || typeof input !== 'object') return false;
  if (['write', 'edit', 'multi_edit', 'multiedit'].includes(tool)) {
    const file = input.path ?? input.filePath;
    const content = input.content ?? input.newString ?? (Array.isArray(input.edits)
      ? input.edits.map((edit) => edit?.newString).join('\n') : '');
    return typeof file === 'string' && isTestSource(file, content, scratch);
  }
  if (tool === 'apply_patch' && typeof (input.patchText ?? input.patch) === 'string') {
    const patch = input.patchText ?? input.patch;
    return [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm)]
      .some(([, file]) => isTestSource(file.trim(), '', scratch));
  }
  if (['shell', 'bash', 'execute'].includes(tool)) {
    const command = input.command ?? input.code;
    return typeof command === 'string' && shellTestWrite(command, scratch);
  }
  return false;
}
