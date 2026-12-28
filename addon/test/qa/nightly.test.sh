#!/bin/sh
# The nightly summary must read the real runner output. A deliberate fault must reach
# the handoff with data that replays it. Run in a shell with lua and python3.
set -eu
cd "$(dirname "$0")/../../.."
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
trap 'exit 1' HUP INT TERM

export GITHUB_SERVER_URL=https://github.com GITHUB_REPOSITORY=example/guild GITHUB_RUN_ID=4242
export GITHUB_RUN_NUMBER=88 GITHUB_RUN_ATTEMPT=1 GITHUB_REF_NAME=main
GITHUB_SHA=0123456789abcdef0123456789abcdef01234567
export GITHUB_SHA

fail() {
    echo "$1" >&2
    exit 1
}
must_fail() {
    if "$@" >/dev/null 2>&1; then fail "A step that must fail passed: $*"; fi
}
step() {
    sh .github/scripts/qa-step.sh "$@" >/dev/null 2>&1
}
summarize() {
    python3 .github/scripts/qa_nightly.py "$@"
}
has() {
    grep -Fq -- "$2" "$1" || { cat "$1" >&2; fail "The summary lacks: $2"; }
}

# Check the clean run before the raid fault adds a failed step.
logs=$scratch/fault
step "$logs" perf lua addon/test/qa/run.lua --perf-only --perf-runs 1
summarize "$logs" >"$scratch/clean.md"
has "$scratch/clean.md" 'Quartermaster nightly QA: passed'
if grep -Fq 'Failure handoff' "$scratch/clean.md"; then fail "A clean run has a handoff"; fi
must_fail sh .github/scripts/qa-step.sh "$logs" raid-713941 lua addon/test/qa/run.lua 713941 30 --control double_given
summarize "$logs" --history "$scratch/history.tsv" >"$scratch/fault.md"
has "$scratch/fault.md" 'Quartermaster nightly QA: failed'
has "$scratch/fault.md" 'https://github.com/example/guild/actions/runs/4242'
has "$scratch/fault.md" "$GITHUB_SHA"
has "$scratch/fault.md" "Profile \`raid40_full\`, seed \`713941\`, run of \`30\` steps, failed at step \`2\`"
has "$scratch/fault.md" 'duplicate_given_outbox:'

# The handoff replay command repeats the same failure.
set -- lua addon/test/qa/run.lua 713941 30 --profile raid40_full --stop-at 2 --sim-only --control double_given
grep -Fxq -- "$*" "$scratch/fault.md" || fail "The summary has no replay command"
if "$@" >"$scratch/replay.log" 2>&1; then fail "The replay command passed"; fi
grep -Fq 'step=2/2 ' "$scratch/replay.log"
grep -Fq 'duplicate_given_outbox:' "$scratch/replay.log"

# Every performance scenario reaches the table and the history.
scenarios=$(lua -e 'for _, s in ipairs(dofile("addon/test/qa/perf.lua").SCENARIOS) do print(s.name) end')
[ -n "$scenarios" ] || fail "No performance scenarios found"
count=0
for name in $scenarios; do
    has "$scratch/fault.md" "| \`$name\` |"
    grep -q "	$name	" "$scratch/history.tsv" || fail "The history lacks $name"
    count=$((count + 1))
done
[ "$(grep -c '	PASS	\|	ADVISORY	' "$scratch/history.tsv")" -eq "$count" ] || fail "The history has the wrong number of rows"

# A budget fault names its scenario and how to repeat it.
logs=$scratch/budget
must_fail sh .github/scripts/qa-step.sh "$logs" perf lua addon/test/qa/run.lua --perf-only --perf-runs 1 --control alloc_spike
summarize "$logs" >"$scratch/budget.md"
has "$scratch/budget.md" "Budget failure in \`raid40_idle_tick\`"
has "$scratch/budget.md" '--perf-only --perf-runs 5 --scenario raid40_idle_tick'

echo "Detected the nightly handoff and performance rows"
