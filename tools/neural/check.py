"""Is the network worth it? Compares it, and three.js without it, with the path tracer, in the views that it never saw.

    python tools/neural/check.py out/jade

Writes report.json and sheet.jpg: three.js, the network and the path tracer side by side.
"""
import glob, json, os, sys
import lpips, numpy as np, torch
from PIL import Image
from net import Net, picture
from train import compare, exr, tone

work = sys.argv[1]; device = "cuda" if torch.cuda.is_available() else "mps"
saved = torch.load(work + "/net.pt", map_location=device)
net = Net(**saved["cfg"]).to(device).eval(); net.load_state_dict(saved["ema"])
eye = lpips.LPIPS(net="vgg", verbose=False).to(device).eval()
row, marks, sheet = lambda a: torch.from_numpy(a).to(device).float(), [], []
with torch.no_grad():
    for f in sorted(glob.glob(work + "/pairs/test/*.exr")):
        f = f[:-4]; wanted = tone(row(exr(f + ".exr")).permute(2, 0, 1)[None])
        made = tone(picture(net(row(np.load(f + ".npy"))[None]), row(np.load(f + ".albedo.npy"))[None] / 255))
        plain = tone(row(np.load(f + ".plain.npy")[..., :3].astype("f4")).permute(2, 0, 1)[None])
        one = {}
        for name, p in (("three.js", plain), ("network", made)):
            one[name] = compare(eye, p, wanted)
        marks.append(one); print(os.path.basename(f), *(f"{k}: {a:.2f} dB, LPIPS {b:.3f}  " for k, (a, b) in one.items()))
        if len(sheet) < 6: sheet.append(torch.cat([plain, made, wanted], 3)[0].clamp(0, 1).permute(1, 2, 0).cpu().numpy())
mean = {k: [float(np.mean([m[k][i] for m in marks])) for i in (0, 1)] for k in marks[0]}
better = sum(m["network"][1] < m["three.js"][1] and m["network"][0] > m["three.js"][0] for m in marks)
json.dump({"views": len(marks), "psnr_lpips": mean, "better_in_both": better}, open(work + "/report.json", "w"), indent=1)
Image.fromarray((np.concatenate(sheet) * 255).astype("u1")).save(work + "/sheet.jpg", quality=90)
print(*(f"{k}: PSNR {a:.2f} dB, LPIPS {b:.3f}" for k, (a, b) in mean.items()), sep="\n")
print(f"The network is closer to the path tracer by both measures in {better} of {len(marks)} views." + ("" if better == len(marks) else " Trace more views, or teach it for longer, before it is used."))
