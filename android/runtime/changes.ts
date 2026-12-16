// The bridge sends a complete inert snapshot when the DOM shape changes.
// Scores, meters, timers and labels can update in place. No HTML, arbitrary
// attribute names, selectors or URL-bearing attributes in a patch.
type Label=[prefix:string,badgeClass:string|null,badgeText:string];
export type Patch={id:number,text?:string,label?:Label,range?:string,choice?:number,attrs?:Record<string,string|null>};
export const patchKey='data-trt-u';
export const allowedAttribute=(name:string)=>/^(style|class|hidden|disabled|aria-hidden|aria-pressed|transform|opacity|stroke-dashoffset|d|fill|stroke)$/.test(name);
export const rangeValue=(s:unknown):s is string=>typeof s==='string'&&s.length<=40&&
  /^-?(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/.test(s)&&Number.isFinite(Number(s));

function singleChoice(select:Element){
  if(select.localName!=='select'||select.hasAttribute('multiple'))return -1;
  let index=-1,i=0;
  for(let option=select.firstElementChild;option;option=option.nextElementSibling,i++){
    if(option.localName!=='option')return -1;
    if(option.hasAttribute('selected')){
      if(index!==-1||option.getAttribute('selected')!=='')return -1;
      index=i;
    }
  }
  return index;
}

// Linkedom omits empty style and class attributes when serializing a snapshot.
// Keep [class] and [style] selectors identical on both delivery paths.
function attribute(el:Element,name:string){
  const value=el.getAttributeNode(name)?.value??null;
  return !value&&(name==='class'||name==='style')?null:value;
}

// Replacing a name and its status badge via innerHTML produces fresh nodes
// even if all that changed was a countdown. Only these two literal children
// are eligible. A link, additional attribute or nested markup needs a snapshot.
function label(el:Element):Label|undefined{
  const first=el.firstChild,span=first?.nextSibling as Element|null;
  if(el.localName!=='div'||first?.nodeType!==3||!span||span.nextSibling||
     span.localName!=='span'||span.namespaceURI!=='http://www.w3.org/1999/xhtml'||
     (span.firstChild&&(span.firstChild!==span.lastChild||span.firstChild.nodeType!==3)))return;
  for(const a of span.attributes)if(a.name!=='class'&&a.name!==patchKey)return;
  return [first.nodeValue??'',attribute(span,'class'),span.textContent??''];
}

export class OverlayChanges {
  private ids=new WeakMap<Element,number>();
  private owners=new WeakMap<Node,Element>();
  private changes=new Map<Element,Set<string>>();
  private previous=new WeakMap<Element,Map<string,string|null>>();
  private labels=new WeakMap<Element,Label>();
  private badges=new WeakMap<Element,Element>();
  private addedSinceFlush=new WeakSet<Node>();
  private styles=new Map<Element,{attr:Attr,value:string}>();
  private full=true;
  private body:Element;
  private observer:MutationObserver;
  private root:Element;
  generation=1;
  constructor(doc:Document, Observer:typeof MutationObserver){
    this.body=doc.body;
    this.root=doc.documentElement;
    this.observer=new Observer(items=>this.collect(items));
    this.watch();
  }
  private watch(){
    this.observer.observe(this.root,{subtree:true,attributes:true,childList:true,characterData:true});
  }
  // Linkedom updates the backing Attr directly on subsequent style.left etc.
  // writes. MutationObserver only sees the first assignment. Sample the small
  // set of live style attributes at HUD cadence, including unchanged frames.
  private pollStyles(){
    if(!this.full)for(const [el,item] of this.styles){
      if(item.attr.value!==item.value)this.note(el,'style');
    }
  }
  private trackStyle(el:Element){
    const attr=el.getAttributeNode('style');
    if(attr)this.styles.set(el,{attr,value:attr.value});
    else this.styles.delete(el);
  }
  get dirty(){if(!this.changes.size)this.pollStyles();return this.full||this.changes.size>0;}
  invalidate(){this.full=true;this.generation++;}
  private note(element:Element|undefined,field:string){
    const parent=element&&this.badges.get(element);
    if(parent){
      if(field&&field!=='class'){this.full=true;return;}
      element=parent;field='';
    }
    if(!element||!this.ids.has(element)){this.full=true;return;}
    let fields=this.changes.get(element);
    if(!fields){fields=new Set();this.changes.set(element,fields);}
    fields.add(field);
  }
  private child(node:Node){
    const ephemeral=!node.isConnected&&this.addedSinceFlush.has(node);
    if(node.nodeType!==3){
      const span=node as Element,parent=span.parentElement,old=this.badges.get(span);
      // Ephemeral layout-measurement nodes inserted after the last snapshot/flush
      // and already detached leave the live DOM identical to before.
      if(ephemeral&&!old&&!parent&&!this.ids.has(span))return;
      if(span.localName!=='span'||(!old&&this.ids.has(span))||
         (parent&&(!this.labels.has(parent)||(old&&old!==parent)))||(!old&&!parent)){
        this.full=true;return;
      }
      if(old&&old!==parent)this.note(old,'');
      if(parent){this.badges.set(span,parent);this.note(parent,'');}
      return;
    }
    // Linkedom reports the observed root as the childList target and
    // detached nodes have no parent. Remember the previous owner of each
    // visible text node. Intermediate values in the same turn can disappear.
    const old=this.owners.get(node),current=node.parentElement;
    if(ephemeral&&!old&&!current)return;
    if(old&&old!==current)this.note(old,'');
    if(current){
      this.owners.set(node,current);
      this.note(current,'');
    }
  }
  private collect(items:MutationRecord[]){
    if(items.length)this.generation++;
    for(const change of items){
      if(change.type==='childList'){
        for(const node of change.addedNodes)this.addedSinceFlush.add(node);
      }
    }
    for(const change of items){
      if(this.full)return;
      if(change.type==='attributes'){
        const name=change.attributeName??'';
        const el=change.target as Element;
        // The timeline and single-choice menus are live form controls.
        // Use typed values, never admit arbitrary form attributes in attrs.
        if(name==='value'&&el.localName==='input'&&el.getAttribute('type')==='range'){
          this.note(el,'range');continue;
        }
        if(name==='selected'&&el.localName==='option'&&el.parentElement?.localName==='select'){
          this.note(el.parentElement,'choice');continue;
        }
        if(!allowedAttribute(name)){this.full=true;return;}
        this.note(el,name);
      }else if(change.type==='childList'){
        for(const node of change.removedNodes)this.child(node);
        for(const node of change.addedNodes)this.child(node);
      }else this.child(change.target);
    }
  }
  // Call with the observer detached so assigning private lookup keys does
  // not produce a second, spurious snapshot.
  snapshot(prepare:()=>void) {
    this.observer.disconnect();
    try{
      prepare();
      this.body=this.root.ownerDocument.body;
      this.ids=new WeakMap();
      this.owners=new WeakMap();
      this.previous=new WeakMap();
      this.badges=new WeakMap();
      this.labels=new WeakMap();
      this.addedSinceFlush=new WeakSet();
      this.styles.clear();
      this.trackStyle(this.root);this.trackStyle(this.body);
      let n=0;
      for(const el of this.body.querySelectorAll('*')){
        if(/^(?:script|style|meta|link|iframe|object|embed|template|audio|video|foreignobject|textarea|option)$/i.test(el.localName))continue;
        this.ids.set(el,++n);
        if(el.getAttribute(patchKey)!==String(n))el.setAttribute(patchKey,String(n));
        this.trackStyle(el);
        const pair=label(el);
        if(pair){this.labels.set(el,pair);this.badges.set(el.lastElementChild!,el);}
        for(const child of el.childNodes)if(child.nodeType===3)this.owners.set(child,el);
      }
      this.changes.clear();this.full=false;this.generation++;
    }finally{this.watch();}
  }
  take():Patch[]|null{
    this.pollStyles();
    if(this.full)return null;
    const patches:Patch[]=[];
    for(const [el,fields] of this.changes){
      const id=this.ids.get(el);
      if(!id||!el.isConnected||el.getAttribute(patchKey)!==String(id))return null;
      let last=this.previous.get(el);
      if(!last){last=new Map();this.previous.set(el,last);}
      const patch:Patch={id};
      for(const field of fields){
        if(field==='range'){
          const value=el.getAttribute('value');
          if(el.localName!=='input'||el.getAttribute('type')!=='range'||!rangeValue(value))return null;
          patch.range=value;continue;
        }
        if(field==='choice'){
          const index=singleChoice(el);
          if(index<0)return null;
          patch.choice=index;continue;
        }
        if(field==='style')this.trackStyle(el);
        if(!field&&this.labels.has(el)){
          const before=this.labels.get(el)!,next=label(el);
          if(!next)return null;
          const span=el.lastElementChild!;
          if(span.hasAttribute(patchKey)&&(!this.ids.has(span)||span.getAttribute(patchKey)!==String(this.ids.get(span))))return null;
          if(before[0]!==next[0]||before[1]!==next[1]||before[2]!==next[2])patch.label=next;
          this.labels.set(el,next);
          continue;
        }
        if(!field&&el.childElementCount!==0)return null;
        const value=field?attribute(el,field):el.textContent??'';
        if(last.has(field)&&last.get(field)===value)continue;
        if(field)(patch.attrs??={})[field]=value;
        else patch.text=value??'';
        last.set(field,value);
      }
      if(patch.text!==undefined||patch.label||patch.attrs||patch.range!==undefined||patch.choice!==undefined)
        patches.push(patch);
    }
    this.changes.clear();
    this.addedSinceFlush=new WeakSet();
    return patches;
  }
}
