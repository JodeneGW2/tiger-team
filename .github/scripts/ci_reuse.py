"""Turn off the switches of a push to main that a green pull request run already proved.

Prints "<switch>=false" for each proved switch and nothing for the rest, so a
lookup that fails or finds no proof leaves the full run in place.

A pull request run proves a switch when all of these are true:

  - it is a successful ci.yml run of the last seven days;
  - it checked out the same file tree as HEAD. That is the tree of the merge
    that it tested, not of the pull request head;
  - only documentation differs between its base and the deployed commit. The
    lint ratchet and the choice of jobs compare with the base, and a full run
    here compares with the deployed commit;
  - every job of the switch ended with success. A job that the pull request
    skipped is not proved, so main still runs it.

The `check` job of each run records the tree and the base in the name of a
step.

GitHub's own run records are the only source; no job can upload a proof.
Needs GH_TOKEN and GITHUB_REPOSITORY.
"""

import datetime
import os
import re
import subprocess
import sys

from ci_check import JOBS
from ci_scope import changed_paths, classify, option
from last_deployed import api

DAYS = 7
PROOF = re.compile(r"Proof: tree ([0-9a-f]+), base ([0-9a-f]+)")


def git(*args):
    return subprocess.run(["git", *args], stdout=subprocess.PIPE, text=True, check=True).stdout.strip()


def only_docs_differ(deployed, base):
    # classify() turns every switch on for an empty list, so an unreadable diff is not a proof.
    return deployed == base or not any(classify(changed_paths(deployed, base)).values())


def proved_switches(jobs, tree, deployed):
    steps = [step["name"] for job in jobs if job["name"] == "check" for step in job["steps"]]
    proof = next(filter(None, map(PROOF.fullmatch, steps)), None)
    if not proof or proof.group(1) != tree or not only_docs_differ(deployed, proof[2]):
        return []
    by_switch = {}
    for name, switch in JOBS.items():
        if switch:
            by_switch.setdefault(switch, []).append(name)

    def passed(name):
        results = [job["conclusion"] for job in jobs if job["name"] == name or job["name"].startswith(f"{name} (")]
        return bool(results) and set(results) == {"success"}

    return [switch for switch, names in by_switch.items() if all(map(passed, names))]


def find(repo, deployed):
    if not deployed:
        return None, []
    tree = git("rev-parse", "HEAD^{tree}")
    since = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=DAYS)).strftime("%Y-%m-%d")
    query = f"event=pull_request&status=success&created=%3E%3D{since}&per_page=100"
    for run in api(f"repos/{repo}/actions/workflows/ci.yml/runs?{query}")["workflow_runs"]:
        # An up-to-date head has the tree of its merge. This only saves lookups; the step name is the proof.
        if not run["head_commit"] or run["head_commit"]["tree_id"] != tree:
            continue
        page = api(f"repos/{repo}/actions/runs/{run['id']}/jobs?per_page=100")
        if page["total_count"] > len(page["jobs"]):
            continue
        proved = proved_switches(page["jobs"], tree, deployed)
        if proved:
            return run["id"], proved
    return None, []


if __name__ == "__main__":
    try:
        run, proved = find(os.environ["GITHUB_REPOSITORY"], option("--deployed"))
    except Exception as error:  # Any fault here must mean the full run, not a failed design job.
        print(f"::warning::The search for a green pull request run failed: {error}", file=sys.stderr)
        run, proved = None, []
    if run is None:
        print("No green pull request run of these files; every job runs.", file=sys.stderr)
    else:
        print(f"Run {run} already passed these files: {', '.join(proved)}", file=sys.stderr)
    for switch in proved:
        print(f"{switch}=false")
