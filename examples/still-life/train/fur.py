"""The strands that three.js gets, a sixth of those that are path traced: out/bear.npz to ../assets/fur.bin (scene.ts reads it)."""
import sys, numpy as np
root, out, count = sys.argv[1], sys.argv[2], 160_000
bear = np.load(root + "/out/bear.npz")
axes = lambda v: np.stack([v[..., 0], v[..., 2], -v[..., 1]], -1)   # Blender's to three.js's
points, normals, colors = axes(bear["S"][:count]), axes(bear["SN"][:count]), bear["C"][:count]
low = points.min((0, 1)); size = points.max((0, 1)) - low
with open(out, "wb") as f:
    f.write(np.r_[low, size].astype("<f4").tobytes() + np.round((points - low) / size * 65535).astype("<u2").tobytes())
    f.write(np.round(colors * 255).astype("u1").tobytes() + np.round(normals * 127).astype("i1").tobytes())
