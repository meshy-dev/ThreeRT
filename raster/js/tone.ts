// Approximate the combined ACES filmic and sRGB transfer for this preset.
// Coefficients fit the neutral axis on a logarithmic exposure grid. The
// per-channel fit loses some hue correction on saturated colors, but avoids
// two matrices, pow and a branch in each display fragment. Leave linear
// buffers and other tone curves alone. Use the guest's own TSL graph.
export function mobileTone(output:any,exposure:any,opaque:boolean) {
  const raw=output?.colorNode;
  if (!output?.isRenderOutputNode || output.getToneMapping?.()!==4 || output.outputColorSpace!=="srgb" ||
      !raw?.rgb?.toVec4 || !exposure) return output;
  const alpha=opaque?null:raw.a.clamp();
  const associated=alpha && output.premultipliedAlpha;
  const rgb=associated?raw.rgb.div(alpha.max(.0001)):raw.rgb;
  const x=rgb.mul(exposure).clamp(0,16);
  const y=x.mul(x.mul(1.0107053).add(.3212252)).sub(.0006412)
    .div(x.mul(x.add(.4328066)).add(.0689831)).clamp();
  return (associated?y.mul(alpha):y).toVec4(alpha??raw.a);
}

export function findUniform(node:any,seen=new Set<any>()):any{
  if(!node||typeof node!=='object'||seen.has(node))return null;
  if(node.isUniformNode){
    let ctor=node.constructor;
    while(typeof ctor==='function'&&ctor.type&&ctor.type!=='UniformNode'){
      ctor=Object.getPrototypeOf(ctor);
    }
    if(typeof ctor==='function'&&(ctor.type==='UniformNode'||!node.isTextureNode&&!node.isBufferNode&&ctor===node.constructor)){
      return ctor;
    }
  }
  seen.add(node);
  if(typeof node.getChildren==='function'){
    for(const child of node.getChildren()){
      const ctor=findUniform(child,seen);
      if(ctor)return ctor;
    }
  }
  return null;
}
