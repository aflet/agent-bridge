import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { readJson, writeWorkerJson } from './jobs.mjs';
import { localPath, samePath, within } from './working-paths.mjs';
import { engineIds } from './engines.mjs';
import { withProcessLock } from './queue.mjs';

const folder = root => path.join(root, 'permission-rules');

// Two workers can remember the same grant before either sees the other
// file. Serialize writes so one revoke always removes the entire grant.
export async function withRuleWrite(root, change) {
  const key = createHash('sha256').update(realpathSync.native(root).toLowerCase()).digest('hex');
  const name = '\\\\.\\pipe\\agent-bridge-rules-' + key;
  for (let attempt = 0; attempt < 100; ++attempt) {
    const result = await withProcessLock(name, async () => ({ value: await change() }));
    if (result) return result.value;
    await delay(20);
  }
  throw new Error('其他窗口正在更新项目授权，请稍后再试。');
}

const schema = z.object({
  id: z.uuid(), workspace: z.string().refine(localPath), createdAt: z.number().int().positive(),
  effect: z.enum(['allow', 'deny']), kind: z.enum(['execute', 'read', 'directory']),
  value: z.string().min(1).max(8192), engine: z.enum(engineIds).optional(), tool: z.string().optional(),
}).refine(r => r.kind === 'execute' ? r.engine && r.tool : localPath(r.value));

// Separate records avoid lost updates across workers and windows. A revoked
// id cannot remove a later grant. No shell patterns or native CLI settings.
export function listRules(root, workspace) {
  const dir = folder(root);
  if (!existsSync(dir)) return [];
  const rules = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const rule = schema.parse(readJson(path.join(dir, name)));
      if (name !== rule.id + '.json') throw new Error();
      if (!workspace || samePath(rule.workspace, workspace)) rules.push(rule);
    } catch (error) {
      if (error.code === 'ENOENT') continue; // Concurrent revocation.
      throw new Error('无法读取已保存的项目授权，请检查授权记录 · ' + name);
    }
  }
  return rules.sort((a, b) => b.createdAt - a.createdAt);
}

export function revokeRule(root, id) {
  rmSync(path.join(folder(root), z.uuid().parse(id) + '.json'), { force: true });
}

function matches(rule, target) {
  if (rule.kind === 'directory' && target.kind !== 'execute') return within(rule.value, target.value);
  if (rule.kind !== target.kind) return false;
  return target.kind === 'execute'
    ? rule.engine === target.engine && rule.tool === target.tool && rule.value === target.value
    : samePath(rule.value, target.value);
}

export function ruleEffect(rules, target) {
  let result;
  for (const rule of rules) {
    if (!matches(rule, target)) continue;
    if (rule.effect === 'deny') return 'deny';
    result = 'allow';
  }
  return result;
}

export function rememberRule(root, workspace, target, effect) {
  const rules = listRules(root, workspace);
  const existing = ruleEffect(rules, target);
  if (existing === effect) return;
  if (existing === 'deny') throw new Error('项目规则已阻止此操作，请先在授权管理中撤销。');
  const record = schema.parse({ ...target, workspace, effect, id: randomUUID(), createdAt: Date.now() });
  mkdirSync(folder(root), { recursive: true });
  writeWorkerJson(path.join(folder(root), record.id + '.json'), record);
  return record.id;
}
