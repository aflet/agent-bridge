import { appendFileSync } from 'node:fs';
import path from 'node:path';

export const readyFile = '.opencode-executor-no-test-code';
export const activityFile = '.agent-bridge-activity.jsonl';
export const denial = 'This task prohibits writing test code, including inline simulations, temporary test pages and scripts. Use an existing permitted check or inspect the final artifact directly. Do not retry this test in another form.';

// Side channel shared with the worker. Never record command lines or model messages.
export function recordActivity(scratch, event) {
  appendFileSync(path.join(scratch, activityFile), JSON.stringify(event) + '\n');
}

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
  if (typeof content === 'string' && simulation.test(content) &&
      (assertion.test(content) || /\brunIn(?:New|This)?Context\s*\(/.test(content))) return true;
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

// A here-string or stdin pipeline is a program even when it never touches disk.
// Require executable inline input AND test behavior. Reading JS or parsing syntax
// alone, running an existing test suite and taking a screenshot remain allowed.
const runtime = String.raw`(?:node(?:js)?|bun|deno|python(?:\d+(?:\.\d+)?)?|py|ruby|php|pwsh|powershell)(?:\.exe)?["']?`;
const inlineRunner = new RegExp(String.raw`(?:\b${runtime}\s+(?:[^\r\n|;]{0,100}\s)?(?:-[ecpr]|-pe|--eval|--print|-command|eval)(?:\s|=|["'])|\|\s*&?\s*["']?(?:[^\r\n|]*[\\/])?${runtime}(?:\s|$)|\b${runtime}\s+(?:-\s*)?<<)`, 'i');
const simulation = /\b(?:runIn(?:New|This)?Context|createContext|JSDOM|happy-dom|mock(?:DOM|Window|Document|Canvas|WebGL|GL)|fake(?:Window|Document|Canvas|WebGL)|dispatchEvent|simulateEvent|fireEvent)\b|\b(?:playwright|puppeteer|selenium)\b[\s\S]*\b(?:launch|goto|evaluate|click|webdriver)\b/i;
const assertion = /\b(?:assert(?:ion)?(?:\.\w+)*|expect|assertEquals|assertThat|should)\s*\(|\bassert\s+[\w(]|["'](?:node:)?assert(?:\/strict)?["']|\bAssertionError\b|\bif\s*\([^;\n]{1,240}\)\s*\{?\s*throw\s+new\s+Error\b/i;
const directTest = /\b(?:Assert-MockCalled|Assert-That)\b|(?:^|[\r\n;|])\s*(?:Describe|It|Context)\s+["'][^\r\n]*["']\s*\{|(?:^|[\s|])Should\s+-\w+/i;

function inlineTest(command, executable = false) {
  if (directTest.test(command)) return true;
  if (!executable && !inlineRunner.test(command)) return false;
  return harnessCode.test(command) || assertion.test(command) || simulation.test(command) ||
    (/\b(?:eval|Function)\s*\(/.test(command) && /\b(?:requestAnimationFrame|window|document|WebGL)\s*[:=]/i.test(command));
}

function shellTestWrite(command, scratch) {
  if (inlineTest(command)) return true;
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
  if (tool === 'str_replace_editor' && input.command !== 'view') {
    return writesTestCode('edit', { path: input.path, content: input.new_str ?? input.file_text }, scratch);
  }
  if (['write', 'edit', 'multi_edit', 'multiedit'].includes(tool)) {
    const file = input.path ?? input.filePath ?? input.file_path;
    const content = input.content ?? input.newString ?? input.new_string ?? (Array.isArray(input.edits)
      ? input.edits.map((edit) => edit?.newString).join('\n') : '');
    return typeof file === 'string' && isTestSource(file, content, scratch);
  }
  if (tool === 'apply_patch') {
    const patch = input.patchText ?? input.patch ?? input.input;
    if (typeof patch !== 'string') return false;
    return patch.split(/^\*\*\* (?:Add File|Update File|Move to): /m).slice(1).some(section => {
      const [file, ...lines] = section.split(/\r?\n/);
      const content = lines.filter(line => line.startsWith('+')).map(line => line.slice(1)).join('\n');
      return isTestSource(file.trim(), content, scratch);
    });
  }
  if (['shell', 'bash', 'execute', 'pwsh', 'powershell'].includes(tool)) {
    if (tool === 'execute' && typeof input.code === 'string' && inlineTest(input.code, true)) return true;
    const command = input.command ?? input.code;
    return typeof command === 'string' && shellTestWrite(command, scratch);
  }
  return false;
}
