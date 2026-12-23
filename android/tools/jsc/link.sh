#!/usr/bin/env bash
# Relink an unpacked or locally modified Android WebKit build, retaining only
# the JavaScriptCore ABI that this app uses. This script has no network access.
set -euo pipefail
export LC_ALL=C
if [[ $# != 2 ]]; then
  echo "Usage: bash android/tools/jsc/link.sh <bun-webkit directory> <output directory>" >&2
  exit 1
fi
here=$(cd "$(dirname "$0")" && pwd)
source_dir=$(cd "$1" && pwd)
mkdir -p "$2"
out=$(cd "$2" && pwd)
tmp=$(mktemp -d "$out/.link.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
exports="$here/exports.txt"
[[ $(wc -l < "$exports") -eq 63 ]] && sort -cu "$exports" || {
  echo "Expected exactly 63 distinct, sorted API symbols" >&2
  exit 1
}
{
  printf '{\n  global:\n'
  sed 's/^/    /; s/$/;/' "$exports"
  printf '  local:\n    *;\n};\n'
} > "$tmp/export.map"
sed 's/^/-Wl,-u,/' "$exports" > "$tmp/force-link.rsp"
(
  cd "$tmp"
  ln -s "$source_dir" bun-webkit
  # Android's upstream package omits this Apple availability macro header.
  printf '#define JSC_API_AVAILABLE(...)\n' > WebKitAvailability.h
  aarch64-linux-android29-clang -std=c17 -O2 -fPIC -ffunction-sections -fdata-sections \
    -Wall -Wextra -Werror -I bun-webkit/include -I . -c "$here/locked_arrays.c" -o locked_arrays.o
  aarch64-linux-android29-clang -std=c17 -O2 -fPIC -Wall -Wextra -Werror -c "$here/run_loop.c" -o run_loop.o
  awk '/^(JSObject(Get|Make)(ArrayBuffer|TypedArray)|JSValueGetTypedArrayType|JSSynchronousGarbageCollect|JSReportExtraMemoryCost)/ {
         print $1, "unlocked_" $1
       }' "$exports" > arrays.map
  cut -d " " -f 1 arrays.map > expected
  llvm-nm --defined-only --extern-only locked_arrays.o | awk '{print $NF}' | sort > wrappers
  diff -u expected wrappers
  # Rename private targets in a temporary copy. The input archive stays intact.
  llvm-objcopy --redefine-syms=arrays.map bun-webkit/lib/libJavaScriptCore.a libJavaScriptCore.a
  aarch64-linux-android29-clang++ -shared -o libjsc.so -Wl,-soname,libjsc.so \
    -Wl,-z,defs,-z,now,-z,relro,-z,noexecstack,-z,max-page-size=16384 \
    -Wl,--gc-sections,--icf=safe,--version-script=export.map,--build-id=sha1 \
    -Wl,--error-limit=80,--fatal-warnings -Wl,-Bsymbolic -Wl,--strip-all \
    @force-link.rsp locked_arrays.o run_loop.o -Wl,--start-group libJavaScriptCore.a bun-webkit/lib/lib{WTF,bmalloc,icudata,icui18n,icuio,icutu,icuuc}.a \
    -Wl,--end-group -llog -landroid -ldl -lm -lz
  llvm-nm -D --defined-only libjsc.so | awk '{print $NF}' | sort > symbols
  diff -u "$exports" symbols
)
mv "$tmp/libjsc.so" "$out/libjsc.so"
