#!/usr/bin/env python3
"""Write the nightly Quartermaster QA summary as Markdown.

Usage: qa_nightly.py LOG_DIR [--history FILE]

LOG_DIR holds the logs and steps.tsv that qa-step.sh wrote. The summary names
each failed step with the run, commit, seed, profile, step count and replay
command. It also shows the performance scenarios beside their recent
history, so slow drift is visible. The history file is a small TSV of numbers.

Only the synthetic QA runner output is read, and only known line shapes are
copied. CPU time is shown but never fails a run.
"""
import math
import os
import re
import statistics
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import NamedTuple

LINE_LIMIT = 300
KEEP_NIGHTS = 60
BASELINE_NIGHTS = 7
MIN_BASELINE = 3
DRIFT_POINTS = 10

SIM_FAIL = re.compile(r"^FAIL sim (\S+)\s+seed=(\d+) step=(\d+)/(\d+) action=\[(.*)\] err=(.*)$")
REPLAY = re.compile(r"^REPLAY (lua addon/test/qa/run\.lua(?: [A-Za-z0-9_.-]+)*)$")
SHRINK = re.compile(r"^SHRINK (\d+) -> (\d+) steps")
BUDGET = re.compile(r"^  BUDGET (\w+): (.*)$")
PERF = re.compile(
    r"^(PASS|ADVISORY|FAIL) perf (\w+)\s+ops=\d+\s+alloc=([\d.]+)/(\d+)B/(\w+) "
    r"ret=([\d.]+)/(\d+)KiB frames=(\d+)/(\d+) ui=(\d+)/(\d+) "
    r"cpu_p50=([\d.]+)/(\d+)us/\w+ \(([\d.]+)\.\.([\d.]+)\)$"
)
HISTORY_HEADER = "run\tsha\tscenario\tstatus\talloc\tretained\tframes\tui\tcpu"


class Step(NamedTuple):
    name: str
    status: int
    command: str


class PerfRow(NamedTuple):
    name: str
    status: str
    unit: str
    alloc: float
    alloc_max: int
    retained: float
    retained_max: int
    frames: int
    frames_max: int
    ui: int
    ui_max: int
    cpu: float
    cpu_advisory: int


@dataclass
class SimFailure:
    profile: str
    seed: int
    step: int
    total: int
    action: str
    error: str
    replay: str = ""
    shrunk: str = ""
    shrunk_actions: list = field(default_factory=list)


def clean(text, limit=LINE_LIMIT):
    text = "".join(c if c.isprintable() else "?" for c in text.replace("`", "'"))
    return text if len(text) <= limit else text[: limit - 1] + "…"


def read_steps(log_dir):
    path = log_dir / "steps.tsv"
    if not path.is_file():
        return None
    steps = []
    for line in path.read_text(errors="replace").splitlines():
        parts = line.split("\t", 2)
        if len(parts) == 3 and parts[1].isdigit():
            steps.append(Step(parts[0], int(parts[1]), parts[2]))
    return steps


def read_log(log_dir, name):
    path = log_dir / f"{name}.log"
    return path.read_text(errors="replace").splitlines() if path.is_file() else []


def sim_failures(lines):
    found = []
    for line in lines:
        if m := SIM_FAIL.match(line):
            found.append(SimFailure(m[1], int(m[2]), int(m[3]), int(m[4]), m[5], m[6]))
        elif not found:
            continue
        elif m := REPLAY.match(line):
            found[-1].replay = m[1]
        elif m := SHRINK.match(line):
            found[-1].shrunk = f"{m[1]} -> {m[2]} steps"
        elif found[-1].shrunk and line.startswith("  ") and not line.startswith(("  BUDGET", "  ADVISORY")):
            found[-1].shrunk_actions.append(line.strip())
    return found


def perf_rows(lines):
    rows = []
    for line in lines:
        if m := PERF.match(line):
            rows.append(PerfRow(m[2], m[1], m[5], float(m[3]), int(m[4]), float(m[6]), int(m[7]),
                                int(m[8]), int(m[9]), int(m[10]), int(m[11]), float(m[12]), int(m[13])))
    return rows


def budget_failures(lines):
    return [(m[1], m[2]) for line in lines if (m := BUDGET.match(line))]


def fence(lines):
    return ["```", *[clean(line) for line in lines], "```"]


def handoff(step, lines):
    out = [f"#### `{clean(step.name)}` failed with exit {step.status}", "",
           f"Command: `{clean(step.command)}`", ""]
    sims = sim_failures(lines)
    budgets = budget_failures(lines)
    for f in sims:
        out += [f"- Profile `{clean(f.profile, 40)}`, seed `{f.seed}`, run of `{f.total}` steps, failed at step `{f.step}`.",
                f"  Action: `{clean(f.action)}`", f"  Error: `{clean(f.error)}`"]
    if sims:
        out += ["", "Replay at this commit, in `nix develop .#addon` at the repository root:", ""]
        out += fence([f.replay or "(no replay line in the log)" for f in sims])
        for f in sims:
            if f.shrunk_actions:
                out += ["", f"Reduced failing sequence for `{clean(f.profile, 40)}` ({f.shrunk}):", ""]
                out += fence(f.shrunk_actions)
    for name, message in budgets:
        out += [f"- Budget failure in `{name}`: `{clean(message)}`"]
    if budgets:
        out += ["", "Repeat one scenario at this commit:", ""]
        out += fence(sorted({f"lua addon/test/qa/run.lua --perf-only --perf-runs 5 --scenario {n}" for n, _ in budgets}))
    if not sims and not budgets:
        out.append("The log has no replay data. Check the failed step in the run log.")
    return out + [""]


def read_history(path):
    rows = {}
    if not path or not path.is_file():
        return rows
    for line in path.read_text(errors="replace").splitlines()[1:]:
        parts = line.split("\t")
        if len(parts) != 9:
            continue
        try:
            run, sha, name, status = int(parts[0]), parts[1], parts[2], parts[3]
            values = [float(v) for v in parts[4:9]]
        except ValueError:
            continue
        if all(math.isfinite(value) and value >= 0 for value in values):
            rows.setdefault(name, []).append((run, sha, status, *values))
    return rows


def write_history(path, history, run, sha, rows):
    for row in rows:
        kept = [h for h in history.get(row.name, []) if h[0] != run]
        kept.append((run, sha, row.status, row.alloc, row.retained, row.frames, row.ui, row.cpu))
        history[row.name] = kept[-KEEP_NIGHTS:]
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = [HISTORY_HEADER]
    for name in sorted(history):
        for run_number, commit, status, *values in history[name]:
            lines.append("\t".join([str(run_number), commit, name, status, *[f"{v:g}" for v in values]]))
    path.write_text("\n".join(lines) + "\n")


def points(value, base, budget):
    return round(100 * (value - base) / budget) if budget else 0


def perf_table(rows, history, run):
    out = ["| Scenario | Result | Allocation | Retained | New frames / limit | UI operations | CPU, advisory |", "|---|---|---|---|---|---|---|"]
    watch = []
    for r in rows:
        before = [h for h in history.get(r.name, []) if h[0] < run and h[2] in ("PASS", "ADVISORY")][-BASELINE_NIGHTS:]
        enough = len(before) >= MIN_BASELINE

        def base(index):
            return statistics.median(h[index] for h in before)

        def cell(label, value, limit, index, unit, digits=1):
            used = round(100 * value / limit) if limit else 0
            moved = ""
            if enough:
                pts = points(value, base(index), limit)
                moved = f", {pts:+d} pt"
                if pts >= DRIFT_POINTS:
                    watch.append(f"`{r.name}` {label} is {pts} points of budget above its {len(before)}-night median.")
            return f"{value:,.{digits}f} {unit} ({used}%{moved})"

        cpu_moved = ""
        if enough and base(7) > 0:
            cpu_moved = f", {round(100 * (r.cpu - base(7)) / base(7)):+d}%"
        out.append("| " + " | ".join([
            f"`{r.name}`", r.status,
            cell("allocation", r.alloc, r.alloc_max, 3, f"B/{r.unit}"),
            cell("retained memory", r.retained, r.retained_max, 4, "KiB"),
            f"{r.frames} / {r.frames_max}",
            cell("UI operations", r.ui, r.ui_max, 6, "ops", 0),
            f"{r.cpu:,.1f} µs/{r.unit} ({round(100 * r.cpu / r.cpu_advisory) if r.cpu_advisory else 0}%{cpu_moved})",
        ]) + " |")
    nights = max((len([h for h in history.get(r.name, []) if h[0] != run]) for r in rows), default=0)
    note = [f"Percent is the share of the budget. Change is in points of budget against the median of up to "
            f"{BASELINE_NIGHTS} earlier nights without a scenario failure, shown from {MIN_BASELINE} nights. CPU change is relative and never fails a run."]
    if nights < MIN_BASELINE:
        note.append(f"Earlier nights in the history: {nights}. Trends start at {MIN_BASELINE}.")
    elif watch:
        note += ["", "**Watch:**"] + [f"- {w}" for w in watch]
    else:
        note.append(f"No scenario is {DRIFT_POINTS} points of budget above its earlier median.")
    return out + [""] + note


def render(log_dir, history_path, env):
    run_number = int(env.get("GITHUB_RUN_NUMBER", "0") or 0)
    sha = clean(env.get("GITHUB_SHA", "unknown"), 40)
    url = "{}/{}/actions/runs/{}".format(
        clean(env.get("GITHUB_SERVER_URL", "https://github.com"), 100),
        clean(env.get("GITHUB_REPOSITORY", "unknown"), 100), clean(env.get("GITHUB_RUN_ID", "0"), 20))
    steps = read_steps(log_dir)
    if not steps:
        return "## Quartermaster nightly QA\n\nNo QA step ran. Read the job log.\n", 0

    failed = [s for s in steps if s.status != 0]
    out = [f"## Quartermaster nightly QA: {'failed' if failed else 'passed'}", "",
           "| | |", "|---|---|",
           f"| Run | [{run_number}, attempt {clean(env.get('GITHUB_RUN_ATTEMPT', '1'), 10)}]({url}) |",
           f"| Commit | `{sha}` |", f"| Branch | `{clean(env.get('GITHUB_REF_NAME', 'unknown'), 100)}` |", "",
           "| Step | Result | Command |", "|---|---|---|"]
    out += [f"| `{clean(s.name)}` | {'fail' if s.status else 'pass'} | `{clean(s.command)}` |" for s in steps]
    out.append("")

    code = 0
    perf = next((s for s in steps if s.name == "perf"), None)
    perf_lines = read_log(log_dir, "perf") if perf else []
    rows = perf_rows(perf_lines)
    if failed:
        out += ["### Failure handoff", "",
                "Use the replay commands below at this commit. The data is synthetic. Do not add raw reports or live data to a ticket.", ""]
        for s in failed:
            out += handoff(s, read_log(log_dir, s.name))
    if perf and rows:
        history = read_history(history_path)
        out += ["### Performance", "", *perf_table(rows, history, run_number), ""]
        if history_path:
            write_history(history_path, history, run_number, sha[:12], rows)
    elif perf and perf.status == 0:
        out += ["### Performance", "",
                "The performance step passed but its log has no scenario rows. The runner output changed. Fix `qa_nightly.py`.", ""]
        out[0] = "## Quartermaster nightly QA: failed"
        code = 1
    return "\n".join(out), code


def main(argv):
    args = argv[1:]
    history = None
    if "--history" in args:
        i = args.index("--history")
        history = Path(args[i + 1]) if i + 1 < len(args) else None
        del args[i : i + 2]
    if len(args) != 1 or (history is None and "--history" in argv):
        print("Usage: qa_nightly.py LOG_DIR [--history FILE]", file=sys.stderr)
        return 2
    text, code = render(Path(args[0]), history, os.environ)
    print(text)
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv))
