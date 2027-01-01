@group(0) @binding(0) var z:texture_depth_2d;
@group(0) @binding(1) var v:texture_2d<f32>;
@vertex fn triangle(@builtin(vertex_index) n:u32)-> @builtin(position) vec4f {
    let a=vec2f(f32((n<<1u)&2u),f32(n&2u));
    return vec4f(a*2.0-1.0,0.0,1.0);
}
struct Guides { @location(0) depth:f32, @location(1) motion:vec2f }
@fragment fn pack(@builtin(position) pos:vec4f)->Guides{
    let p=vec2i(pos.xy);
    let depth=textureLoad(z,p,0);
    // https://github.com/mrdoob/three.js/blob/r188/src/nodes/accessors/VelocityNode.js
    // https://gpuopen.com/manuals/fsr_sdk/techniques/super-resolution-upscaler/#providing-motion-vectors
    // r188 velocity is current minus previous in NDC. AMD wants current -> previous, pixels, Y down.
    let m=textureLoad(v,p,0).xy*vec2f(textureDimensions(v))*vec2f(-0.5,0.5);
    return Guides(depth,select(vec2f(0.),m,abs(m)<vec2f(16384.)));
}
