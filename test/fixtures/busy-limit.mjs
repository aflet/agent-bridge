import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const rename = fs.renameSync;
let attempts = 0;
fs.renameSync = (from, to) => {
  if (path.basename(to) === 'concurrency.json' && fs.existsSync(to)) {
    const value = JSON.parse(fs.readFileSync(from, 'utf8')).limit;
    const previous = JSON.parse(fs.readFileSync(to, 'utf8')).limit;
    const code = value === 1 ? ['EPERM', 'EBUSY', 'EACCES'][attempts++] : 'EPERM';
    fs.appendFileSync(path.join(path.dirname(to), 'limit-attempts'), JSON.stringify({ from, value, previous, code }) + '\n');
    if (code) throw Object.assign(new Error('Simulated limit sharing violation'), { code });
  }
  return rename(from, to);
};
syncBuiltinESMExports();
