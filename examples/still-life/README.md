# Still life

A bear of fur, a marble bust, a brass vase and some pears, in the light of a window. three.js draws them with 160,000 strands of fur and one shadow map. A network on the Neural Engine turns that into what a path tracer makes of the scene: light that scatters through 884,711 strands, into the marble and the fruit, and from wall to wall.

```
npm ci && npm run build:hybrid
node cli/threert.ts build --renderer hybrid --entry examples/still-life/main.ts --out out/still-life
./out/still-life/threert-hybrid --window
```

Drag to look around and wheel to come closer. The arrow keys move the sun, **A** and **D** turn the bear, and **Space** switches the network off and on. On a Mac with Apple silicon the network runs on the Neural Engine.

As a page for a browser with WebGPU, where compute shaders run it: `cd examples/still-life && node ../../cli/threert.ts build web`, and then a web server on `.threert/web`.

`scene.ts` is ordinary three.js, and [`enableNeuralShading`](../../packages/three/README.md#neural-shading) is one call in `main.ts`.

## What it gains, and what it does not

Measured on an M3 Max at 1920 × 1080: the GPU draws for 3 to 4 ms, the Neural Engine works for 12 to 14 ms beside it, and a new picture comes 60 times a second. One picture of the path tracer took about 30 s.

What the Neural Engine gives is a free GPU. The same network on the GPU takes 11 ms and keeps up as well, as long as the GPU has nothing else to do. With 6 to 8 ms of other work in each frame it falls to 33 to 46 pictures a second, and the Neural Engine stays at 60.

As a page in Chrome, where the GPU has to do both, the same file gives 27 to 30 new pictures a second, and 19 to 22 with other work beside it ([all numbers](../../docs/NEURAL.md#what-each-costs)). The picture is the same.

Against the path tracer, in 16 views that the network never saw:

| | PSNR | LPIPS (lower is better) |
|---|---|---|
| three.js r188 alone: all 884,711 strands, SSGI, SSR, TRAA, translucent marble, fruit and fur, four times supersampled | 19.78 dB | 0.298 |
| This example | 30.54 dB | 0.177 |

The settings of three.js alone were chosen for the least error in four of these views. In the other twelve, two reviewers (language models that were not told what made which picture) were asked which of two looks more like a photograph. Both chose the network's picture 12 times of 12, though each found one pair close to even.

It is not the path tracer: a third reviewer told the two apart 12 times of 12. Strands melt into each other close up, the window in the bear's eyes is a blur, and thin strips of sunlight break. It is not sharper than three.js either, whose single hairs, wood and eyes are crisper. And it knows this scene only: another one needs its own network.

## How the network was made

[`train/`](train) has all of it, for [the tools](../../tools/neural/README.md) that teach any scene. Start in a new folder `work`, with Blender 5.1 and the tools' Python, which needs `scikit-image` and `scipy` too:

```
python fetch.py                                       # models and textures, into work/assets
mkdir out && python bear.py                           # the bear and its strands
python views.py train 720 > train.json; python views.py test 16 > test.json
blender -b -P build.py -- $PWD save                   # out/scene.glb, for three.js: ../assets/still-life.glb has its textures as JPEG, quality 80
python fur.py $PWD ../assets/fur.bin                  # the 160,000 strands that three.js draws
blender -b -P build.py -- $PWD views train.json pairs/train 1920 1080 64
blender -b -P build.py -- $PWD views test.json pairs/test 1920 1080 256
python capture.py …                                   # what three.js draws of the same views: see its first lines
```

Then `tools/neural/train.py` and `export.py`. The scripts are in `train/`, and are run from `work`.

Models and textures: [Poly Haven](https://polyhaven.com) (CC0): `marble_bust_01`, `brass_vase_04`, `food_pears_asian_01`, `beige_wall_001`, `oak_veneer_01`. The bear is made by `bear.py`.
