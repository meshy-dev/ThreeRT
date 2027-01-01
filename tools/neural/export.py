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

def pack(package, out, name, layout, width, height):
    """packages/three/src/neural/layout.ts reads it."""
    folder = package + "/Data/com.apple.CoreML/"
    parts = [json.dumps({"name": name, "layout": layout, "width": width, "height": height}).encode()]
    parts += [open(folder + f, "rb").read() for f in ("model.mlmodel", "weights/weight.bin")]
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
        pack(package, a.out, a.name, json.load(open(a.layout)), width, height)
