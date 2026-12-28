import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from qa_nightly import render

SCRIPT = Path(__file__).with_name("qa_nightly.py")
STEP = Path(__file__).with_name("qa-step.sh")

ENV = {
    "GITHUB_SERVER_URL": "https://github.com",
    "GITHUB_REPOSITORY": "example/guild",
    "GITHUB_RUN_ID": "4242",
    "GITHUB_RUN_NUMBER": "88",
    "GITHUB_RUN_ATTEMPT": "1",
    "GITHUB_SHA": "0123456789abcdef0123456789abcdef01234567",
    "GITHUB_REF_NAME": "main",
}

SIM_FAILURE = """\
FAIL sim raid40_full              seed=1000088 step=2/500 action=[#2:loot_cycle item=Brutality Blade claims=7 mid_reload=false] err=addon/test/qa/sim.lua:497: duplicate_given_outbox: expected 1 given event
REPLAY lua addon/test/qa/run.lua 1000088 500 --profile raid40_full --stop-at 2 --sim-only
SHRINK 2 -> 1 steps (trials=1) indices=[2]
  #2:loot_cycle item=Brutality Blade claims=7 mid_reload=false
FAIL qa seed=1000088 steps=500 failures=1 cpu=0.60s
"""

SCENARIOS = ["raid40_idle_tick", "raid40_boss_combat"]


def perf_line(name, alloc=5.1, status="PASS", ui=0, cpu=2.3):
    return (f"{status} perf {name:<28} ops=300  alloc={alloc:.1f}/32B/frame ret=0.00/4KiB "
            f"frames=0/0 ui={ui}/100 cpu_p50={cpu:.1f}/25us/frame ({cpu:.1f}..{cpu:.1f})\n")


def perf_log(alloc=5.1, status="PASS"):
    return "".join(perf_line(n, alloc, status) for n in SCENARIOS) + "PASS qa seed=713941 steps=120 cpu=3.39s\n"


def make_logs(root, steps, logs):
    root.mkdir(parents=True, exist_ok=True)
    (root / "steps.tsv").write_text("".join(f"{n}\t{s}\t{c}\n" for n, s, c in steps))
    for name, text in logs.items():
        (root / f"{name}.log").write_text(text)


class SummaryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "logs"
        self.history = Path(self.tmp.name) / "history" / "perf.tsv"

    def summarize(self, env=None):
        return render(self.root, self.history, {**ENV, **(env or {})})

    def test_failed_simulation_hands_over_everything_needed_to_replay_it(self):
        make_logs(self.root, [("perf", 0, "lua run.lua --perf-only"), ("raid-1000088", 1, "lua addon/test/qa/run.lua 1000088 500 --sim-only")],
                  {"perf": perf_log(), "raid-1000088": SIM_FAILURE})
        text, code = self.summarize()
        self.assertEqual(code, 0)
        for expected in ["failed", "https://github.com/example/guild/actions/runs/4242", "0123456789abcdef0123456789abcdef01234567",
                         "Profile `raid40_full`", "seed `1000088`", "run of `500` steps", "step `2`",
                         "lua addon/test/qa/run.lua 1000088 500 --profile raid40_full --stop-at 2 --sim-only",
                         "#2:loot_cycle item=Brutality Blade", "(2 -> 1 steps)"]:
            self.assertIn(expected, text)

    def test_a_passing_run_has_no_handoff_and_still_records_performance(self):
        make_logs(self.root, [("perf", 0, "lua run.lua --perf-only")], {"perf": perf_log()})
        text, code = self.summarize()
        self.assertEqual(code, 0)
        self.assertIn("passed", text)
        self.assertNotIn("Failure handoff", text)
        self.assertIn("New frames / limit", text)
        for name in SCENARIOS:
            self.assertIn(f"`{name}`", text)
        self.assertEqual(len(self.history.read_text().splitlines()), 1 + len(SCENARIOS))

    def test_budget_failure_names_the_scenario_and_how_to_repeat_it(self):
        log = perf_log(alloc=40, status="FAIL") + "  BUDGET raid40_idle_tick: alloc=40.0 B/frame > budget 32.0\n"
        make_logs(self.root, [("perf", 1, "lua run.lua --perf-only")], {"perf": log})
        text, _ = self.summarize()
        self.assertIn("Budget failure in `raid40_idle_tick`", text)
        self.assertIn("lua addon/test/qa/run.lua --perf-only --perf-runs 5 --scenario raid40_idle_tick", text)

    def test_a_crash_without_replay_data_keeps_raw_output_out_of_the_summary(self):
        make_logs(self.root, [("mutations", 1, "sh addon/test/qa-mutations.sh")],
                  {"mutations": "".join(f"line {i}\n" for i in range(50))})
        text, _ = self.summarize()
        self.assertIn("The log has no replay data", text)
        self.assertIn("Check the failed step", text)
        self.assertNotIn("line 49", text)
        self.assertNotIn("line 20\n", text)

    def test_only_safe_text_reaches_the_summary(self):
        hostile = ("FAIL sim bad`profile seed=1 step=1/2 action=[a`b] err=" + "x" * 900 + "\n"
                   "REPLAY lua addon/test/qa/run.lua 1 2; curl evil\n")
        make_logs(self.root, [("raid-1", 1, "cmd")], {"raid-1": hostile})
        text, _ = self.summarize({"GITHUB_REF_NAME": "bad`\nbranch"})
        self.assertNotIn("curl", text)
        self.assertNotIn("x" * 400, text)
        self.assertNotIn("a`b", text)
        self.assertNotIn("bad`", text)

    def test_missing_scenario_rows_fail_a_passing_performance_step(self):
        make_logs(self.root, [("perf", 0, "lua run.lua --perf-only")], {"perf": "PASS qa seed=1 steps=1 cpu=1.00s\n"})
        text, code = self.summarize()
        self.assertEqual(code, 1)
        self.assertIn("no scenario rows", text)
        self.assertIn("Quartermaster nightly QA: failed", text)

    def test_no_steps_is_not_an_error(self):
        text, code = self.summarize()
        self.assertEqual(code, 0)
        self.assertIn("No QA step ran", text)

    def test_drift_is_flagged_from_deterministic_numbers_only(self):
        nights = [("perf", 0, "cmd")]
        for run in range(80, 87):
            make_logs(self.root, nights, {"perf": perf_log(alloc=5)})
            self.summarize({"GITHUB_RUN_NUMBER": str(run)})
        make_logs(self.root, nights, {"perf": perf_log(alloc=10).replace("cpu_p50=2.3", "cpu_p50=90.0")})
        text, code = self.summarize({"GITHUB_RUN_NUMBER": "88"})
        self.assertEqual(code, 0)
        self.assertIn("allocation is 16 points of budget above its 7-night median", text)
        self.assertNotIn("CPU is", text.split("**Watch:**")[1])

    def test_failed_scenarios_cannot_raise_the_baseline(self):
        for run in range(1, 8):
            failed = run > 3
            make_logs(self.root, [("perf", int(failed), "cmd")],
                      {"perf": perf_log(40, "FAIL") if failed else perf_log(5)})
            self.summarize({"GITHUB_RUN_NUMBER": str(run)})
        make_logs(self.root, [("perf", 0, "cmd")], {"perf": perf_log(31)})
        text, _ = self.summarize({"GITHUB_RUN_NUMBER": "8"})
        self.assertIn("allocation is 81 points of budget above its 3-night median", text)

    def test_a_repeat_of_the_same_run_replaces_its_rows(self):
        make_logs(self.root, [("perf", 0, "cmd")], {"perf": perf_log()})
        self.summarize()
        self.summarize()
        self.assertEqual(len(self.history.read_text().splitlines()), 1 + len(SCENARIOS))

    def test_a_corrupt_history_cannot_block_the_summary(self):
        self.history.parent.mkdir(parents=True)
        self.history.write_text("junk\nnot\ta\trow\n88\tabc\n"
                                "81\tabc\traid40_idle_tick\tPASS\t5\n"
                                "82\tabc\traid40_idle_tick\tPASS\tNaN\t0\t0\t0\t0\n"
                                "83\tabc\traid40_idle_tick\tPASS\t5\t0\t0\t0\tinf\n")
        make_logs(self.root, [("perf", 0, "cmd")], {"perf": perf_log()})
        _, code = self.summarize()
        self.assertEqual(code, 0)
        self.assertEqual(len(self.history.read_text().splitlines()), 1 + len(SCENARIOS))


class StepTests(unittest.TestCase):
    def run_step(self, root, *args):
        return subprocess.run(["sh", str(STEP), str(root), *args], capture_output=True, text=True)

    def test_step_keeps_output_and_the_exit_status_and_never_stops_the_caller(self):
        with tempfile.TemporaryDirectory() as tmp:
            ok = self.run_step(tmp, "good", "sh", "-c", "echo hello")
            bad = self.run_step(tmp, "bad", "sh", "-c", "echo broken >&2; exit 3")
            self.assertEqual((ok.returncode, bad.returncode), (0, 3))
            self.assertIn("broken", bad.stdout)
            self.assertEqual((Path(tmp) / "bad.log").read_text(), "broken\n")
            self.assertEqual((Path(tmp) / "steps.tsv").read_text().splitlines(),
                             ["good\t0\tsh -c echo hello", "bad\t3\tsh -c echo broken >&2; exit 3"])

    def test_step_rejects_a_name_that_could_leave_the_log_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(self.run_step(tmp, "../x", "true").returncode, 2)
            self.assertEqual(self.run_step(tmp).returncode, 2)

    def test_command_line_needs_one_log_folder(self):
        done = subprocess.run([sys.executable, str(SCRIPT)], capture_output=True, text=True)
        self.assertEqual(done.returncode, 2)


if __name__ == "__main__":
    unittest.main()
