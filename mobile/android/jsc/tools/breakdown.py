#!/usr/bin/env python3
"""Splits a libjsc.so by what its bytes are, from the lld link map (-Wl,-Map) written next to it.

    python3 -I tools/breakdown.py out/variants/lean/libjsc.map [--json]

Sizes are of input sections that survived --gc-sections and --icf in the allocated output sections (.text, .rodata,
.data.rel.ro, .data, .bss is left out), grouped by the library they came from and, inside JavaScriptCore, by C++
namespace (mangled section names, thanks to -ffunction-sections / -fdata-sections)."""
import json
import re
import sys
from collections import defaultdict

ALLOC = (".text", ".rodata", ".data.rel.ro", ".data", ".init_array", ".fini_array", "__llint", ".eh_frame", ".gcc_except_table")

def lib_of(path):
    m = re.search(r"lib([A-Za-z0-9_+]+)\.a\(", path)
    if m:
        name = m.group(1)
        return {"JavaScriptCore": "JavaScriptCore", "JavaScriptCoreAll": "JavaScriptCore", "WTF": "WTF", "bmalloc": "bmalloc", "icuuc": "ICU common", "icui18n": "ICU i18n",
                "icudata": "ICU data", "c++_static": "libc++", "c++abi": "libc++abi", "c++": "libc++"}.get(name, name)
    if "clang_rt" in path or "compiler-rt" in path or "libunwind" in path:
        return "compiler-rt"
    return "other"

NAMESPACES = [
    ("_ZN3JSC3B33Air", "B3/Air (FTL, Wasm OMG)"), ("_ZN3JSC3B3", "B3/Air (FTL, Wasm OMG)"), ("_ZN3JSC3FTL", "FTL"),
    ("_ZN3JSC3DFG", "DFG"), ("_ZN3JSC4Wasm", "WebAssembly"), ("_ZN3JSC4Yarr", "Yarr (RegExp)"), ("_ZN3JSC5LLInt", "LLInt"),
    ("_ZN3JSC5IPInt", "WebAssembly"), ("ipint_", "WebAssembly"), ("wasm_", "WebAssembly"), ("llint_", "LLInt"), ("jsc_llint", "LLInt"),
    ("_ZN3JSC9Inspector", "Inspector"), ("_ZN9Inspector", "Inspector"), ("_ZN3JSC4Intl", "Intl"),
]

def classify(sym, lib):
    if lib != "JavaScriptCore":
        return lib
    for prefix, name in NAMESPACES:
        if sym.startswith(prefix) or sym.startswith("_ZNK" + prefix[3:]) or sym.startswith("_ZZN" + prefix[3:]):
            return "JSC " + name
    if re.match(r"_ZN?K?3JSC.*Intl", sym) or "Intl" in sym[:60]:
        return "JSC Intl"
    if re.search(r"(JIT|Assembler|MacroAssembler|LinkBuffer|Repatch|InlineCache|PolymorphicAccess|AccessCase|Snippet)", sym[:80]):
        return "JSC Baseline JIT + assembler"
    return "JSC runtime, parser, bytecode, GC, API"

def main():
    path = sys.argv[1]
    out_section = None
    sizes = defaultdict(int)
    by_lib = defaultdict(int)
    # lld map: "     VMA      LMA     Size Align Out     In      Symbol"; output sections at indent 0 of the name column,
    # input sections at one level deeper ("<archive>(<member>):(<section>)").
    line_re = re.compile(r"^\s*([0-9a-f]+)\s+([0-9a-f]+)\s+([0-9a-f]+)\s+(\d+)\s(\s*)(.*)$")
    for line in open(path, errors="replace"):
        m = line_re.match(line)
        if not m:
            continue
        size = int(m.group(3), 16)
        indent = len(m.group(5))
        name = m.group(6)
        if indent == 0:
            out_section = name.strip()
            continue
        if indent != 8 or not out_section or not out_section.startswith(ALLOC):
            continue
        im = re.match(r"(.*):\((.*)\)$", name.strip())
        if not im:
            continue
        src, sect = im.group(1), im.group(2)
        lib = lib_of(src)
        sym = re.sub(r"^\.(text|rodata|data\.rel\.ro|data|bss|tbss|tdata)(\.(hot|unlikely|startup|exit|cst\d+|str\d+\.\d+))?\.", "", sect)
        sizes[classify(sym, lib)] += size
        by_lib[lib] += size
    total = sum(by_lib.values())
    if "--json" in sys.argv:
        print(json.dumps({"total": total, "libs": by_lib, "parts": sizes}))
        return
    for k, v in sorted(sizes.items(), key=lambda kv: -kv[1]):
        print(f"{v / 1024:9.0f} KiB  {k}")
    print(f"{total / 1024:9.0f} KiB  total (allocated input sections)")

main()
