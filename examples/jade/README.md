# Jade

A teapot and two cups of jade under a lamp that wanders. [`scene.ts`](scene.ts) is all there is to the scene: three.js alone, without a file or a line for Blender. One command made the network from it:

```
node tools/neural/teach.ts examples/jade/scene.ts out/jade --views 240 --minutes 15 --python .venv/bin/python
```

[The guide](../../docs/NEURAL.md) explains it. This is the scene to copy for one of your own.

```
npm ci && npm run build:hybrid
node cli/threert.ts build --renderer hybrid --entry examples/jade/main.ts --out out/jade-app && ./out/jade-app/threert-hybrid --window
cd examples/jade && node ../../cli/threert.ts build web     # a page in .threert/web, for any web server
```

Drag to look around and wheel to come closer. **Space** or a double click switches the network off and on.
