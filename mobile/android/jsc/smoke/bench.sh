#!/usr/bin/env bash
# Compares variants on one device: every round runs each variant once (interleaved, so load from other work on the
# machine hits all of them alike), then reports the minimum and median per number.
#
#   smoke/bench.sh <rounds> <mode> <variant>...      mode: default | JSC_useJIT=0 | JSC_useDFGJIT=0 | JSC_useFTLJIT=0
#
# Needs smoke/run.sh to have built out/smoke/<variant>/ for each variant (it does on its first run).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=${JSC_OUT:-$(cd "$HERE/.." && pwd)/out}
ANDROID_HOME=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/opt/homebrew/share/android-commandlinetools}}
ADB=${ADB:-$ANDROID_HOME/platform-tools/adb}
adb() { "$ADB" ${ANDROID_SERIAL:+-s "$ANDROID_SERIAL"} "$@"; }
rounds=$1 mode=$2; shift 2
env=""; [ "$mode" = default ] || env=$mode
dev=/data/local/tmp/jsc-bench
adb shell "rm -rf $dev && mkdir -p $dev"
for v in "$@"; do
  [ -f "$OUT/smoke/$v/jsc-smoke" ] || { echo "run smoke/run.sh $v first" >&2; exit 1; }
  adb shell "mkdir -p $dev/$v"
  adb push -q "$OUT/smoke/$v/libjsc.so" "$OUT/smoke/$v/jsc-smoke" "$OUT/smoke/$v/three.webgpu.iife.js" "$HERE/smoke.js" "$dev/$v/" >/dev/null
done
raw=$OUT/smoke/bench-$(echo "$mode" | tr '=' '-').txt
: >"$raw"
for r in $(seq 1 "$rounds"); do
  for v in "$@"; do
    adb shell "cd $dev/$v && $env LD_LIBRARY_PATH=$dev/$v ./jsc-smoke $dev/$v" | tr -d '\r' | sed "s/^/$v /" >>"$raw"
  done
done
adb shell "rm -rf $dev"
python3 -I - "$raw" "$mode" "$@" <<'EOF'
import re, statistics, sys
raw, mode, variants = sys.argv[1], sys.argv[2], sys.argv[3:]
data = {}
for line in open(raw):
    m = re.match(r"(\S+) (\w+_ms) ([-\d.]+)", line)
    if m: data.setdefault(m.group(1), {}).setdefault(m.group(2), []).append(float(m.group(3)))
keys = ["context_create_ms", "three_eval_ms", "three_construct_ms", "bench_numeric_ms", "bench_three_math_ms", "bench_objects_strings_ms", "bench_js_loop_ms", "bench_wasm_loop_ms"]
short = {k: k.replace("bench_", "").replace("_ms", "") for k in keys}
print(f"mode {mode}: min / median of {len(next(iter(data.values()))['three_eval_ms'])} interleaved runs, ms")
print("variant".ljust(16) + "".join(short[k].rjust(17) for k in keys))
for v in variants:
    d = data.get(v, {})
    print(v.ljust(16) + "".join((f"{min(d[k]):.1f} / {statistics.median(d[k]):.0f}" if k in d else "-").rjust(17) for k in keys))
EOF
