import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {entriesLock, parseLock, readPlan, serialize, writePlan, type Entry, type Revision} from '../tools/plan-cache.ts';

const game:Entry = {slug:'example',playUrl:'https://example.test/v1/index.html',entry:'game.js',
  entrySha256:'a'.repeat(64),renderer:'webgpu'};
const revision:Revision = {
  html:'e'.repeat(64),
  metadata:{'assets.json':'b'.repeat(64)},
  modules:{
    'game.js':{path:'webgpu',length:41,sha256:game.entrySha256,edits:[[2,5,'void 0']],imports:['./data.js']},
    'data.js':{length:36,sha256:'c'.repeat(64),edits:[]},
  },
};
const {content,digest}=serialize(game,revision);
const row=digest+'  '+game.slug;

test('the lock covers every installed playable entry exactly once', () => {
  const room={...game,slug:'lobby',roomRequired:true};
  assert.deepEqual(entriesLock([room],''),new Map());
  assert.throws(()=>entriesLock([room],row));
  assert.throws(()=>entriesLock([game],''));
  assert.throws(()=>entriesLock([game,{...game,slug:'copy'}],row+'\n'+digest+'  copy'), /overwrite/);
  assert.deepEqual(entriesLock([game,room],row+'\n'),new Map([[game.slug,digest]]));
  for (const bad of ['',row+'\n'+row,row.replace(digest,'a'),digest+'  ../escape',digest+'  /name']) {
    assert.throws(()=>parseLock(bad));
  }
  assert.throws(()=>entriesLock([game,room],row+'\n'+digest+'  lobby'));
  assert.throws(()=>entriesLock([game],digest+'  other'));
  assert.throws(()=>entriesLock([game,game],row+'\n'+digest+'  other'));
});

test('offline plans reject tampering, missing inputs, digest drift and origin changes',t=>{
  const dir=mkdtempSync(join(tmpdir(),'threert-plans-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const lock=entriesLock([game],row);
  assert.throws(()=>readPlan(game,lock,dir),/prepare/);
  assert.throws(()=>readPlan(game,new Map(),dir),/Missing plan lock/);
  assert.throws(()=>writePlan(game,revision,'0'.repeat(64),dir),/differs/);
  assert.deepEqual(readdirSync(dir),[]);
  writePlan(game,revision,digest,dir);
  assert.deepEqual(readdirSync(dir),[digest+'.json']);
  const file=join(dir,digest+'.json');
  assert.equal(readFileSync(file,'utf8'),content);
  assert.deepEqual(readPlan(game,lock,dir),revision);
  assert.throws(()=>readPlan({...game,playUrl:game.playUrl.replace('v1','v2')},lock,dir),/origin/);
  assert.throws(()=>readPlan({...game,entrySha256:'f'.repeat(64)},lock,dir),/Invalid/);
  assert.throws(()=>readPlan({...game,entry:'data.js'},lock,dir),/Invalid/);
  for (const data of [content.replace('void 0','void 1'),content.replace('b'.repeat(64),'b'),
    content.replace('c'.repeat(64),'d'.repeat(64)),content+' ', '']) {
    writeFileSync(file,data);
    assert.throws(()=>readPlan(game,lock,dir),/Corrupt/);
  }
  writePlan(game,revision,digest,dir);
  assert.deepEqual(readPlan(game,lock,dir),revision);
});

test('the lock binds additional page files, their roles, content and order',()=>{
  const page={...game,pageFiles:[{path:'a.js',kind:'script' as const},{path:'ui.css',kind:'style' as const}]};
  const files={'a.js':{kind:'script' as const,sha256:'4'.repeat(64)},'ui.css':{kind:'style' as const,sha256:'5'.repeat(64)}};
  const hash=serialize(page,{...revision,files}).digest;
  assert.notEqual(hash,digest);
  assert.throws(()=>serialize(page,{...revision,files:{...files,'a.js':{...files['a.js'],sha256:''}}}),/page file digest/);
  assert.throws(()=>serialize(page,revision),/Page file list/);
  assert.throws(()=>serialize(game,{...revision,files}),/Page file list/);
  assert.throws(()=>serialize(page,{...revision,files:{...files,'a.js':{...files['a.js'],kind:'worker'}}}),/Page file list/);
  assert.throws(()=>serialize({...page,pageFiles:page.pageFiles.slice().reverse()},{...revision,files}),/Page file list/);
  assert.notEqual(serialize(page,{...revision,files:{...files,'a.js':{...files['a.js'],sha256:'6'.repeat(64)}}}).digest,hash);
});
