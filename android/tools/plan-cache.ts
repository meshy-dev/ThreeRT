// The signed APK contains one verified plan per playable entry. Only the
// expected hashes live in git. Never cache a publisher module or HTML here.
import {createHash, randomUUID} from 'node:crypto';
import {readFileSync, mkdirSync, renameSync, writeFileSync, rmSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import type {PageFile} from '../catalog/manifest.ts';
import type {PageFiles} from './page-files.ts';
import type {Modules} from '../runtime/modules.ts';

export type Entry = {
  slug:string; playUrl:string; entry:string; entrySha256:string; renderer:string;
  roomRequired?:boolean; pinnedAssets?:string[]; pageFiles?:PageFile[];
};
export type Revision = {html:string; metadata?:Record<string,string>; files?:PageFiles; modules:Modules};
export const lockPath = new URL('../catalog/plans.sha256', import.meta.url);
const base = process.env.THREERT_ANDROID_HOME ?? join(homedir(),'.cache/threert-android');
export const planCache = join(base,'plans');
const hash = (data:string) => createHash('sha256').update(data).digest('hex');

export function parseLock(text:string) {
  const entries = new Map<string,string>();
  for (const line of text.trim().split('\n')) {
    const match = /^([a-f0-9]{64})  ([a-z0-9-]+)$/.exec(line.trim());
    if (!match || entries.has(match[2])) throw Error('Invalid or duplicate catalog lock entry');
    entries.set(match[2],match[1]);
  }
  return entries;
}

export function entriesLock(games:Entry[], text=readFileSync(lockPath,'utf8')) {
  const wanted = games.filter(g => !g.roomRequired);
  // A build with only inline sources or room links has no executable plans.
  if (!wanted.length && !text.trim()) return new Map<string,string>();
  const entries = parseLock(text);
  if (new Set(wanted.map(g=>g.entrySha256)).size !== wanted.length)
    throw Error('Duplicate entry digest would overwrite a packaged plan');
  if (entries.size !== wanted.length || wanted.some(g => !entries.has(g.slug)) ||
      new Set(wanted.map(g=>g.slug)).size !== wanted.length)
    throw Error('Catalog and plans.sha256 do not match. Review the catalog before updating the lock.');
  return entries;
}

export function serialize(game:Entry, revision:Revision) {
  const main = revision.modules[game.entry];
  if (!main?.path || main.sha256 !== game.entrySha256 || !/^[a-f0-9]{64}$/.test(main.sha256))
    throw Error('Invalid catalog entry ' + game.slug);
  if (Object.values(revision.files ?? {}).some(f=>!/^[a-f0-9]{64}$/.test(f.sha256)))
    throw Error('Invalid page file digest for ' + game.slug);
  if (JSON.stringify(Object.entries(revision.files ?? {}).map(([path, f])=>[path,f.kind])) !==
      JSON.stringify((game.pageFiles ?? []).map(f=>[f.path,f.kind])))
    throw Error('Page file list changed for ' + game.slug);
  // Bind origins as well as all transitive dependencies, transforms and metadata.
  const content = JSON.stringify({playUrl:game.playUrl, entry:game.entry, revision});
  return {content, digest:hash(content)};
}

export function readPlan(game:Entry, lock:Map<string,string>, cache=planCache):Revision {
  const expected = lock.get(game.slug);
  if (!expected || !/^[a-f0-9]{64}$/.test(expected)) throw Error('Missing plan lock for ' + game.slug);
  let data:string;
  try { data=readFileSync(join(cache,expected+'.json'),'utf8'); }
  catch { throw Error('Missing catalog plan for '+game.slug+'. Run node android/tools/prepare.ts on a connected host.'); }
  if (hash(data)!==expected) throw Error('Corrupt catalog plan for '+game.slug+'. Run node android/tools/prepare.ts.');
  const {revision} = JSON.parse(data);
  if (serialize(game,revision).content!==data)
    throw Error('Catalog origin or entry changed for '+game.slug);
  return revision;
}

export function writePlan(game:Entry, revision:Revision, expected:string, cache=planCache) {
  const {content,digest}=serialize(game,revision);
  if (digest!==expected) throw Error('Module plan differs from the lock for '+game.slug);
  mkdirSync(cache,{recursive:true});
  const temp=join(cache,randomUUID()+'.tmp');
  try {
    writeFileSync(temp,content,{flag:'wx'});
    renameSync(temp,join(cache,digest+'.json'));
  } finally { rmSync(temp,{force:true}); }
}
