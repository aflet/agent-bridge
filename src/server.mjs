import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, watch, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { opendir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { decidePermission, pendingPermission } from './permissions.mjs';
import { listRules, rememberRule, revokeRule, ruleEffect, withRuleWrite } from './permission-rules.mjs';
import { probeCommand } from './command-probe.mjs';
import { initialWorkspace, localPath, outputTargets, pathHints, preflight, projectDirectory, readScope, resolveTargets, samePath } from './working-paths.mjs';
import { admission, resources, liveTasks, concurrency, saveConcurrency, maxLimit } from './queue.mjs';
import { listClaudeModels } from './acp.mjs';
import { claudeEfforts, defaultOutputTokens, engineIds, engineName, engineOptions, harnessOptions, isClaudeModel, outputTokenKeys, teamSetting } from './engines.mjs';
import { projectStore } from './projects.mjs';
import { conversationStore } from './conversations.mjs';
import { executionChoices, executionSelection } from './execution-choice.mjs';
import { presetStore, presetToConversationOverrides } from './presets.mjs';
import { cleanupJob, processIsRunning, loadJob as readJob, readJson, writeJson } from './jobs.mjs';
import { fileURLToPath } from 'node:url';
import { listModels, modelCatalog, modelChoices, selfCheck } from './diagnostics.mjs';
import { listDshModels } from './dsh.mjs';
import { isDshModel } from './dsh-models.mjs';
import { legacyDshIssue } from './dsh-errors.mjs';
import { repairController } from './repair-controller.mjs';
import { englishReport, englishRepairMessage } from './diagnostics-en.mjs';
import { createRepairTools } from './repair-tools.mjs';
import { historyPage, logMaintenance, retentionSchema } from './maintenance.mjs';
import { requirements, acceptanceInstructions } from './requirements.mjs';
import { inDeliveryWorkspace, isDeliveryRequestId } from './file-delivery.mjs';
import { forbidsTestCode, noTestCodeInstruction } from './no-test-code.mjs';
import { writesTestCode } from '../skills/opencode-execute/guard/test-writes.mjs';
import { foregroundChoices, startConversationCards } from './conversation-cards.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import { updateController, updateLocked } from './updates.mjs';

const name = 'Agent Bridge';
const uri = 'ui://opencode-executor/status.html';
const serverInfo = { name: 'opencode-executor', version: pkg.version };
const server = new McpServer(serverInfo);
let cards;
const dataRoot = process.env.PLUGIN_DATA ? path.resolve(process.env.PLUGIN_DATA) : path.join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'opencode-executor');
const jobsRoot = path.join(dataRoot, 'jobs');
const choices = executionChoices(dataRoot, jobsRoot);
const foreground = foregroundChoices(choices);
const preferencesFile = path.join(dataRoot, 'preferences.json');
const permissionFile = path.join(dataRoot, 'permissions.json');
const permissionSchema = z.enum(['strict', 'smart', 'ask']);
function permissionDefault() {
  return existsSync(permissionFile) ? permissionSchema.parse(readJson(permissionFile).mode) : 'smart';
}
const languageFile = path.join(dataRoot, 'language.json');
function uiLanguage() {
  try {
    if (existsSync(languageFile) && readJson(languageFile)?.language === 'en') return 'en';
  } catch { /* A damaged display preference must not block execution. */ }
  return 'zh-CN';
}
const engineFile = path.join(dataRoot, 'engine.json');
const harnessFile = path.join(dataRoot, 'harness.json');
const claudeFile = path.join(dataRoot, 'claude.json');
const modelFile = path.join(dataRoot, 'model.json');
const tokenFile = path.join(dataRoot, 'output-tokens.json');
const outputDirectoryFile = path.join(dataRoot, 'output-directory.json');
const defaultOutputDirectory = 'opencode-output';
const outputDirectoryHeading = '## 独立产物的默认保存位置';
const recentFile = path.join(dataRoot, 'recent.json');
const launcher = fileURLToPath(new URL('../skills/opencode-execute/scripts/run-opencode.ps1', import.meta.url));
const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const card = new URL('./card.html', import.meta.url);
const panels = new Set();
const appOnly = { ui: { resourceUri: uri, visibility: ['app'] } };
const ticketSchema = z.uuid();
const plannedRequest = {
  workspace: z.string().trim().min(1),
  requestId: z.string().trim().min(1).max(128),
  conversationId: z.uuid().toLowerCase().optional(),
};
const workerLease = 30_000;
const engineSchema = z.enum(engineIds);
const tokenCount = z.int().positive();
const tokenFields = schema => Object.fromEntries(outputTokenKeys.map(key => [key, schema]));
const tokenSettings = z.object(tokenFields(tokenCount.default(defaultOutputTokens)));
const claudeModelSchema = z.string().refine(isClaudeModel, 'Claude Code 模型标识无效。').nullable().optional();
const presetDshModelSchema = z.string().refine((value) => value === '' || isDshModel(value), '无效的 Harness 模型标识。');
const presetClaudeModelSchema = z.string().refine((value) => value === '' || isClaudeModel(value), 'Claude Code 模型标识无效。');
const claudeSchema = z.object({ claudeModel: claudeModelSchema, claudeEffort: z.enum(['default', ...claudeEfforts]).nullable().optional() });
function selectedLimits() {
  return tokenSettings.parse(existsSync(tokenFile) ? readJson(tokenFile) : {});
}
const harnessSchema = z.object({
  dshModel: z.string().refine((value) => value === '' || isDshModel(value), '无效的 Harness 模型标识。').nullable().optional(),
  dshEffort: z.enum(['off', 'low', 'high', 'max']).nullable().optional(),
  dshTeam: z.boolean().nullable().optional(),
});
const storedTeam = z.preprocess(teamSetting, harnessSchema.shape.dshTeam);
const storedHarness = harnessSchema.extend({ dshTeam: storedTeam });
const modelId = /^[\p{L}\p{M}\p{N}._+@:-]+\/[\p{L}\p{M}\p{N}._+@:/-]+(?:#[\p{L}\p{M}\p{N}._+@:-]+)?$/u;
const modelSchema = z.string().max(512).refine((value) => value === '' || (value === value.trim() && modelId.test(value)), '无效的 OpenCode 模型标识。');
const outputDirectorySchema = z.string().trim().max(1024).refine((value) => {
  const withoutDrive = value.replace(/^[a-z]:[\\/]/i, '');
  return !/[\u0000-\u001f<>:"|?*]/.test(withoutDrive);
}, '请输入有效的文件夹路径。');
const logs = logMaintenance(dataRoot, jobsRoot);
const verifierSchema = z.object({
  command: z.string().trim().min(1).max(2048).refine((value) => !/[\0\r\n]/.test(value), '请输入一行 PowerShell 检查命令。'),
  timeoutSeconds: z.number().int().min(1).max(300),
}).strict();
const checkPath = z.string().trim().min(1).max(1024);
const managedChecksSchema = z.array(z.object({
  name: z.string().trim().min(1).max(64),
  command: verifierSchema.shape.command.describe('已授权的完整编译或测试命令。'),
  directory: checkPath.optional().describe('检查工作目录，在项目工作区内。默认工作区根目录。'),
  timeoutSeconds: verifierSchema.shape.timeoutSeconds.default(120),
  incremental: z.object({
    command: verifierSchema.shape.command,
    file: checkPath.describe('工作区内由项目构建工具维护的基线记录。需确认目标、配置、工具链和增量依赖与本次相符。'),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i).describe('已经核实的基线文件 SHA-256。缺失或不一致时执行完整命令。'),
  }).strict().optional(),
  reuse: z.object({
    inputs: z.array(checkPath).min(1).max(24).describe('列出这项确定性检查的完整输入文件，包括脚本、配置、测试用例和相关源码。环境、联网、实时数据或硬件会影响结果时省略 reuse。'),
    outputs: z.array(checkPath).max(24).optional().describe('编译等会产生后续所需文件的检查，列出必须保留的全部产物。'),
  }).strict().optional().describe('同一命令且完整输入与产物字节一致时复用已通过的结果。文件路径相对于工作区根目录。'),
}).strict()).max(8);
const overridesSchema = z.object({
  paused: z.boolean(), model: modelSchema.nullable(), outputDirectory: outputDirectorySchema.nullable(),
  engine: engineSchema.nullable().optional(),
  ...tokenFields(tokenCount.nullable().optional()),
  ...claudeSchema.shape,
  ...harnessSchema.shape,
  verifier: verifierSchema.nullable().optional(),
});
const conversationOverridesSchema = z.object({
  engine: engineSchema.nullable().optional(),
  model: modelSchema.nullable().optional(),
  dshModel: z.string().refine((value) => value === '' || isDshModel(value), '无效的 Harness 模型标识。').nullable().optional(),
  dshEffort: z.enum(['default', 'off', 'low', 'high', 'max']).nullable().optional(),
  dshTeam: z.boolean().nullable().optional(),
  claudeModel: z.string().refine((value) => value === '' || isClaudeModel(value), 'Claude Code 模型标识无效。').nullable().optional(),
  claudeEffort: z.enum(['default', ...claudeEfforts]).nullable().optional(),
  paused: z.boolean().nullable().optional(),
  outputDirectory: outputDirectorySchema.nullable().optional(),
  ...tokenFields(tokenCount.nullable().optional()),
});
const projects = projectStore(dataRoot, overridesSchema.extend({ dshTeam: storedTeam }), globalSettings);
const uuidPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function conversationBase(workspace) {
  if (workspace) {
    try {
      const directory = localDirectory(workspace);
      const project = projects.get(directory);
      return { workspace: directory, global: project.global, overrides: project.overrides, effective: project.effective, configSource: project.configSource };
    } catch { /* Fall back to global defaults for an unavailable workspace. */ }
  }
  const global = globalSettings();
  return { workspace: '', global, overrides: null, configSource: 'global' };
}
const conversations = conversationStore(dataRoot, conversationOverridesSchema, conversationBase);
const presets = presetStore(dataRoot, {
  engine: engineSchema, model: modelSchema, dshModel: presetDshModelSchema, claudeModel: presetClaudeModelSchema,
});
const sessionTokens = new Map();
const sessionTokenTtl = 30 * 60 * 1000;
function pruneSessionTokens(now = Date.now()) {
  for (const [token, entry] of sessionTokens) {
    if (entry.expiresAt <= now) sessionTokens.delete(token);
  }
}
function issueSessionToken(conversationId, workspace = '') {
  const now = Date.now();
  pruneSessionTokens(now);
  const token = randomUUID();
  sessionTokens.set(token, {
    conversationId: conversationId.toLowerCase(),
    workspace: workspace || '',
    expiresAt: now + sessionTokenTtl,
  });
  return token;
}
function requireSessionToken(token) {
  const entry = sessionTokens.get(token);
  if (!entry) throw new Error('会话配置授权无效，请重新打开配置卡片。');
  if (entry.expiresAt <= Date.now()) {
    sessionTokens.delete(token);
    throw new Error('会话配置授权已过期，请重新打开配置卡片。');
  }
  return entry;
}
function sameWorkspace(a, b) {
  if (!a || !b) return false;
  const normalize = (value) => {
    try { return realpathSync(value).toLowerCase(); } catch { return path.resolve(value).toLowerCase(); }
  };
  return normalize(a) === normalize(b);
}
const sessionProposalSchema = conversationOverridesSchema.extend({
  reset: z.boolean().optional(),
  alias: z.string().nullable().optional(),
});
function sessionPath(conversationId) {
  return path.join(dataRoot, 'sessions', conversationId.toLowerCase() + '.json');
}
function readSessionRecord(conversationId) {
  try {
    const file = sessionPath(conversationId);
    if (existsSync(file)) {
      const record = readJson(file);
      if (record && typeof record === 'object') return record;
    }
  } catch { /* Session metadata is best effort. */ }
  return null;
}
function syncConversationSession(conversationId, workspace, prompt = '') {
  if (typeof conversationId !== 'string' || !uuidPattern.test(conversationId)) return;
  try {
    const id = conversationId.toLowerCase();
    const file = sessionPath(id);
    const previous = readSessionRecord(id) ?? {};
    const text = typeof prompt === 'string' ? prompt.trim() : '';
    const firstLine = (text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '').slice(0, 80);
    const now = Date.now();
    const { lastPrompt: _legacyPrompt, ...rest } = previous;
    mkdirSync(path.dirname(file), { recursive: true });
    writeJson(file, {
      ...rest,
      conversationId: id,
      workspace: workspace || previous.workspace || '',
      title: previous.title || firstLine,
      firstSeenAt: Number.isFinite(previous.firstSeenAt) ? previous.firstSeenAt : now,
      updatedAt: now,
    });
  } catch { /* Session metadata is best effort. */ }
}
const repairTools = createRepairTools({ dataRoot });
repairTools.restore();

function requirePanel(panel) {
  if (!panels.has(panel)) throw new Error('请从侧栏重新打开 Agent Bridge。');
}

function respond(text, extra = {}) {
  return { content: [{ type: 'text', text }], ...extra };
}

function handle(handler) {
  return async (args, context) => {
    try {
      return await handler(args, context);
    } catch (error) {
      return respond(error.message, { isError: true });
    }
  };
}

function localDirectory(workspace) {
  if (!path.isAbsolute(workspace)) throw new Error('请填写本机项目的绝对路径。');
  const absolute = realpathSync.native(workspace);
  if (!statSync(absolute).isDirectory()) throw new Error('当前工作路径不是项目目录。');
  return absolute;
}

function autoExecute() {
  return existsSync(preferencesFile) && JSON.parse(readFileSync(preferencesFile, 'utf8')).autoExecute === true;
}

function selectedEngine() {
  return existsSync(engineFile) ? engineSchema.parse(readJson(engineFile).engine) : 'opencode';
}

function selectedHarness() {
  return existsSync(harnessFile) ? harnessOptions(storedHarness.parse(readJson(harnessFile))) : {};
}

function selectedClaude() {
  return { claudeModel: null, ...(existsSync(claudeFile) && claudeSchema.parse(readJson(claudeFile))) };
}

function globalSettings() {
  return { enabled: autoExecute(), engine: selectedEngine(), model: selectedModel(),
    ...selectedClaude(), ...selectedHarness(), ...selectedLimits(), outputDirectory: configuredOutputDirectory() };
}

function selectedModel() {
  return existsSync(modelFile) ? modelSchema.parse(JSON.parse(readFileSync(modelFile, 'utf8')).model) : '';
}

function configuredOutputDirectory() {
  return existsSync(outputDirectoryFile)
    ? outputDirectorySchema.parse(JSON.parse(readFileSync(outputDirectoryFile, 'utf8')).directory)
    : '';
}

// Optional client idempotency keys survive MCP reconnects. A new request has its own stop target.
function jobTicket({ requestId, workspace, plan, model, dshModel, claudeModel, outputDirectory, reviewOwner, engine, conversationId }) {
  if (!requestId) return randomUUID();
  const scope = conversationId ? [conversationId.toLowerCase()] : [];
  if (reviewOwner === 'antigravity') return stableTicket([reviewOwner, requestId, workspace.toLowerCase(), ...scope]);
  if (isDeliveryRequestId(requestId)) return stableTicket([requestId, workspace.toLowerCase(), ...scope]);
  const selected = dshModel || claudeModel || model;
  const fields = [requestId, workspace.toLowerCase(), plan, selected, outputDirectory];
  if (engine !== 'opencode') fields.push(engine);
  return stableTicket([...fields, ...scope]);
}

function stableTicket(fields) {
  const bytes = createHash('sha256').update(JSON.stringify(fields)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80; // UUIDv8, application-defined payload.
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
}

// One successor per failed attempt, even when two cards retry concurrently.
function retryTicket(parent) {
  return stableTicket(['opencode-retry-v1', parent.toLowerCase()]);
}

async function updateRecent(ticket, createdAt) {
  // Windows can briefly lock the destination when two MCP servers update it together.
  for (let attempt = 0; ; attempt++) {
    try {
      if (existsSync(recentFile)) {
        try {
          const previous = readJson(recentFile);
          if (previous.createdAt > createdAt) return;
        } catch (error) {
          if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
        }
      }
      writeJson(recentFile, { ticket, createdAt });
      return;
    } catch (error) {
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
        console.error('无法更新最近任务索引。', error.message);
        return;
      }
      await delay(10 * 2 ** attempt);
    }
  }
}

function createJob(ticket, task) {
  const { workspace, plan, engine, model, maxOutputTokens, outputDirectory, retryOf, verifier,
    fileDelivery, handoffSource, reviewOwner, conversationId, managedChecks, configSource } = task;
  const directory = path.join(jobsRoot, ticket);
  const noTestCode = forbidsTestCode(plan);
  const checks = reviewOwner ? managedChecks ?? [] : verifier ? [verifier] : [];
  if (noTestCode && checks.some(check => [check, check.incremental].some(input => writesTestCode('shell', input)))) {
    throw new Error('检查命令包含禁写的测试代码，请改用现有检查入口。');
  }
  mkdirSync(jobsRoot, { recursive: true });
  const updating = '正在安装 Agent Bridge 更新，请稍后再提交任务。';
  if (updateLocked(dataRoot)) throw new Error(updating);
  try {
    mkdirSync(directory); // Atomic reservation across multiple MCP servers.
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  // Pair the visible job reservation with the installer's post-lock job scan.
  if (updateLocked(dataRoot)) {
    rmdirSync(directory);
    throw new Error(updating);
  }
  const spec = reviewOwner ? undefined : requirements(plan);
  const handoff = [
    plan,
    '',
    '本次执行工作目录 · ' + workspace,
    '相对路径均以本次确认的工作目录为准。编辑和运行命令前核对工程，发现目录与目标不符时停止并说明，勿在同名目录中继续。',
    ...(workspace.includes('[') ? ['路径含方括号。PowerShell 运行前请使用 Set-Location -LiteralPath 定位到上述工作目录，再核对 Get-Location。'] : []),
    ...(task.inputPaths ?? []).map(entry => '必要输入 · ' + entry),
    ...outputTargets(task).map(file => '指定交付文件（完成后逐项报告 [FILE]） · ' + file),
    ...(task.readScope ?? []).map(entry => '本次额外只读路径 · ' + entry.path),
    '',
    outputDirectoryHeading,
    '',
    '    ' + outputDirectory,
    '',
    reviewOwner ? '## 执行要求' : '## 执行与验收',
    ...(reviewOwner ? [
      '由 Antigravity 决定实施方案并审查结果。按方案完成必要的搜索、编辑、构建和测试。仅运行已授权的检查。',
      '先完成相关编辑，再在最终工作版本运行必要的编译和测试。同一命令、工作目录、目标配置与输入版本的检查执行一次，已核实的结果直接引用；只在相关输入改变后复查对应项。',
      '优先使用项目已有构建和测试入口。确认基线覆盖本次目标、配置、工具链及依赖时使用原生增量；基线缺失、变化或无法确认时执行方案允许的完整检查。',
      '工具输出保留退出码、失败位置和简短摘要。长日志写入任务临时目录，验证用现有入口或可机械执行的检查，避免重复读取整份输出。',
      ...(managedChecks?.length ? [
        '以下检查由本机执行器在实施完成后运行并回传结果，' + engineName(engine) + ' 无需运行或为其单独汇报。',
        ...managedChecks.map((check) => '- ' + check.name),
      ] : []),
    ] : acceptanceInstructions(spec)),
    ...(verifier && !managedChecks?.some((check) => check.command === verifier.command) ? [
      reviewOwner
        ? '项目配置有现成的检查命令。只有本次方案要求且允许时，执行一次并保留结果，检查时限 ' + verifier.timeoutSeconds + ' 秒。'
        : '项目设有一条交付后由本机执行器核对的命令。若本次原本就需要运行同一命令，可使用该命令的真实结果自检，无需为了汇报重复执行。配置命令如下：',
      '    ' + verifier.command,
    ] : []),
    '',
    '独立产物未指定保存目录时存入上述目录。按需创建目录，保留任务指定的文件名。',
    fileDelivery
      ? '本轮要求交付实际文件。将最终文件保存在工作区内，优先采用任务指定的工作区内路径。回复只列产物和必要的自检结果，不贴整份文件内容。'
      : '使用用户明确指定或已确认的保存位置。桌面、项目根目录、带目录的相对路径或绝对路径都优先于默认目录。只有文件名时，使用默认目录。',
    '工程文件按项目结构修改。自行完成实现、允许的检查和必要修正。严格遵守原任务的禁止项和交付格式。',
    '只在必要时查询环境。定位程序优先用 Get-Command 或 command -v，单独查询，查位置时不要启动程序。权限被拒绝或超时后，不要换工具或改写命令重复申请同一操作。',
    ...(noTestCode ? [noTestCodeInstruction + '禁止内联测试、模拟运行环境或注入测试逻辑，包括 PowerShell 管道、here-string、node -e 和 python -c 中的测试。只用成品本身及允许的现有检查完成自检，不得换写法重试被拦截的测试。'] : []),
    (engine === 'dsh' ? '仅在引擎允许的任务临时目录创建必要的临时文件。' : '临时文件只写入本次任务的 OPENCODE_TASK_TEMP 环境变量所指目录，执行器负责回收。') +
      '保护已有和无关文件，禁止按前缀或通配符批量清理项目或产物目录。',
    '最终报告每个独立交付文件另起一行写 [FILE] 加本机绝对路径，仅写路径、不加引号或标点。不得把临时文件当作产物。没有独立交付文件时完全省略 [FILE] 行，不要写「无」或说明。修改现有工程或仅执行命令时无须列工程文件。',
    reviewOwner
      ? '最终报告逐行使用标签。完成后用 [SUCCESS] 一行概括结果和主要改动路径。用 [CHECK] 每项一行写简短结果、实际是否增量或复用及可用的退出码。用 [UNCHECKED] 单列必要但未完成的检查。保留关键事实，省略源码、长日志、命令全文和过程叙述。'
      : '确认完成后才写 [SUCCESS] 和简短结果。即使用户只要文件，内部报告仍须保留规定的自检行。执行器会单独展示验收依据，交付物内不写自检说明。',
    '仅在确有未解决的错误时用 [ERROR] 写明具体原因。没有错误时必须省略整行 [ERROR]，不要填“无”或“None”。',
    '',
  ].join('\n');
  writeFileSync(path.join(directory, 'plan.md'), handoff, { flag: 'wx' });
  const createdAt = Date.now();
  writeJson(path.join(directory, 'task.json'), {
    workspace, outputDirectory, engine, maxOutputTokens, plan, spec, createdAt, retryOf, conversationId,
    permissionMode: task.permissionMode, readScope: task.readScope, realOutput: task.realOutput, requestId: task.requestId,
    chatWorkspace: task.chatWorkspace,
    suggestedWorkspace: task.suggestedWorkspace, inputPaths: task.inputPaths, useProjectCheck: task.useProjectCheck,
    outputPaths: task.outputPaths, realTargets: task.realTargets,
    configSource: ['once', 'conversation', 'project', 'global'].includes(configSource) ? configSource : 'global',
    pluginVersion: serverInfo.version,
    ...(engine === 'opencode' && model && { model }), ...(verifier && { verifier }),
    ...engineOptions(engine, task),
    ...(reviewOwner && { reviewOwner }),
    ...(managedChecks?.length && { managedChecks }),
    ...(fileDelivery && { fileDelivery, handoffSource }),
    ...(noTestCode && { noTestCode }),
  });
  writeFileSync(path.join(directory, 'decision'), 'execute', { flag: 'wx' });
  void updateRecent(ticket, createdAt);
  return true;
}

function loadJob(ticket) {
  return readJob(path.join(jobsRoot, ticketSchema.parse(ticket)));
}

function handoffPlan(job) {
  if (typeof job.plan === 'string') return job.plan;

  // Older jobs stored the original brief and the launcher guidance together in plan.md.
  try {
    const saved = readFileSync(job.planFile, 'utf8');
    const guidance = job.outputDirectory
      ? saved.lastIndexOf(`\n\n${outputDirectoryHeading}\n\n    ${job.outputDirectory}\n`)
      : -1;
    return (guidance < 0 ? saved : saved.slice(0, guidance)).trim();
  } catch {
    return '';
  }
}

function planForDisplay(original) {
  const prose = [];
  for (const rawLine of original.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^(?:`{3,}|~{3,}|<\/?[a-z][\w:-]*(?:[\s/>]|$)|(?:const|let|var|function|import|export)\s+\S)/i.test(line)
      || /<!doctype\s+html\b|(?:^|\s)[.#*][\w-]*\s*\{\s*[\w-]+\s*:/i.test(line)) break;
    if (line) prose.push(line.replace(/^#{1,6}\s+/, '').replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, (_, bold, inline) => bold ?? inline));
  }
  const text = [...prose.join('\n')];
  const limit = 320;
  return text.length > limit ? text.slice(0, limit).join('') + '…' : text.join('');
}

function readState(job) {
  if (existsSync(job.result)) return readJson(job.result);
  const progress = existsSync(job.progress) ? readJson(job.progress) : null;
  if (progress?.workerPid && processIsRunning(progress.workerPid)) {
    if (Date.now() - progress.updatedAt > workerLease) {
      return { status: 'unknown', problem: '执行进程暂时没有响应，请稍后刷新。', retry: true };
    }
    return existsSync(job.stopRequest) ? { ...progress, status: 'stopping' } : progress;
  }
  if (processIsRunning(progress?.pid)) {
    // Pre-2.8.1 jobs have a launcher PID only. Never use it as a stop handle.
    return progress.workerPid
      ? { status: 'unknown', problem: '执行器中断，启动进程仍在运行。', retry: true }
      : progress;
  }
  if (!existsSync(job.decision)) return { status: 'pending' };
  if (readFileSync(job.decision, 'utf8') === 'skip') return { status: 'skipped' };
  if (!progress && Date.now() - statSync(job.decision).mtimeMs < workerLease) return { status: 'starting' };
  // The worker publishes the result before exiting. Recheck after observing a dead process.
  if (existsSync(job.result)) return readJson(job.result);
  const interrupted = {
    status: 'unknown', exitCode: null, finishedAt: Date.now(), activity: progress?.activity,
    problem: '执行进程已中断，未收到最终结果。请检查项目改动和任务日志。',
  };
  cleanupJob(job, interrupted);
  writeJson(job.result, interrupted);
  return interrupted;
}

async function recoverInterruptedJobs() {
  if (!existsSync(jobsRoot)) return;
  for await (const entry of await opendir(jobsRoot)) {
    if (!entry.isDirectory() || !ticketSchema.safeParse(entry.name).success) continue;
    if (existsSync(path.join(jobsRoot, entry.name, 'result.json'))) continue;
    try { readState(loadJob(entry.name)); } catch { /* A partial record cannot block other jobs. */ }
  }
}

function conversationDisplay(conversationId, workspace = '', plan = '') {
  const id = typeof conversationId === 'string' && uuidPattern.test(conversationId) ? conversationId.toLowerCase() : '';
  if (!id) return { conversationId: null, conversationTitle: '' };
  let title = '';
  try {
    const state = conversations.get(id, { workspace });
    title = state.alias || state.title || '';
  } catch { /* Fall back to the task plan title. */ }
  if (!title && typeof plan === 'string') {
    const line = plan.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? '';
    title = [...line].slice(0, 80).join('');
  }
  return { conversationId: id, conversationTitle: title || id };
}

function jobStatus(job, { includeResult = false } = {}) {
  const state = readState(job);
  const update = { engine: job.engine, status: state.status, exitCode: state.exitCode ?? null };
  if (state.acceptance) {
    const { status, message } = state.acceptance;
    update.acceptance = includeResult ? state.acceptance : { status, message };
  }
  if (state.activity) update.activity = state.activity;
  if (state.finishedAt) update.finishedAt = state.finishedAt;
  if (!includeResult) return update;
  if (job.maxOutputTokens != null) update.maxOutputTokens = job.maxOutputTokens;
  Object.assign(update, engineOptions(job.engine, job));
  const display = conversationDisplay(job.conversationId, job.workspace, handoffPlan(job));
  update.configSource = ['once', 'conversation', 'project', 'global'].includes(job.configSource) ? job.configSource : 'global';
  update.conversationId = display.conversationId;
  update.conversationTitle = display.conversationTitle;
  if (job.handoffSource) update.handoffSource = job.handoffSource;
  if (job.reviewOwner) update.reviewOwner = job.reviewOwner;
  if (state.verifying) update.verifying = true;
  if (state.projectVerification) update.projectVerification = state.projectVerification;
  if (job.createdAt) update.createdAt = job.createdAt;
  if (job.pluginVersion) update.pluginVersion = job.pluginVersion;
  if (state.cleanupWarning) update.cleanupWarning = state.cleanupWarning;
  if (state.logError) update.logError = state.logError;
  if (state.artifacts) update.artifacts = state.artifacts;
  if (state.position && state.status === 'queued') update.position = state.position;
  if (state.conflict && state.status === 'queued') update.conflict = true;
  if (state.cancelledBeforeStart) update.cancelledBeforeStart = true;
  if (state.workerPid && ['queued', 'starting', 'running'].includes(state.status)) {
    update.canStop = true;
    const permission = pendingPermission(job.directory);
    if (permission) update.permission = permission;
    if (state.stopProblem) update.stopProblem = state.stopProblem;
  }
  if (state.retry) update.retry = true;
  if (job.retryOf) {
    update.retryOf = job.retryOf;
    if (existsSync(path.join(job.directory, 'review-returned'))) update.reviewReturned = true;
  }
  if (['failed', 'startup_failed'].includes(state.status)) {
    const next = retryTicket(job.ticket);
    if (existsSync(path.join(jobsRoot, next, 'task.json'))) update.retryTicket = next;
    else if (handoffPlan(job).trim()) {
      update.canRetry = true;
      update.confirmRetry = true;
      // Old hosts silently ignore unknown arguments. Advertise the switch
      // on the live status rather than guessing support from the task version.
      update.retryEngines = engineIds.filter(id => id !== job.engine);
      update.retryEngine = update.retryEngines[0]; // Older cards accept a single target.
    }
  }
  if (existsSync(job.result)) {
    update.finishedAt = Number.isFinite(state.finishedAt) ? state.finishedAt : statSync(job.result).mtimeMs;
  }
  if (['done', 'failed', 'startup_failed', 'unknown', 'stopped'].includes(state.status)) {
    if (typeof state.summary === 'string' && state.summary.trim()) update.summary = state.summary.trim();
    if (typeof state.problem === 'string' && state.problem.trim()) update.problem = legacyDshIssue(job, state) || state.problem.trim();
  }
  return update;
}

function recentStatus() {
  try {
    if (!existsSync(recentFile)) return null;
    return jobStatus(loadJob(readJson(recentFile).ticket));
  } catch {
    // History is optional. A stale pointer or unreadable job must not break the settings form.
    return null;
  }
}

function startWorker(job) {
  function failed(error) {
    writeJson(job.result, { status: 'startup_failed', exitCode: null, problem: error.message, finishedAt: Date.now() });
  }
  try {
    const proc = spawn(process.execPath, [worker, job.directory], {
      detached: true, windowsHide: true, stdio: 'ignore',
    });
    proc.once('error', failed);
    // The host can unmount the chat iframe while the worker is running.
    // Retries from history may have no await_result subscriber at all.
    if (cards) {
      const timer = setInterval(() => syncPermissionCard(job), 800).unref();
      proc.once('close', () => {
        clearInterval(timer);
        cards.release(job.ticket);
      });
    }
    proc.once('exit', () => {
      try {
        if (existsSync(job.result)) return;
        if (!existsSync(job.progress)) {
          failed(new Error('无法启动本机执行进程，请检查插件安装文件。'));
        } else if (job.reviewOwner) {
          const status = readState(job);
          if (status.retry && !existsSync(job.result)) {
            writeJson(job.result, { status: 'unknown', exitCode: null, problem: status.problem, finishedAt: Date.now() });
          }
        }
      } catch (error) {
        console.error('无法读取执行进程退出记录。', error.message);
      }
    });
    proc.unref();
  } catch (error) {
    failed(error);
  }
}

async function confirmHandoff(ticket) {
  const directory = path.join(jobsRoot, ticket);
  const deadline = Date.now() + 15_000;
  let job;
  while (Date.now() < deadline) {
    if (existsSync(path.join(directory, 'decision'))) {
      job ??= loadJob(ticket);
      const engine = engineName(job.engine);
      const state = readState(job);
      if (state.status === 'queued') {
        return handoffResult('已加入 ' + engine + ' 等待队列，当前排在第 ' + state.position + ' 位。请查看任务状态卡。', ticket);
      }
      if (state.status === 'startup_failed') {
        return { ...handoffResult(engine + ' 启动失败。' + state.problem, ticket), isError: true };
      }
      if (!['starting', 'running', 'stopping'].includes(state.status)) {
        return handoffResult('该委托已有结果，请查看任务状态卡。', ticket);
      }
      if (state.ready || state.status !== 'starting') return handoffResult('本任务已交给 ' + engine + '。', ticket);
    }
    await delay(60);
  }
  return handoffResult('尚未确认执行引擎启动，请查看任务状态卡，避免重复提交。', ticket);
}

function stopJob(job) {
  if (!jobStatus(job, { includeResult: true }).canStop) return false;
  try {
    writeFileSync(job.stopRequest, '', { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return true;
}

registerAppResource(server, name, uri, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
  contents: [{
    uri, mimeType: RESOURCE_MIME_TYPE, text: readFileSync(card, 'utf8'),
    _meta: { ui: { prefersBorder: true } },
  }],
}));

registerAppTool(server, 'opencode_open_panel', {
  title: name,
  description: 'Open Agent Bridge settings.',
  inputSchema: {
    conversationId: z.uuid().transform((id) => id.toLowerCase()).nullish()
      .describe('仅由 Antigravity 钩子注入当前会话编号，模型请留空。'),
    workspace: z.string().trim().min(1).optional(),
  },
  annotations: { readOnlyHint: true },
  _meta: {
    ui: { resourceUri: uri },
    'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: name }, { type: 'global', title: name }] },
  },
}, handle(({ conversationId, workspace } = {}) => {
  const panel = randomUUID();
  panels.add(panel);
  return respond('Agent Bridge 已打开。', {
    _meta: {
      opencodePanel: panel,
      uiLanguage: uiLanguage(),
      ...(conversationId && { focusConversationId: conversationId }),
      ...(workspace && { focusWorkspace: workspace }),
    },
  });
}));

const update = updateController({
  pluginRoot: fileURLToPath(new URL('../', import.meta.url)), dataRoot,
  current: serverInfo.version, language: uiLanguage,
});
registerAppTool(server, 'opencode_update', {
  description: 'Check GitHub releases, select an update channel, or confirm installation of a specific version in the sidebar.',
  inputSchema: {
    panel: ticketSchema,
    action: z.enum(['status', 'auto', 'check', 'configure', 'install']),
    channel: z.enum(['stable', 'beta']).optional(),
    automatic: z.boolean().optional(),
    version: z.string().max(64).optional(),
  },
  annotations: { destructiveHint: true, openWorldHint: true },
  _meta: appOnly,
}, handle(async ({ panel, ...args }) => {
  requirePanel(panel);
  return respond('Agent Bridge', { structuredContent: await update(args) });
}));

registerAppTool(server, 'opencode_switch', {
  description: 'Set the engine, models, per-engine output token limits, Claude and Harness effort, Harness teams, or output folder. View the latest task status.',
  inputSchema: {
    panel: ticketSchema,
    language: z.enum(['zh-CN', 'en']).optional(),
    permissionMode: permissionSchema.optional(),
    enabled: z.boolean().optional(),
    engine: engineSchema.optional(),
    ...harnessSchema.shape,
    ...claudeSchema.shape,
    ...tokenFields(tokenCount.optional()),
    model: modelSchema.optional(),
    outputDirectory: outputDirectorySchema.optional(),
  },
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(({ panel, language, permissionMode, enabled, engine, model, claudeModel, claudeEffort, dshModel, dshEffort, dshTeam, outputDirectory, ...limits }) => {
  requirePanel(panel);
  if ([language, permissionMode, enabled, engine, model, claudeModel, claudeEffort, dshModel, dshEffort, dshTeam, outputDirectory, ...Object.values(limits)].some((value) => value !== undefined)) mkdirSync(dataRoot, { recursive: true });
  if (outputTokenKeys.some(key => limits[key] !== undefined)) {
    writeJson(tokenFile, tokenSettings.parse({ ...selectedLimits(), ...limits }));
  }
  if (permissionMode !== undefined) writeJson(permissionFile, { mode: permissionMode });
  if (language !== undefined) writeJson(languageFile, { language });
  if (claudeModel !== undefined || claudeEffort !== undefined) {
    const claude = selectedClaude();
    if (claudeModel !== undefined) claude.claudeModel = claudeModel;
    if (claudeEffort !== undefined) claude.claudeEffort = claudeEffort;
    writeJson(claudeFile, claude);
  }
  if (dshModel !== undefined || dshEffort !== undefined || dshTeam !== undefined) {
    const harness = selectedHarness();
    if (dshModel !== undefined) harness.dshModel = dshModel;
    if (dshEffort !== undefined) harness.dshEffort = dshEffort;
    if (dshTeam !== undefined) harness.dshTeam = dshTeam;
    writeJson(harnessFile, harnessOptions(harness));
  }
  if (enabled !== undefined) writeJson(preferencesFile, { autoExecute: enabled });
  if (engine !== undefined) writeJson(engineFile, { engine });
  if (model !== undefined) writeJson(modelFile, { model });
  if (outputDirectory !== undefined) writeJson(outputDirectoryFile, { directory: outputDirectory });
  const last = recentStatus();
  return respond('执行器设置', {
    structuredContent: { ...globalSettings(), permissionMode: permissionDefault(), language: uiLanguage(), pluginVersion: serverInfo.version, last },
  });
}));

function modelCatalogs() {
  return {
    opencode: modelCatalog(async (workspace) => modelChoices(await listModels(launcher, modelSchema, workspace))),
    dsh: modelCatalog((workspace) => listDshModels({ workspace })),
    claude: modelCatalog((workspace, claudeModel) => listClaudeModels({ workspace, claudeModel })),
  };
}
let catalogs = modelCatalogs();
registerAppTool(server, 'opencode_list_models', {
  description: 'List local model names, providers and IDs for an engine. Defaults to OpenCode and its effort levels.',
  inputSchema: {
    panel: ticketSchema.optional(), sessionToken: ticketSchema.optional(),
    choice: z.object({ ticket: ticketSchema, token: ticketSchema, visible: z.boolean().optional() }).optional(),
    engine: z.enum(Object.keys(catalogs)).optional(), claudeModel: claudeModelSchema,
    workspace: z.string().trim().min(1).optional(), refresh: z.boolean().optional(),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(async ({ panel, sessionToken, choice, engine = 'opencode', claudeModel, workspace, refresh }) => {
  if (choice) {
    const record = choices.requirePending(choice.ticket, choice.token);
    workspace = workspace ? scopeFor(record, workspace, engine).task.workspace : record.task.workspace;
    if (choice.visible) foreground.visible(choice.ticket, choice.token);
  } else if (sessionToken) {
    const binding = requireSessionToken(sessionToken);
    if (workspace !== undefined && (!binding.workspace || !sameWorkspace(workspace, binding.workspace))) {
      throw new Error('会话配置授权不能用于其他工作区。');
    }
  } else {
    requirePanel(panel);
  }
  try {
    const catalog = await catalogs[engine](workspace && localDirectory(workspace), refresh, engine === 'claude' ? claudeModel : undefined);
    return respond(engineName(engine) + ' 模型列表', { structuredContent: catalog });
  } catch {
    if (engine === 'claude') throw new Error('无法读取 Claude Code 模型列表，请检查 CLI 和 ACP 适配器。');
    if (engine === 'dsh') throw new Error('无法读取模型列表。请确认本机 DeepSeek Harness CLI 和 ACP 配置可用，再重新加载列表。');
    throw new Error('无法读取模型列表。请确认本机 OpenCode CLI 和供应商配置可用，再重新加载列表。');
  }
}));

function historyItem(ticket) {
  const job = loadJob(ticket);
  return {
    ...conversationStatus(job).structuredContent,
    workspace: job.workspace, outputDirectory: job.outputDirectory, model: job.model || '',
    logAvailable: existsSync(job.logPath),
  };
}

registerAppTool(server, 'opencode_project', {
  description: 'View, save or reset project settings by working directory. Projects inherit global settings by default.',
  inputSchema: {
    panel: ticketSchema, action: z.enum(['list', 'read', 'save', 'reset']),
    workspace: z.string().trim().min(1).optional(), overrides: overridesSchema.optional(),
  },
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(async ({ panel, action, workspace, overrides }) => {
  requirePanel(panel);
  if (action === 'list') {
    const recent = await historyPage(jobsRoot, 1, (_, workspace) => ({ workspace }));
    const paths = recent.items.map((item) => item.workspace).filter(Boolean);
    return respond('本机项目', { structuredContent: { projects: projects.list(paths) } });
  }
  if (!workspace) throw new Error('请填写项目工作目录。');
  const directory = localDirectory(workspace);
  if (action === 'save' && !overrides) throw new Error('请提供要保存的项目配置。');
  const settings = action === 'read' ? projects.get(directory)
    : projects.save(directory, action === 'reset' ? null : overrides);
  return respond('项目设置', { structuredContent: settings });
}));

const recentJobsDirCache = new Map();
const recentJobScanLimit = 100;
let recentJobsRootMtime;
let recentJobsDirNames;

function readRecentJobRecord(ticket) {
  try {
    const task = readJson(path.join(jobsRoot, ticket, 'task.json'));
    if (typeof task.conversationId !== 'string') return null;
    let updatedAt = Number.isFinite(task.createdAt) ? task.createdAt : 0;
    try {
      const state = readJson(path.join(jobsRoot, ticket, 'result.json'));
      if (Number.isFinite(state.finishedAt)) updatedAt = Math.max(updatedAt, state.finishedAt);
    } catch { /* Keep the task creation time when no result exists. */ }
    return { conversationId: task.conversationId, workspace: task.workspace, plan: task.plan,
      createdAt: task.createdAt, updatedAt };
  } catch { return null; }
}

async function recentConversationJobs() {
  const records = [];
  if (!existsSync(jobsRoot)) {
    recentJobsDirCache.clear();
    recentJobsRootMtime = undefined;
    recentJobsDirNames = undefined;
    return records;
  }
  let rootMtime;
  try { rootMtime = statSync(jobsRoot).mtimeMs; } catch { return records; }
  if (recentJobsRootMtime !== rootMtime || !recentJobsDirNames) {
    try {
      recentJobsDirNames = readdirSync(jobsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && ticketSchema.safeParse(entry.name).success)
        .map((entry) => entry.name);
      recentJobsRootMtime = rootMtime;
    } catch {
      recentJobsDirNames = [];
    }
  }
  const present = new Set(recentJobsDirNames);
  for (const ticket of recentJobsDirCache.keys()) {
    if (!present.has(ticket)) recentJobsDirCache.delete(ticket);
  }
  const directories = [];
  for (const ticket of recentJobsDirNames) {
    try {
      directories.push({ ticket, mtime: statSync(path.join(jobsRoot, ticket)).mtimeMs });
    } catch { /* A removed directory is ignored. */ }
  }
  directories.sort((a, b) => b.mtime - a.mtime);
  let scanned = 0;
  for (const { ticket, mtime } of directories) {
    const cached = recentJobsDirCache.get(ticket);
    if (cached && cached.mtime === mtime) {
      if (cached.record) records.push(cached.record);
      continue;
    }
    if (scanned >= recentJobScanLimit) continue;
    scanned++;
    const record = readRecentJobRecord(ticket);
    recentJobsDirCache.set(ticket, { mtime, record });
    if (record) records.push(record);
  }
  records.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  return records.slice(0, 100);
}

registerAppTool(server, 'opencode_conversation', {
  description: 'View, save or reset settings for one Antigravity conversation. Conversation overrides inherit from project and global defaults.',
  inputSchema: {
    panel: ticketSchema.optional(), sessionToken: ticketSchema.optional(),
    action: z.enum(['list', 'read', 'save', 'reset', 'prune_archived']),
    conversationId: z.uuid().transform((id) => id.toLowerCase()).optional(),
    workspace: z.string().trim().min(1).optional(),
    overrides: conversationOverridesSchema.optional(),
    alias: z.string().nullable().optional(),
    pruneHidden: z.boolean().optional(),
  },
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(async ({ panel, sessionToken, action, conversationId, workspace, overrides, alias, pruneHidden }) => {
  if (sessionToken) {
    const token = requireSessionToken(sessionToken);
    if (action === 'list' || action === 'prune_archived') throw new Error('该操作需要在侧栏中执行。');
    if (!conversationId) throw new Error('请提供会话编号。');
    if (conversationId !== token.conversationId) throw new Error('会话配置授权不能用于其他会话。');
    if (workspace !== undefined && (!token.workspace || !sameWorkspace(workspace, token.workspace))) {
      throw new Error('会话配置授权不能用于其他工作区。');
    }
  } else {
    requirePanel(panel);
  }
  if (action === 'list') {
    return respond('本机会话', { structuredContent: { conversations: conversations.list(await recentConversationJobs()) } });
  }
  if (action === 'prune_archived') {
    const removed = conversations.pruneArchived();
    return respond('清理已归档会话残留', {
      structuredContent: { removed: removed.length, conversationIds: removed,
        conversations: conversations.list(await recentConversationJobs()) },
    });
  }
  if (!conversationId) throw new Error('请提供会话编号。');
  if (action === 'save' && !overrides && alias === undefined && !pruneHidden) {
    throw new Error('请提供要保存的会话配置。');
  }
  const session = readSessionRecord(conversationId);
  const targetWorkspace = workspace || session?.workspace;
  const meta = {};
  if (targetWorkspace) meta.workspace = targetWorkspace;
  if (session?.title) meta.title = session.title;
  if (Number.isFinite(session?.firstSeenAt)) meta.firstSeenAt = session.firstSeenAt;
  if (alias !== undefined) meta.alias = alias;
  if (pruneHidden) meta.pruneHidden = true;
  const settings = action === 'read' ? conversations.get(conversationId, { workspace })
    : conversations.save(conversationId, action === 'reset' ? null : overrides, meta);
  return respond('会话设置', { structuredContent: settings });
}));

registerAppTool(server, 'opencode_preset', {
  title: '命名预设',
  description: 'List, create, update, rename or remove named conversation configuration presets. Sidebar panels can manage presets; session tokens can only list them.',
  inputSchema: {
    panel: ticketSchema.optional(),
    sessionToken: ticketSchema.optional(),
    action: z.enum(['list', 'create', 'update', 'remove']),
    id: z.uuid().transform((id) => id.toLowerCase()).optional(),
    name: z.string().trim().min(1).max(40).optional(),
    engine: engineSchema.optional(),
    model: modelSchema.optional(),
    dshModel: presetDshModelSchema.optional(),
    dshEffort: z.enum(['default', 'off', 'low', 'high', 'max']).nullable().optional(),
    dshTeam: z.boolean().nullable().optional(),
    claudeModel: presetClaudeModelSchema.optional(),
    claudeEffort: z.enum(['default', ...claudeEfforts]).nullable().optional(),
    maxOutputTokens: tokenCount.nullable().optional(),
  },
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(({ panel, sessionToken, action, id, ...values }) => {
  if (sessionToken) {
    requireSessionToken(sessionToken);
    if (action !== 'list') throw new Error('会话配置授权只能读取预设列表。');
  } else {
    requirePanel(panel);
  }
  if (action === 'list') {
    return respond('命名预设', { structuredContent: { presets: presets.list() } });
  }
  if (action === 'create') {
    const created = presets.create(values);
    return respond('已保存预设', { structuredContent: { preset: created, presets: presets.list() } });
  }
  if (!id) throw new Error('请提供预设编号。');
  if (action === 'update') {
    const patch = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
    const updated = presets.update(id, patch);
    return respond('已更新预设', { structuredContent: { preset: updated, presets: presets.list() } });
  }
  if (!presets.remove(id)) throw new Error('找不到指定预设。');
  return respond('已删除预设', { structuredContent: { removed: true, presets: presets.list() } });
}));

registerAppTool(server, 'opencode_session_config', {
  title: '会话配置',
  description: 'Open /bridge-session for the current conversation. For a requested change ALWAYS pass proposedOverrides (e.g. {engine:"claude",claudeModel:"opus"}, {engine:"dsh"}, {paused:true}, {reset:true}) or proposedPresetName. Omit proposals only to view current settings. Read-only until the user confirms in the card.',
  inputSchema: {
    conversationId: z.uuid().transform((id) => id.toLowerCase()).optional()
      .describe('由 Antigravity 钩子自动注入的当前会话编号，不需要模型填写。'),
    workspace: z.string().trim().min(1).optional().describe('由钩子注入的当前工作区，可选。'),
    proposedOverrides: sessionProposalSchema.optional().describe('口头提出、待用户确认的会话配置建议。工具不会直接写盘。'),
    proposedPresetId: z.uuid().transform((id) => id.toLowerCase()).optional()
      .describe('口头套用的命名预设编号。只展开为待确认建议，不会直接写盘。'),
    proposedPresetName: z.string().trim().min(1).max(40).optional()
      .describe('口头套用的命名预设名称。只展开为待确认建议，不会直接写盘。'),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: { ui: { resourceUri: uri, visibility: ['model'] } },
}, handle(({ conversationId, workspace, proposedOverrides, proposedPresetId, proposedPresetName }) => {
  if (!conversationId) throw new Error('缺少会话编号，请由 Antigravity 钩子注入后再试。');
  const conversation = conversations.get(conversationId, { workspace });
  const sessionToken = issueSessionToken(conversationId, conversation.workspace);
  const language = uiLanguage();
  let proposedPreset = null;
  if (proposedPresetId) {
    proposedPreset = presets.get(proposedPresetId) ?? null;
  } else if (proposedPresetName) {
    proposedPreset = presets.findByName(proposedPresetName) ?? null;
  }
  if ((proposedPresetId || proposedPresetName) && !proposedPreset) {
    throw new Error('找不到指定的会话预设。');
  }
  const expanded = proposedPreset ? presetToConversationOverrides(proposedPreset) : null;
  const explicit = proposedOverrides && typeof proposedOverrides === 'object' ? proposedOverrides : null;
  const merged = expanded || explicit ? { ...(expanded ?? {}), ...(explicit ?? {}) } : null;
  return respond('会话配置', {
    structuredContent: {
      sessionToken,
      conversation,
      proposedOverrides: merged,
      proposedPreset,
      presets: presets.list(),
      language,
      pluginVersion: serverInfo.version,
    },
    _meta: { opencodeSessionConfig: { sessionToken, conversationId }, uiLanguage: language },
  });
}));

registerAppTool(server, 'opencode_job_session_config', {
  description: 'Open the inline conversation settings card for the conversation that owns a task.',
  inputSchema: { ticket: ticketSchema },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(({ ticket }) => {
  const job = loadJob(ticket);
  const conversationId = typeof job.conversationId === 'string' && uuidPattern.test(job.conversationId)
    ? job.conversationId.toLowerCase() : '';
  if (!conversationId) throw new Error('该任务没有关联会话，无法调整会话配置。');
  const conversation = conversations.get(conversationId, { workspace: job.workspace });
  const sessionToken = issueSessionToken(conversationId, conversation.workspace || job.workspace || '');
  const language = uiLanguage();
  return respond('会话配置', {
    structuredContent: {
      sessionToken,
      conversation,
      presets: presets.list(),
      language,
      pluginVersion: serverInfo.version,
    },
  });
}));

registerAppTool(server, 'opencode_tasks', {
  description: 'View running and queued tasks or set the local concurrency limit.',
  inputSchema: { panel: ticketSchema, limit: z.number().int().min(1).max(maxLimit).optional() },
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(async ({ panel, limit }) => {
  requirePanel(panel);
  if (limit !== undefined) await saveConcurrency(dataRoot, limit);
  const current = concurrency(dataRoot);
  const items = [];
  let unreadable = 0;
  let position = 0;
  for (const entry of liveTasks(dataRoot)) {
    let item;
    try { item = historyItem(entry.ticket); } catch { unreadable++; continue; }
    if (!['queued', 'starting', 'running', 'stopping'].includes(item.status) && !item.retry) continue;
    if (item.status === 'queued') item.position = ++position;
    items.push({ ticket: entry.ticket, ...item });
  }
  items.sort((a, b) => Number(a.status === 'queued') - Number(b.status === 'queued'));
  return respond('任务管理', { structuredContent: { limit: current, items, unreadable } });
}));

registerAppTool(server, 'opencode_jobs_stop', {
  description: 'Stop only the running or queued tasks selected in the task manager.',
  inputSchema: { panel: ticketSchema, tickets: z.array(ticketSchema).min(1).max(100) },
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(({ panel, tickets }) => {
  requirePanel(panel);
  const results = [];
  for (const ticket of new Set(tickets)) {
    try {
      results.push({ ticket, requested: stopJob(loadJob(ticket)) });
    } catch (error) {
      results.push({ ticket, requested: false, problem: error.message });
    }
  }
  return respond('停止所选任务', { structuredContent: { results } });
}));

registerAppTool(server, 'opencode_history', {
  description: 'View local tasks, results and execution settings, newest first.',
  inputSchema: {
    panel: ticketSchema, page: z.number().int().min(1).optional(),
    conversationId: z.uuid().transform((id) => id.toLowerCase()).optional(),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(async ({ panel, page = 1, conversationId }) => {
  requirePanel(panel);
  const { conversationIds, ...history } = await historyPage(jobsRoot, page, historyItem, {
    ...(conversationId && { conversationId }),
  });
  const conversations = (conversationIds ?? []).map((id) => {
    const display = conversationDisplay(id);
    return { conversationId: id, title: display.conversationTitle, conversationTitle: display.conversationTitle };
  });
  return respond('任务历史', { structuredContent: { ...history, conversations } });
}));

// Resolve exactly the same project as the worker. An invalid directory must never
// silently change a project inspection into a global installation proposal.
function environmentScope(workspace, conversationId) {
  // An adjacent Antigravity window may have completed a repair since startup.
  repairTools.restore();
  let engine;
  let project = workspace ? { workspace } : undefined;
  const conversationKey = typeof conversationId === 'string' && uuidPattern.test(conversationId)
    ? conversationId.toLowerCase() : '';
  let conversation = null;
  if (conversationKey) {
    try { conversation = conversations.get(conversationKey, { workspace }); } catch { conversation = null; }
    if (!project && conversation?.workspace) project = { workspace: conversation.workspace };
  }
  const conversationMeta = (state, resolved) => ({
    conversationId: conversationKey,
    title: state?.alias || state?.title || conversation?.alias || conversation?.title || '',
    workspace: state?.workspace || resolved || conversation?.workspace || '',
  });
  if (project?.workspace) {
    try {
      project.workspace = localDirectory(project.workspace);
    } catch (error) {
      const message = ['EPERM', 'EACCES'].includes(error.code) ? '无法访问项目目录。'
        : error.code === 'ENOENT' ? '项目目录不存在。' : '工作路径应为本机文件夹的绝对路径。';
      return { project, ...(conversationKey && { conversation: conversationMeta(conversation, workspace) }),
        issue: { id: 'workspace', title: '项目工作目录', status: 'error', message,
          guide: '请核对路径是否已移动、磁盘是否在线，并选择当前用户可以读写的文件夹。', navigate: 'workspace' } };
    }
  }
  let source = 'engine.json';
  let meta = conversationKey ? conversationMeta(conversation, project?.workspace) : undefined;
  try {
    engine = selectedEngine();
    source = 'harness.json';
    const harness = selectedHarness();
    source = 'claude.json';
    selectedClaude();
    source = 'preferences.json';
    autoExecute();
    source = 'model.json';
    const model = selectedModel();
    source = 'output-tokens.json';
    selectedLimits();
    source = 'output-directory.json';
    configuredOutputDirectory();
    if (conversationKey) {
      const state = conversations.get(conversationKey, { workspace: project?.workspace || workspace });
      if (!project && state.workspace) {
        try {
          project = { workspace: localDirectory(state.workspace) };
        } catch (error) {
          const message = ['EPERM', 'EACCES'].includes(error.code) ? '无法访问项目目录。'
            : error.code === 'ENOENT' ? '项目目录不存在。' : '工作路径应为本机文件夹的绝对路径。';
          return { engine, project: { workspace: state.workspace }, conversation: conversationMeta(state, state.workspace),
            issue: { id: 'workspace', title: '项目工作目录', status: 'error', message,
              guide: '请核对路径是否已移动、磁盘是否在线，并选择当前用户可以读写的文件夹。', navigate: 'workspace' } };
        }
      }
      const config = state.effective;
      const selected = config.engine || engine;
      const options = engineOptions(selected, config);
      meta = conversationMeta(state, project?.workspace);
      if (!project) {
        return { engine: selected, model: config.model ?? '', harness: { ...config, ...options }, conversation: meta };
      }
      project = { ...project, engine: selected, model: config.model ?? '', ...options,
        outputDirectory: path.resolve(project.workspace, config.outputDirectory || defaultOutputDirectory) };
      return { engine: project.engine, project, harness: project, model: project.model, conversation: meta };
    }
    if (!project) return { engine, harness, model };
    source = 'projects 下该项目的配置';
    const config = projects.get(project.workspace).effective;
    project = { ...project, engine: config.engine, model: config.model, ...engineOptions(config.engine, config),
      outputDirectory: path.resolve(project.workspace, config.outputDirectory || defaultOutputDirectory) };
    return { engine: project.engine, project, harness: project, model: project.model };
  } catch {
    return { engine, project, ...(meta && { conversation: meta }), issue: { id: 'settings', title: '插件配置', status: 'error',
      message: '无法读取 ' + source + '，原配置已保留。',
      guide: '请先备份 ' + dataRoot + '，检查相应文件是否可读、JSON 格式是否完整，或从备份恢复该文件。无需删除任务记录。' } };
  }
}

const environment = repairController({
  tools: repairTools,
  context: (workspace, conversationId) => ({ ...environmentScope(workspace, conversationId), language: uiLanguage() }),
  async inspect({ engine, project, harness, model, issue, conversation }) {
    const pluginVersion = serverInfo.version;
    const extra = conversation ? { conversation } : {};
    if (issue) return { engine, project, checks: [issue], checkedAt: Date.now(), pluginVersion, ...extra };
    const report = await selfCheck({ launcher, worker, dataRoot, modelSchema, selectedModel: () => model,
      project, harness, engine, pluginVersion });
    return { ...report, ...extra };
  },
  invalidate() { catalogs = modelCatalogs(); },
});

const checkConversationSchema = z.uuid().transform((id) => id.toLowerCase()).optional();
const checkScope = { panel: ticketSchema, workspace: z.string().trim().min(1).optional(), conversationId: checkConversationSchema };
registerAppTool(server, 'opencode_self_check', {
  description: 'Check the engine, local environment and project folders without submitting a model task.',
  inputSchema: checkScope,
  annotations: { destructiveHint: false, openWorldHint: false },
  _meta: appOnly,
}, handle(async ({ panel, workspace, conversationId }) => {
  requirePanel(panel);
  const report = await environment.check(panel, workspace, conversationId);
  return respond('环境自检', { structuredContent: uiLanguage() === 'en' ? englishReport(report) : report });
}));

registerAppTool(server, 'opencode_repair', {
  description: 'Apply one local repair confirmed in the sidebar and recheck the environment once.',
  inputSchema: { ...checkScope, token: ticketSchema, confirm: z.literal(true) },
  annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  _meta: appOnly,
}, handle(async (args) => {
  requirePanel(args.panel);
  const result = await environment.repair(args).catch((error) => {
    if (uiLanguage() === 'en') throw new Error(englishRepairMessage(error.message));
    throw error;
  });
  if (uiLanguage() === 'en') {
    result.message = englishRepairMessage(result.message);
    if (result.report) result.report = englishReport(result.report);
  }
  return respond(result.message, { structuredContent: result });
}));

registerAppTool(server, 'opencode_repair_status', {
  description: 'Read the current stage of one sidebar-confirmed local repair.',
  inputSchema: { panel: ticketSchema, token: ticketSchema },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(({ panel, token }) => {
  requirePanel(panel);
  return { content: [], structuredContent: environment.status({ panel, token }) };
}));

registerAppTool(server, 'opencode_prepare_ai_repair', {
  description: 'Prepare a redacted repair request for the issue confirmed in this panel.',
  inputSchema: { ...checkScope, token: ticketSchema, confirm: z.literal(true) },
  annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
  _meta: appOnly,
}, handle((args) => {
  requirePanel(args.panel);
  return respond('AI 修复', { structuredContent: environment.prepare(args) });
}));

server.registerTool('opencode_environment_repair', {
  description: 'Apply the confirmed repair once and recheck it. Only use the user-approved request ID. Never invent an ID.',
  inputSchema: z.object({ requestId: ticketSchema }).strict(),
  annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  _meta: { ui: { visibility: ['model'] } },
}, handle(async ({ requestId }) => {
  try {
    return respond(await environment.modelRepair(requestId));
  } catch {
    return respond(uiLanguage() === 'en' ? 'Repair unavailable. Run a new check in Agent Bridge. Do not retry.'
      : '修复授权无效或当前无法修复。请从面板重新自检，不要重试。', { isError: true });
  }
}));

registerAppTool(server, 'opencode_log_policy', {
  description: 'View or set log retention in days for completed tasks. Saving checks for expired logs. Use 0 to keep logs indefinitely.',
  inputSchema: { panel: ticketSchema, days: retentionSchema.optional() },
  annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(async ({ panel, days }) => {
  requirePanel(panel);
  return respond('日志自动清理', { structuredContent: await logs.configure(days) });
}));

function sameSelection(a, b) {
  return a && b && a.engine === b.engine && a.model === b.model && a.effort === b.effort;
}

function choiceOptions(project, conversation, previous, requestedEngine) {
  const { overrides, global } = project;
  const defaults = Object.fromEntries(engineIds.map(engine => [engine, executionSelection({
    engine, model: overrides.model ?? global.model, ...engineOptions(engine, overrides, global),
  })]));
  return {
    permissionMode: permissionDefault(), engine: requestedEngine ?? project.effective.engine, source: project.configSource, defaults,
    ...(conversation?.saved && { saved: executionSelection(conversation.effective) }),
    ...(previous && { previous: executionSelection(previous) }),
  };
}

const readTarget = entry => ({ kind: entry.directory ? 'directory' : 'read', value: entry.path });

function choiceStatus(record) {
  const { ticket, token, task, options, engine, expiresAt, status } = record;
  if (status !== 'awaiting_confirmation') {
    const cancelled = status === 'cancelled';
    const problem = uiLanguage() === 'en'
      ? (cancelled ? 'Cancelled. No task was started.' : 'Confirmation expired. No task was started.')
      : (cancelled ? '已取消本次执行，任务未启动。' : '确认已过期，任务未启动。');
    return { ticket, engine, status: 'stopped', cancelledBeforeStart: true, problem, language: uiLanguage() };
  }
  // The ticket stays with the originating chat. Prefill the same preview
  // used for a manual switch, without starting a job or granting access.
  const hints = pathHints(task);
  const directory = initialWorkspace(task, hints.recommended);
  if (directory) {
    if (!hints.suggestions.includes(directory)) hints.suggestions.unshift(directory);
    try {
      const initial = preview(record, directory);
      if (samePath(initial.workspace, directory)) hints.initial = initial;
    } catch (error) {
      hints.previewError = error.message;
    }
  }
  if (hints.suggestedReads?.length) {
    const rules = listRules(dataRoot, hints.initial?.workspace ?? task.workspace);
    for (const entry of hints.suggestedReads) {
      const effect = ruleEffect(rules, readTarget(entry));
      if (effect === 'deny') entry.blocked = true;
      if (effect === 'allow') entry.remembered = true;
    }
  }
  return { ticket, status, language: uiLanguage(), engine, plan: planForDisplay(task.plan),
    choice: { ...options, token, expiresAt, workspace: task.workspace, conversationId: task.conversationId,
      access: { ...hints, inputPaths: task.inputPaths ?? [], output: task.outputDirectory,
        targets: outputTargets(task), queue: queueHint(task), commands: commandPreview(task) },
      goal: task.plan.split('\n', 1)[0].slice(0, 240) } };
}

function pendingReceipt(record) {
  const { ticket, status } = record;
  const message = status === 'awaiting_confirmation'
    ? '仅在卡片显示「待确认」时，才需要选择执行器、模型和推理等级并点击「确认执行」。请在提醒中保留「待确认」条件和本次卡片编号 AB-' + ticket.slice(0, 12) + '。'
    : choiceStatus(record).problem;
  const text = message + ' 委托编号 ' + ticket + '。请调用一次 opencode_await_result 等待结果，不要自行执行、确认或重复委托。';
  return { ...handoffResult(text, ticket), structuredContent: {
    ticket, status: status === 'awaiting_confirmation' ? status : 'cancelled', message: text,
  } };
}

registerAppTool(server, 'opencode_job_retry', {
  description: 'Prepare a one-time execution choice before retrying a failed task. Preserve its original plan and output folder.',
  inputSchema: { ticket: ticketSchema, engine: engineSchema.optional() },
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(async ({ ticket, engine }) => {
  const previous = loadJob(ticket);
  if (!['failed', 'startup_failed'].includes(readState(previous).status) || !existsSync(previous.result)) {
    throw new Error('只能重试启动失败或执行失败的任务。');
  }
  const next = retryTicket(ticket);
  if (!choices.started(next)) {
    // An old machine or a renamed folder can leave a missing working directory.
    // Keep the retry editable. Confirmation still requires a readable directory.
    const workspace = localPath(previous.workspace) && !existsSync(previous.workspace)
      ? previous.workspace : localDirectory(previous.workspace);
    const project = projects.get(workspace);
    if (!project.global.enabled) throw new Error('Orchestrator模式已关闭。请在执行器设置中开启后重试。');
    if (project.overrides.paused) throw new Error('该项目已暂停执行，请在项目配置中恢复后重试。');
    const conversationId = typeof previous.conversationId === 'string' && uuidPattern.test(previous.conversationId)
      ? previous.conversationId.toLowerCase() : undefined;
    const plan = handoffPlan(previous);
    if (conversationId && !existsSync(sessionPath(conversationId))) {
      syncConversationSession(conversationId, previous.chatWorkspace || workspace, plan);
    }
    if (!plan.trim()) throw new Error('未找到原始交接方案，请重新委托。');
    const conversation = conversationId ? conversations.get(conversationId, { workspace, engine }) : null;
    if (conversation?.overrides?.paused === true) throw new Error('当前会话已暂停委托，请在会话配置中恢复后重试。');
    const outputDirectory = path.resolve(workspace, previous.outputDirectory || defaultOutputDirectory);
    const verifier = previous.verifier === undefined ? undefined : verifierSchema.parse(previous.verifier);
    const managedChecks = previous.managedChecks === undefined ? undefined : managedChecksSchema.parse(previous.managedChecks);
    const task = { workspace, plan, outputDirectory, retryOf: ticket, verifier, managedChecks, conversationId,
      chatWorkspace: previous.chatWorkspace || workspace,
      suggestedWorkspace: previous.suggestedWorkspace, inputPaths: previous.inputPaths, useProjectCheck: previous.useProjectCheck,
      outputPaths: previous.outputPaths,
      fileDelivery: previous.fileDelivery, handoffSource: previous.handoffSource, reviewOwner: previous.reviewOwner };
    const record = await choices.prepare(next, task, choiceOptions(project, conversation, previous, engine), previous.requestId);
    if (record) return respond('等待确认重试', { structuredContent: choiceStatus(record) });
  }
  const item = historyItem(next);
  if (item.engine !== (engine ?? previous.engine)) {
    throw new Error('此任务已用 ' + engineName(item.engine) + ' 重试，请在任务历史中查看重试记录。');
  }
  return respond('重试任务', { structuredContent: { ticket: next, created: false, ...item } });
}));

const selectionSchema = z.object({
  engine: engineSchema, model: z.string().max(512), effort: z.string().max(128),
}).strict();

function selectedOptions({ engine, model, effort }) {
  if (engine === 'dsh') return harnessSchema.parse({ dshModel: model, dshEffort: effort || undefined });
  if (engine === 'claude') return claudeSchema.parse({ claudeModel: model || undefined, claudeEffort: effort || undefined });
  if (model.includes('#') || (!model && effort)) throw new Error('请先选择有效的 OpenCode 模型。');
  return { model: modelSchema.parse(model + (effort ? '#' + effort : '')) };
}

const accessSchema = z.object({
  workspace: checkPath, permissionMode: permissionSchema,
  readPaths: z.array(checkPath).max(24).default([]),
  readPreview: z.array(z.object({ path: checkPath, directory: z.boolean() }).strict()).max(24).optional(),
  rememberReads: z.boolean().optional(),
  checkApproval: z.string().max(64).optional(),
}).strict();

function outputFor(workspace, config, fileDelivery) {
  const output = path.resolve(workspace, config.outputDirectory || defaultOutputDirectory);
  if (!fileDelivery || inDeliveryWorkspace(workspace, output)) return output;
  const fallback = path.join(workspace, defaultOutputDirectory);
  return inDeliveryWorkspace(workspace, fallback) ? fallback : workspace;
}

function scopeFor(record, directory, engine) {
  const { task, options } = record;
  const workspace = projectDirectory(directory);
  const changed = !samePath(workspace, task.workspace);
  const project = projects.get(workspace, { engine });
  const original = changed ? projects.get(task.workspace) : project;
  const conversation = task.conversationId ? conversations.get(task.conversationId, { workspace: task.workspace, engine }) : null;
  const config = !changed && conversation ? conversation.effective : project.effective;
  if (!config.enabled || !original.effective.enabled || conversation?.overrides?.paused) {
    throw new Error('当前已关闭或暂停委托，任务没有启动。');
  }
  // v5.4.0 pending records can retain the casing supplied by the host.
  // Pass a single native spelling to the worker, ACP and project checks.
  if (!changed) return { task: { ...task, workspace }, config, options, changed };
  const managedChecks = [...(task.managedChecks ?? [])];
  if (task.useProjectCheck) {
    if (!config.verifier) throw new Error('新目录缺少需要的项目检查命令，请重新委托。');
    managedChecks.splice(-1, 1, { name: '项目检查', ...config.verifier });
  }
  const next = { ...task, workspace, outputDirectory: outputFor(workspace, config, task.fileDelivery),
    verifier: config.verifier, managedChecks };
  return { task: next, config, changed, options: choiceOptions(project, null) };
}

function commandPreview(task) {
  const checks = task.reviewOwner ? task.managedChecks ?? [] : task.verifier ? [task.verifier] : [];
  return checks.flatMap(check => [check.command, check.incremental?.command].filter(Boolean).map(command =>
    ({ command, directory: path.resolve(task.workspace, check.directory || '.') })));
}

function queueHint(task) {
  try {
    const item = { ticket: 'preview', resources: resources(task) };
    return admission([...liveTasks(dataRoot), item], item.ticket, concurrency(dataRoot));
  } catch { return null; }
}

function preview(record, directory) {
  const { task, options, changed } = scopeFor(record, directory);
  const commands = commandPreview(task);
  return { workspace: task.workspace, output: task.outputDirectory, engine: options.engine, defaults: options.defaults,
    source: options.source, queue: queueHint(task), targets: outputTargets(task), commands,
    ...(changed && commands.length && { checkApproval: stableTicket(commands) }) };
}

registerAppTool(server, 'opencode_execution_preview', {
  description: 'Preview local task settings for a directory selected on the pending card.',
  inputSchema: { ticket: ticketSchema, token: ticketSchema, workspace: checkPath, inspectHarness: z.boolean().optional() },
  annotations: { readOnlyHint: true, openWorldHint: false }, _meta: appOnly,
}, handle(async ({ ticket, token, workspace, inspectHarness }) => {
  const record = choices.requirePending(ticket, token);
  const result = preview(record, workspace);
  if (inspectHarness) result.harnessAcl = await probeCommand(result.workspace, { harness: true });
  return respond('本次工作目录', { structuredContent: result });
}));

function launchChoice(record, selection, access) {
  const { ticket } = record;
  const { engine } = selection;
  const { task, options, config, changed } = scopeFor(record, access?.workspace ?? record.task.workspace, engine);
  const { workspace, retryOf } = task;
  if (!samePath(workspace, access?.workspace ?? record.task.workspace)) throw new Error('工作目录指向已变更，请重新选择。');
  const commands = commandPreview(task);
  if (changed && commands.length && access?.checkApproval !== stableTicket(commands)) {
    throw new Error('目录已切换，请核对并确认新工作目录的检查命令。');
  }
  const permissionMode = access?.permissionMode ?? record.options.permissionMode ?? 'smart';
  const shown = access?.readPreview ?? [];
  const scope = readScope(permissionMode === 'strict' ? [] : access?.readPaths ?? [], shown);
  const remember = access?.rememberReads;
  if (remember && (permissionMode !== 'smart' || !shown.length)) throw new Error('请先确认本项目要记住的只读权限。');
  if (shown.length) {
    const hints = pathHints(record.task);
    const initial = initialWorkspace(record.task, hints.recommended) ?? record.task.workspace;
    const matches = (list, entry) => list.some(item => item.path === entry.path && item.directory === entry.directory);
    if (!samePath(initial, workspace) || shown.some(entry =>
      !matches(hints.suggestedReads ?? [], entry) || !matches(scope, entry))) {
      throw new Error('只读输入与本次预览不符，请重新确认。');
    }
  }
  if (scope.length) {
    const rules = listRules(dataRoot, workspace);
    if (scope.some(entry => ruleEffect(rules, readTarget(entry)) === 'deny')) {
      throw new Error('项目规则已阻止读取，请先在授权管理中撤销。');
    }
  }
  const resolved = { ...task, permissionMode, readScope: scope, requestId: record.requestId };
  resolved.realOutput = preflight(resolved);
  if (resolved.outputPaths?.length) resolved.realTargets = resolveTargets(resolved, true);
  const previous = !changed && retryOf && loadJob(retryOf);
  const base = previous?.engine === engine ? previous : config;
  const configSource = changed || permissionMode !== record.options.permissionMode || scope.length ? 'once'
    : sameSelection(selection, options.defaults[options.engine]) ? options.source
    : sameSelection(selection, options.saved) ? 'conversation' : 'once';
  const job = { ...resolved, engine, configSource,
    maxOutputTokens: tokenCount.parse(base.maxOutputTokens ?? config.maxOutputTokens),
    ...(engine === 'dsh' && { dshTeam: storedTeam.parse(base.dshTeam) }),
    ...selectedOptions(selection) };
  const saved = [];
  let created;
  try {
    if (remember) {
      for (const entry of shown) {
        const id = rememberRule(dataRoot, workspace, readTarget(entry), 'allow');
        if (id) saved.push(id);
      }
    }
    created = createJob(ticket, job);
  } finally {
    if (!created) for (const id of saved) revokeRule(dataRoot, id);
  }
  if (created) startWorker(loadJob(ticket));
  return { ticket, created, retryOf, reviewOwner: task.reviewOwner };
}

registerAppTool(server, 'opencode_execution_choice', {
  description: 'Apply a one-time choice from this task card or cancel it without running any task.',
  inputSchema: { ticket: ticketSchema, token: ticketSchema, action: z.enum(['confirm', 'cancel']), selection: selectionSchema.optional(), access: accessSchema.optional() },
  annotations: { destructiveHint: false, openWorldHint: true },
  _meta: appOnly,
}, handle(async ({ ticket, token, action, selection, access }) => {
  if (action === 'confirm' && !selection) throw new Error('请选择本次执行配置。');
  const decide = () => choices.decide(ticket, token, action === 'confirm' ? record => launchChoice(record, selection, access) : null);
  const result = action === 'confirm' && access?.rememberReads ? await withRuleWrite(dataRoot, decide) : await decide();
  // A rejected selection is still waiting. Once a decision succeeds the
  // host owns folding again, even if the worker must queue or start slowly.
  cards?.release(ticket);
  if (action === 'cancel') {
    return respond('已取消本次执行', { structuredContent: choiceStatus(result) });
  }
  if (result.retryOf) {
    await confirmHandoff(ticket);
    return respond('重试任务', { structuredContent: { ticket, created: result.created, ...historyItem(ticket) } });
  }
  if (!result.reviewOwner) {
    const reply = await confirmHandoff(ticket);
    return { ...reply, structuredContent: { ticket, status: 'accepted', engine: selection.engine } };
  }
  return acceptedReceipt(ticket);
}));

registerAppTool(server, 'opencode_permission_rules', {
  description: 'List or revoke project permission rules in the settings panel.',
  inputSchema: { panel: ticketSchema, action: z.enum(['list', 'revoke']), id: ticketSchema.optional() },
  annotations: { destructiveHint: true, openWorldHint: false }, _meta: appOnly,
}, handle(async ({ panel, action, id }) => {
  requirePanel(panel);
  if (action === 'revoke') await withRuleWrite(dataRoot, () => revokeRule(dataRoot, id));
  return respond('项目授权', { structuredContent: { rules: listRules(dataRoot) } });
}));

registerAppTool(server, 'opencode_permission', {
  description: 'Decide one pending operation from the bound conversation or task manager.',
  inputSchema: { ticket: ticketSchema, token: ticketSchema, conversationId: ticketSchema.optional(),
    decision: z.enum(['deny', 'once', 'task', 'always', 'block']) },
  annotations: { destructiveHint: false, openWorldHint: true }, _meta: appOnly,
}, handle(args => {
  const job = loadJob(args.ticket);
  if (!['starting', 'running'].includes(readState(job).status)) throw new Error('任务已停止或已结束。');
  decidePermission(job, args);
  cards?.release(args.ticket);
  return respond('已处理权限请求', { structuredContent: { ticket: args.ticket, handled: true } });
}));

function syncPermissionCard(job) {
  if (!cards) return;
  if (pendingPermission(job.directory)) cards.handoff(job.ticket, job.conversationId, job.requestId);
  else cards.release(job.ticket);
}

function conversationStatus(job) {
  const original = handoffPlan(job);
  const plan = planForDisplay(original);
  return respond(engineName(job.engine) + ' 执行状态', {
    structuredContent: { ...jobStatus(job, { includeResult: true }), language: uiLanguage(), ...(plan ? { plan } : original && { planOmitted: true }) },
  });
}

registerAppTool(server, 'opencode_job_status', {
  description: 'Read the handoff plan, engine, task status and result for this conversation card.',
  inputSchema: { ticket: ticketSchema.optional(), execution: z.object(plannedRequest).optional() },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(({ ticket, execution }) => {
  if (!ticket && !execution) throw new Error('缺少任务编号或委托标识。');
  const id = ticket ?? jobTicket({
    workspace: localDirectory(execution.workspace), requestId: execution.requestId, conversationId: execution.conversationId, reviewOwner: 'antigravity',
  });
  const directory = path.join(jobsRoot, id);
  const pending = choices.read(id);
  if (pending && !choices.started(id)) {
    // A remounted card can reach a fresh MCP process after a window reload.
    if (pending.status === 'awaiting_confirmation') cards?.handoff(id, pending.task.conversationId, pending.requestId);
    else cards?.release(id);
    return respond('本次会话配置', { structuredContent: choiceStatus(pending) });
  }
  if (!ticket && !existsSync(path.join(directory, 'decision'))) {
    return respond('正在等待后台任务登记。', { structuredContent: { status: 'starting', language: uiLanguage() } });
  }
  if (!existsSync(path.join(directory, 'task.json'))) {
    return respond('找不到任务记录。', {
      structuredContent: { status: 'unknown', language: uiLanguage(), problem: uiLanguage() === 'en'
        ? 'The task record for this card could not be found.' : '这张执行卡片的任务记录找不到。' },
    });
  }
  const job = loadJob(id);
  syncPermissionCard(job);
  const result = conversationStatus(job);
  if (!ticket) result.structuredContent.ticket = id;
  return result;
}));

registerAppTool(server, 'opencode_job_stop', {
  description: 'Stop the local task associated with this conversation card.',
  inputSchema: { ticket: ticketSchema },
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: appOnly,
}, handle(({ ticket }) => {
  const job = loadJob(ticket);
  stopJob(job);
  return conversationStatus(job);
}));

function handoffResult(text, ticket = null) {
  return respond(text, { _meta: { opencodeRun: { ticket }, uiLanguage: uiLanguage() } });
}

const handoffSchema = z.object({
  suggestedWorkspace: checkPath.optional(),
  workspace: plannedRequest.workspace,
  requestId: plannedRequest.requestId.optional().describe('本轮委托的唯一编号。仅在重试同一次交接时复用，新任务请使用新编号。未提供时每次独立执行。'),
  conversationId: z.uuid().transform((id) => id.toLowerCase()).optional().describe('由 Antigravity 钩子填写，不需要模型提供。'),
  plan: z.string().trim().min(1).describe('简述目标、交付和限制。每项写一行「验收：条件」。可直接核对时用 文件=路径、产物数=N、包含=路径 | 原文、不含=路径 | 原文、命令=原命令。只用已授权的命令，路径相对工作目录，@ 指唯一产物。'),
});

async function dispatchHandoff({ workspace, suggestedWorkspace, inputPaths, outputPaths, plan, requestId, conversationId, managedChecks, useProjectCheck }, handoffSource, reviewOwner) {
  const conversation = typeof conversationId === 'string' && uuidPattern.test(conversationId)
    ? conversationId.toLowerCase() : '';
  const planned = reviewOwner && localDirectory(workspace);
  if (planned) {
    const ticket = jobTicket({ workspace: planned, requestId, reviewOwner, conversationId: conversation });
    if (choices.started(ticket)) return { ticket };
    const pending = choices.read(ticket);
    if (pending && pending.status !== 'awaiting_confirmation') return { ticket, pending };
  }
  if (!autoExecute()) return { message: 'Orchestrator模式已关闭。请由当前 Antigravity 会话按自身权限直接完成任务和验证，完成后汇报结果。' };
  const absolute = planned || localDirectory(workspace);
  if (conversation) syncConversationSession(conversation, absolute, plan);
  const conversationState = conversation ? conversations.get(conversation, { workspace: absolute }) : null;
  if (conversationState?.overrides?.paused === true) {
    return { message: '当前会话已暂停委托。请由当前 Antigravity 会话按自身权限执行并验证。' };
  }
  const projectState = projects.get(absolute);
  const config = conversationState?.effective ?? projectState.effective;
  if (!config.enabled) return { message: '该项目已暂停委托。请由当前 Antigravity 会话按自身权限执行并验证。' };
  const fileDelivery = isDeliveryRequestId(requestId);
  const outputDirectory = outputFor(absolute, config, fileDelivery);
  if (useProjectCheck) {
    if (!config.verifier) throw new Error('本项目没有配置检查命令。请提供已授权的检查入口。');
    managedChecks = managedChecksSchema.parse([
      ...(managedChecks ?? []), { name: '项目检查', ...config.verifier },
    ]);
  }
  const task = { workspace: absolute, chatWorkspace: absolute, suggestedWorkspace, inputPaths, outputPaths, useProjectCheck, plan, outputDirectory, verifier: config.verifier, conversationId: conversation || undefined,
    fileDelivery, handoffSource, reviewOwner, managedChecks };
  const ticket = jobTicket({ ...task, requestId, engine: config.engine, model: config.model, ...engineOptions(config.engine, config) });
  const pending = await choices.prepare(ticket, task, choiceOptions(projectState, conversationState), requestId);
  if (pending?.status === 'awaiting_confirmation') cards?.handoff(ticket, conversation, pending.requestId);
  return { ticket, pending };
}

registerAppTool(server, 'opencode_delegate', {
  title: 'Choose the engine for this task',
  description: 'Prepare a one-time execution choice for the user before delegating the task.',
  inputSchema: handoffSchema.shape,
  annotations: { destructiveHint: false, openWorldHint: true },
  _meta: appOnly,
}, handle(async (args) => {
  const { ticket, message, pending } = await dispatchHandoff(args, 'delegate');
  if (pending) return pendingReceipt(pending);
  return ticket ? confirmHandoff(ticket) : handoffResult(message);
}));

const planItems = z.array(z.string().trim().min(1));
const executionPlanSchema = z.object({
  suggestedWorkspace: checkPath.optional().describe('明确的目标工程绝对目录。卡片会预填可用且与交付位置一致的工程，待用户确认。不要填参考资料目录。'),
  workspace: plannedRequest.workspace,
  requestId: plannedRequest.requestId.describe('本轮交接的唯一编号。重发本轮交接时复用，新任务使用新编号。'),
  conversationId: z.uuid().transform((id) => id.toLowerCase()).optional().describe('由 Antigravity 钩子填写，不需要模型提供。'),
  plan: z.object({
    goal: z.string().trim().min(1).describe('用户要求的结果与工作范围。'),
    inputPaths: z.array(checkPath).max(24).optional().describe('执行前必须读取的文件或工程目录。优先绝对路径，不含待生成产物、仅用于保存的目录或可选文件。'),
    outputPaths: z.array(checkPath).max(24).optional().describe('要求交付的独立文件，每个都必须实际交付。仅文件名使用产物目录，带目录的相对路径使用本次工作目录。用户明确指定的绝对路径保持不变。不要列源码或中间文件。'),
    steps: planItems.min(1).describe('由 Antigravity 决定的实施步骤或设计约束。'),
    constraints: planItems.optional().describe('用户的限制、交付位置和约定格式。'),
    checks: planItems.optional().describe('由所选引擎执行的必要检查或可复用证据。同版本同检查只列一次。'),
    managedChecks: managedChecksSchema.optional().describe('有明确命令且本次已授权时使用。本机执行器会在实施结束后执行，避免同时写入 checks。可提供已确认的增量基线。'),
    useProjectCheck: z.boolean().optional().describe('明确授权本轮使用已配置的项目检查时设为 true。由本机执行器运行一次。'),
  }).strict(),
});

function formatExecutionPlan({ goal, steps, constraints, checks }) {
  return [goal,
    '## 实施步骤', ...steps.map((step, index) => (index + 1) + '. ' + step),
    ...(constraints?.length ? ['## 约束', ...constraints.map((item) => '- ' + item)] : []),
    ...(checks?.length ? ['## 检查', ...checks.map((item) => '- ' + item)] : []),
  ].join('\n');
}

function waitForExecution(job, signal) {
  return new Promise((resolve, reject) => {
    let watcher;
    let lease;
    const finish = (error, result) => {
      watcher?.close();
      clearTimeout(lease);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(result);
    };
    const abort = () => finish(new Error('已取消结果回传，可在原会话卡片查看执行进度。'));
    function check() {
      clearTimeout(lease);
      try {
        if (existsSync(job.result)) return finish(null, readJson(job.result));
        readState(job);
        if (existsSync(job.result)) return finish(null, readJson(job.result));
        // A terminated worker may leave no final file event. Check its lease
        // when it expires, including after the MCP server has been restarted.
        const lastUpdate = statSync(existsSync(job.progress) ? job.progress : job.decision).mtimeMs;
        const remaining = lastUpdate + workerLease - Date.now();
        lease = setTimeout(check, remaining > 0 ? remaining : workerLease);
      } catch (error) { finish(error); }
    }
    if (signal?.aborted) return abort();
    watcher = watch(job.directory, (_event, filename) => {
      if (!filename || filename === 'permission.json') syncPermissionCard(job);
      if (!filename || ['result.json', 'progress.json'].includes(filename)) check();
    });
    watcher.on('error', (error) => finish(error));
    signal?.addEventListener('abort', abort, { once: true });
    check();
  });
}

const resultStates = {
  done: '执行完成', stopped: '已停止', startup_failed: '启动失败',
  failed: '执行失败', unknown: '状态未确认',
};
const executionResultShape = {
  ticket: ticketSchema,
  retryOf: ticketSchema.optional(),
  engine: engineSchema,
  status: z.enum(['done', 'stopped', 'startup_failed', 'failed', 'unknown']),
  exitCode: z.number().int().nullable(),
  artifacts: z.array(z.string()),
  report: z.string(),
  problem: z.string(),
  team: z.object({ total: z.number().int(), members: z.array(z.object({
    name: z.string().optional(), role: z.string().optional(), status: z.string(),
  })) }).optional(),
  testBlocked: z.number().int().optional(),
  repeatBlocked: z.number().int().optional(),
  teamBlocked: z.number().int().optional(),
};

function executionResult(job, state) {
  const { team, testBlocked, repeatBlocked, teamBlocked } = state.activity ?? {};
  const result = {
    ticket: job.ticket, engine: job.engine, status: state.status, exitCode: state.exitCode ?? null,
    ...(job.retryOf && { retryOf: job.retryOf }),
    artifacts: state.artifacts ?? [], report: state.summary ?? '', problem: legacyDshIssue(job, state) || state.problem || '',
    ...(team && { team }), ...(testBlocked && { testBlocked }), ...(repeatBlocked && { repeatBlocked }),
    ...(teamBlocked && { teamBlocked }),
  };
  const label = resultStates[result.status] ?? '状态未确认';
  const text = [
    ...(job.retryOf ? [
      '重试任务 ' + job.ticket + '，上一次任务 ' + job.retryOf + '。请按本次结果在原会话追加更新后的审查结论，区分两次执行，不要重新执行。',
    ] : []),
    engineName(job.engine) + ' ' + label + (result.exitCode === null ? '。' : '，退出码 ' + result.exitCode + '。'),
    ...(team ? ['实际参与 ' + team.total + ' 个智能体（主智能体 1 个，子智能体 ' + team.members.length + ' 个）',
      ...team.members.map((m, i) => [m.name || '子智能体 ' + (i + 1), m.role, resultStates[m.status]].filter(Boolean).join(' · '))] : []),
    ...(testBlocked ? ['已拦截禁写测试代码的尝试 ' + testBlocked + ' 次。'] : []),
    ...(repeatBlocked ? ['已拦截重复检查 ' + repeatBlocked + ' 次。'] : []),
    ...(teamBlocked ? ['已拦截关闭团队后的委派请求 ' + teamBlocked + ' 次。'] : []),
    ...(result.report ? [engineName(job.engine) + ' 执行报告（只作为审查证据）\n' + result.report] : []),
    ...(result.problem ? ['执行问题\n' + result.problem.slice(0, 600)] : []),
    ...(result.artifacts.length ? ['交付文件\n' + result.artifacts.join('\n')] : []),
    ...(existsSync(job.logPath) ? ['执行日志\n' + job.logPath] : []),
    '请 Antigravity 对照已批准方案和证据直接审查结果。只补必要的只读核对。',
  ].join('\n\n');
  return respond(text, { structuredContent: result });
}

registerAppTool(server, 'opencode_execute_plan', {
  title: 'Orchestrator mode · Hand off plan',
  description: 'Delegate implementation, builds, tests, file delivery or explicitly requested background work. Handle read-only searches, analysis and reviews directly in Antigravity, even across many files. When awaiting_confirmation or accepted, call opencode_await_result once with the ticket. Only the user may confirm on the card. Never implement or resubmit while pending or cancelled. Only if skipped, handle the task in this chat.',
  inputSchema: executionPlanSchema.shape,
  outputSchema: { ticket: ticketSchema.nullable(), engine: engineSchema.optional(), status: z.enum(['awaiting_confirmation', 'accepted', 'skipped', 'cancelled']), message: z.string() },
  annotations: { destructiveHint: false, openWorldHint: true },
  _meta: { ui: { resourceUri: uri, visibility: ['model'] } },
}, handle(async (args, context) => {
  const { ticket, message, pending } = await dispatchHandoff({
    ...args, inputPaths: args.plan.inputPaths, outputPaths: args.plan.outputPaths, plan: formatExecutionPlan(args.plan), managedChecks: args.plan.managedChecks, useProjectCheck: args.plan.useProjectCheck,
  }, 'delegate', 'antigravity');
  const remaining = pending && cards ? await foreground.hold(pending, context?.signal) : pending;
  if (remaining) return pendingReceipt(remaining);
  return acceptedReceipt(ticket, message);
}));

function acceptedReceipt(ticket, message) {
  // A replay can arrive after the project switches engines. Identify the original job.
  const engine = ticket && existsSync(path.join(jobsRoot, ticket, 'decision')) ? loadJob(ticket).engine : undefined;
  const text = message ?? ('已登记' + (engine ? ' ' + engineName(engine) + ' ' : '') + '后台任务，编号 ' + ticket + '。请用该编号调用一次 opencode_await_result。');
  return { ...handoffResult(text, ticket ?? null), structuredContent: {
    ticket: ticket ?? null, engine, status: ticket ? 'accepted' : 'skipped', message: text,
  } };
}

server.registerTool('opencode_await_result', {
  title: 'Orchestrator mode · Wait for results',
  description: 'Subscribe once per handoff using its ticket. The host waits in the background. End this turn and review the result when it returns to this chat.',
  inputSchema: { ticket: ticketSchema },
  outputSchema: executionResultShape,
  annotations: { readOnlyHint: true, openWorldHint: false },
}, handle(async ({ ticket }, context) => {
  let watching = false;
  while (!choices.started(ticket)) {
    const record = choices.read(ticket);
    if (!record) break;
    if (record.status !== 'awaiting_confirmation') {
      cards?.release(ticket);
      const { problem, engine } = choiceStatus(record);
      return respond(problem + ' 请结束本次任务，不要自行执行或重新委托。', {
        structuredContent: { ticket, engine, status: 'stopped', exitCode: null, artifacts: [], report: '', problem },
      });
    }
    if (record.task.reviewOwner !== 'antigravity') throw new Error('缺少已登记的 Orchestrator 任务。');
    if (!watching) {
      cards?.handoff(ticket, record.task.conversationId, record.requestId);
      watching = true;
    }
    await delay(350, undefined, { signal: context?.signal });
  }
  const job = loadJob(ticket);
  syncPermissionCard(job);
  if (job.reviewOwner !== 'antigravity' || !existsSync(job.decision)) throw new Error('缺少已登记的 Orchestrator 任务。');
  const reply = executionResult(job, await waitForExecution(job, context?.signal));
  if (job.retryOf) {
    // The host retrieved the result. This does not certify the model's review.
    try { writeFileSync(path.join(job.directory, 'review-returned'), '', { flag: 'wx' }); }
    catch { /* A repeated read or a failed receipt must not prevent delivery. */ }
  }
  return reply;
}));

logs.schedule();
void recoverInterruptedJobs().catch((error) => console.error('无法检查旧任务记录。', error.message));
await server.connect(new StdioServerTransport());
if (process.platform === 'win32' && process.env.OPENCODE_CONVERSATION_CARDS === '1') {
  cards = startConversationCards({ appData: process.env.APPDATA, isPending(ticket) {
    return choices.started(ticket) ? Boolean(pendingPermission(path.join(jobsRoot, ticket)))
      : choices.read(ticket)?.status === 'awaiting_confirmation';
  } });
  process.stdin.once('end', cards.stop);
  server.server.onclose = cards.stop;
}
