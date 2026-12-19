// Mobile player policy. The desktop adapter installs the same document with
// its own platform identity, canvas binding, viewport and input transport.
import {sessionBoot} from './launch.ts';
import { installDocument as install } from '../../runtime/dom/document.ts';
import { installDesktopInput } from './desktop.ts';

export function installDocument(html:string,coarse=true){
  const g=globalThis as any;
  const desktop=sessionBoot?.desktop as string|undefined;
  if(desktop==='macos'){
    g.navigator.platform='MacIntel';
    g.navigator.userAgent='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) ThreeRT/0.6';
  }else if(desktop==='windows'){
    g.navigator.platform='Win32';
    g.navigator.userAgent='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/605.1.15 (KHTML, like Gecko) ThreeRT/0.6';
  }else{
    g.navigator.platform='Linux aarch64';
    g.navigator.userAgent='Mozilla/5.0 (Linux; Android 15; ThreeRT) AppleWebKit/605.1.15 ThreeRT/0.1';
  }
  // What the page is told about its pointer follows the scheme it is played with
  // (android/INPUT.md). Pages show their own touch controls for a coarse pointer
  // and keyboard or controller hints for a fine one. Touches reach the page either way.
  g.navigator.maxTouchPoints=coarse?5:0;
  if(coarse)g.ontouchstart=null;else delete g.ontouchstart;
  g.navigator.getGamepads??=()=>[];
  if(sessionBoot&&(sessionBoot.adaptive||sessionBoot.fixed)&&sessionBoot.tune!=='stock'){
    const initH=sessionBoot.adaptive?sessionBoot.initialHeight:sessionBoot.resolution;
    if(initH>0)Object.defineProperty(g,'devicePixelRatio',{value:initH/540,configurable:true,writable:true});
  }
  const dom=install(html,{
    surfaces:g.__androidSurfaces,
    pointer:coarse?'coarse':'fine',
    hudCanvases:sessionBoot?.adaptive&&!sessionBoot.generic&&sessionBoot.tune!=='stock'
      ?sessionBoot.game.quality?.hudCanvases:undefined,
    post:message=>g.__androidPost(JSON.stringify(message)),
    optimize:sessionBoot?.tune!=='stock',
  });
  // A desktop window adds keys, hovering and pointer lock (desktop.ts).
  const desktopInput=desktop?installDesktopInput(dom,message=>g.__androidPost(JSON.stringify(message))):undefined;
  g.__inputEvent=(event:any)=>{
    // The shell's ray tracing switch for a hybrid project (three-hybrid.ts), on every client
    // that has one: {type:"rayTracing", enabled} in, {type:"rayTracing", enabled, available} out.
    if(event.type==='rayTracing'){
      const rt=g.__threeRTHybrid;
      if(rt)rt.enabled=!!event.enabled;
      g.__androidPost(JSON.stringify({type:'rayTracing',enabled:!!rt?.enabled,available:!!rt?.available}));
      return;
    }
    if(event.type==='touch'&&event.phase==='down'&&sessionBoot?.benchmark&&!g.__measurementEnded)g.__stopTrial?.();
    if(desktopInput?.(event))return;
    if(!dom.input(event))g.__pad?.(event);
  };
  g.__domBridge={pick:dom.pick,captures:dom.captures};
  return dom;
}
