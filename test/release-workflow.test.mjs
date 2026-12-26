import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { downloadRelease, findRelease } from '../src/update-release.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = path.join(root, 'scripts/release.mjs');
const notes = fs.readFileSync(path.join(root, 'docs/releases/4.4.0.md'), 'utf8').trim();

function fixture(t, version) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-release-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(temp, 'checkout');
  const output = path.join(temp, 'agent-bridge-release');
  fs.mkdirSync(path.join(cwd, 'docs/releases'), { recursive: true });
  const write = (filename, text) => fs.writeFileSync(path.join(cwd, filename), text);
  write('package.json', JSON.stringify({ version }));
  write('package-lock.json', JSON.stringify({ version, packages: { '': { version } } }));
  write('plugin.json', JSON.stringify({ version }));
  write('docs/releases/4.4.0.md', '\uFEFF' + notes.replace(/\r?\n/g, '\r\n') + '\r\n');
  const run = (mode, tag = 'v' + version) => spawnSync(process.execPath, [script, mode], {
    cwd, encoding: 'utf8', env: { ...process.env, GITHUB_REF_NAME: tag, RUNNER_TEMP: temp },
  });
  return { write, run, output, archive: path.join(temp, 'Agent-Bridge-' + version + '-安装包.zip') };
}

test('Release tags build on Windows using a read-only token, then publish only the tested assets', () => {
  const workflow = parse(fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['push', 'workflow_dispatch']);
  assert.equal(workflow.on.workflow_dispatch.inputs.tag.required, true);
  assert.equal(workflow.env.RELEASE_TAG, '${{ inputs.tag || github.ref_name }}');
  assert.equal(workflow.concurrency.group, 'release-${{ inputs.tag || github.ref_name }}');
  const patterns = workflow.on.push.tags.map((glob) => new RegExp('^' + glob.replaceAll('.', '\\.').replaceAll('*', '[^/]*') + '$'));
  for (const tag of ['v4.4.0', 'v10.20.30-beta.12', 'v4.4.0-rc.2']) assert.ok(patterns.some((p) => p.test(tag)));
  for (const tag of ['main', '4.4.0', 'v4.4', 'v4.4.0/extra']) assert.ok(!patterns.some((p) => p.test(tag)));
  const { package: build, publish } = workflow.jobs;
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(build.permissions, { contents: 'read' });
  assert.equal(build['runs-on'], 'windows-2022');
  assert.match(build.if, /deleted == false/);
  const action = (job, name) => job.steps.find((item) => item.uses?.startsWith('actions/' + name + '@'))?.with;
  assert.equal(action(build, 'checkout')['persist-credentials'], false);
  assert.equal(action(build, 'checkout').ref, 'refs/tags/${{ env.RELEASE_TAG }}');
  assert.match(build.steps[0].run, /-cnotmatch.*beta\|rc/);
  assert.equal(action(build, 'setup-node')['node-version'], '24');
  const commands = build.steps.map((step) => step.run).join('\n');
  assert.equal(commands.split('$env:GITHUB_REF_NAME = $env:RELEASE_TAG').length, 3);
  assert.match(commands, /TEMP=\$env:RUNNER_TEMP[^]*TMP=\$env:RUNNER_TEMP[^]*npm run package/);
  assert.match(commands, /RELEASE_TAG -eq 'v4\.4\.0'[^]*--worktree -- test\/helpers.mjs/);
  assert.match(commands, /scripts\/release\.mjs check[^]*npm ci[^]*npm run package[^]*scripts\/release\.mjs stage/);
  assert.equal(action(build, 'upload-artifact').name, action(publish, 'download-artifact').name);
  assert.equal(publish.needs, 'package');
  assert.deepEqual(publish.permissions, { contents: 'write' });
  assert.equal(action(publish, 'checkout'), undefined);
  const release = publish.steps.at(-1).run;
  assert.ok(release.includes('tag="$RELEASE_TAG"'));
  assert.match(release, /sha256sum[^]*cmp - SHA256SUMS\.txt[^]*\.sha256 == \$sha/);
  assert.match(release, /gh release view[^]*\.isDraft == false[^]*exit 0/);
  assert.match(release, /gh release create[^]*--draft --verify-tag[^]*gh release upload[^]*--clobber[^]*--draft=false/);
  assert.match(release, /--prerelease --latest=false/);
});

test('Release checks reject bad tags, inconsistent metadata, missing ZIPs and empty notes', (t) => {
  const { run, write, output } = fixture(t, '4.4.0');
  for (const bad of ['v4.4.0-rc', 'v4.4.0-beta.01', 'v04.4.0', 'v4.4.0-dev.3', 'v4.4.0/../other', 'v4.4.1']) {
    assert.notEqual(run('check', bad).status, 0, bad);
  }
  assert.notEqual(run('stage').status, 0);
  assert.equal(fs.existsSync(path.join(output, 'agent-bridge.json')), false);
  write('docs/releases/4.4.0.md', ' \n');
  assert.match(run('check').stderr, /notes are empty/);
  write('plugin.json', '{"version":"4.2.0"}');
  assert.match(run('check').stderr, /tag must match/);
});

for (const version of ['4.4.0', '4.4.0-rc.1', '4.4.0-beta.12']) {
  test('Release assets keep the exact package bytes and use BOM-free UTF-8 for ' + version, async (t) => {
    const { run, write, output, archive } = fixture(t, version);
    const preview = version.endsWith('-rc.1');
    if (preview) write('docs/releases/' + version + '.md', '预览版\nPreview');
    const check = run('check');
    assert.equal(check.status, 0, check.stderr);
    assert.equal(fs.existsSync(output), false);
    const bytes = Buffer.from([0x50, 0x4b, 3, 4, 0, 0x80, 0xff]);
    fs.writeFileSync(archive, bytes);
    const staged = run('stage');
    assert.equal(staged.status, 0, staged.stderr);
    const zip = 'Agent-Bridge-' + version + '.zip';
    assert.deepEqual(fs.readdirSync(output).sort(), [zip, 'SHA256SUMS.txt', 'agent-bridge.json']);
    assert.deepEqual(fs.readFileSync(path.join(output, zip)), bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    assert.equal(fs.readFileSync(path.join(output, 'SHA256SUMS.txt'), 'utf8'), sha256 + '  ' + zip + '\n');
    const metadata = JSON.parse(fs.readFileSync(path.join(output, 'agent-bridge.json'), 'utf8'));
    assert.deepEqual(metadata, { version, sha256, notes: preview ? '预览版\nPreview' : notes.replace(/\r\n/g, '\n') });
    assert.match(metadata.notes, /[\p{Script=Han}][^]*[a-zA-Z]/u);
    const releases = 'https://github.com/aflet/antigravity-agent-bridge/releases';
    const prerelease = version.includes('-');
    const request = async (url) => {
      if (url === releases + '.atom') {
        return new Response('<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:github.com,2008:Repository/1/v' +
          version + '</id></entry></feed>');
      }
      if (prerelease && url.includes('/latest/')) return new Response(null, { status: 404 });
      if (url === releases + '/download/v' + version + '/' + zip) return new Response(fs.readFileSync(path.join(output, zip)));
      assert.equal(url, releases + (prerelease ? '/download/v' + version : '/latest/download') + '/agent-bridge.json');
      return new Response(fs.readFileSync(path.join(output, 'agent-bridge.json')));
    };
    const release = await findRelease(prerelease ? 'beta' : 'stable', request);
    assert.deepEqual(release, metadata);
    assert.deepEqual(await downloadRelease(release, request), bytes);
  });
}

// package.ps1 runs this suite again on the extracted ZIP before the release
// workflow can stage it. Keep the archive free of development and CI files.
if (process.env.OPENCODE_TEST_PLUGIN) {
  test('The release ZIP contains the 20 plugin files under opencode-executor', () => {
    const folder = process.env.OPENCODE_TEST_PLUGIN;
    assert.equal(path.basename(folder), 'opencode-executor');
    const files = fs.readdirSync(folder, { recursive: true })
      .filter((name) => fs.statSync(path.join(folder, name)).isFile())
      .map((name) => name.split(path.sep).join('/')).sort();
    assert.deepEqual(files, [
      'plugin.json', 'mcp_config.json', 'hooks.json', 'assets/logo.svg',
      'bundle/server.mjs', 'bundle/worker.mjs', 'bundle/card.html', 'bundle/file-delivery-hook.mjs',
      'rules/opencode-delegation.md', 'scripts/default-routing.mjs', 'skills/opencode-execute/SKILL.md',
      'skills/bridge-session/SKILL.md',
      'skills/opencode-execute/scripts/run-opencode.ps1', 'skills/opencode-execute/guard/index.js',
      'skills/opencode-execute/guard/test-writes.mjs', 'skills/opencode-execute/guard/dsh.mjs',
      'Agent Bridge 安装与使用.md', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.txt',
    ].sort());
  });
}
