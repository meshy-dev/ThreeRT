"""Path traces the views that teach.ts drew: blender -b -P trace.py -- <folder> <width> <height> <samples> [more.py]

The scene is three.js's own, as glTF, and its lights give as much light here as there. `more.py` can add what glTF does not have,
such as hair: its `build(things)` is called once with the objects, its `view(v)` before each picture.
"""
import bpy, glob, json, math, os, runpy, sys, time
from mathutils import Matrix, Vector

work, width, height, samples, *more = sys.argv[sys.argv.index("--") + 1:]
bpy.ops.wm.read_factory_settings(use_empty=True)
scene, data = bpy.context.scene, bpy.data
bpy.ops.import_scene.gltf(filepath=work + "/scene.glb")
things = {o.name: o for o in data.objects if o.type == "MESH"}
for name, values in json.load(open(work + "/cycles.json")).items():
    shader = next(n for n in data.materials[name].node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    shader.subsurface_method = "RANDOM_WALK"
    for k, v in values.items(): shader.inputs[k].default_value = v
extra = runpy.run_path(more[0]) if more else {}
if "build" in extra: extra["build"](things)

kind = "METAL" if sys.platform == "darwin" else "OPTIX"
if not bpy.context.preferences.addons.get("cycles"): bpy.ops.preferences.addon_enable(module="cycles")
p = bpy.context.preferences.addons["cycles"].preferences
p.compute_device_type = kind; p.get_devices()
for d in p.devices: d.use = d.type == kind
r, c = scene.render, scene.cycles
r.engine = "CYCLES"; c.device = "GPU"; c.samples = int(samples); c.use_adaptive_sampling = True; c.adaptive_threshold = .012
c.use_denoising = True; c.denoiser = "OPENIMAGEDENOISE"; c.denoising_use_gpu = True
c.max_bounces = 16; c.diffuse_bounces = 6; c.glossy_bounces = 6; c.transmission_bounces = 16; c.sample_clamp_indirect = 6; c.blur_glossy = .3
r.resolution_x, r.resolution_y, r.use_persistent_data, r.filter_size = int(width), int(height), True, 1.2
r.image_settings.file_format = "OPEN_EXR"; r.image_settings.color_mode = "RGB"; r.image_settings.color_depth = "16"; r.image_settings.exr_codec = "DWAA"
scene.view_settings.view_transform = "Raw"
camera = data.objects.new("camera", data.cameras.new("camera")); scene.collection.objects.link(camera); scene.camera = camera
camera.data.sensor_fit = "VERTICAL"; camera.data.clip_start = .01
world = data.worlds.new("world"); scene.world = world; world.use_nodes = True; nodes, links = world.node_tree.nodes, world.node_tree.links
# Light from all around: the sky's colour above, the ground's below, as three.js's HemisphereLight mixes them.
place, axes, mix, sky = (nodes.new("ShaderNode" + n) for n in ("TexCoord", "SeparateXYZ", "MapRange", "Mix"))
sky.data_type = "RGBA"; mix.inputs["From Min"].default_value = -1
links.new(place.outputs["Generated"], axes.inputs[0]); links.new(axes.outputs["Z"], mix.inputs["Value"]); links.new(mix.outputs[0], sky.inputs["Factor"])
around = nodes["Background"]; links.new(next(s for s in sky.outputs if s.type == "RGBA"), around.inputs[0])
low, high = [s for s in sky.inputs if s.type == "RGBA"]
# What the camera sees where nothing is.
seen, rays, choose = (nodes.new("ShaderNode" + n) for n in ("Background", "LightPath", "MixShader"))
links.new(rays.outputs["Is Camera Ray"], choose.inputs[0]); links.new(around.outputs[0], choose.inputs[1]); links.new(seen.outputs[0], choose.inputs[2])
links.new(choose.outputs[0], nodes["World Output"].inputs[0])

UP = Matrix(((1, 0, 0, 0), (0, 0, -1, 0), (0, 1, 0, 0), (0, 0, 0, 1)))   # from three.js's axes to Blender's
matrix = lambda m: Matrix([m[i::4] for i in range(4)])
lamps = []
def shine(lights):
    for o in lamps: data.lights.remove(o.data)
    lamps.clear(); above, below = [0.] * 3, [0.] * 3
    for l in lights:
        k, power = l["type"], l["intensity"]
        if k in ("HemisphereLight", "AmbientLight"):
            # An even sky of radiance L gives pi L.
            for to, color in ((above, l["color"]), (below, l.get("ground", l["color"]))):
                for i in range(3): to[i] += color[i] * power / math.pi
            continue
        kinds = {"DirectionalLight": "SUN", "PointLight": "POINT", "SpotLight": "SPOT", "RectAreaLight": "AREA"}
        if k not in kinds: raise SystemExit(f"Error: {k} is not known to the path tracer")
        lamp = data.lights.new("lamp", kinds[k]); o = data.objects.new("lamp", lamp); scene.collection.objects.link(o); lamps.append(o)
        o.matrix_world = UP @ matrix(l["matrix"]); lamp.color = l["color"]; size = l.get("size")
        if "towards" in l: o.matrix_world = Matrix.Translation(o.matrix_world.translation) @ (UP.to_3x3() @ -Vector(l["towards"])).to_track_quat("Z", "Y").to_matrix().to_4x4()
        # Lux, candela and nits: irradiance as it is, 4 pi and pi times the area in watts.
        if k == "DirectionalLight": lamp.energy = power; lamp.angle = .0093 if size is None else size
        elif k == "RectAreaLight":
            lamp.shape = "RECTANGLE"; lamp.size, lamp.size_y = l["width"], l["height"]; lamp.energy = power * math.pi * l["width"] * l["height"]; o.visible_camera = False
        else: lamp.energy = power * 4 * math.pi; lamp.shadow_soft_size = .02 if size is None else size
        if k == "SpotLight": lamp.spot_size = 2 * l["angle"]; lamp.spot_blend = l["penumbra"]
    high.default_value = (*above, 1); low.default_value = (*below, 1)

todo = [f for s in ("test", "train") for f in sorted(glob.glob(f"{work}/pairs/{s}/*.json")) if not os.path.exists(f[:-5] + ".exr")]
begun = time.time()
for n, f in enumerate(todo, 1):
    v = json.load(open(f))
    camera.matrix_world = UP @ matrix(v["camera"]); camera.data.angle_y = math.radians(v["fov"])
    for i, m in enumerate(v["things"]): things[f"t{i}"].matrix_world = UP @ matrix(m) @ UP.inverted()
    shine(v["lights"]); seen.inputs[0].default_value = (*(v["background"] or (0, 0, 0)), 1)
    if "view" in extra: extra["view"](v)
    c.seed = v["id"]; r.filepath = f[:-5] + ".part.exr"
    bpy.ops.render.render(write_still=True); os.replace(r.filepath, f[:-5] + ".exr")
    if n == 1 or n % 10 == 0 or n == len(todo): print(f"traced {n} of {len(todo)}, {(time.time() - begun) / n:.1f} s each", flush=True)
