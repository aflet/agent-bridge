import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

// Simulate a status reader keeping the queued snapshot open at admission.
const rename = fs.renameSync;
let attempts = 0;
fs.renameSync = (from, to) => {
  if (path.basename(to) === 'progress.json' && fs.existsSync(to) &&
      JSON.parse(fs.readFileSync(to, 'utf8')).status === 'queued' &&
      JSON.parse(fs.readFileSync(from, 'utf8')).status === 'starting' && attempts < 3) {
    const code = ['EPERM', 'EBUSY', 'EACCES'][attempts++];
    fs.appendFileSync(path.join(path.dirname(to), 'busy-attempts'), code + '\n');
    throw Object.assign(new Error('Simulated progress sharing violation'), { code });
  }
  return rename(from, to);
};
syncBuiltinESMExports();
