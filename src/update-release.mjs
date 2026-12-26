import { createHash } from 'node:crypto';

const releases = 'https://github.com/aflet/antigravity-agent-bridge/releases';
const assetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const versionPattern = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})(?:-(beta|rc)\.(0|[1-9]\d{0,7}))?$/;
export const archiveLimit = 16 * 1024 * 1024;
export const updateError = code => Object.assign(new Error(code), { code });

export function validVersion(version) {
  return typeof version === 'string' && versionPattern.test(version);
}

export function compareVersions(a, b) {
  const rank = version => {
    const match = versionPattern.exec(version);
    if (!match) throw updateError('UPDATE_VERSION');
    const [, major, minor, patch, channel, n] = match;
    return [+major, +minor, +patch, channel === 'beta' ? 0 : channel === 'rc' ? 1 : 2, +(n ?? 0)];
  };
  const left = rank(a), right = rank(b);
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
}

// No cookies, access tokens, telemetry, or URLs supplied by the panel or the release notes.
async function bytes(url, limit, request, signal) {
  for (let redirects = 0; redirects <= 4; redirects++) {
    const target = new URL(url);
    const project = target.origin === 'https://github.com' &&
      (target.href === releases + '.atom' || target.href.startsWith(releases + '/'));
    if (target.protocol !== 'https:' || target.port || target.username || target.password ||
        (!project && !assetHosts.has(target.hostname))) throw updateError('UPDATE_SOURCE');
    const response = await request(target.href, {
      signal, credentials: 'omit', redirect: 'manual', headers: { 'User-Agent': 'Agent-Bridge-Updater' },
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      const next = response.headers.get('location');
      if (next && [301, 302, 303, 307, 308].includes(response.status)) {
        url = new URL(next, target);
        continue;
      }
      throw updateError(response.status === 404 ? 'UPDATE_MISSING' : 'UPDATE_NETWORK');
    }
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw updateError('UPDATE_SIZE');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw updateError('UPDATE_SIZE');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  }
  throw updateError('UPDATE_SOURCE');
}

export function parseRelease(item, channel) {
  if (!validVersion(item?.version) || (channel === 'stable' && item.version.includes('-')) ||
      typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(item.sha256) || typeof item.notes !== 'string') {
    throw updateError('UPDATE_MANIFEST');
  }
  return { version: item.version, sha256: item.sha256.toLowerCase(), notes: item.notes.slice(0, 6000) };
}

export async function findRelease(channel, request = fetch) {
  const signal = AbortSignal.timeout(15000);
  async function manifest(tag) {
    const prefix = tag ? '/download/v' + tag : '/latest/download';
    const raw = await bytes(releases + prefix + '/agent-bridge.json', 64 * 1024, request, signal);
    let item;
    try { item = JSON.parse(raw.toString('utf8')); }
    catch { throw updateError('UPDATE_MANIFEST'); }
    const result = parseRelease(item, tag ? 'beta' : 'stable');
    if (tag && result.version !== tag) throw updateError('UPDATE_MANIFEST');
    return result;
  }
  // GitHub's latest redirect excludes prereleases. The public feed supplies
  // candidate tags for the opt-in channel, never download locations or hashes.
  if (channel === 'stable') return manifest();
  const [stable, feed] = await Promise.all([
    manifest().catch(error => { if (error.code !== 'UPDATE_MISSING') throw error; }),
    bytes(releases + '.atom', 1024 * 1024, request, signal),
  ]);
  const xml = feed.toString('utf8');
  if (!xml.includes('<feed ') || !xml.includes('</feed>')) throw updateError('UPDATE_MANIFEST');
  const tags = [...xml.matchAll(/<id>tag:github\.com,2008:Repository\/\d+\/v([^<]+)<\/id>/g)].map(m => m[1]);
  const best = tags.filter(v => validVersion(v) && v.includes('-')).sort(compareVersions).at(-1);
  if (best && (!stable || compareVersions(best, stable.version) > 0)) return manifest(best);
  if (!stable) throw updateError('UPDATE_MISSING');
  return stable;
}

export async function downloadRelease(release, request = fetch) {
  const { version, sha256 } = parseRelease(release, 'beta');
  const url = releases + '/download/v' + version + '/Agent-Bridge-' + version + '.zip';
  const archive = await bytes(url, archiveLimit, request, AbortSignal.timeout(45000));
  if (createHash('sha256').update(archive).digest('hex') !== sha256) throw updateError('UPDATE_HASH');
  return archive;
}
