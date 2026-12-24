// A host that rests between a page's frames (docs/HOSTS.md, frame.demand) runs it for a frame it asked for, a due
// timer, an event or finished work. The page's markup changes only when its code runs, so it is looked at after such a
// turn instead of on a clock, and a page at rest has no timer of ours.
interface Entry { timers(now:number):void; frame(now:number):void }

export function afterTurns(host:any,look:()=>void,changed:()=>boolean,delay=84){
  const rt=host.__rt as Entry,event=host.__androidEvent;
  let waiting=0,own=false;
  const soon=()=>{waiting||=host.setTimeout(()=>{waiting=0;own=true;look();},delay);};
  const {timers,frame}=rt;
  rt.timers=now=>{own=false;timers.call(rt,now);if(!own||changed())soon();};
  rt.frame=now=>{frame.call(rt,now);soon();};
  host.__androidEvent=(e:unknown,data:unknown)=>{event(e,data);soon();};
  soon();
}
