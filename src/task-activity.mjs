import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activityFile } from '../skills/opencode-execute/guard/test-writes.mjs';

function displayRole(value) {
  if (typeof value !== 'string' || /(?:api[_-]?key|password|secret|token|bearer)\s*[:= ]|sk-[\w-]{12,}|https?:\/\/|[A-Z]:\\/i.test(value)) return '';
  return value.split(/[\r\n]/, 1)[0].replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80);
}

// Only actual starts establish participation. The catalog supplies a display
// label, and may arrive before or after the lifecycle event. A resumed agent
// has the same session id but a new run id.
export function taskActivity(job, activity) {
  const file = path.join(job.scratch, activityFile);
  const roles = new Map();
  const members = new Map();
  let size = 0;
  let offset = 0;
  let observed = false;
  let invalid = false;
  function consume(event) {
    const { type, id, runId } = event;
    if (['testBlocked', 'teamBlocked', 'repeatBlocked'].includes(type)) {
      activity[type] = (activity[type] || 0) + 1;
      return;
    }
    if (job.engine !== 'dsh') return;
    if (type === 'observing') observed = true;
    if (typeof id !== 'string' || !id) return;
    if (type === 'role') roles.set(id, {
      name: /^[a-z][a-z0-9-]{0,31}$/.test(event.name ?? '') ? event.name : '',
      role: displayRole(event.role),
    });
    if (typeof runId !== 'string' || !runId) return;
    if (type === 'start') members.set(id, { runId, status: 'running' });
    if (type === 'end' && members.get(id)?.runId === runId) {
      members.get(id).status = event.stopReason === 'completed' ? 'done'
        : event.stopReason === 'aborted' ? 'stopped' : 'failed';
    }
  }
  function read(final = false) {
    try {
      const stat = statSync(file, { throwIfNoEntry: false });
      if (stat && stat.size !== size) {
        if (!stat.isFile() || stat.size > 1_048_576 || stat.size < size) throw new Error();
        const data = readFileSync(file);
        size = data.length;
        const end = data.lastIndexOf(10) + 1;
        for (const line of data.toString('utf8', offset, end).split('\n')) {
          if (line) consume(JSON.parse(line));
        }
        offset = end;
      } else if (!final) return false;
      if (final && offset !== size) invalid = true;
    } catch {
      invalid = true;
    }
    if (observed && !invalid) {
      activity.team = { total: members.size + 1, members: Array.from(members, ([id, member]) => ({
        ...roles.get(id), status: final && member.status === 'running' ? 'unknown' : member.status,
      })) };
    } else if (invalid) delete activity.team;
    return true;
  }
  function problem() {
    if (job.engine !== 'dsh') return '';
    if (job.dshTeam === false && members.size) return '团队协作已关闭，但检测到子智能体启动。';
    if (job.dshTeam !== 'required') return '';
    const team = activity.team;
    if (!team) return '无法核实强制协作，请检查 Harness 是否加载了团队事件记录。';
    if (!team.members.length) return '已要求强制协作，但 Harness 未启动子智能体。请重试或选择自动模式。';
    if (team.members.some(member => member.status === 'unknown') || !team.members.some(member => member.status === 'done')) {
      return '强制协作未完成，请检查子智能体的执行状态。';
    }
    return '';
  }
  return { read, problem };
}
