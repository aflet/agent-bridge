import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const rename = fs.renameSync;
let attempts = 0;
fs.renameSync = (from, to) => {
  if (path.basename(to) === 'recent.json' && ++attempts <= 2) {
    throw Object.assign(new Error('Simulated sharing violation'), { code: 'EPERM' });
  }
  return rename(from, to);
};
syncBuiltinESMExports();
