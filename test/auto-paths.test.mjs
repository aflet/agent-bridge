import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { initialWorkspace, pathHints, preflight, readScope, sensitivePath } from '../src/working-paths.mjs';
import { scenario } from './helpers.mjs';

function example(t) {
  const s = scenario(t);
  const input = path.join(s.workspace, '输入.txt');
  const folder = s.newWorkspace();
  const output = path.join(folder, '交付.pdf');
  const other = s.newWorkspace();
  fs.writeFileSync(input, 'synthetic');
  const task = {
    workspace: s.workspace, outputDirectory: path.join(s.workspace, 'out'), plan: other,
    inputPaths: [input], outputPaths: [output],
  };
  return { task, folder, output, input, other };
}

test('A 读取文件、B 交付文件，唯一目的地和精确的只读输入可一次确认', t => {
  const { task, folder, input, other } = example(t);
  const file = path.join(other, '第三处的资料.txt');
  fs.writeFileSync(file, 'synthetic');
  for (const suggestedWorkspace of [undefined, folder]) {
    const plan = { ...task, suggestedWorkspace, inputPaths: [input, file, input, folder] };
    const hints = pathHints(plan);
    assert.equal(initialWorkspace(plan, hints.recommended), folder);
    assert.deepEqual(hints.suggestedReads, [{ path: input, directory: false }, { path: file, directory: false }]);
    const job = { ...plan, workspace: folder, outputDirectory: path.join(folder, 'out'), permissionMode: 'smart' };
    assert.throws(() => preflight(job, false), /必要输入/);
    const scope = readScope([input, file], hints.suggestedReads);
    assert.equal(preflight({ ...job, readScope: scope }, false), job.outputDirectory);
    assert.throws(() => preflight({ ...job, permissionMode: 'strict', readScope: scope }, false), /必要输入/);
  }
});

test('仅显式目录可预选目录权限，正文、相对路径和冲突交付不可扩大授权', t => {
  const { task, input, output, other, folder } = example(t);
  const plan = { ...task, inputPaths: [task.workspace, other] };
  assert.deepEqual(pathHints(plan).suggestedReads, [
    { path: task.workspace, directory: true }, { path: other, directory: true },
  ]);
  for (const fields of [
    { inputPaths: [], plan: input },
    { inputPaths: ['输入.txt'] },
    { suggestedWorkspace: other },
    { outputPaths: [output, path.join(other, '另一个.pdf')] },
    { inputPaths: [folder] },
    { inputPaths: [path.dirname(folder)] },
  ]) assert.equal(pathHints({ ...task, ...fields }).suggestedReads, undefined);
});

test('根目录、敏感位置、失效输入和联接不预选，确认前替换文件类型或重定向目录均拒绝', t => {
  const { task, input, other, folder } = example(t);
  const hidden = path.join(other, '.env');
  const key = path.join(other, 'private.pem');
  const linked = path.join(other, 'link');
  fs.writeFileSync(hidden, 'synthetic');
  fs.writeFileSync(key, 'synthetic');
  fs.symlinkSync(task.workspace, linked, 'junction');
  const inputPaths = [hidden, key, path.parse(input).root, linked, path.join(linked, '输入.txt'), path.join(other, 'missing.txt')];
  assert.equal(pathHints({ ...task, suggestedWorkspace: folder, inputPaths }).suggestedReads, undefined);
  for (const name of ['.ssh/id_ed25519', 'credentials.json', 'Windows/system.ini', 'ProgramData/keys.txt', 'secret.txt']) {
    assert.ok(sensitivePath.test(name), name);
  }
  const preview = pathHints(task).suggestedReads;
  fs.unlinkSync(input);
  fs.mkdirSync(input);
  assert.throws(() => readScope([input], preview), /只读输入已变更/);
  const previewDirectory = pathHints(task).suggestedReads;
  fs.rmdirSync(input);
  fs.symlinkSync(folder, input, 'junction');
  assert.throws(() => readScope([input], previewDirectory), /只读输入已变更/);
});
