# Neural shading for your own scene

three.js draws a view in a few milliseconds. A path tracer gives the same view the light that it lacks: through jade, hair
and skin, from wall to wall, in reflections of reflections. It takes seconds to minutes for that. `@threert/three/neural`
puts a network between the two. It has seen some hundreds of views of **one scene** both ways, and makes the second out of
the first while the application runs.

```text
 once, on your computer                                              in the application, every frame
 scene.ts ─► draw ─► trace ─► train ─► check ─► scene.neural ─►  three.js draws ─► the network shades ─► the screen
            Chrome   Blender  PyTorch  numbers                      GPU              Neural Engine, or compute shaders
                                       and a sheet of pictures
```

One command does the left side. One call is the right side, and it is the same in ThreeRT and in a browser.

## Is it for my scene?

| It fits | It does not |
| --- | --- |
| A product, a character, a room, a configurator, a title screen: one scene, looked at from a range of places | An open world, scenes that users upload, things that come and go |
| Light and things that move within limits which a few numbers describe | More than a handful of independent changes: every one needs more views |
| Materials that three.js cannot light in real time: translucent, hairy, lit from around a corner | A scene whose look three.js gets right already: then only the cost is left |
| Light or things that move while one looks | Nothing moves but the camera: [bake it](#why-not-bake-the-light) |

**Every scene needs its own network.** A network that was only taught the still life makes another scene worse than three.js
does alone: the numbers are [below](#how-many-views-how-long). The tools, the file format and the call in the application are
what scenes have in common.

## Why not bake the light?

If nothing moves, bake it: a light map is sharper, costs next to nothing to draw and needs no training.

A light map keeps the light of **one** moment. The network has learned how the light changes, so that the sun, the bear and
the camera may move while the application runs.

![The still life three times over: baked light, neural shading, path tracer. In the first row all three agree. In the next two the sun has moved and the bear has turned, and the baked light is still the old one.](images/neural-baked.jpg)

The left column is better than any real light map. It is the path tracer's own light of the first row, kept on every surface.

| Against the path tracer, PSNR | Baked light | Neural shading |
| --- | --- | --- |
| The moment that was baked | 53.3 dB | 33.9 dB |
| The sun has moved, the bear has turned | 15.7 dB | 30.4 dB |
| Both have gone further | 11.3 dB | 33.4 dB |

What that comes from:

| | Light maps | Neural shading |
| --- | --- | --- |
| What is stored | The light, for one arrangement of things | How the light follows from what three.js draws, for a range of arrangements |
| The sun moves, or the bear turns | Old light and old shadows stay until somebody bakes again | Right in the next frame |
| Each frame costs | A texture read | 12 to 14 ms of the Neural Engine, or part of the GPU |
| Made in | One bake | `examples/jade`: 26 minutes. The still life: about 7 hours on one computer |

Many bakes do not add up to it. The sun's direction, its height and the bear's turn in ten steps each are 1,000 sets of light
maps, and a shadow between two steps is still in the wrong place. The network's file has 12 MB for all of them. Light maps with
a live sun on top move the sun's own shadow, but the light that it throws from wall to wall and through the fur stays baked.

## 1. Say what can be seen

A module with the scene, and a function that puts everything where the application may have it. The application uses the
same module, so the two cannot drift apart. This is most of [`examples/jade`](../examples/jade/scene.ts):

```ts
import type { Lesson } from "@threert/three/neural";

export default {
  load(renderer) {
    const { scene, camera, lamp } = makeMyScene();
    return {
      scene, camera,
      // Called for each view. The network is good where this has been, and nowhere else.
      view(random) {
        lamp.position.set(random() * 2 - 1, 1, 1);
        camera.position.setFromSphericalCoords(0.6 + random() * 0.5, 1 + random() * 0.5, random() - 0.5);
        camera.lookAt(0, 0.1, 0);
      },
      // What moves, apart from the camera. enableNeuralShading gets the same function.
      conditions: () => lamp.position.toArray(),
    };
  },
} satisfies Lesson;
```

One unit is a metre, and tone mapping is the application's own: the network works in linear light.

## 2. Teach it

On a Mac with Apple silicon (the scripts also know CUDA and OptiX, which nobody has tried yet), with Chrome, [Blender](https://www.blender.org) 5.1 and a
clone of this repository:

```
npm ci
python3.12 -m venv .venv && .venv/bin/pip install torch==2.7.0 "numpy<2.3" coremltools lpips OpenEXR pillow
node tools/neural/teach.ts my/scene.ts out/mine --views 240 --minutes 15 --python .venv/bin/python
```

It can be stopped and goes on where it was. With more `--views` it keeps those it has. At the end it says how close the network
and three.js alone come to the path tracer in views that neither of them was made for, and puts `sheet.jpg` (three.js,
network, path tracer), `report.json` and `mine.neural` into the folder. **Look at the sheet before you use the file.**

What the path tracer takes over from three.js:

| | |
| --- | --- |
| Geometry | Meshes and instances, moved by their matrices. Skinned and morphed meshes: bake them, or `--blender` |
| Materials | What `MeshStandardMaterial` and `MeshPhysicalMaterial` have, with their maps. `material.userData.cycles = { "Subsurface Weight": 1, … }` sets inputs of Blender's [Principled BSDF](https://docs.blender.org/manual/en/latest/render/shader_nodes/shader/principled.html) that glTF has no word for. TSL nodes: a warning says which are left out |
| Lights | Directional, point, spot, rectangular, hemisphere and ambient, with the same amount of light as in three.js. `light.userData.neural = false` leaves one out that only stands for bounced light; `light.userData.size` is a lamp's radius in metres (or the sun's angle) |
| Background | A colour. `scene.environment` and light probes: not yet, set the same picture up in `--blender` |
| Anything else | `--blender more.py`: its `build(things)` runs once and its `view(v)` before each picture, with all of Blender's Python |

The still life's hair goes beyond that, so it has [scripts of its own](../examples/still-life/train).

### How many views, how long

Measured with `examples/jade` at 1280 x 720 on an M3 Max, in 12 views that were kept aside:

| | PSNR | LPIPS (lower is better) | Closer than three.js by both |
|---|---|---|---|
| three.js alone | 24.31 dB | 0.085 | |
| The still life's network, as it is | 18.42 dB | 0.317 | 0 of 12 |
| 48 views, 5 minutes of training | 34.72 dB | 0.055 | 12 of 12 |
| 240 views, 5 minutes | 35.29 dB | 0.057 | 12 of 12 |
| 240 views, 15 minutes | 38.62 dB | 0.036 | 12 of 12 |

So try it with 48 views, which takes about ten minutes in all, and go on from there if the sheet looks promising. The last
row took 11 minutes of path tracing and 15 of training. `--start other.neural` begins with the network of another scene: with
240 views and 5 minutes that gave 35.84 dB and 0.047, and with 48 views it gave nothing.

Each pair takes 13 MB at 1280 x 720 and 28 MB at 1920 x 1080. The still life, whose fur is much harder, had 459 pairs at
1920 x 1080 with about 30 s of path tracing for each.

## 3. Use it

```ts
import { enableNeuralShading, NEURAL_LIMITS } from "@threert/three/neural";

const renderer = new THREE.WebGPURenderer({ requiredLimits: NEURAL_LIMITS });
const shading = enableNeuralShading(renderer, { model: "mine.neural", conditions });
```

`renderer.render(scene, camera)` stays as it is. Keep camera and light within what `view` has shown the network. The file has
about 12 MB. The weights in it serve both ways to run it.

## Where it runs

The same file and the same code. `shading.stats.units` says which it became:

| | What runs the network | |
| --- | --- | --- |
| ThreeRT on a Mac with Apple silicon | `"neural-engine"`: Core ML, beside the GPU | `threert build --renderer hybrid` |
| A browser with WebGPU | `"shaders"`: compute shaders, on the GPU | `threert build web`, or any bundler |
| A GPU that would need more than `maxShaderMs` (40), or no WebGPU | nothing: three.js draws alone, and `stats.reason` says why | |

A web page cannot reach the Neural Engine. [WebNN](https://webnn.io) is the interface that is meant for it. Chrome 159 has it only behind
a flag.

### What each costs

The still life at 1920 x 1080 on an M3 Max, with three.js's own 4 ms of drawing:

| | One run of the network | New pictures a second | With 6 to 8 ms of other GPU work in each frame |
|---|---|---|---|
| ThreeRT, Neural Engine | 12 to 14 ms | 60 | 60 |
| ThreeRT, Core ML on the GPU | 11 to 12 ms | 53 to 60 | 33 to 46 |
| Chrome 159, compute shaders | 18 to 31 ms | 27 to 30 | 19 to 22 |
| Chrome 159, compute shaders, `examples/jade` at 1280 x 720 | 12 ms | 58 | 37 |

- The screen is redrawn 60 times a second in all of them. Where new pictures come less often, the one before stays.
- The shaders are not slow for a browser: ONNX Runtime Web 1.31.1 takes 139 ms for the same network there.

- In a browser the network and the renderer share one GPU. On the Neural Engine, what the scene costs and what the network costs
  do not add up.
- ThreeRT's own WebGPU runs the shaders several times slower than Chrome (about 110 ms), which is over the limit. So on computers
  without a Neural Engine three.js draws alone in ThreeRT for now.
- Cost goes with the number of pixels and not with the scene. At 1280 x 720 it is less than half.
- Only this one computer was measured. Every Apple silicon chip has a Neural Engine, and they are not all as fast.

## When it looks wrong

| | |
| --- | --- |
| Worse than three.js in `report.json` | More `--views` first, then more `--minutes` |
| Good on the sheet, wrong in the application | Camera, light or `conditions` go where `view` never was, or the order of the numbers differs |
| Too bright or dark everywhere | A light of three.js that the path tracer does not have, or the reverse: compare the first and last column |
| One material is flat | It says something by nodes only: give it a map, or `neuralGuide(material, vec4(…))` so that the network can tell it apart |
| `create the renderer with { requiredLimits … }` | The view is drawn into five textures at once, more than WebGPU's default |
