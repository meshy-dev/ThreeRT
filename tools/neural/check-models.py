"""Writes webgpu/sample/neural-models.ts: two networks that are small enough to check by hand.

    python tools/neural/check-models.py webgpu/sample/neural-models.ts
"""
import base64, json, os, sys, tempfile
import coremltools as ct, numpy as np, torch
from export import pack, to_coreml

class Affine(torch.nn.Module):
    """y = 2 x + the number of the channel: a layout that is read wrongly shows at once."""
    def __init__(self):
        super().__init__()
        self.c = torch.nn.Conv2d(4, 4, 1)
        self.c.weight.data = (2 * torch.eye(4)).view(4, 4, 1, 1)
        self.c.bias.data = torch.arange(4.)
    def forward(self, x): return self.c(x)

class Passing(torch.nn.Module):
    """Adds the picture's own colour, as the network gets it, and takes half of the albedo."""
    def __init__(self):
        super().__init__()
        self.c = torch.nn.Conv2d(48, 60, 1)
        self.c.weight.data = torch.cat([torch.zeros(12, 48), torch.eye(48)]).view(60, 48, 1, 1)
        self.c.bias.data = torch.cat([torch.full((12,), .5), torch.zeros(48)])
    def forward(self, x): return self.c(x)

with tempfile.TemporaryDirectory() as d:
    a = to_coreml(Affine(), 4, 100, 54, d + "/a.mlpackage") + "/Data/com.apple.CoreML/"
    b = to_coreml(Passing(), 48, 64, 36, d + "/b.mlpackage")
    pack(b, d + "/b.neural", "passing", {"origin": [0, 0, 0], "traced": True, "inputs": [{"from": "color", "scale": 1}]}, 256, 144)
    text = lambda p: json.dumps(base64.b64encode(open(p, "rb").read()).decode())
    open(sys.argv[1], "w").write(f"""// Made by tools/neural/check-models.py, which says what they do.
export const affine = {{ spec: {text(a + "model.mlmodel")}, weights: {text(a + "weights/weight.bin")} }};
export const passing = {text(d + "/b.neural")};
""")
