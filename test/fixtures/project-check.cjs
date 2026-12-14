const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const artifact = path.resolve('opencode-output', '独立 文件.html');
const sha256 = createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
fs.appendFileSync('verify-calls.jsonl', JSON.stringify({ cwd: process.cwd(),
  local: Boolean(process.env.OPENCODE_VERIFY_ARTIFACTS) }) + '\n');
const failed = fs.existsSync('fail-check');
const checks = [
  { name: '结构', status: 'passed', message: '结构有效。' },
  { name: '内容', status: failed ? 'failed' : 'passed', message: failed ? '实际内容与预期不符。' : '符合预期。' },
];
console.log('[VERIFY] ' + JSON.stringify({ workspace: process.cwd(), checks, artifacts: [{ path: artifact, sha256 }] }));
