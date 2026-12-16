import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import {DOMParser} from 'linkedom';
import {OverlayChanges,allowedAttribute} from '../runtime/changes.ts';

function fixture() {
  const doc=new DOMParser().parseFromString('<html><head><style></style></head><body><div id="timer">0</div><div id="bar"></div><div id="menu"><a href="/home">home</a></div></body></html>','text/html') as unknown as Document;
  const batch=new OverlayChanges(doc,doc.defaultView!.MutationObserver);
  assert.equal(batch.take(),null);
  batch.snapshot(()=>{});
  return {doc,batch,timer:doc.getElementById('timer')!,bar:doc.getElementById('bar')!};
}

test('HUD coalesces fast text updates, keeps only the last style and does not resend a steady state',async()=>{
  const {batch,timer,bar}=fixture();
  for(let n=0;n<10;n++){
    timer.textContent=String(n);
    bar.style.width=n+'%';
  }
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,text:'9'},{id:2,attrs:{style:'width:9%'}}]);
  timer.textContent='9';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[]);
  timer.textContent='';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,text:''}]);
  assert.ok(!batch.dirty);
});
test('ephemeral measurement nodes appended and removed in the same turn do not invalidate patches',async()=>{
  const {doc,batch,timer}=fixture();
  timer.textContent='42';
  const probe=doc.createElement('div');
  probe.textContent='measure';
  doc.body.appendChild(probe);
  probe.remove();
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,text:'42'}]);
});
test('HUD supports attribute removal and isolated text data writes',async()=>{
  const {batch,timer,bar}=fixture();
  bar.hidden=true;
  timer.firstChild!.nodeValue='2';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:2,attrs:{hidden:''}},{id:1,text:'2'}]);
  bar.hidden=false;
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:2,attrs:{hidden:null}}]);
});
test('a rebuilt text and badge label keeps the original HUD id and accepts only inert data',async()=>{
  const {batch,timer}=fixture();
  timer.innerHTML='Player<span class="ready"></span>';
  await Promise.resolve();
  batch.snapshot(()=>{});
  for(let i=0;i<5;i++){
    timer.innerHTML='Name<span class="waiting">'+i+'</span>';
    await Promise.resolve();
  }
  assert.deepEqual(batch.take(),[{id:1,label:['Name','waiting','4']}]);
  timer.innerHTML='Name<span class="waiting">4</span>';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[]);
  timer.firstChild!.nodeValue='A';
  timer.lastElementChild!.removeAttribute('class');
  timer.lastElementChild!.textContent='<img src="test">';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,label:['A',null,'<img src="test">']}]);
  batch.invalidate();
  assert.equal(batch.take(),null);
  batch.snapshot(()=>{});
  timer.lastElementChild!.textContent='9';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,label:['A',null,'9']}]);
});
test('structural or interactive label changes always request a sanitized snapshot',async()=>{
  for(const markup of ['<span>1</span>','A<span><i>1</i></span>','A<span></span>2',
    'A<a href="/home">here</a>','A<span tabindex="0">1</span>','A<span onclick="click()">1</span>',
    'A<span data-trt-id="1">1</span>','A<span data-trt-u="1">1</span>','A<span></span><span></span>']){
    const {batch,timer}=fixture();
    timer.innerHTML='A<span class="ready"></span>';
    await Promise.resolve();
    batch.snapshot(()=>{});
    timer.innerHTML=markup;
    await Promise.resolve();
    assert.equal(batch.take(),null,markup);
  }
});
test('a HUD style remains live after the first mutation and through removal and reset',async()=>{
  const {batch,bar,doc}=fixture();
  bar.style.left='1px';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:2,attrs:{style:'left:1px'}}]);
  bar.style.left='2px';
  await Promise.resolve();
  assert.equal(batch.dirty,true);
  assert.deepEqual(batch.take(),[{id:2,attrs:{style:'left:2px'}}]);
  assert.equal(batch.dirty,false);
  bar.removeAttribute('style');
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:2,attrs:{style:null}}]);
  bar.style.top='3px';
  doc.body.style.width='100%';
  await Promise.resolve();
  batch.snapshot(()=>{});
  bar.style.top='4px';
  assert.deepEqual(batch.take(),[{id:2,attrs:{style:'top:4px'}}]);
  doc.body.style.width='50%';
  assert.equal(batch.take(),null);
});
test('form patches accept only numeric ranges and exactly one selected direct option',async()=>{
  const {doc,batch}=fixture();
  doc.body.innerHTML='<input type="range" value="1"><select><option selected>1</option><option>2</option></select>';
  const slider=doc.querySelector('input')!,select=doc.querySelector('select')!;
  await Promise.resolve();
  batch.snapshot(()=>{});
  slider.value='2';slider.value='3.5';
  select.options[0].removeAttribute('selected');
  select.options[1].setAttribute('selected','');
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,range:'3.5'},{id:2,choice:1}]);
  select.options[0].setAttribute('selected','');
  await Promise.resolve();
  assert.equal(batch.take(),null);
  select.setAttribute('multiple','');
  await Promise.resolve();
  batch.snapshot(()=>{});
  select.options[0].removeAttribute('selected');
  await Promise.resolve();
  assert.equal(batch.take(),null);
  batch.snapshot(()=>{});
  slider.value='NaN';
  await Promise.resolve();
  assert.equal(batch.take(),null);
  slider.setAttribute('type','file');
  await Promise.resolve();
  batch.snapshot(()=>{});
  slider.value='42';
  await Promise.resolve();
  assert.equal(batch.take(),null);
  assert.equal(allowedAttribute('value'),false);
  assert.equal(allowedAttribute('selected'),false);
});
test('structure and unsafe attributes require a sanitized snapshot',async()=>{
  const {batch,timer,bar,doc}=fixture();
  for(const key of ['target','src','srcdoc','onclick','href','xlink:href','id','data-trt-id','constructor']){
    assert.equal(allowedAttribute(key),false);
    bar.setAttribute(key,'none');
    await Promise.resolve();
    assert.equal(batch.take(),null);
    batch.snapshot(()=>{});
  }
  timer.innerHTML='<span>start</span>';
  await Promise.resolve();
  assert.equal(batch.take(),null);
  batch.snapshot(()=>{});
  const clone=timer.cloneNode(true) as Element;
  doc.body.appendChild(clone);
  await Promise.resolve();
  assert.equal(batch.take(),null);
  batch.snapshot(()=>{});
  assert.notEqual(clone.getAttribute('data-trt-u'),timer.getAttribute('data-trt-u'));
  assert.deepEqual(batch.take(),[]);
  batch.invalidate();
  assert.equal(batch.take(),null);
});

test('a recreated HUD receives styles again, preserves badges through patches and clears removed styles',async()=>{
  const bundle=(name:string)=>buildSync({
    entryPoints:[fileURLToPath(new URL('../runtime/'+name+'.ts',import.meta.url))],
    platform:'browser',format:'iife',globalName:'api',bundle:true,write:false
  }).outputFiles[0].text;
  const messages:any[]=[];
  const events=new EventTarget();
  const guest:any={Event,UIEvent:Event,EventTarget,performance,atob,btoa,navigator:{},location:{href:'https://example.test/'},
    innerWidth:960,innerHeight:540,addEventListener:events.addEventListener.bind(events),
    dispatchEvent:events.dispatchEvent.bind(events),__androidPost:(s:string)=>messages.push(JSON.parse(s))};
  runInNewContext(bundle('dom'),guest);
  const dom=guest.api.installDocument('<html><head><style>.badge{color:red}</style></head>'+
    '<body><div>A<span class="badge">1</span></div></body></html>');
  const hud=bundle('hud');
  function receiver(){
    const doc=new DOMParser().parseFromString('<html><head></head><body></body></html>','text/html');
    const w=doc.defaultView;
    const overlay:any={document:doc,Node:w.Node,Element:w.Element,HTMLInputElement:w.HTMLInputElement,
      HTMLSelectElement:w.HTMLSelectElement,requestAnimationFrame:()=>{},addEventListener:()=>{}};
    runInNewContext(hud,overlay);
    return overlay;
  }
  const view=receiver();
  dom.flush(100);
  assert.match(messages[0].head,/color:red/);
  view.applyHUD(messages.shift());
  const badge=view.document.querySelector('span');
  dom.doc.body.firstChild.innerHTML='B<span class="ok"></span>';
  dom.doc.body.firstChild.lastChild.textContent='<img>';
  await Promise.resolve();
  dom.flush(200);
  assert.equal(messages[0].body,undefined);
  view.applyHUD(messages.shift());
  assert.equal(view.document.querySelector('span'),badge);
  assert.equal(badge.className,'ok');
  assert.equal(badge.textContent,'<img>');
  assert.equal(view.document.querySelector('img'),null);
  assert.equal(view.document.body.textContent,'B<img>');
  dom.doc.body.appendChild(dom.doc.createElement('button'));
  await Promise.resolve();
  dom.flush(300);
  assert.match(messages[0].body,/button/);
  assert.equal('head' in messages[0],false);
  view.applyHUD(messages.shift());
  assert.match(view.document.head.textContent,/color:red/);
  const fresh=receiver();
  guest.__inputEvent({type:'hud-ready'});
  assert.match(messages[0].head,/color:red/);
  fresh.applyHUD(messages.shift());
  assert.equal(fresh.document.body.textContent,'B<img>');
  dom.doc.head.firstChild.remove();
  await Promise.resolve();
  dom.flush(performance.now()+200);
  assert.equal(messages[0].head,'');
  fresh.applyHUD(messages.shift());
  assert.doesNotMatch(fresh.document.head.textContent,/color:red/);

  dom.doc.body.innerHTML='<input type="range" value="1"><select><option value="a" selected>A</option><option value="b">B</option></select>';
  await Promise.resolve();
  dom.flush(performance.now()+400);
  fresh.applyHUD(messages.shift());
  const range=fresh.document.querySelector('input'),choice=fresh.document.querySelector('select');
  fresh.document.activeElement=range;
  Object.defineProperty(range,'value',{value:'held',writable:true});
  dom.doc.querySelector('input').value='5';
  dom.doc.querySelector('select').value='b';
  await Promise.resolve();
  dom.flush(performance.now()+600);
  assert.equal(messages[0].body,undefined);
  fresh.applyHUD(messages.shift());
  assert.equal(range.value,'held');
  assert.equal(choice.selectedIndex,1);
  assert.equal(choice.options[1].hasAttribute('selected'),true);
  fresh.document.activeElement=null;
  dom.doc.querySelector('input').value='7';
  await Promise.resolve();
  dom.flush(performance.now()+800);
  fresh.applyHUD(messages.shift());
  assert.equal(range.value,'7');

  // A template hit still replaces both children. A previously retained
  // element may have been mutated by game code or assigned lookup keys.
  const tag=dom.doc.createElement('div');
  const mark='Pilot<span class="count">2</span>';
  const records=new guest.MutationObserver(()=>{});
  records.observe(tag,{childList:true,subtree:true});
  tag.innerHTML=mark;
  const old=tag.lastChild;
  old.textContent='changed';
  old.setAttribute('data-trt-u','99');
  records.takeRecords();
  tag.innerHTML=mark;
  assert.equal(tag.innerHTML,mark);
  assert.notEqual(tag.lastChild,old);
  assert.equal(old.parentNode,null);
  assert.equal(old.textContent,'changed');
  assert.equal(tag.lastChild.ownerDocument,dom.doc);
  const eventsOf=(record:any)=>[record.removedNodes.length,record.addedNodes.length];
  const replay=Array.from(records.takeRecords(),eventsOf);
  tag.innerHTML='Rider<span class="count">3</span>';
  assert.deepEqual(replay,Array.from(records.takeRecords(),eventsOf));
  tag.innerHTML='A&amp;B<span><b>3</b></span>';
  assert.equal(tag.firstElementChild.firstElementChild.localName,'b');
  assert.equal(tag.textContent,'A&B3');
});
