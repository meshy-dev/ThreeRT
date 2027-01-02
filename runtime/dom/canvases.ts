// The 2D canvases of a page in its view. The page only says which were drawn on. The view fetches the pixels as they are
// by then, one picture of a canvas at a time, and none while it cannot be seen. So it never has a row of old ones to show.
interface Shown {/** Its number in the page's host. */bitmap:number;seen:boolean;due:boolean;busy:boolean}

/** Returns what to call when something was drawn on a canvas. */
export function installCanvases(){
  const known=new WeakMap<Element,Shown>();
  async function show(canvas:HTMLCanvasElement,at:Shown){
    if(at.busy)return;
    at.busy=true;
    while(at.due&&at.seen){
      at.due=false;
      const pixels=await fetch('/.canvas/'+at.bitmap).then(r=>r.arrayBuffer()).catch(()=>undefined);
      // (One of another size: the page has said so by now, or is about to.)
      if(pixels?.byteLength&&pixels.byteLength===canvas.width*canvas.height*4)
        canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(pixels),canvas.width,canvas.height),0,0);
    }
    at.busy=false;
  }
  const sight=new IntersectionObserver(entries=>{
    for(const {target,isIntersecting} of entries){
      const at=known.get(target)!;
      at.seen=isIntersecting;
      void show(target as HTMLCanvasElement,at);
    }
  });
  return (canvas:HTMLCanvasElement,bitmap:number)=>{
    let at=known.get(canvas);
    if(!at){
      known.set(canvas,at={bitmap,seen:false,due:true,busy:false});
      sight.observe(canvas);
    }
    Object.assign(at,{bitmap,due:true});
    void show(canvas,at);
  };
}
