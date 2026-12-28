"""Gate for the `check` job: every job must end the way its scope switch says.

Reads the `needs` context as JSON from the NEEDS variable. A job must succeed,
unless its switch is "false": then it must be skipped. Each switch comes from
the `design` job. A job whose result is missing, empty, failed or cancelled
fails the check, and so does a skip that the scope did not ask for.

When BASE_SHA is provided on a pull request, also evaluates the protected
check-path policy from the trusted sibling module `ci_protected_paths.py`.
"""

import importlib.util
import json
import os
from pathlib import Path
import sys

JOBS = {
    "design": None,
    "docs": None,
    "lint": "check",
    "typecheck": "check",
    "test": "check",
    "models": "models",
    "build": "check",
    "verify": "check",
    "addon": "addon",
    "uploader-macos": "uploader_macos",
    "nix": "nix",
    "e2e": "e2e",
}


def _load_policy_module():
    path = Path(__file__).resolve().with_name("ci_protected_paths.py")
    spec = importlib.util.spec_from_file_location("ci_protected_paths", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def table(needs):
    scope = needs.get("design", {}).get("outputs", {})
    for job, switch in JOBS.items():
        want = "skipped" if switch and scope.get(switch) == "false" else "success"
        yield job, needs.get(job, {}).get("result", "") or "missing", want


def problems(needs):
    return [job for job, got, want in table(needs) if got != want]


def parse_labels(raw):
    if not raw:
        return ()
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return ()
    if isinstance(parsed, list):
        return tuple(item for item in parsed if isinstance(item, str))
    return ()


def evaluate_judge(
    needs,
    base_sha="",
    head_sha="",
    labels=(),
    approval_sha="",
    require_approval=False,
    event_name="pull_request",
    cwd=None,
):
    failed_jobs = problems(needs)
    if not base_sha:
        return failed_jobs, None, []
    policy = _load_policy_module()
    entries = policy.diff_entries(base_sha, "HEAD", cwd=cwd)
    if entries is None:
        return failed_jobs, None, [f"could not read git diff against base commit {base_sha}"]
    report = policy.evaluate(entries, head_sha=head_sha, labels=labels, approval_sha=approval_sha)
    if event_name == "push":
        return failed_jobs, report, []
    scope = needs.get("design", {}).get("outputs", {})
    violations = policy.policy_violations(report, scope, require_approval=require_approval)
    return failed_jobs, report, violations


if __name__ == "__main__":
    needs = json.loads(os.environ["NEEDS"])
    for job, got, want in table(needs):
        print(f"{job}={got} (expected {want})")
    failed, report, violations = evaluate_judge(
        needs,
        base_sha=os.environ.get("BASE_SHA", "").strip(),
        head_sha=os.environ.get("HEAD_SHA", "").strip(),
        labels=parse_labels(os.environ.get("PR_LABELS", "")),
        approval_sha=os.environ.get("PROTECTED_APPROVAL_SHA", "").strip(),
        require_approval=os.environ.get("REQUIRE_PROTECTED_APPROVAL", "").strip().lower() == "true",
        event_name=os.environ.get("GITHUB_EVENT_NAME", "pull_request").strip() or "pull_request",
    )
    if report is not None and report.flagged:
        policy = _load_policy_module()
        summary = policy.format_summary(report)
        print(summary)
        summary_path = os.environ.get("GITHUB_STEP_SUMMARY", "").strip()
        if summary_path:
            with open(summary_path, "a", encoding="utf-8") as handle:
                handle.write(summary + "\n")
        if not report.approved:
            print(
                "::warning::Protected check paths or deleted tests detected; "
                "requires cross-family verification or SHA-bound approval."
            )
    errors = []
    if failed:
        errors.append(f"Not as expected: {', '.join(failed)}")
    errors.extend(violations)
    if errors:
        sys.exit(f"::error::{'; '.join(errors)}")
