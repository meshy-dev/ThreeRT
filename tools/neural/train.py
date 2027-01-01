"""Teaches a network to shade a scene, from pairs of what three.js drew and what was path traced.

    python tools/neural/train.py pairs/ net.pt --minutes 60
    python tools/neural/train.py pairs/ sharp.pt --minutes 60 --start net.pt --rate 2e-4 --perceptual .5 --judge .01

`pairs/train` and `pairs/test` have for each view <id>.npy (the tensor that NeuralInputs packed: channels x h/4 x w/4, half
floats), <id>.albedo.npy (3 x h x w, bytes) and <id>.exr (the path-traced picture, linear light, h x w). Views in `test` are
only looked at once the training is over. Pairs may still be added to `train` while it runs.
"""
import argparse, glob, json, math, os, random, time
from concurrent.futures import ThreadPoolExecutor
import lpips, numpy as np, OpenEXR, torch, torch.nn.functional as F
from export import read
from net import Net, picture

def exr(path):
    c = OpenEXR.File(path).channels()
    return np.asarray(c["RGB"].pixels if "RGB" in c else np.stack([c[k].pixels for k in "RGB"], -1), "f2")

def load(folder, known=()):
    ids = [os.path.basename(p)[:-4] for p in sorted(glob.glob(folder + "/*.exr")) if p.count(".exr") == 1]
    ids = [i for i in ids if i not in known and os.path.exists(f"{folder}/{i}.npy")]
    def one(i):
        return (torch.from_numpy(np.load(f"{folder}/{i}.npy")), torch.from_numpy(np.load(f"{folder}/{i}.albedo.npy")),
                torch.from_numpy(exr(f"{folder}/{i}.exr").transpose(2, 0, 1).copy()))
    with ThreadPoolExecutor(12) as t:
        return ids, list(t.map(one, ids))

def tone(x):
    """Light as the eye compares it: dark and bright parts of a picture count alike."""
    x = x.clamp(min=0)
    return (x / (x + .6) * 1.6).clamp(min=1e-6) ** (1 / 2.2)

def crops(pairs, count, size):
    out = [], [], []
    for _ in range(count):
        x, a, y = random.choice(pairs)
        v, u = random.randrange(x.shape[1] - size + 1), random.randrange(x.shape[2] - size + 1)
        out[0].append(x[:, v:v + size, u:u + size])
        for o, t in ((out[1], a), (out[2], y)):
            o.append(t[:, v * 4:(v + size) * 4, u * 4:(u + size) * 4])
    return [torch.stack(o) for o in out]

def slopes(a, b):
    d = lambda t: (t[..., 1:] - t[..., :-1], t[..., 1:, :] - t[..., :-1, :])
    return sum((p - q).abs().mean() for p, q in zip(d(a), d(b)))

class Judge(torch.nn.Module):
    """Tells path-traced patches from the network's, given what three.js drew there. It asks for the crisp detail that
    averages of many possible hairs do not have."""
    def __init__(self):
        super().__init__()
        c, norm = (7, 48, 96, 160, 160), torch.nn.utils.spectral_norm
        self.layers = torch.nn.ModuleList(norm(torch.nn.Conv2d(a, b, 4, 2 if i < 3 else 1, 1)) for i, (a, b) in enumerate(zip(c, c[1:])))
        self.out = norm(torch.nn.Conv2d(c[-1], 1, 3, padding=1))
    def forward(self, picture, drawn):
        x = torch.cat([picture, drawn], 1); seen = []
        for layer in self.layers: x = F.leaky_relu(layer(x), .2); seen.append(x)
        return self.out(x), seen

def compare(eye, p, q):
    """PSNR and LPIPS of two toned pictures, the second in parts that fit into memory."""
    parts = [(t.clamp(0, 1) * 2 - 1).tensor_split(max(1, round(t.shape[2] / 540)), 2) for t in (p, q)]
    parts = [[c for r in rows for c in r.tensor_split(max(1, round(r.shape[3] / 640)), 3)] for rows in parts]
    return -10 * math.log10(((p - q) ** 2).mean().item()), float(np.mean([eye(a, b).item() for a, b in zip(*parts)]))

def begin(path, layout, net):
    """Another network's weights. What it knew of inputs that this one has too is kept, and it knows nothing of the others."""
    if path.endswith(".neural"): saved, other = read(path)
    else: saved = torch.load(path, map_location="cpu"); other = saved.get("layout")
    weights = {k: v.clone() for k, v in saved["ema"].items()}
    if layout and other:
        def places(l):
            at = 0
            for i in l["inputs"]:
                n = i.get("count", 0) if i["from"] == "conditions" else {"luminance": 1, "roughness": 1, "metalness": 1, "guide": 4}.get(i["from"], 3) * (4 // i["scale"]) ** 2
                yield (i["from"], i["scale"]), range(at, at + n); at += n
        old = weights["inp.weight"]; new = torch.zeros(old.shape[0], net.cfg["ins"], *old.shape[2:]); known = dict(places(other))
        for what, to in places(layout):
            # Conditions are the scene's own: the same number means something else in another.
            if what in known and what[0] != "conditions": new[:, to] = old[:, known[what]]
        weights["inp.weight"] = new
    return weights

def main():
    o = argparse.ArgumentParser()
    o.add_argument("pairs"); o.add_argument("out")
    o.add_argument("--minutes", type=float, default=60); o.add_argument("--start", help="a network to go on from: .pt, or .neural with --layout")
    o.add_argument("--layout", help="layout.json of these pairs: a network of another scene is fitted to it")
    o.add_argument("--crop", type=int, default=96, help="cells of 4 x 4 pixels"); o.add_argument("--batch", type=int, default=8)
    o.add_argument("--rate", type=float, default=5e-4); o.add_argument("--perceptual", type=float, default=.25)
    o.add_argument("--judge", type=float, default=0, help="weight of the judge; for a second round, with --start")
    o = o.parse_args()
    device = "cuda" if torch.cuda.is_available() else "mps"
    known, pairs = load(o.pairs + "/train")
    print(len(pairs), "pairs on", device, flush=True)
    if not pairs: raise SystemExit("no pairs in " + o.pairs + "/train")
    o.crop = min(o.crop, *pairs[0][0].shape[1:]) // 8 * 8   # the network halves it three times
    if o.crop < 56: raise SystemExit("pictures of 224 x 224 at least")
    net = Net(ins=pairs[0][0].shape[0]).to(device)
    layout = json.load(open(o.layout)) if o.layout else None
    if o.start: net.load_state_dict(begin(o.start, layout, net))
    mean = {k: v.detach().clone() for k, v in net.state_dict().items()}
    eye = lpips.LPIPS(net="vgg", verbose=False).to(device).eval().requires_grad_(False)
    steps = torch.optim.AdamW(net.parameters(), lr=o.rate, weight_decay=1e-4, betas=(.9, .98))
    judge = Judge().to(device) if o.judge else None
    if judge: lessons = torch.optim.Adam(judge.parameters(), lr=o.rate, betas=(.5, .98))
    workers = ThreadPoolExecutor(6)
    ahead = [workers.submit(crops, pairs, o.batch, o.crop) for _ in range(12)]
    save = lambda: torch.save({"cfg": net.cfg, "ema": mean, "layout": layout}, o.out)
    begun = said = time.time(); k = 0; seen = []
    while (done := (time.time() - begun) / 60 / o.minutes) < 1:
        for g in steps.param_groups: g["lr"] = o.rate * min(1, (k + 1) / 200) * (.5 + .5 * math.cos(math.pi * done)) + 1e-6
        x, albedo, wanted = [t.to(device).float() for t in ahead.pop(0).result()]
        ahead.append(workers.submit(crops, pairs, o.batch, o.crop))
        p, q = tone(picture(net(x), albedo / 255)), tone(wanted)
        plain = (p - q).abs().mean(); loss = plain + .5 * slopes(p, q)
        if k > 300 or o.start:   # how alike the two look, in a part of each crop
            v, u = (random.randrange(o.crop * 4 - 223) for _ in range(2))
            part = lambda t: t[..., v:v + 224, u:u + 224].clamp(0, 1) * 2 - 1
            loss = loss + o.perceptual * eye(part(p), part(q)).mean()
        if judge:
            # (The layout's first 16 channels are the luminance of every pixel.)
            drawn = torch.cat([F.pixel_shuffle(x[:, :16], 4), albedo / 255], 1)
            (yes, real), (no, _) = judge(q, drawn), judge(p.detach(), drawn)
            lesson = F.relu(1 - yes).mean() + F.relu(1 + no).mean()
            lessons.zero_grad(set_to_none=True); lesson.backward(); lessons.step()
            if k > 200:
                said_of, made = judge(p, drawn)
                loss = loss + o.judge * (-said_of.mean() + 4 * sum((a - b.detach()).abs().mean() for a, b in zip(made, real)))
        steps.zero_grad(set_to_none=True); loss.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 1.); steps.step(); k += 1
        if k % 4 == 0:
            new = 1 - .5 ** (4 / min(1500, k * .2 + 1))
            with torch.no_grad():
                for n, v in net.state_dict().items(): mean[n].lerp_(v, new)
        if k % 25 == 0: seen.append(plain.item())
        if time.time() - said > 60:
            said = time.time(); save()
            # Pictures that have been path traced since.
            new, more = load(o.pairs + "/train", set(known)); known += new; pairs += more
            print(f"{100 * done:.0f} %, step {k}, {len(pairs)} pairs, off by {np.mean(seen[-20:]):.4f}, {k / (said - begun):.1f} steps/s", flush=True)
    save()
    ids, tests = load(o.pairs + "/test")
    net.load_state_dict(mean); net.eval(); marks = []
    with torch.no_grad():
        for i, (x, a, y) in zip(ids, tests):
            p, q = tone(picture(net(x[None].to(device).float()), a[None].to(device).float() / 255)), tone(y[None].to(device).float())
            marks.append(compare(eye, p, q))
            print(i, "PSNR %.2f LPIPS %.3f" % marks[-1], flush=True)
    print("views it never saw: PSNR %.2f LPIPS %.3f" % tuple(np.mean(marks, 0)))

if __name__ == "__main__":
    main()
