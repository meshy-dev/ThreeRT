"""A trained network as the file that `enableNeuralShading` loads.

    python tools/neural/export.py net.pt layout.json net.neural [--name "…"] [--size 1920x1080]
"""
import argparse, json, struct
import coremltools as ct, numpy as np, torch

CELL = 4

def to_coreml(net, channels, width, height, path):
    x = torch.rand(1, channels, height, width)
    traced = torch.jit.trace(net.eval().cpu().float(), x)
    model = ct.convert(
        traced,
        inputs=[ct.TensorType(name="x", shape=x.shape, dtype=np.float16)],
        outputs=[ct.TensorType(name="y", dtype=np.float16)],
        minimum_deployment_target=ct.target.macOS13,
        compute_precision=ct.precision.FLOAT16,
    )
    model.save(path)
    return path

def plan(saved, weights):
    """The network for compute shaders: its shape, and where Core ML's file of weights has each tensor. That file is a list of
    blobs without names, each behind 64 bytes that say how long it is and where; they are told apart by what is in them."""
    blobs, at = [], 64
    for _ in range(struct.unpack_from("<I", weights)[0]):
        mark, _, size, start = struct.unpack_from("<IIQQ", weights, at)
        if mark != 0xDEADBEEF: raise SystemExit("Core ML's file of weights is not as it was")
        blobs.append((start, np.frombuffer(weights, "<f2", size // 2, start))); at = start + (size + 63) // 64 * 64
    tensors = {}
    for name, v in saved["ema"].items():
        v = v.cpu().numpy(); near = [(np.abs(b - v.ravel()).max(), start) for start, b in blobs if b.size == v.size]
        if not near or min(near)[0] > 1e-3 * max(1, np.abs(v).max()): raise SystemExit(f"{name} is not in Core ML's file of weights")
        tensors[name] = [min(near)[1], list(v.shape)]
    return dict(saved["cfg"], tensors=tensors)

def read(path):
    """A file's network, to go on from, and its layout."""
    b = open(path, "rb").read(); facts, spec, _ = struct.unpack_from("<III", b, 8)
    f = json.loads(b[20:20 + facts]); net = f["net"]; weights = b[20 + facts + spec:]
    ema = {k: torch.from_numpy(np.frombuffer(weights, "<f2", int(np.prod(s)), at).astype("f4").reshape(s)) for k, (at, s) in net.pop("tensors").items()}
    return {"cfg": net, "ema": ema}, f["layout"]

def pack(package, out, name, layout, width, height, saved=None):
    """packages/three/src/neural/layout.ts reads it."""
    folder = package + "/Data/com.apple.CoreML/"
    spec, weights = (open(folder + f, "rb").read() for f in ("model.mlmodel", "weights/weight.bin"))
    facts = {"name": name, "layout": layout, "width": width, "height": height}
    if saved: facts["net"] = plan(saved, weights)
    parts = [json.dumps(facts, separators=(",", ":")).encode(), spec, weights]
    with open(out, "wb") as f:
        f.write(b"THREERTN" + struct.pack("<III", *map(len, parts)) + b"".join(parts))

if __name__ == "__main__":
    import tempfile
    from net import Net
    a = argparse.ArgumentParser()
    a.add_argument("net"); a.add_argument("layout"); a.add_argument("out")
    a.add_argument("--name", default="neural shading"); a.add_argument("--size", default="1920x1080")
    a = a.parse_args()
    if any(i["from"] == "conditions" and i.get("count", 0) > 16 for i in json.load(open(a.layout))["inputs"]):
        raise SystemExit("16 conditions at most")
    width, height = map(int, a.size.split("x"))
    if width % (CELL * 16) or height % CELL:
        raise SystemExit("the width is a multiple of 64 and the height one of 4")
    saved = torch.load(a.net, map_location="cpu")
    net = Net(**saved["cfg"])
    net.load_state_dict(saved["ema"])
    with tempfile.TemporaryDirectory() as d:
        package = to_coreml(net, saved["cfg"]["ins"], width // CELL, height // CELL, d + "/net.mlpackage")
        pack(package, a.out, a.name, json.load(open(a.layout)), width, height, saved)
