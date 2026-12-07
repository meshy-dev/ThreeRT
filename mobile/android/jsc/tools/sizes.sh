#!/usr/bin/env bash
# Prints a markdown size table for every out/variants/<name>/libjsc.so, plus the jsc-android reference if present.
#   tools/sizes.sh [out dir] [reference libjsc.so] [variant ...]    (variants: the order of the rows; default all)
set -euo pipefail
OUT=${1:-$(cd "$(dirname "$0")/.." && pwd)/out}
# The reference row: jsc-android's arm64 libjsc.so, if it is there. To get it:
#   npm pack jsc-android@294992.0.0 && tar xzf jsc-android-294992.0.0.tgz &&
#   cp package/dist/org/webkit/android-jsc-intl/r294992/android-jsc-intl-r294992/jni/arm64-v8a/libjsc.so out/ref/
REF=${2:-${JSC_REFERENCE_SO:-$OUT/ref/libjsc.so}}
shift $(( $# < 2 ? $# : 2 ))
order=("$@")
[ ${#order[@]} -gt 0 ] || for d in "$OUT"/variants/*/; do order+=("$(basename "$d")"); done
deflated() { # bytes of the file in a zip -9 archive (what it costs inside a compressed APK / download)
  local tmp; tmp=$(mktemp -d)
  cp "$1" "$tmp/libjsc.so"
  (cd "$tmp" && zip -q -9 x.zip libjsc.so && unzip -v x.zip | awk '/libjsc.so/ {print $3}')
  rm -rf "$tmp"
}
mib() { awk -v b="$1" 'BEGIN { printf "%.2f", b / 1048576 }'; }
echo "| variant | libjsc.so bytes | MiB | zip -9 MiB | what is in it |"
echo "|---|---:|---:|---:|---|"
if [ -f "$REF" ]; then
  s=$(wc -c <"$REF" | tr -d ' ')
  echo "| jsc-android 294992.0.0 (intl, npm) | $s | $(mib "$s") | $(mib "$(deflated "$REF")") | reference: JSC from 2022, ICU with its full data |"
fi
for v in "${order[@]}"; do
  d=$OUT/variants/$v
  so=$d/libjsc.so
  [ -f "$so" ] || continue
  s=$(wc -c <"$so" | tr -d ' ')
  echo "| $v | $s | $(mib "$s") | $(mib "$(deflated "$so")") | $(cut -d: -f2- "$d/variant.txt" | sed 's/^ //; s/; exports capi$//') |"
done
