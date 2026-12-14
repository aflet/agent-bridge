import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const copy = fs.copyFileSync;
fs.copyFileSync = (source, dest, ...args) => {
  if (dest.includes('.opencode-handoff-')) throw new Error('EACCES: test workspace is read-only');
  return copy(source, dest, ...args);
};
syncBuiltinESMExports();
