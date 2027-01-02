# Teaching a network to shade a scene

**[docs/NEURAL.md](../../docs/NEURAL.md) is the guide: one command, `teach.ts`, does all of this for a three.js scene.** Here is what it is made of, for scenes that need steps of their own.

```
python3.12 -m venv .venv && .venv/bin/pip install torch==2.7.0 "numpy<2.3" coremltools lpips OpenEXR pillow
```

1. **Views.** Cameras, lights and poses at random from all that the application allows. The network is good where it has been.
2. **Pairs.** Each view twice: as `NeuralInputs` packs it in ThreeRT (`draw`, then `pack`), and path traced, in linear light, from the same geometry. `train.py` says what the files are called. Keep some views aside in `pairs/test`.
   `pupil.ts` draws them in Chrome and `trace.py` path traces them in Blender, for any scene that glTF can hold.
3. **`train.py pairs net.pt --minutes 60`** teaches it and then says how close it comes on the views that it never saw. It needs Metal or CUDA.
4. **`export.py net.pt layout.json scene.neural`** writes the one file that the application loads, for 1920 x 1080 unless `--size` says otherwise. It serves Core ML and, in `packages/three/src/neural/shaders.ts`, compute shaders.
5. **`check.py`** compares the network, and three.js without it, with the path tracer.

`layout.json` lists the inputs, and how many of them each cell of 4 x 4 pixels has: `scale` 1, 2 and 4 stand for all pixels, every second and one. Reading and writing its numbers can take the Neural Engine longer than the convolutions between them, so leave out what the picture does not need. Say `"traced": true` if the pairs were drawn by `HybridRenderer`; otherwise the network gets three.js's own light whichever renderer the application uses.

The network (`net.py`) is a residual U-Net, a quarter of the picture's width at its finest: 3 x 3 convolutions, ReLU and additions, which the Neural Engine runs without falling back to another processor. The idea of shading from a rasterized frame and its geometry goes back to Nalbach et al., [Deep Shading](https://arxiv.org/abs/1603.06078) (2017); packing pixels into channels is from Shi et al., [Real-Time Single Image and Video Super-Resolution](https://arxiv.org/abs/1609.05158) (2016), and the perceptual part of the loss is [LPIPS](https://arxiv.org/abs/1801.03924) (Zhang et al., 2018).
