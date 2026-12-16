// Generate signed-in-APK plans in memory and verify them against the reviewed lock.
// Downloads stay in memory. This command doesn't produce archives of publisher content.
import { writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readSources } from '../catalog/sources.ts';
import { entriesLock, lockPath, readPlan, serialize, writePlan, type Entry } from './plan-cache.ts';
import { planModule } from './plan.ts';
import type { Modules } from '../runtime/modules.ts';
import { createHash } from 'node:crypto';

const curl = promisify(execFile);
const download = async (url: string) =>
  (await curl('curl', ['-fsS', '--compressed', '--proto', '=https', '--retry', '2', '--max-time', '45', url], {
    encoding: 'buffer',
    maxBuffer: 16 << 20,
  })).stdout;

// A few otherwise immutable versioned JSON resources use a millisecond
// cache buster. Keep exact content digests from `threert.json` `origin.pinnedAssets`
// so the device can recognize those public, timestamped reads across restarts.
async function pinMetadata(game: Entry, base: URL) {
  const paths = game.pinnedAssets;
  if (!paths?.length) return {};
  const pairs = await Promise.all(paths.map(async name => {
    const url = new URL(name, base);
    const data = await download(url.href);
    JSON.parse(data.toString('utf8'));
    const variant = await download(url.href + '?v=' + Date.now());
    if (!data.equals(variant)) throw Error('Time-dependent game manifest: ' + name);
    return [name, createHash('sha256').update(data).digest('hex')];
  }));
  return { metadata: Object.fromEntries(pairs) };
}

const allowedCatalogHost = (host: string) =>
  host.endsWith('.meshy.art') || host === 'threert.dev' || host === 'games.threert.dev';

async function prepare(game: Entry) {
  const base = new URL('.', game.playUrl);
  if (base.protocol !== 'https:' || !allowedCatalogHost(base.hostname)) throw Error('Invalid catalog host');
  const modules: Modules = {};
  const work = [game.entry];
  const html = await download(game.playUrl);
  while (work.length) {
    const paths = [...new Set(work.splice(0, 4))].filter(k => !Object.hasOwn(modules, k));
    await Promise.all(paths.map(async path => {
      const url = new URL(path, base);
      if (!url.href.startsWith(base.href) || !url.pathname.endsWith('.js')) throw Error('Unexpected module ' + path);
      const entry = path === game.entry;
      const { plan, children } = planModule(await download(url.href), entry ? game.renderer : undefined);
      if (entry && plan.sha256 !== game.entrySha256) throw Error('Catalog digest changed ' + game.slug);
      modules[path] = plan;
      for (const child of children) {
        const dep = new URL(child, url);
        if (!dep.href.startsWith(base.href)) throw Error('Import escaped version ' + game.slug);
        work.push(dep.href.slice(base.href.length));
      }
    }));
  }
  console.log(game.slug, modules[game.entry].path, Object.keys(modules).length, 'modules');
  return {
    html: createHash('sha256').update(html).digest('hex'),
    ...await pinMetadata(game, base),
    modules: Object.fromEntries(Object.entries(modules).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
  };
}

const flags = process.argv.slice(2);
const mode = flags[0] ?? '--prepare';
if (flags.length > 1 || !['--prepare', '--check', '--ensure', '--offline', '--update-lock'].includes(mode)) {
  throw Error('Expected --check, --ensure, --offline or --update-lock');
}
const gamesToPlan = readSources().hosted.filter(game => !game.roomRequired);
const lock = mode === '--update-lock' ? new Map<string, string>() : entriesLock(gamesToPlan);
const generated = await Promise.all(gamesToPlan.map(async game => {
  if (mode === '--ensure' || mode === '--offline') {
    try { readPlan(game, lock); return; }
    catch (e) { if (mode === '--offline') throw e; }
  }
  const revision = await prepare(game);
  const { digest } = serialize(game, revision);
  if (mode === '--update-lock') lock.set(game.slug, digest);
  else if (lock.get(game.slug) !== digest) {
    throw Error('Catalog plan changed for ' + game.slug + '. Review before updating plans.sha256.');
  }
  return { game, revision, digest };
}));
if (mode !== '--check') for (const item of generated) if (item) writePlan(item.game, item.revision, item.digest);
if (mode === '--update-lock') {
  const text = gamesToPlan.map(g => lock.get(g.slug) + '  ' + g.slug).sort().join('\n') + '\n';
  entriesLock(gamesToPlan, text);
  await writeFile(lockPath, text);
}
console.log(gamesToPlan.length, 'playable catalog plans verified');
