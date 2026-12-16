// A transparent CSS view with no game script or Java interface. Only styles,
// text, inert presentation elements and input geometry cross this boundary.
import {allowedAttribute,patchKey,rangeValue,type Patch} from './changes.ts';
interface HUD {patches?:Patch[];images?:Array<[number,string]>;head?:string;body:string;cls:string;style?:string;htmlClass?:string;htmlStyle?:string;}
const send=(msg:object)=>console.log('TRT:'+JSON.stringify(msg));
const sheet=document.createElement('style');
sheet.textContent=[
  'html,body{background:transparent!important;overflow:hidden!important;margin:0;touch-action:none}',
  'canvas[data-trt-surface]{background:transparent!important;opacity:0!important}',
  '*{-webkit-tap-highlight-color:transparent;user-select:none;-webkit-user-select:none}'
].join('\n');
document.head.appendChild(sheet);
const denied='script,iframe,frame,object,embed,base,meta,portal,source,track,audio,video,foreignObject,template,link:not([rel="stylesheet"])';
function inert(markup:string){
  const t=document.createElement('template');
  t.innerHTML=markup;
  for(const el of t.content.querySelectorAll(denied))el.remove();
  for(const el of t.content.querySelectorAll('*')){
    for(const attr of Array.from(el.attributes)){
      if(/^on|^(?:nonce|srcdoc|target|action|formaction|contenteditable|autofocus|ping)$/i.test(attr.name)||
        /href$/i.test(attr.name)&&!['link','use'].includes(el.localName)||
        /^\s*(javascript|vbscript):/i.test(attr.value))el.removeAttribute(attr.name);
    }
  }
  return t.content;
}
// Keep matching controls/canvases alive across changes to text, timers or meters.
// This preserves CSS animations, scrolling and captured fingers.
function sync(parent:Node,fragment:Node){
  let child=parent.firstChild;
  for(const fresh of Array.from(fragment.childNodes)){
    if(!child){parent.appendChild(fresh);continue;}
    const old=child;
    child=old.nextSibling;
    if(old.nodeName!==fresh.nodeName){parent.replaceChild(fresh,old);continue;}
    if(old.nodeType===Node.TEXT_NODE){
      if(old.nodeValue!==fresh.nodeValue) old.nodeValue=fresh.nodeValue;
    }else if(old instanceof Element&&fresh instanceof Element){
      for(const a of Array.from(old.attributes))if(!fresh.hasAttribute(a.name))old.removeAttribute(a.name);
      for(const a of Array.from(fresh.attributes))if(old.getAttribute(a.name)!==a.value)old.setAttribute(a.name,a.value);
      sync(old,fresh);
      if(old instanceof HTMLInputElement&&fresh instanceof HTMLInputElement){
        if(old.type==='radio'||old.type==='checkbox')old.checked=fresh.checked;
        else if(old.type!=='file'&&old!==document.activeElement&&old.value!==fresh.value)old.value=fresh.value;
      }
      if(old instanceof HTMLSelectElement&&fresh instanceof HTMLSelectElement&&old!==document.activeElement)
        old.selectedIndex=fresh.selectedIndex;
    }
  }
  while(child){const next=child.nextSibling;parent.removeChild(child);child=next;}
}
const nodes=new Map<number,Element>();
let head='',last='',layout=false,lastPatchMeasure=-1e3;
let styles:Node[]=[];
// Chromium before 128 reports boxes inside a CSS `zoom` in unzoomed pixels, and
// pages zoom a dialog to fit (Snowball's home card). Boxes must say where the
// page draws a node, or the touchpad lands on its neighbour.
let unzoomed:boolean|undefined,dprZoom=1;
function zoomsBoxes(){
  if(unzoomed===undefined){
    const rootZ=typeof getComputedStyle==='function'?parseFloat(getComputedStyle(document.documentElement).zoom):1;
    const outer=document.createElement('div'),inner=document.createElement('div');
    outer.style.cssText='position:fixed;left:0;top:0;visibility:hidden;zoom:2';
    inner.style.cssText='width:10px;height:10px';
    outer.appendChild(inner);
    document.documentElement.appendChild(outer);
    unzoomed=inner.getBoundingClientRect().width<15;
    if(unzoomed&&rootZ>0)dprZoom=rootZ;
    outer.remove();
  }
  return !unzoomed;
}
if(typeof getComputedStyle==='function')zoomsBoxes();
let trailingMeasure:ReturnType<typeof setTimeout>|null=null;
function measure(){
  if(layout)return;
  layout=true;
  requestAnimationFrame(()=>{
    layout=false;
    const boxes:number[][]=[],covered:number[]=[];
    const zooms=new Map<Element,number>(),native=zoomsBoxes();
    const zoomOf=(e:Element|null):number=>{
      if(native||!e)return 1;
      let z=zooms.get(e);
      if(z===undefined){
        const raw=parseFloat(getComputedStyle(e).zoom);
        const own=(raw>0?raw:1)/(e===document.documentElement?dprZoom:1);
        zooms.set(e,z=own*zoomOf(e.parentElement));
      }
      return z;
    };
    for(const node of document.querySelectorAll('[data-trt-id]')){
      const z=zoomOf(node),raw=node.getBoundingClientRect();
      const r={left:raw.left*z,top:raw.top*z,width:raw.width*z,height:raw.height*z};
      const id=Number(node.getAttribute('data-trt-id'));
      const sx=960/innerWidth,sy=540/innerHeight;
      const box=[id,r.left*sx,r.top*sy,r.width*sx,r.height*sy];
      // A press at its centre would land elsewhere: a dialog covers it, or CSS
      // turns its pointer events off. The game menu's touchpad skips it (hit.ts).
      if(r.width>0&&r.height>0){
        const top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
        if(!top||!node.contains(top))covered.push(id);
      }
      if(node.hasAttribute('data-trt-range')){
        const range=new Range();
        range.selectNodeContents(node);
        const tr=range.getBoundingClientRect();
        box.push(tr.left*z*sx,tr.top*z*sy,tr.width*z*sx,tr.height*z*sy);
      }
      boxes.push(box.map(n=>Math.round(n*10)/10));
    }
    const key=JSON.stringify(boxes)+covered;
    if(last!==key){last=key;send({type:'layout',boxes,covered});}
  });
}
(globalThis as any).applyHUD=(msg:HUD)=>{
  if(msg.body!==undefined){
  if(msg.head!==undefined&&head!==msg.head){
    for(const n of styles)n.parentNode?.removeChild(n);
    head=msg.head;
    const content=inert(head);
    styles=Array.from(content.childNodes);
    document.head.insertBefore(content,sheet);
  }
  document.body.className=msg.cls;
  document.body.style.cssText=msg.style??'';
  document.documentElement.className=msg.htmlClass??'';
  document.documentElement.style.cssText=msg.htmlStyle??'';
  sync(document.body,inert(msg.body));
  nodes.clear();
  for(const el of document.body.querySelectorAll('['+patchKey+']'))nodes.set(Number(el.getAttribute(patchKey)),el);
  if(trailingMeasure!==null&&typeof clearTimeout==='function'){clearTimeout(trailingMeasure);trailingMeasure=null;}
  lastPatchMeasure=Date.now();
  measure();
  }
  let needMeasure=false,urgentMeasure=false;
  for(const patch of msg.patches??[]){
    const el=nodes.get(patch.id);
    if(!el)continue;
    if(typeof patch.text==='string'&&el.childElementCount===0&&el.textContent!==patch.text){
      el.textContent=patch.text;
      if(el.hasAttribute('data-trt-range'))needMeasure=true;
    }
    // Keep the same focus policy as a full sync. Never replace the slider,
    // send synthetic form events or move focus while it is being dragged.
    if(rangeValue(patch.range)&&el instanceof HTMLInputElement&&el.type==='range'){
      if(el.getAttribute('value')!==patch.range)el.setAttribute('value',patch.range);
      if(el!==document.activeElement&&el.value!==patch.range)el.value=patch.range;
    }
    const index=patch.choice;
    if(index!==undefined&&Number.isInteger(index)&&el instanceof HTMLSelectElement&&!el.multiple&&
       index>=0&&index<el.options.length&&el.options[index].parentElement===el){
      const options=el.options;
      for(let i=0;i<options.length;i++){
        const opt=options[i];
        if(opt.hasAttribute('selected')!==(i===index))opt.toggleAttribute('selected',i===index);
      }
      if(el!==document.activeElement&&el.selectedIndex!==index)el.selectedIndex=index;
    }
    if(patch.label){
      const first=el.firstChild,span=el.lastElementChild;
      if(el.localName==='div'&&first?.nodeType===Node.TEXT_NODE&&first.nextSibling===span&&
         span?.localName==='span'&&!span.nextSibling&&!span.childElementCount){
        const [prefix,cls,text]=patch.label;
        if(first.nodeValue!==prefix)first.nodeValue=prefix;
        if(span.getAttribute('class')!==cls){
          if(cls===null)span.removeAttribute('class');else span.setAttribute('class',cls);
          needMeasure=true;
        }
        if(span.textContent!==text)span.textContent=text;
      }
    }
    for(const [name,value] of Object.entries(patch.attrs??{})){
      if(!allowedAttribute(name)||el.getAttribute(name)===value)continue;
      if(value===null)el.removeAttribute(name);
      else el.setAttribute(name,value);
      if(name==='class'||name==='hidden'||name==='aria-hidden'){needMeasure=true;urgentMeasure=true;}
      else if(name==='style'||name==='transform')needMeasure=true;
    }
  }
  if(needMeasure){
    const now=Date.now();
    const elapsed=now-lastPatchMeasure;
    if(urgentMeasure||elapsed>=220||typeof setTimeout!=='function'){
      if(trailingMeasure!==null&&typeof clearTimeout==='function'){clearTimeout(trailingMeasure);trailingMeasure=null;}
      lastPatchMeasure=now;
      measure();
    }else if(trailingMeasure===null){
      trailingMeasure=setTimeout(()=>{
        trailingMeasure=null;
        lastPatchMeasure=Date.now();
        measure();
      },Math.max(16,220-elapsed));
      (trailingMeasure as any)?.unref?.();
    }
  }
  for(const [id,src] of msg.images??[]){
    const canvas=document.querySelector<HTMLCanvasElement>('canvas[data-trt-id="'+Number(id)+'"]');
    if(!canvas||!src.startsWith('data:image/'))continue;
    const img=new Image();
    img.onload=()=>{
      if(img.naturalWidth>0&&img.naturalHeight>0&&(canvas.width!==img.naturalWidth||canvas.height!==img.naturalHeight)){
        canvas.width=img.naturalWidth;
        canvas.height=img.naturalHeight;
      }
      const ctx=canvas.getContext('2d');
      ctx?.clearRect(0,0,canvas.width,canvas.height);
      ctx?.drawImage(img,0,0,canvas.width,canvas.height);
    };
    img.src=src;
  }
};
addEventListener('resize',measure);
addEventListener('load',measure,true);
for(const phase of ['down','move','up','cancel']) {
  document.addEventListener('pointer'+phase,(event)=>{
    const e=event as PointerEvent;
    const node=(e.target as Element)?.closest?.('[data-trt-id]');
    if(!node?.matches('input,select,textarea,label,option'))e.preventDefault();
    send({type:'touch',phase,pointerType:e.pointerType,pressure:e.pressure,target:Number(node?.getAttribute('data-trt-id')??0),
      id:e.pointerId,x:e.clientX*960/innerWidth,y:e.clientY*540/innerHeight,
      mx:e.movementX*960/innerWidth,my:e.movementY*540/innerHeight});
  },{passive:false,capture:true});
}
document.addEventListener('click',e=>{
  if(!(e.target as Element)?.closest?.('input,select,textarea,label,option'))e.preventDefault();
},true);
for(const event of ['input','change']){
  document.addEventListener(event,e=>{
    const el=e.target as HTMLInputElement;
    if(!el?.matches('input,select,textarea'))return;
    send({type:'form',event,target:Number(el.getAttribute('data-trt-id')??0),
      value:el.value.slice(0,16384),checked:/^(checkbox|radio)$/.test(el.type)?el.checked:undefined});
  },true);
}
