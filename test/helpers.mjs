import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export const project = fileURLToPath(new URL('../', import.meta.url));
export const plugin = process.env.OPENCODE_TEST_PLUGIN || project;
export const packaged = Boolean(process.env.OPENCODE_TEST_PLUGIN);
const entry = path.join(plugin, packaged ? 'bundle' : 'src', 'server.mjs');
const active = new Set(['queued', 'starting', 'running', 'stopping']);
export const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
export const ticket = (result) => result._meta.opencodeRun.ticket;

export function scenario(t, { omitCLI = false, failCopy = false, busyIndex = false, busyProgress = false, busyLimit = false,
  hostAppData = false } = {}) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'opencode-executor-test-'));
  const bin = path.join(root, 'bin');
  const appData = hostAppData ? path.join(root, 'app-data') : undefined;
  const data = appData ? path.join(appData, 'plugin_data', 'opencode-executor') : path.join(root, 'data');
  const workspace = path.join(root, '中文 项目');
  const otherWorkspaces = [];
  const newWorkspace = () => {
    const folder = fs.mkdtempSync(path.join(root, '独立项目-'));
    otherWorkspaces.push(folder);
    return folder;
  };
  for (const dir of [bin, data, workspace]) fs.mkdirSync(dir, { recursive: true });
  const stub = fileURLToPath(new URL('fixtures/opencode.cjs', import.meta.url));
  if (!omitCLI) fs.writeFileSync(path.join(bin, 'opencode.cmd'),
    '@echo off\r\n"' + process.execPath + '" "' + stub + '" %*\r\nexit /b %ERRORLEVEL%\r\n');
  const win = process.env.SystemRoot;
  const env = {
    PLUGIN_DATA: data,
    // Hosted runners have large third-party PowerShell module directories.
    // The CLI fixtures only use the built-in Windows PowerShell modules.
    ...(process.env.GITHUB_ACTIONS === 'true' && { PSModulePath: win + '/System32/WindowsPowerShell/v1.0/Modules' }),
    PATH: [bin, win + '\\System32', win + '\\System32\\WindowsPowerShell\\v1.0', win].join(';'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ComSpec: win + '\\System32\\cmd.exe',
  };
  if (failCopy) env.NODE_OPTIONS = '--import=' + new URL('fixtures/copy-denied.mjs', import.meta.url).href;
  if (busyIndex) env.NODE_OPTIONS = '--import=' + new URL('fixtures/busy-index.mjs', import.meta.url).href;
  if (busyProgress) env.NODE_OPTIONS = '--import=' + new URL('fixtures/busy-progress.mjs', import.meta.url).href;
  if (busyLimit) env.NODE_OPTIONS = '--import=' + new URL('fixtures/busy-limit.mjs', import.meta.url).href;
  const clients = new Set();
  const jobs = () => fs.existsSync(path.join(data, 'jobs')) ? fs.readdirSync(path.join(data, 'jobs')) : [];
  const file = (id, name) => path.join(data, 'jobs', id, name);
  const attachments = () => [workspace, ...otherWorkspaces].flatMap((folder) =>
    fs.readdirSync(folder).filter((f) => f.startsWith('.opencode-handoff-')));
  const release = () => {
    for (const folder of [workspace, ...otherWorkspaces]) fs.writeFileSync(path.join(folder, 'finish'), '');
  };

  async function start() {
    const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, cwd: plugin });
    const client = new Client({ name: 'executor-regression', version: '1.0.0' });
    clients.add(client);
    await client.connect(transport);
    const rawCall = (name, args = {}) => client.callTool({ name: 'opencode_' + name, arguments: args });
    // Existing worker tests simulate a person selecting the saved profile or
    // repeating the previous attempt. Use rawCall to test the actual prompt.
    async function call(name, args = {}) {
      const result = await rawCall(name, args);
      if (result.structuredContent?.status !== 'awaiting_confirmation' ||
          !['delegate', 'execute_plan', 'job_retry'].includes(name)) return result;
      const { ticket } = result.structuredContent;
      const { choice } = result.structuredContent.choice ? result.structuredContent : await status(ticket);
      if (!choice) return rawCall(name, args);
      const selection = choice.previous && (!args.engine || args.engine === choice.previous.engine)
        ? choice.previous : choice.saved ?? choice.defaults[choice.engine];
      const confirmation = await rawCall('execution_choice', { ticket, token: choice.token, action: 'confirm', selection });
      if (confirmation.isError && confirmation.content[0].text.includes('已处理')) return rawCall(name, args);
      return confirmation;
    }
    const panel = (await call('open_panel'))._meta.opencodePanel;
    const settings = (changes = {}) => call('switch', { panel, ...changes });
    const delegate = (plan, requestId) => call('delegate', { workspace, plan, requestId });
    const status = async (id) => (await call('job_status', { ticket: id })).structuredContent;
    const stop = async (id) => (await call('job_stop', { ticket: id })).structuredContent;
    async function until(id, expected) {
      const deadline = Date.now() + 25_000;
      let state;
      do {
        state = await status(id);
        assert.ok(state, 'missing job ' + id);
        if (expected ? expected === state.status : !active.has(state.status)) return state;
        if (!active.has(state.status)) break;
        await delay(100);
      } while (Date.now() < deadline);
      assert.fail('Expected ' + (expected || 'terminal state') + ', got ' + JSON.stringify(state));
    }
    const close = async () => { await client.close(); clients.delete(client); };
    return { client, call, rawCall, panel, settings, delegate, status, stop, until, close };
  }

  t.after(async () => {
    release();
    for (const client of clients) await client.close();
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && jobs().some(id => {
      if (fs.existsSync(file(id, 'result.json'))) return false;
      try { return Boolean(read(file(id, 'progress.json')).workerPid); } catch { return false; }
    })) {
      await delay(100);
    }
    assert.equal(path.dirname(root), tmp);
    assert.ok(path.basename(root).startsWith('opencode-executor-test-'));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  return { start, workspace, newWorkspace, data, jobs, file, attachments, release, env, appData };
}
