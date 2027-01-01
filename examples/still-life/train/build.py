# The still life: builds it in Blender for path tracing, and writes the same things as out/scene.glb for three.js.
# blender -b -P scene/build.py -- <root> save|views <views.json> <outdir> <w> <h> <samples> [stride offset]
import bpy, sys, os, json, math, time
import numpy as np
from mathutils import Matrix, Vector
a=sys.argv[sys.argv.index('--')+1:]; root=a[0]; mode=a[1]
bpy.ops.wm.read_factory_settings(use_empty=True)
S=bpy.context.scene; D=bpy.data; C=bpy.context
def link(o): C.collection.objects.link(o); return o
def nodes(m): m.use_nodes=True; return m.node_tree
def image(p,data=False):
    i=D.images.load(os.path.join(root,'assets',p),check_existing=True)
    if data: i.colorspace_settings.name='Non-Color'
    return i
def principled(name,**k):
    m=D.materials.new(name); t=nodes(m); b=t.nodes['Principled BSDF']
    for n,v in k.items(): b.inputs[n].default_value=v
    return m,t,b
def textured(name,folder,scale=1,nrm=1.):
    m,t,b=principled(name); uv=t.nodes.new('ShaderNodeUVMap')
    def tx(f,data):
        n=t.nodes.new('ShaderNodeTexImage'); n.image=image(f'{folder}/{f}.jpg',data); t.links.new(uv.outputs[0],n.inputs[0]); return n
    t.links.new(tx('Diffuse',0).outputs[0],b.inputs['Base Color'])
    if os.path.exists(os.path.join(root,'assets',folder,'Rough.jpg')):
        t.links.new(tx('Rough',1).outputs[0],b.inputs['Roughness'])
    n=t.nodes.new('ShaderNodeNormalMap'); n.inputs[0].default_value=nrm; t.links.new(tx('nor_gl',1).outputs[0],n.inputs['Color']); t.links.new(n.outputs[0],b.inputs['Normal'])
    return m
def quad(name,pts,mat,uvs):
    me=D.meshes.new(name); me.from_pydata(pts,[],[(0,1,2,3)]); u=me.uv_layers.new(name='UVMap')
    for i,c in enumerate(uvs): u.data[i].uv=c
    me.materials.append(mat); return link(D.objects.new(name,me))
def box(name,lo,hi,mat,s=1.):
    x0,y0,z0=lo; x1,y1,z1=hi
    v=[(x,y,z) for x in(x0,x1) for y in(y0,y1) for z in(z0,z1)]
    f=[(0,1,3,2),(4,6,7,5),(0,4,5,1),(2,3,7,6),(0,2,6,4),(1,5,7,3)]
    me=D.meshes.new(name); me.from_pydata(v,[],f); u=me.uv_layers.new(name='UVMap')
    for p in me.polygons:
        n=p.normal; 
        for l in p.loop_indices:
            c=me.vertices[me.loops[l].vertex_index].co
            u.data[l].uv=((c.x if abs(n.x)<.5 else c.y)/s,(c.y if abs(n.z)>.5 else c.z)/s)
    me.materials.append(mat); return link(D.objects.new(name,me))
# --- the room: table top at z=0, wall behind, a window on the left (the camera looks along +y)
wood=textured('wood','oak_veneer_01',nrm=.6); wall=textured('wall','beige_wall_001',nrm=1.0); white,_,_=principled('paint',**{'Base Color':(.78,.76,.72,1),'Roughness':.45})
W=1.5; y1=.62
t=box('table',(-.95,-.75,-.035),(.95,.42,0),wood,1.1)
m=t.modifiers.new('b','BEVEL'); m.width=.004; m.segments=3
quad('back',[(-W,y1,-.9),(W,y1,-.9),(W,y1,1.7),(-W,y1,1.7)],wall,[(0,0),(2,0),(2,1.733),(0,1.733)])
quad('floor',[(-W,-2.2,-.75),(W,-2.2,-.75),(W,y1,-.75),(-W,y1,-.75)],wood,[(0,0),(2,0),(2,1.9),(0,1.9)])
quad('ceiling',[(-W,-2.2,1.7),(-W,y1,1.7),(W,y1,1.7),(W,-2.2,1.7)],wall,[(0,0),(0,1.9),(2,1.9),(2,0)])
quad('right',[(W,-2.2,-.9),(W,-2.2,1.7),(W,y1,1.7),(W,y1,-.9)],wall,[(0,0),(0,1.7),(1.9,1.7),(1.9,0)])
quad('behind',[(-W,-2.2,-.9),(-W,-2.2,1.7),(W,-2.2,1.7),(W,-2.2,-.9)],wall,[(0,0),(0,1.7),(2,1.7),(2,0)])
# left wall with an opening y -0.75..0.35, z 0.0..1.25
wy0,wy1,wz0,wz1=-.80,.36,.02,1.28
for i,(p,q,r,s) in enumerate([(-2.2,wy0,-.9,1.7),(wy1,y1,-.9,1.7),(wy0,wy1,-.9,wz0),(wy0,wy1,wz1,1.7)]): box(f'left{i}',(-W-.16,p,r),(-W,q,s),wall,1.5)
b=.022
for i in range(1,3): y=wy0+(wy1-wy0)*i/3; box(f'bar{i}',(-W-.10,y-b/2,wz0),(-W-.06,y+b/2,wz1),white)
for i in range(1,3): z=wz0+(wz1-wz0)*i/3; box(f'rail{i}',(-W-.10,wy0,z-b/2),(-W-.06,wy1,z+b/2),white)
for i,(p,q,r,s) in enumerate([(wy0-.03,wy0+.03,wz0,wz1),(wy1-.03,wy1+.03,wz0,wz1),(wy0,wy1,wz0-.03,wz0+.03),(wy0,wy1,wz1-.03,wz1+.03)]): box(f'frame{i}',(-W-.12,p,r),(-W-.04,q,s),white)
# --- models
def model(n,at,size,turn,pick=None):
    before=set(D.objects); bpy.ops.import_scene.gltf(filepath=os.path.join(root,'assets',n,n+'.gltf'))
    new=[o for o in D.objects if o not in before]; ms=[o for o in new if o.type=='MESH' and (pick is None or any(p in o.name for p in pick))]
    for o in new:
        if o.type=='MESH' and o not in ms: D.objects.remove(o)
    C.view_layer.update()
    P=np.array([o.matrix_world@Vector(c) for o in ms for c in o.bound_box]); lo,hi=P.min(0),P.max(0); k=size/(hi[2]-lo[2])
    M=Matrix.Translation(at)@Matrix.Rotation(math.radians(turn),4,'Z')@Matrix.Scale(k,4)@Matrix.Translation((-(lo[0]+hi[0])/2,-(lo[1]+hi[1])/2,-lo[2]))
    for o in ms: w=o.matrix_world.copy(); o.parent=None; o.matrix_world=M@w
    print('MODEL',n,[o.name for o in ms],'k',k); return ms,k
bust,kb=model('marble_bust_01',(-.235,.10,0),.50,-16)
vase,_=model('brass_vase_04',(.255,.12,0),.37,140)
pears,_=model('food_pears_asian_01',(.265,-.20,0),.115,35)
def scatter(ms,radius,scale,weight,anis=0.,coat=0.):
    for m in {s.material for o in ms for s in o.material_slots}:
        b=next(n for n in m.node_tree.nodes if n.type=='BSDF_PRINCIPLED'); b.subsurface_method='RANDOM_WALK'
        b.inputs['Subsurface Weight'].default_value=weight; b.inputs['Subsurface Radius'].default_value=radius; b.inputs['Subsurface Scale'].default_value=scale; b.inputs['Subsurface Anisotropy'].default_value=anis
scatter(bust,(1.,.72,.50),.032,1.); scatter(pears,(.55,1.,.20),.006,.9)
# --- the bear
Z=np.load(os.path.join(root,'out/bear.npz')); bear=link(D.objects.new('bear',None))
me=D.meshes.new('hide'); me.from_pydata(Z['V'].tolist(),[],Z['F'].tolist()); me.shade_smooth(); col=me.color_attributes.new('Color','FLOAT_COLOR','POINT'); col.data.foreach_set('color',np.c_[Z['VC']*.8,np.ones(len(Z['V']))].astype('f4').ravel())
skin,t,b=principled('hide',Roughness=.95); ca=t.nodes.new('ShaderNodeVertexColor'); ca.layer_name='Color'; t.links.new(ca.outputs[0],b.inputs['Base Color'])
me.materials.append(skin); hide=link(D.objects.new('hide',me)); hide.parent=bear
eye,_,_=principled('eye',**{'Base Color':(.012,.007,.004,1),'Roughness':.06,'Coat Weight':1.,'Coat Roughness':.02}); nose,_,_=principled('nose',**{'Base Color':(.03,.016,.012,1),'Roughness':.55})
def ball(n,c,r,mat,sc=(1,1,1)):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=48,ring_count=24,radius=r,location=c); o=C.object; o.name=n; o.scale=sc; o.data.materials.append(mat); o.data.shade_smooth(); o.parent=bear; return o
for s in(-1,1): ball('eye',(s*.035,-.0845,.3155),.0105,eye)
ball('nose',(0,-.1185,.2945),.0125,nose,(1.25,.7,.8))
bear.location=(.02,-.10,0)
if mode=='save':
    for o in D.objects: o.select_set(False)
    bpy.ops.export_scene.gltf(filepath=os.path.join(root,'out/scene.glb'),export_apply=True,export_yup=True,export_image_format='JPEG',export_jpeg_quality=92,export_tangents=False,export_cameras=False,export_lights=False)
    print('SAVED'); sys.exit()
# --- fur, only for the path tracer
P=Z['S'].copy(); n,s,_=P.shape
cu=D.hair_curves.new('fur'); cu.add_curves([s]*n); cu.position_data.foreach_set('vector',P.ravel())
rad=np.tile(np.linspace(1,.25,s)*.000085,n).astype('f4'); rad.reshape(n,s)[Z['part']==2]*=1.1
ra=cu.attributes.get('radius') or cu.attributes.new('radius','FLOAT','POINT'); ra.data.foreach_set('value',rad)
c=cu.attributes.new('tint','FLOAT_COLOR','CURVE'); c.data.foreach_set('color',np.c_[Z['C'],np.ones(n)].astype('f4').ravel())
hm=D.materials.new('fur'); t=nodes(hm); t.nodes.clear(); h=t.nodes.new('ShaderNodeBsdfHairPrincipled'); h.parametrization='COLOR'; h.inputs['Roughness'].default_value=.34; h.inputs['Radial Roughness'].default_value=.55; h.inputs['Random Roughness'].default_value=.15
at=t.nodes.new('ShaderNodeAttribute'); at.attribute_name='tint'; t.links.new(at.outputs['Color'],h.inputs['Color']); o=t.nodes.new('ShaderNodeOutputMaterial'); t.links.new(h.outputs[0],o.inputs[0])
cu.materials.append(hm); fur=link(D.objects.new('fur',cu)); fur.parent=bear
# --- light: sun through the window, sky outside
sun=D.lights.new('sun','SUN'); sun.angle=math.radians(1.2); so=link(D.objects.new('sun',sun))
w=D.worlds.new('w'); S.world=w; bg=nodes(w).nodes['Background']; 
ar=D.lights.new('sky','AREA'); ar.shape='RECTANGLE'; ar.size=wy1-wy0; ar.size_y=wz1-wz0; ao=link(D.objects.new('sky',ar)); ao.location=(-W-.18,(wy0+wy1)/2,(wz0+wz1)/2); ao.rotation_euler=(math.pi/2,0,-math.pi/2); ao.visible_camera=False
# --- render settings
ref=C.preferences.addons.get('cycles') or (bpy.ops.preferences.addon_enable(module='cycles') and C.preferences.addons['cycles']); pf=C.preferences.addons['cycles'].preferences
pf.compute_device_type='METAL' if sys.platform=='darwin' else 'OPTIX'; pf.get_devices()
for d in pf.devices: d.use=d.type==pf.compute_device_type
S.render.engine='CYCLES'; c=S.cycles; c.device='GPU'; c.samples=int(a[6]); c.use_adaptive_sampling=True; c.adaptive_threshold=.012; c.use_denoising=True; c.denoiser='OPENIMAGEDENOISE'; c.denoising_input_passes='RGB_ALBEDO_NORMAL'; c.denoising_use_gpu=True
c.max_bounces=16; c.diffuse_bounces=6; c.glossy_bounces=6; c.transmission_bounces=16; c.sample_clamp_indirect=6; c.caustics_reflective=True; c.blur_glossy=.3
S.cycles_curves.shape='RIBBONS'; C.scene.render.hair_type='STRAND' if hasattr(S.render,'hair_type') else ''
S.render.resolution_x=int(a[4]); S.render.resolution_y=int(a[5]); S.render.use_persistent_data=True; S.render.filter_size=1.2
S.render.image_settings.file_format='OPEN_EXR'; S.render.image_settings.color_mode='RGB'; S.render.image_settings.color_depth='16'; S.render.image_settings.exr_codec='DWAA'
S.view_settings.view_transform='Raw'
cam=D.cameras.new('cam'); cam.sensor_fit='VERTICAL'; cam.clip_start=.01; co=link(D.objects.new('cam',cam)); S.camera=co
views=json.load(open(a[2])); st,of=(int(a[7]),int(a[8])) if len(a)>8 else (1,0); os.makedirs(a[3],exist_ok=True)
Y=Matrix(((1,0,0,0),(0,0,-1,0),(0,1,0,0),(0,0,0,1))) # three.js to Blender
for v in views[of::st]:
    f=os.path.join(a[3],f"{v['id']:05d}.exr")
    if os.path.exists(f): continue
    t0=time.time(); e=Vector(v['eye']); l=Vector(v['look']); e=Y@e; l=Y@l
    co.matrix_world=Matrix.Translation(e)@(l-e).to_track_quat('-Z','Y').to_matrix().to_4x4(); cam.angle_y=math.radians(v['fov'])
    d=Y.to_3x3()@Vector(v['sun']); so.rotation_euler=d.to_track_quat('Z','Y').to_euler(); sun.energy=v['sunPower']; sun.color=v['sunColor']; ar.energy=v['skyPower']; ar.color=v['skyColor']
    bg.inputs[0].default_value=(*v['skyColor'],1); bg.inputs[1].default_value=v['skyPower']*.02
    bear.rotation_euler[2]=v['turn']; S.cycles.seed=v['id']
    S.render.filepath=f+'.tmp.exr'; bpy.ops.render.render(write_still=True); os.replace(f+'.tmp.exr',f); print('FRAME',v['id'],round(time.time()-t0,1),flush=True)
