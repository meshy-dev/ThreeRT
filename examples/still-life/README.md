# Still life

A bear of fur, a marble bust, a brass vase and some pears, in the light of a window. three.js draws them with 160,000 strands of fur and one shadow map. A network on the Neural Engine turns that into what a path tracer makes of the scene: light that scatters through 884,711 strands, into the marble and the fruit, and from wall to wall.

```
npm ci && npm run build:hybrid
node cli/threert.ts build --renderer hybrid --entry examples/still-life/main.ts --out out/still-life
./out/still-life/threert-hybrid --window
```

Drag to look around and wheel to come closer. The arrow keys move the sun, **A** and **D** turn the bear, and **Space** switches the network off and on. It needs a Mac with Apple silicon; elsewhere three.js draws the scene alone.

`scene.ts` is ordinary three.js, and [`enableNeuralShading`](../../packages/three/README.md#neural-shading) is one call in `main.ts`.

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
