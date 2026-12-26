import test from 'node:test';
import assert from 'node:assert/strict';
import { repairController } from '../src/repair-controller.mjs';

function fixture() {
  const state = { time: 0, engine: 'dsh', checks: 0, applied: 0, invalidated: 0, failed: true };
  const plan = { kind: 'install', label: '安装', detail: '仅安装到插件目录', internal: 'private' };
  const tools = {
    plan: async () => plan,
    async apply(value) {
      assert.equal(value, plan);
      state.applied++;
      state.failed = false;
      return { ok: true, message: '安装完成。' };
    },
  };
  const controller = repairController({
    tools, now: () => state.time,
    context: (workspace) => ({ engine: state.engine, project: workspace && { workspace } }),
    inspect: async ({ engine, project }) => {
      state.checks++;
      if (state.onInspect) await state.onInspect();
      if (state.rejectCheck) throw new Error('private');
      return { engine, project, checks: state.rows ?? [{ id: 'cli', status: state.failed ? 'error' : 'ok' }] };
    },
    invalidate: () => { state.invalidated++; },
  });
  async function proposal(workspace) {
    const result = await controller.check('a', workspace);
    const repair = result.checks[0].repair;
    assert.deepEqual(Object.keys(repair).sort(), ['detail', 'label', 'token']);
    return { panel: 'a', token: repair.token, workspace, confirm: true };
  }
  return { ...controller, state, tools, proposal };
}

test('只接受当前面板、同范围、五分钟内明确确认的修复，旧请求和重复请求均失效', async () => {
  const f = fixture();
  const first = await f.proposal('workspace');
  for (const args of [{ panel: 'b' }, { confirm: false }, { token: 'unknown' }]) {
    await assert.rejects(f.repair({ ...first, ...args }), /失效/);
  }
  await assert.rejects(f.repair({ ...first, workspace: undefined }), /改变/);
  const second = await f.proposal();
  f.state.time += 299_999;
  assert.deepEqual(f.status(second), { stage: 'idle' });
  f.state.time += 2;
  await assert.rejects(f.repair(second), /失效/);
  const third = await f.proposal();
  const fourth = await f.proposal();
  await assert.rejects(f.repair(third), /失效/);
  f.state.engine = 'opencode';
  await assert.rejects(f.repair(fourth), /改变/);
  assert.equal(f.state.applied, 0);
  const request = await f.proposal('workspace');
  const before = f.state.checks;
  const results = await Promise.allSettled([f.repair(request), f.repair(request)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results[0].value.ok, true);
  assert.equal(results[0].value.report.project.workspace, 'workspace');
  assert.equal(results[0].value.report.checks[0].repair, undefined);
  assert.equal(f.state.checks, before + 1);
  assert.equal(f.state.applied, 1);
  assert.equal(f.state.invalidated, 1);
  await assert.rejects(f.repair(request), /失效/);
});

test('进度只供发起修复的面板与原令牌查询，覆盖自动复检，读取不会重放修复', async () => {
  const f = fixture();
  const request = await f.proposal();
  const idle = { stage: 'idle' };
  assert.deepEqual(f.status(request), idle);
  const apply = f.tools.apply;
  let publish;
  const finish = Promise.withResolvers();
  f.tools.apply = async (plan, onStage) => {
    publish = onStage;
    await finish.promise;
    return apply(plan);
  };
  const rechecking = Promise.withResolvers();
  const checked = Promise.withResolvers();
  f.state.onInspect = () => {
    rechecking.resolve();
    return checked.promise;
  };
  const pending = f.repair(request);
  assert.deepEqual(f.status(request), { stage: 'preparing' });
  assert.deepEqual(f.status({ ...request, panel: 'b' }), idle);
  assert.deepEqual(f.status({ ...request, token: 'other' }), idle);
  publish('installing');
  f.state.time += 300_001;
  assert.deepEqual(f.status(request), { stage: 'installing' });
  await assert.rejects(f.repair(request), /失效/);
  publish('private-stderr');
  assert.deepEqual(f.status(request), { stage: 'installing' });
  publish('verifying');
  assert.deepEqual(f.status(request), { stage: 'verifying' });
  finish.resolve();
  await rechecking.promise;
  assert.deepEqual(f.status(request), { stage: 'rechecking' });
  checked.resolve();
  assert.equal((await pending).ok, true);
  assert.deepEqual(f.status(request), idle);
  assert.equal(f.state.checks, 2);
  assert.equal(f.state.applied, 1);
});

test('AI 授权执行期间不对本地进度查询暴露阶段', async () => {
  const f = fixture();
  const { repair, aiRepair } = (await f.check('a')).checks[0];
  const prepared = f.prepare({ panel: 'a', token: aiRepair.token, confirm: true });
  const id = prepared.text.match(/[0-9a-f-]{36}/)[0];
  const pending = f.modelRepair(id);
  for (const token of [repair.token, aiRepair.token, id, undefined]) {
    assert.deepEqual(f.status({ panel: 'a', token }), { stage: 'idle' });
  }
  await pending;
  assert.equal(f.state.applied, 1);
});

test('修复报错、复检仍失败、复检本身异常均不报成功，不循环安装，不回传原始错误', async () => {
  for (const mode of ['apply', 'still-failed', 'check']) {
    const f = fixture();
    f.tools.apply = async () => {
      f.state.applied++;
      if (mode === 'apply') throw new Error('private');
      if (mode === 'check') f.state.rejectCheck = true;
      return { ok: true, message: '安装步骤完成。' };
    };
    const request = await f.proposal();
    const result = await f.repair(request);
    assert.deepEqual(f.status(request), { stage: 'idle' });
    assert.equal(result.ok, false);
    assert.equal(f.state.applied, 1);
    assert.equal(f.state.checks, 2);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    if (mode === 'check') assert.equal(result.report, undefined);
    else assert.notEqual(result.report.checks[0].repair.token, request.token);
    await assert.rejects(f.repair(request), /失效/);
  }
});

test('依赖项异常时优先处理根因，不能安装时保留手动处理说明', async () => {
  const f = fixture();
  f.state.engine = 'opencode';
  const calls = [];
  f.tools.plan = (engine, id) => { calls.push(id); return { kind: 'guide', detail: '安装说明' }; };
  f.state.rows = ['shell', 'cli', 'models'].map((id) => ({ id, status: 'error' }));
  const result = await f.check('a');
  assert.deepEqual(calls, ['shell']);
  assert.match(result.checks[0].guide, /安装说明/);
  assert.ok(result.checks.every((row) => !row.repair));
  f.tools.plan = () => { throw new Error('private'); };
  assert.match((await f.check('a')).checks[0].guide, /手动/);
});
