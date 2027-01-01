"""The network's side of each pair: gives a build of capture.ts its views and keeps what it sends.

    node cli/threert.ts build --renderer hybrid --entry examples/still-life/train/capture.ts --out /tmp/capture
    python capture.py views.json pairs/train /tmp/capture/threert-hybrid [1920x1080]
"""
import json, os, subprocess, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
import numpy as np
views, out, host = json.load(open(sys.argv[1])), sys.argv[2], sys.argv[3]
width, height = map(int, (sys.argv[4] if len(sys.argv) > 4 else "1920x1080").split("x"))
assets = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../assets/")
os.makedirs(out, exist_ok=True)

class Desk(BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def answer(self, body=b""):
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        name = self.path[1:]
        if name == "job": self.answer(json.dumps({"views": views, "width": width, "height": height}).encode())
        elif name == "done": self.answer(); app.terminate()
        elif name in ("still-life.glb", "fur.bin"): self.answer(open(assets + name, "rb").read())
        else: self.send_error(404)
    def do_POST(self):
        kind, i = self.path[1:].split("/"); body = self.rfile.read(int(self.headers["Content-Length"])); file = f"{out}/{int(i):05d}"
        if kind == "albedo": np.save(file + ".albedo.npy", np.frombuffer(body, "u1").reshape(height, width, 4)[..., :3].transpose(2, 0, 1))
        else: np.save(file + ".npy", np.frombuffer(body, "f2").reshape(-1, height // 4, width // 4))
        self.answer()

desk = ThreadingHTTPServer(("127.0.0.1", 8791), Desk)
app = subprocess.Popen([host, "--size", "640x360", "--frames", "1000000"], stdout=subprocess.DEVNULL)
Thread(target=desk.serve_forever, daemon=True).start()
app.wait()
