#!/usr/bin/env python3
"""libjsc.so bytes per JavaScriptCore source directory (unified-source bundle name), from the link map.
    python3 -I tools/bydir.py out/variants/<v>/libjsc.map"""
import re, sys, collections
line_re = re.compile(r"^\s*([0-9a-f]+)\s+([0-9a-f]+)\s+([0-9a-f]+)\s+(\d+)\s(\s*)(.*)$")
ALLOC = (".text", ".rodata", ".data.rel.ro", ".data", ".init_array")
out = None; agg = collections.Counter()
for line in open(sys.argv[1], errors="replace"):
    m = line_re.match(line)
    if not m: continue
    size = int(m.group(3), 16); ind = len(m.group(5)); name = m.group(6).strip()
    if ind == 0: out = name; continue
    if ind != 8 or not out.startswith(ALLOC): continue
    mm = re.search(r"lib([A-Za-z0-9_+]+)\.a\(([^()]*)\)", name)
    if not mm:
        agg["(linker-synthesized: merged strings etc.)" if "<internal>" in name else "other"] += size; continue
    lib, member = mm.group(1), mm.group(2)
    if lib.startswith("JavaScriptCore"):
        u = re.match(r"UnifiedSource-([A-Za-z0-9]+)-\d+", member)
        key = "JSC/" + (u.group(1) if u else re.sub(r"\d*\.c(pp)?\.o$", "", member))
    else:
        key = lib
    agg[key] += size
tot = sum(agg.values())
for k, v in agg.most_common(int(sys.argv[2]) if len(sys.argv) > 2 else 45):
    print(f"{v/1024:8.0f} KiB {100*v/tot:5.1f}%  {k}")
print(f"{tot/1024:8.0f} KiB total")
