#!/usr/bin/env bash
# Build the Android JavaScriptCore C API from pinned, upstream ARM64 archives.
# See android/JSC.md for provenance, distribution and source requirements.
set -euo pipefail
export LC_ALL=C

here=$(cd "$(dirname "$0")" && pwd)
revision=e2d48d2249d89a78f65fcc976e7ad4ab2e8eb7d5
artifact=bun-webkit-linux-arm64-android.tar.gz
url="https://github.com/oven-sh/WebKit/releases/download/autobuild-$revision/$artifact"
archive_sha=0bf286d1afefaa402a550842d040101f24af6fa4cee8702576af48d5abed5054
binary_sha=ffca75449142a38a4876eb45cdc064983435c5b6afe832f4e7193f5b51672321
cache=${THREERT_ANDROID_HOME:-"$HOME/.cache/threert-android"}
ndk=${ANDROID_NDK_HOME:-"$cache/ndk"}
out=${THREERT_JSC_LIB_DIR:-"$cache/modern/oven-groups"}
library="$out/libjsc.so"

fail() { printf 'jsc-build: %s\n' "$*" >&2; exit 1; }
verify_only=0
offline=0
rebuild=0
for flag in "$@"; do
  case "$flag" in
    --verify) verify_only=1 ;;
    --rebuild) rebuild=1 ;;
    --offline) offline=1 ;;
    -h|--help)
      echo "Usage: bash android/tools/jsc-build.sh [--offline] [--verify | --rebuild]"
      echo "Output: $library"
      exit 0 ;;
    *) fail "Unknown switch $flag" ;;
  esac
done
(( verify_only == 0 || rebuild == 0 )) || fail "Choose either --verify or --rebuild"

case $(uname -s) in
  Darwin) tag=darwin-x86_64 ;;
  Linux) tag=linux-x86_64 ;;
  *) fail "Use macOS or Linux with Android NDK r27c" ;;
esac
grep -Eq '^Pkg.Revision *= *27\.2\.12479018[[:space:]]*$' "$ndk/source.properties" ||
  fail "Set ANDROID_NDK_HOME to Android NDK r27c (27.2.12479018)"
toolchain=$(cd "$ndk/toolchains/llvm/prebuilt/$tag" && pwd)
export PATH="$toolchain/bin:$PATH"
if command -v sha256sum >/dev/null; then
  sha256() { sha256sum < "$1" | awk '{print $1}'; }
else
  sha256() { shasum -a 256 < "$1" | awk '{print $1}'; }
fi
check_hash() {
  local digest
  digest=$(sha256 "$1")
  [[ $digest == "$2" ]] || fail "SHA-256 mismatch for $1 (got $digest, expected $2)"
}
if (( verify_only )); then
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/threert-jsc.XXXXXXXX")
else
  mkdir -p "$out"
  tmp=$(mktemp -d "$out/.jsc.XXXXXXXX")
fi
trap 'rm -rf "$tmp"' EXIT
exports="$here/jsc/exports.txt"
[[ $(wc -l < "$exports") -eq 63 ]] || fail "Unexpected PocketJS C API count"
sort -cu "$exports"
verify() {
  local so=$1
  check_hash "$so" "$binary_sha"
  "$toolchain/bin/llvm-nm" -D --defined-only "$so" | awk '{print $NF}' | sort > "$tmp/symbols"
  diff -u "$exports" "$tmp/symbols" || fail "Unexpected PocketJS ABI"
  "$toolchain/bin/llvm-readelf" -h -d -l "$so" > "$tmp/elf"
  grep -Fq 'AArch64' "$tmp/elf" || fail "Expected arm64-v8a"
  grep -Fq 'Library soname: [libjsc.so]' "$tmp/elf" || fail "Incorrect SONAME"
  awk '$1 == "LOAD" { n++; if ($NF != "0x4000" && $NF != "0x10000") bad=1 }
       END { exit (!n || bad) }' "$tmp/elf" || fail "Expected 16 KiB compatible PT_LOAD alignment"
  if grep -Eq 'TEXTREL|RWE' "$tmp/elf"; then fail "Unexpected writable code"; fi
  sed -n 's/.*Shared library: \[\(.*\)\]/\1/p' "$tmp/elf" | sort > "$tmp/deps"
  printf '%s\n' libandroid.so libc++_shared.so libc.so libdl.so liblog.so libm.so libz.so |
    diff -u - "$tmp/deps" || fail "Unexpected shared dependencies"
}

if [[ -f $library && $rebuild == 0 ]]; then
  verify "$library"
else
  (( verify_only == 0 )) || fail "Missing $library"
  if [[ ! -f $out/$artifact ]]; then
    (( offline == 0 )) || fail "Offline mode needs $out/$artifact"
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$url" -o "$tmp/$artifact"
    check_hash "$tmp/$artifact" "$archive_sha"
    mv "$tmp/$artifact" "$out/$artifact"
  else
    check_hash "$out/$artifact" "$archive_sha"
  fi
  # Never run upstream build programs. Extract only required libraries and headers.
  tar -xzf "$out/$artifact" -C "$tmp" bun-webkit/include/cmakeconfig.h \
    bun-webkit/include/JavaScriptCore/{JSBase,JSValueRef,JSTypedArray}.h \
    bun-webkit/lib/lib{JavaScriptCore,WTF,bmalloc,icudata,icui18n,icuio,icutu,icuuc}.a
  for feature in JIT DFG_JIT FTL_JIT WEBASSEMBLY; do
    grep -Fxq "#define ENABLE_$feature 1" "$tmp/bun-webkit/include/cmakeconfig.h" ||
      fail "Missing $feature in upstream feature manifest"
  done
  bash "$here/jsc/link.sh" "$tmp/bun-webkit" "$tmp"
  verify "$tmp/libjsc.so"
  mv "$tmp/libjsc.so" "$library"
fi
printf '%s  %s\n' "$binary_sha" "$library"
