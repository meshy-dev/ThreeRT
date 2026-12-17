// Extract positive scalar exposure uniforms from a single color path and any
// post-tonemap display grading uniforms above RenderOutputNode. Read live values at draw time.
export interface PassGradeState {
  tint:[number,number,number];
  saturation:number;
  contrast:number;
  shadows:[number,number,number];
  highlights:[number,number,number];
  vec3Ctor:any;
}

type GradeRefs={
  tint?:any;
  saturation?:any;
  contrast?:any;
  shadows?:any;
  highlights?:any;
};

type CachedExposure={
  factors:any[];
  toneMapping:number|null;
  grade:GradeRefs|null;
};

const exposureCache=new WeakMap<object,WeakMap<object,CachedExposure|null>>();

function isScalarNode(n:any):boolean{
  return !!(n?.isUniformNode||n?.type==='UniformNode'||n?.type==='ConstNode')&&
    typeof n.value==='number'&&Number.isFinite(n.value);
}

function isVec3Node(n:any):boolean{
  const v=n?.value;
  return !!(n?.isUniformNode||n?.type==='UniformNode')&&!!v&&
    ((typeof v.x==='number'&&typeof v.y==='number'&&typeof v.z==='number')||
     (typeof v.r==='number'&&typeof v.g==='number'&&typeof v.b==='number'));
}

function readVec3(n:any,fallback:[number,number,number]):[number,number,number]{
  const v=n?.value;
  if(!v)return fallback;
  if(typeof v.x==='number'&&typeof v.y==='number'&&typeof v.z==='number')return [v.x,v.y,v.z];
  if(typeof v.r==='number'&&typeof v.g==='number'&&typeof v.b==='number')return [v.r,v.g,v.b];
  return fallback;
}

function extractPostGrade(root:any,renderOut:any):GradeRefs|null{
  const memo=new Map<any,GradeRefs|null>(),visiting=new Set<any>();
  const trace=(n:any):GradeRefs|null=>{
    if(!n||typeof n!=='object')return null;
    if(n===renderOut)return {};
    if(memo.has(n))return memo.get(n)!;
    if(visiting.has(n))return null;
    visiting.add(n);
    let res:GradeRefs|null=null;
    if(n.type==='MathNode'&&(n.method==='dot'||n.method==='smoothstep'||n.method==='length'||n.method==='step'||n.method==='fract'||n.method==='floor')){
      res=null;
    }else if(n.type==='SplitNode'){
      if(n.components!=='a'&&n.components!=='w')res=trace(n.node);
    }else if(n.type==='JoinNode'){
      res=trace(n.nodes?.[0]);
    }else if(n.type==='MathNode'&&(n.method==='clamp'||n.method==='saturate')){
      res=trace(n.aNode??n.node);
    }else if(n.type==='MathNode'&&n.method==='mix'){
      const a=trace(n.aNode),b=trace(n.bNode);
      if(b&&!a&&isScalarNode(n.cNode))res={...b,saturation:n.cNode};
      else res=b??a;
    }else if(n.type==='OperatorNode'&&n.op==='*'){
      const a=trace(n.aNode),b=trace(n.bNode);
      const carrier=a&&!b?a:b&&!a?b:null;
      const other=a&&!b?n.bNode:b&&!a?n.aNode:null;
      const carrierNode=a&&!b?n.aNode:b&&!a?n.bNode:null;
      if(carrier&&other){
        if(isVec3Node(other))res={...carrier,tint:other};
        else if(isScalarNode(other)&&carrierNode?.type==='OperatorNode'&&carrierNode.op==='-'&&carrierNode.bNode?.value===0.5)
          res={...carrier,contrast:other};
        else res=carrier;
      }
    }else if(n.type==='OperatorNode'&&(n.op==='+'||n.op==='-')){
      const a=trace(n.aNode),b=n.op==='+'?trace(n.bNode):null;
      const carrier=a&&!b?a:b&&!a?b:null;
      const other=a&&!b?n.bNode:b&&!a?n.aNode:null;
      if(carrier){
        if(n.op==='+'&&other?.type==='MathNode'&&other.method==='mix'&&
           isVec3Node(other.aNode)&&isVec3Node(other.bNode)&&
           other.cNode?.type==='MathNode'&&other.cNode.method==='smoothstep'){
          res={...carrier,shadows:other.aNode,highlights:other.bNode};
        }else{
          res=carrier;
        }
      }
    }else if(n.node){
      res=trace(n.node);
    }
    visiting.delete(n);
    memo.set(n,res);
    return res;
  };
  const found=trace(root);
  if(!found||(!found.tint&&!found.saturation&&!found.contrast&&!found.shadows&&!found.highlights))return null;
  return found;
}

export function extractPassExposure(outputNode:any,pass:any):{scale:number;toneMapping:number|null;grade?:PassGradeState}|null{
  if(!outputNode||typeof outputNode!=='object'||!pass||typeof pass!=='object')return null;
  let byPass=exposureCache.get(outputNode);
  if(!byPass)exposureCache.set(outputNode,byPass=new WeakMap());
  let cached=byPass.get(pass);
  if(cached===undefined){
    const colorTex=pass._textureNodes?.output??pass.getTextureNode?.('output');
    let renderOut:any=null;
    const stack=[outputNode],seen=new Set<any>();
    while(stack.length&&seen.size<2048){
      const n=stack.pop();
      if(!n||seen.has(n))continue;
      if(n.isRenderOutputNode&&n.colorNode){renderOut=n;break;}
      seen.add(n);
      if(n.isNode&&typeof n.getChildren==='function'){
        for(const c of n.getChildren())stack.push(c);
      }
    }
    if(!renderOut){
      cached=null;
    }else{
      const memo=new Map<any,any[]|null>(),visiting=new Set<any>();
      const isPosUniform=(n:any)=>
        !!(n?.isUniformNode||n?.type==='UniformNode')&&
        typeof n.value==='number'&&Number.isFinite(n.value)&&n.value>0;
      const mergeFactors=(a:any[],b?:any)=>!b||a.includes(b)?a:[...a,b];
      const trace=(n:any):any[]|null=>{
        if(!n||typeof n!=='object')return null;
        if(colorTex&&(n===colorTex||n.referenceNode===colorTex||
           (n.isPassTextureNode&&n.passNode===pass&&colorTex.value!==undefined&&n.value===colorTex.value)))return [];
        if(n.isPassTextureNode&&n.passNode===pass)return null;
        if(!colorTex&&n===pass)return [];
        if(memo.has(n))return memo.get(n)!;
        if(visiting.has(n))return null;
        visiting.add(n);
        let res:any[]|null=null;
        if(n.type==='SplitNode'){
          if(n.components!=='a'&&n.components!=='w')res=trace(n.node);
        }else if(n.type==='JoinNode'){
          res=trace(n.nodes?.[0]);
        }else if(n.type==='OperatorNode'&&n.op==='*'){
          const a=trace(n.aNode),b=trace(n.bNode);
          if(a&&!b)res=isPosUniform(n.bNode)?mergeFactors(a,n.bNode):a;
          else if(b&&!a)res=isPosUniform(n.aNode)?mergeFactors(b,n.aNode):b;
          else if(a&&b)res=a.reduce((acc,f)=>mergeFactors(acc,f),b);
        }else if(n.type==='OperatorNode'&&n.op==='+'){
          res=trace(n.aNode)??trace(n.bNode);
        }else if(n.isTRAANode||n.type==='TRAANode'||n.beautyNode){
          res=trace(n.beautyNode);
        }else if(n.isPassTextureNode&&n.passNode&&n.passNode!==pass){
          res=trace(n.passNode);
        }else if(n.type==='BloomNode'||n.isBloomNode){
          res=null;
        }else if(n.node){
          res=trace(n.node);
        }else if(n.colorNode){
          res=trace(n.colorNode);
        }else if(n.textureNode){
          res=trace(n.textureNode);
        }else if(typeof n.getChildren==='function'){
          for(const c of n.getChildren()){
            const hit=trace(c);
            if(hit){res=hit;break;}
          }
        }
        visiting.delete(n);
        memo.set(n,res);
        return res;
      };
      const factors=trace(renderOut.colorNode);
      const tm=typeof renderOut.getToneMapping==='function'?renderOut.getToneMapping():renderOut._toneMapping;
      const grade=extractPostGrade(outputNode,renderOut);
      cached=factors?{factors,toneMapping:typeof tm==='number'&&tm>0?tm:null,grade}:null;
    }
    byPass.set(pass,cached);
  }
  if(!cached)return null;
  let scale=1;
  for(let i=0;i<cached.factors.length;i++){
    const v=cached.factors[i]?.value;
    if(typeof v==='number'&&Number.isFinite(v)&&v>0)scale*=v;
  }
  let grade:PassGradeState|null=null;
  if(cached.grade){
    const g=cached.grade;
    const tint=readVec3(g.tint,[1,1,1]);
    const saturation=isScalarNode(g.saturation)?g.saturation.value:1;
    const contrast=isScalarNode(g.contrast)?g.contrast.value:1;
    const shadows=readVec3(g.shadows,[0,0,0]);
    const highlights=readVec3(g.highlights,[0,0,0]);
    const vecSample=[g.tint,g.shadows,g.highlights].find(n=>typeof n?.value?.set==='function')?.value;
    const vec3Ctor=vecSample?.constructor??(globalThis as any).THREE?.Vector3??null;
    const nonIdentity=Math.abs(tint[0]-1)>1e-4||Math.abs(tint[1]-1)>1e-4||Math.abs(tint[2]-1)>1e-4||
      Math.abs(saturation-1)>1e-4||Math.abs(contrast-1)>1e-4||
      Math.abs(shadows[0])>1e-4||Math.abs(shadows[1])>1e-4||Math.abs(shadows[2])>1e-4||
      Math.abs(highlights[0])>1e-4||Math.abs(highlights[1])>1e-4||Math.abs(highlights[2])>1e-4;
    if(nonIdentity&&typeof vec3Ctor==='function'){
      grade={tint,saturation,contrast,shadows,highlights,vec3Ctor};
    }
  }
  return grade?{scale,toneMapping:cached.toneMapping,grade}:{scale,toneMapping:cached.toneMapping};
}
