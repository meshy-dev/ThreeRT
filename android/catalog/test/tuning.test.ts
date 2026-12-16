import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync, readdirSync} from 'node:fs';
import {build} from 'esbuild';
import {readSources} from '../sources.ts';
import {activate,launchModules} from '../tuning/bind.ts';
import {planModule} from '../../tools/plan.ts';
import {applyPlan} from '../../runtime/modules.ts';
import {bindTuning} from '../tuning/index.ts';
import {graphicsPresets, profileFor} from '../tuning/profiles.ts';
import {preparation} from '../tuning/prepare.ts';
import {entry, policy} from './tuning.ts';

const games = readSources().hosted.filter(g => !g.roomRequired);

test('catalog preferences select the reviewed revision independent of the title and benchmark ID', () => {
  for (const g of games) {
    const digest = g.entrySha256;
    const profile = profileFor(digest);
    if (!profile) {
      assert.equal(graphicsPresets(digest),undefined);
      continue;
    }
    assert.deepEqual(graphicsPresets(digest), {
      auto:profile[profile.auto], quality:profile.quality, performance:profile.performance,
    });
    const game = {...entry(profile.adapter), slug:'other-title', trial:'another'};
    for (const quality of ['auto','quality','performance'] as const) {
      const boot = {game, quality, adaptive:true, preset:graphicsPresets(digest)![quality]};
      assert.equal(bindTuning(boot),quality === 'auto' ? profile.auto : quality);
      assert.ok(Object.keys(policy(boot)).length);
    }
  }
});

test('no stale hooks survive a missing, mismatched or bypassed profile', () => {
  const game = {...entry('coast'),trial:'coast'};
  const next = 'f'.repeat(64);
  assert.equal(graphicsPresets(next),undefined);
  assert.equal(preparation(next),undefined);
  assert.equal(profileFor('constructor'),undefined);
  for (const quality of ['auto','quality','performance']) {
    for (const options of [
      {game,generic:true}, {game:{trial:'coast'}},
      {game:{...game,entrySha256:next}},
      {game:{...game,entrySha256:next,revision:{modules:{fixture:{sha256:next}}}}},
      {game:{...game,entry:'missing'}}, {},
    ]) {
      const boot:any = {quality,adaptive:true,renderPolicy:{stale:true},...options};
      assert.equal(bindTuning(boot),undefined);
      assert.equal(boot.renderPolicy,undefined);
      assert.equal(activate(boot,{sha256:game.entrySha256,auto:'quality',create:()=>assert.fail('mismatched adapter')}),undefined);
    }
  }
  const boot = {game, quality:'auto',adaptive:true};
  assert.equal(activate(boot),undefined);
  assert.equal(activate(boot,{sha256:next,auto:'quality',create:()=>assert.fail('wrong module')}),undefined);
});

test('a pacing budget cannot override a graphics preference', () => {
  const game = entry('coast');
  assert.equal(bindTuning({game,quality:'auto',targetFps:60}),'quality');
  assert.equal(bindTuning({game,quality:'performance',targetFps:30}),'performance');
  assert.equal(bindTuning({game:entry('derby'),quality:'auto',targetFps:30}),'performance');
});

test('optional edits stay in the adapter and leave the base module unchanged', () => {
  const source='const url=import.meta.url; const detail=3;';
  const bytes=new TextEncoder().encode(source);
  const at=source.indexOf('3');
  const {plan,additions}=planModule(bytes,undefined,(_ast,_digest,out)=>out.push([at,at+1,'1']));
  const modules={main:plan,other:plan};
  const base=applyPlan(source,plan);
  assert.match(base,/detail=3;/);
  const launch=launchModules(modules,'main',additions);
  assert.equal(applyPlan(source,launch.main),base.replace('detail=3','detail=1'));
  assert.equal(launch.other,plan);
  assert.equal(launchModules(modules,'main'),modules);
  assert.equal(applyPlan(source,modules.main),base);
  assert.throws(()=>planModule(bytes,undefined,(_ast,_digest,out)=>out.push([at,at+1,')'])),SyntaxError);
  assert.throws(()=>planModule(bytes,undefined,(_ast,_digest,out)=>out.push([0,at,''])),/offset/);
});

test('the shared player does not import profiles or carry per-entry code',async () => {
  const bundle = await build({
    absWorkingDir:import.meta.dirname, entryPoints:['../player.ts'], bundle:true, format:'iife',
    metafile:true, write:false, define:{__ANDROID_HOST__:'true',__DEVELOPMENT__:'false'},
  });
  const inputs = Object.keys(bundle.metafile.inputs).map(s=>s.replaceAll('\\','/'));
  assert.deepEqual(inputs.filter(s=>s.includes('/tuning/')),['../tuning/bind.ts']);
  const player = bundle.outputFiles[0].text;
  for (const game of games) {
    assert.ok(!player.includes(game.entrySha256) && !player.includes(game.slug));
  }
  const runtime = new URL('../../runtime/',import.meta.url);
  for (const file of readdirSync(runtime).filter(file=>file.endsWith('.ts'))) {
    assert.doesNotMatch(readFileSync(new URL(file,runtime),'utf8'),
      /\.\.\/catalog\/|game\??\.trial\b|game\??\.slug\b|[0-9a-f]{64}/,file);
  }
});
