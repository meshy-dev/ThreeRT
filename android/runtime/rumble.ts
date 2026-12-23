// The two ways a page can shake the handheld: a gamepad's vibrationActuator and navigator.vibrate. Rumble.java has the
// one motor. The app says `rumble` at launch where there is one.
type Post=(message:{type:'rumble',pattern:number[],strength:number})=>void;
/** The Gamepad specification's limit for one effect. */
const LONGEST=5000;

export class Actuator {
  readonly type='dual-rumble';
  readonly effects=Object.freeze(['dual-rumble']);
  private readonly post:Post;
  private playing?:{end(result:string):void};
  constructor(post:Post){this.post=post;}

  playEffect(type:string,{duration=0,startDelay=0,strongMagnitude=0,weakMagnitude=0}:GamepadEffectParameters={}){
    if(type!=='dual-rumble')return Promise.reject(new DOMException(`Cannot play a ${type}`,'NotSupportedError'));
    if(!(duration>=0&&startDelay>=0&&duration+startDelay<=LONGEST&&[strongMagnitude,weakMagnitude].every(m=>m>=0&&m<=1)))
      return Promise.reject(new TypeError('Invalid vibration parameters'));
    this.playing?.end('preempted');
    return new Promise<string>(resolve=>{
      // The heavy motor of a controller is the one that is felt in the hands.
      const start=()=>this.post({type:'rumble',pattern:[duration],strength:Math.max(strongMagnitude,weakMagnitude*.6)});
      const timers=[setTimeout(()=>effect.end('complete'),startDelay+duration)];
      if(startDelay)timers.push(setTimeout(start,startDelay));else start();
      const effect=this.playing={end:result=>{
        timers.forEach(clearTimeout);
        if(this.playing===effect)this.playing=undefined;
        resolve(result);
      }};
    });
  }

  reset(){
    this.playing?.end('preempted');
    this.post({type:'rumble',pattern:[],strength:0});
    return Promise.resolve('complete');
  }
}

/** navigator.vibrate: times on and off, in turn. An empty pattern stops. */
export function vibrate(post:Post,pattern:number|number[]){
  const times=(Array.isArray(pattern)?pattern:[pattern]).slice(0,99).map(t=>Math.min(10000,Math.trunc(Number(t))||0));
  if(times.some(t=>t<0))return false;
  if(times.length%2===0)times.pop();
  post({type:'rumble',pattern:times.some(Boolean)?times:[],strength:.6});
  return true;
}

export function installRumble(host:any,post:Post){
  host.__rumble=new Actuator(post); // standard-pad.ts
  host.navigator.vibrate=(pattern:number|number[])=>vibrate(post,pattern);
}
