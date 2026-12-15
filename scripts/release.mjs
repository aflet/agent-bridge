import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { archiveLimit, validVersion } from '../src/update-release.mjs';

// Run from the tagged checkout. Only release versions and numbered previews
// can supply a filename or a tag to the publish job.
const [mode] = process.argv.slice(2);
const { GITHUB_REF_NAME: tag, RUNNER_TEMP: temp } = process.env;
if (!tag?.startsWith('v') || !validVersion(tag.slice(1))) {
  throw new Error('Expected vX.Y.Z, vX.Y.Z-beta.N or vX.Y.Z-rc.N');
}
const version = tag.slice(1);
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const lock = json('package-lock.json');
if ([json('package.json'), lock, lock.packages[''], json('plugin.json')].some((file) => file.version !== version)) {
  throw new Error('The tag must match package.json, package-lock.json and plugin.json');
}

// A preview can share the upcoming stable release notes or supply its own.
const exact = 'docs/releases/' + version + '.md';
const notes = readFileSync(existsSync(exact) ? exact : 'docs/releases/' + version.split('-')[0] + '.md', 'utf8')
  .replace(/\r\n/g, '\n').trim();
if (!notes) throw new Error('Release notes are empty');

if (mode === 'stage') {
  const output = path.join(temp, 'agent-bridge-release');
  const source = path.resolve('..', 'Agent-Bridge-' + version + '-安装包.zip');
  const size = statSync(source).size;
  if (!size || size > archiveLimit) throw new Error('Archive size is incompatible with the updater');
  mkdirSync(output);
  const name = 'Agent-Bridge-' + version + '.zip';
  const zip = path.join(output, name);
  // package.ps1 already checked every file and tested this exact archive.
  copyFileSync(source, zip);
  const sha256 = createHash('sha256').update(readFileSync(zip)).digest('hex');
  writeFileSync(path.join(output, 'SHA256SUMS.txt'), sha256 + '  ' + name + '\n');
  writeFileSync(path.join(output, 'agent-bridge.json'), JSON.stringify({ version, sha256, notes }) + '\n');
} else if (mode !== 'check') {
  throw new Error('Usage: node scripts/release.mjs check|stage');
}
