#!/usr/bin/env bash
# bench-compare.sh — fail when a contract hot-path benchmark regresses.
#
# Usage:
#   bash scripts/bench-compare.sh <baseline-output> <current-output> [threshold-percent]
#
# Both files are the stdout of `cargo bench --bench contract_hot_paths`, which
# prints one line per benchmark:
#   bench <name> <iters> iters <ns> ns/iter
#
# A benchmark regresses when its ns/iter grows by more than the threshold
# (default 20%) relative to the baseline. Benchmarks missing from the baseline
# are reported as new and never fail the check. Exits 1 on any regression.
set -uo pipefail

BASELINE="${1:?usage: bench-compare.sh <baseline> <current> [threshold-percent]}"
CURRENT="${2:?usage: bench-compare.sh <baseline> <current> [threshold-percent]}"
THRESHOLD="${3:-20}"

for f in "$BASELINE" "$CURRENT"; do
  if [ ! -f "$f" ]; then
    echo "bench-compare: missing file: $f" >&2
    exit 2
  fi
done

awk -v threshold="$THRESHOLD" '
  # Extract "name ns" pairs from lines of the form:
  #   bench <name> <iters> iters <ns> ns/iter
  function parse(file, store,    line, f) {
    while ((getline line < file) > 0) {
      n = split(line, f, /[ \t]+/)
      if (f[1] == "bench" && n >= 7 && f[7] == "ns/iter") {
        store[f[2]] = f[6] + 0
      }
    }
    close(file)
  }

  BEGIN {
    parse(ARGV[1], base)
    parse(ARGV[2], cur)

    if (length(base) == 0) {
      print "bench-compare: no benchmark results in baseline; skipping comparison"
      exit 0
    }
    if (length(cur) == 0) {
      print "bench-compare: no benchmark results in current run" > "/dev/stderr"
      exit 2
    }

    failed = 0
    printf "%-32s %12s %12s %10s  %s\n", "benchmark", "baseline ns", "current ns", "change", "status"
    for (name in cur) {
      if (!(name in base)) {
        printf "%-32s %12s %12d %10s  %s\n", name, "-", cur[name], "-", "new"
        continue
      }
      b = base[name]
      c = cur[name]
      if (b <= 0) {
        printf "%-32s %12d %12d %10s  %s\n", name, b, c, "-", "skipped (zero baseline)"
        continue
      }
      pct = (c - b) * 100.0 / b
      status = "ok"
      if (pct > threshold) {
        status = "REGRESSION"
        failed = 1
      }
      printf "%-32s %12d %12d %+9.1f%%  %s\n", name, b, c, pct, status
    }
    for (name in base) {
      if (!(name in cur)) {
        printf "%-32s %12d %12s %10s  %s\n", name, base[name], "-", "-", "missing from current run"
        failed = 1
      }
    }

    if (failed) {
      printf "\nbench-compare: FAILED (threshold %s%%)\n", threshold
      exit 1
    }
    printf "\nbench-compare: OK (threshold %s%%)\n", threshold
  }
' "$BASELINE" "$CURRENT"
