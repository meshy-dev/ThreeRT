#!/usr/bin/env bash
# Builds jsc-smoke against a libjsc.so, pushes both to an Android device or emulator and runs it in four modes:
# default (all tiers), JSC_useFTLJIT=0, JSC_useDFGJIT=0 (LLInt + Baseline), JSC_useJIT=0 (LLInt only).
#
#   smoke/run.sh [variant | path/to/libjsc.so] [runs]
#
# ANDROID_SERIAL picks the device (default: the only one adb sees). runs = how many times the default mode runs, for
# the median eval time (default 3). Results: out/smoke/<variant>.txt. Nothing is installed: files go to
# /data/local/tmp/jsc-smoke and are removed afterwards.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
JSC=$(cd "$HERE/.." && pwd)
OUT=${JSC_OUT:-$JSC/out}
ANDROID_HOME=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/opt/homebrew/share/android-commandlinetools}}
ADB=${ADB:-$ANDROID_HOME/platform-tools/adb}
NDK=${JSC_NDK:-$OUT/ndk/android-ndk-r30}
case "$(uname -s)" in Darwin) TC=$NDK/toolchains/llvm/prebuilt/darwin-x86_64 ;; *) TC=$NDK/toolchains/llvm/prebuilt/linux-x86_64 ;; esac

arg=${1:-small-nowasm}
runs=${2:-3}
if [ -f "$arg" ]; then SO=$arg; name=$(basename "$(dirname "$arg")"); else SO=$OUT/variants/$arg/libjsc.so; name=$arg; fi
[ -f "$SO" ] || { echo "no $SO (build it: ./build.sh $arg)" >&2; exit 1; }

mkdir -p "$OUT/smoke"
work=$OUT/smoke/$name
rm -rf "$work"; mkdir -p "$work"
cp "$SO" "$work/libjsc.so"
"$TC/bin/clang" --target=aarch64-linux-android28 -O2 -Wall -I"$OUT/include" "$HERE/smoke.c" \
  -L"$work" -ljsc -o "$work/jsc-smoke"
[ -f "$OUT/smoke/three.webgpu.iife.js" ] || node "$HERE/bundle-three.mjs" "$OUT/smoke/three.webgpu.iife.js"
cp "$OUT/smoke/three.webgpu.iife.js" "$HERE/smoke.js" "$work/"

adb() { "$ADB" ${ANDROID_SERIAL:+-s "$ANDROID_SERIAL"} "$@"; }
dev=/data/local/tmp/jsc-smoke
adb shell "rm -rf $dev && mkdir -p $dev"
adb push -q "$work/libjsc.so" "$work/jsc-smoke" "$work/three.webgpu.iife.js" "$work/smoke.js" "$dev/" >/dev/null
adb shell "chmod 755 $dev/jsc-smoke"
device=$(adb shell 'echo "$(getprop ro.product.model) / Android $(getprop ro.build.version.release) / $(getprop ro.product.cpu.abi)"' | tr -d '\r')

report=$OUT/smoke/$name.txt
{
  echo "# jsc-smoke: $name on $device"
  echo "# libjsc.so $(wc -c <"$SO" | tr -d ' ') bytes, $(date -u +%Y-%m-%dT%H:%MZ)"
  for mode in default "JSC_useFTLJIT=0" "JSC_useDFGJIT=0" "JSC_useJIT=0"; do
    n=1; [ "$mode" = default ] && n=$runs
    env=""; [ "$mode" = default ] || env=$mode
    for i in $(seq 1 "$n"); do
      echo "## mode $mode run $i"
      adb shell "cd $dev && $env LD_LIBRARY_PATH=$dev ./jsc-smoke $dev; echo exit \$?" | tr -d '\r'
    done
  done
} | tee "$report"
adb shell "rm -rf $dev"

# Summary: median of the default runs for the load numbers, one line per mode for the benchmarks.
python3 -I - "$report" <<'EOF'
import re, statistics, sys
mode = None; data = {}
for line in open(sys.argv[1]):
    if line.startswith("## mode"):
        mode = line.split()[2]; continue
    m = re.match(r"(\w+) ([-\d.]+)", line)
    if m and mode:
        data.setdefault(mode, {}).setdefault(m.group(1), []).append(float(m.group(2)))
print("\nsummary (ms; load numbers are the median of the default runs)")
d = data.get("default", {})
for k in ["context_create_ms", "three_string_ms", "three_eval_ms", "three_construct_ms", "smoke_js_ms", "wasm_instantiate_ms"]:
    if k in d: print(f"  {k:22s} {statistics.median(d[k]):9.1f}")
benches = sorted({k for m in data.values() for k in m if k.startswith("bench_")})
print("  " + "mode".ljust(18) + "".join(b.replace("bench_", "").replace("_ms", "").rjust(16) for b in benches))
for mode, vals in data.items():
    print("  " + mode.ljust(18) + "".join((f"{statistics.median(vals[b]):.0f}" if b in vals else "-").rjust(16) for b in benches))
EOF
