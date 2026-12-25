#!/bin/sh
# The one definition of "it works". Every work package ends with this passing.
#   scripts/gate.sh [scenario,scenario]   default: every scenario
#   GATE_JOBS=N   pairs of backends at once (default 8); GATE_OUT=DIR keeps the transcripts for
#   `node conformance/lib/left.mjs DIR`, which lists what still differs
set -u
cd "$(dirname "$0")/.."
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
[ "$(uname -s)" = Darwin ] && lib=native/build/libjsx.dylib || lib=native/build/libjsx.so
for f in native/*.cpp native/build.sh runtime/*.js node-executor/*.mjs sql/schema.sql; do
  { [ ! -e "$lib" ] || [ "$f" -nt "$lib" ]; } && { native/build.sh || exit 1; break; }
done
blood check >"$out/check" 2>&1; check=$?
blood lint >"$out/lint" 2>&1
# Our own code only: dependencies have their own lints. Tested-but-unused is fine between packages.
grep -E '^(opencvx\.|src/)' "$out/lint" | grep -v 'unwired_export' >"$out/ours"
blood build -o bin/opencvx >"$out/build" 2>&1; build=$?
if [ $check -ne 0 ] || [ $build -ne 0 ]; then cat "$out/check" "$out/build"; echo "GATE FAILED: does not compile"; exit 1; fi
blood test --timeout=60 >"$out/test" 2>&1 &
t=$!
(cd conformance && node run.mjs --jobs "${GATE_JOBS:-8}" --out "${GATE_OUT:-$out/conf}" ${1:+--only "$1"}) >"$out/conf.txt" 2>&1 &
c=$!
wait $t; test=$?
wait $c; conf=$?
tail -5 "$out/test"
cat "$out/conf.txt"
[ -s "$out/ours" ] && { echo "lint:"; cat "$out/ours"; }
if [ $test -ne 0 ] || [ $conf -ne 0 ] || [ -s "$out/ours" ]; then
  echo "GATE FAILED: tests=$test conformance=$conf lint=$(wc -l <"$out/ours" | tr -d ' ')"; exit 1
fi
echo "GATE PASSED"
