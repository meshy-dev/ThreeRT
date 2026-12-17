// Approximate the combined ACES filmic and sRGB transfer for this preset.
// Coefficients fit the neutral axis on a logarithmic exposure grid. The
// per-channel fit loses some hue correction on saturated colors, but avoids
// two matrices, pow and a branch in each display fragment. Leave linear
// buffers and other tone curves alone. Use the guest's own TSL graph.
export interface MobileGradeNodes {
  tint:any;
  luma:any;
  saturation:any;
  contrast:any;
  shadows:any;
  highlights:any;
}

function tonemapCurve(x:any){
  return x.mul(x.mul(1.0107053).add(.3212252)).sub(.0006412)
    .div(x.mul(x.add(.4328066)).add(.0689831)).clamp();
}

export function mobileTone(output:any,exposure:any,opaque:boolean,grade?:MobileGradeNodes) {
  const raw=output?.colorNode;
  if (!output?.isRenderOutputNode || output.getToneMapping?.()!==4 || output.outputColorSpace!=="srgb" ||
      !raw?.rgb?.toVec4 || !exposure) return output;
  const alpha=opaque?null:raw.a.clamp();
  const associated=!!(alpha && output.premultipliedAlpha);
  if (alpha && !associated) {
    // Straight-alpha meshes blend in display-encoded RGBA8 after the fragment shader.
    // Tone-map the premultiplied linear radiance contribution (rgb * a * exposure) so
    // low-alpha glows/clouds retain their HDR ACES hue & saturation instead of hitting
    // the white shoulder before hardware SRC_ALPHA attenuation.
    let y=tonemapCurve(raw.rgb.mul(alpha).mul(exposure).clamp(0,16));
    if (grade) {
      const b=y.mul(grade.tint);
      const l=b.dot(grade.luma);
      const sat=grade.saturation.mix(l.toVec3(),b);
      const t=l.sub(.15).div(.7).clamp();
      const s=t.mul(t).mul(t.mul(-2).add(3));
      const full=sat.sub(.5).mul(grade.contrast).add(.5).add(s.mix(grade.shadows,grade.highlights));
      y=alpha.mix(sat,full).clamp();
    }
    const peak=y.x.max(y.y).max(y.z);
    const outA=alpha.max(peak);
    return y.div(outA.max(.0001)).clamp().toVec4(outA);
  }
  const rgb=associated?raw.rgb.div(alpha!.max(.0001)):raw.rgb;
  let y=tonemapCurve(rgb.mul(exposure).clamp(0,16));
  if (grade) {
    const b=y.mul(grade.tint);
    const l=b.dot(grade.luma);
    const t=l.sub(.15).div(.7).clamp();
    const s=t.mul(t).mul(t.mul(-2).add(3));
    y=grade.saturation.mix(l.toVec3(),b).sub(.5).mul(grade.contrast).add(.5)
      .add(s.mix(grade.shadows,grade.highlights)).clamp();
  }
  return (associated?y.mul(alpha!):y).toVec4(alpha??raw.a);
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
