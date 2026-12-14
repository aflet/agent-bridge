// The brief stays the single source of truth, including on manual retry.
// Read only explicit acceptance lines. Examples in fenced code are not rules.
const kinds = new Map([
  ['文件', 'file'], ['产物数', 'count'], ['命令', 'command'],
  ['包含', 'contains'], ['不含', 'excludes'],
]);

function criterion(label) {
  const match = label.match(/^(文件|产物数|命令|包含|不含)\s*=\s*(.*)$/);
  if (!match) return { kind: 'review', label };
  const kind = kinds.get(match[1]);
  const target = match[2].trim();
  if (kind === 'count' && /^(?:0|[1-9]\d{0,5})$/.test(target)) return { kind, count: Number(target), label };
  if ((kind === 'file' || kind === 'command') && target) return { kind, target, label };
  if (kind === 'contains' || kind === 'excludes') {
    const bar = target.indexOf('|');
    const file = target.slice(0, bar).trim();
    const text = target.slice(bar + 1).trim();
    if (bar > 0 && file && text) return { kind, target: file, text, label };
  }
  return { kind: 'invalid', label };
}

export function requirements(plan = '') {
  const checks = [];
  let fence;
  for (const line of plan.split(/\r?\n/)) {
    const marker = line.match(/^\s*(\x60{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence)) fence = undefined;
      continue;
    }
    if (fence) continue;
    const match = line.match(/^\s*(?:[-*]\s+|\d+[.)、]\s*)?(?:验收(?:项|条件|要求)?|acceptance)\s*[：:]\s*(.+?)\s*$/i);
    if (!match) continue;
    if (checks.length === 24) {
      checks.push({ kind: 'invalid', label: '验收条件超过 24 项，请人工核实其余条件。' });
      break;
    }
    const label = match[1].trim();
    checks.push(label.length > 512 ? { kind: 'invalid', label: '验收条件过长，请人工核实。' } : criterion(label));
  }
  return checks;
}

export function acceptanceInstructions(checks) {
  return [
    '开始前核对当前环境、关键要求和禁止项，选择满足条件的方案。只采用本次授权的替代方案和检查方式。先确认关键能力，再完善细节。',
    '交付前逐项自检，发现偏差就在本次执行内修正并复查。明确未满足用 [ERROR]，关键条件无法核实用 [UNCHECKED] 并说明原因，均不得报成功。',
    checks.length
      ? '按上文验收行从 1 编号。自然语言条件按原编号各报告 [CHECK 序号] 具体依据。文件、产物数、包含、不含、命令由本机核对。@ 指唯一交付文件。命令只核对已授权操作的真实退出码，不能仅因验收行而执行命令。'
      : '在内部报告另起一行写 [CHECK] 和关键要求的具体检查依据。不要复述任务或只说已完成。此行不写入交付物。',
  ];
}
