"""Policy check for protected check paths and deleted test files.

Flags pull requests that modify CI workflows, CI scripts, lint/typecheck/
architecture configs, verification specs, doc checks, or delete test files.
Ensures those changes are visible in the merge-judge summary, validates
SHA-bound approval markers, and prevents silent skipping of required jobs.
"""

from dataclasses import dataclass
import fnmatch
import posixpath
import subprocess

PROTECTED_PREFIXES = (
    ".github/workflows/",
    ".github/scripts/",
    "tools/oxlint/",
    "tools/architecture/",
    "tools/lifecycle-models/",
    "tools/infra-contract/",
    "tools/conformance/",
    "verify/",
)

PROTECTED_EXACT = frozenset({
    "oxlint.config.ts",
    "scripts/check-docs.ts",
    "scripts/public-hygiene.ts",
    "scripts/public-hygiene.test.ts",
    "scripts/quick.ts",
    "scripts/install-hooks.ts",
    "apps/bot/test/lifecycle-table-coverage.test.ts",
})

CI_CONTROL_PREFIXES = (
    ".github/workflows/",
    ".github/scripts/",
)

TEST_FILE_PATTERNS = (
    "*.test.*",
    "*.e2e.*",
    "*_test.go",
    "test_*.py",
    "*.spec.*",
    "*.spock",
    "*.tla.ts",
)

APPROVAL_LABEL_PREFIX = "protected-approved:"
HEX_CHARS = frozenset("0123456789abcdef")


@dataclass(frozen=True)
class DiffEntry:
    status: str
    path: str


@dataclass(frozen=True)
class PolicyReport:
    protected_paths: tuple[str, ...]
    deleted_tests: tuple[str, ...]
    required_switches: tuple[str, ...]
    head_sha: str
    approved: bool
    approval_source: str

    @property
    def flagged(self) -> bool:
        return bool(self.protected_paths or self.deleted_tests)


def is_protected_path(path: str) -> bool:
    if path in PROTECTED_EXACT:
        return True
    if any(path.startswith(prefix) for prefix in PROTECTED_PREFIXES):
        return True
    return fnmatch.fnmatch(posixpath.basename(path), "tsconfig*.json")


def is_test_file(path: str) -> bool:
    base = posixpath.basename(path)
    return any(fnmatch.fnmatch(base, pattern) for pattern in TEST_FILE_PATTERNS)


def parse_name_status(raw: bytes) -> list[DiffEntry]:
    tokens = [token.decode("utf-8", errors="surrogateescape") for token in raw.split(b"\0") if token]
    entries: list[DiffEntry] = []
    index = 0
    while index < len(tokens):
        status = tokens[index]
        code = status[:1]
        if code in ("R", "C") and index + 2 < len(tokens):
            entries.append(DiffEntry(status="D", path=tokens[index + 1]))
            entries.append(DiffEntry(status="A", path=tokens[index + 2]))
            index += 3
        elif index + 1 < len(tokens):
            entries.append(DiffEntry(status=code, path=tokens[index + 1]))
            index += 2
        else:
            break
    return entries


def diff_entries(base: str, head: str = "HEAD", cwd: str | None = None) -> list[DiffEntry] | None:
    done = subprocess.run(
        ["git", "diff", "--name-status", "--no-renames", "-z", base, head],
        cwd=cwd,
        stdout=subprocess.PIPE,
    )
    if done.returncode != 0:
        return None
    return parse_name_status(done.stdout)


def _matches_sha(head_sha: str, token: str) -> bool:
    if len(token) < 7 or not head_sha:
        return False
    if any(char not in HEX_CHARS for char in token):
        return False
    return head_sha.startswith(token)


def check_sha_approval(head_sha: str, labels=(), approval_sha: str = "") -> tuple[bool, str]:
    normalized_head = head_sha.strip().lower()
    if not normalized_head:
        return False, ""
    normalized_env = approval_sha.strip().lower()
    if normalized_env and _matches_sha(normalized_head, normalized_env):
        return True, f"env:{normalized_env}"
    for label in labels:
        if not isinstance(label, str) or not label.startswith(APPROVAL_LABEL_PREFIX):
            continue
        token = label[len(APPROVAL_LABEL_PREFIX):].strip().lower()
        if _matches_sha(normalized_head, token):
            return True, f"label:{label}"
    return False, ""


def evaluate(entries, head_sha: str = "", labels=(), approval_sha: str = "") -> PolicyReport:
    protected = sorted({entry.path for entry in entries if is_protected_path(entry.path)})
    deleted_tests = sorted({
        entry.path for entry in entries
        if entry.status == "D" and is_test_file(entry.path)
    })
    required: list[str] = []
    if protected or deleted_tests:
        required.append("check")
    if any(path.startswith(CI_CONTROL_PREFIXES) for path in protected):
        required.extend(("addon", "nix"))
    approved, approval_source = check_sha_approval(head_sha, labels=labels, approval_sha=approval_sha)
    return PolicyReport(
        protected_paths=tuple(protected),
        deleted_tests=tuple(deleted_tests),
        required_switches=tuple(required),
        head_sha=head_sha.strip().lower(),
        approved=approved,
        approval_source=approval_source,
    )


def policy_violations(report: PolicyReport, scope: dict, require_approval: bool = False) -> list[str]:
    violations: list[str] = []
    for switch in report.required_switches:
        actual = scope.get(switch)
        if actual != "true":
            violations.append(
                f"protected change cannot skip required scope switch '{switch}' (got {actual or 'missing'})"
            )
    if require_approval and report.flagged and not report.approved:
        short_sha = report.head_sha[:12] if report.head_sha else "HEAD"
        violations.append(
            f"protected change requires SHA-bound approval for {short_sha} "
            f"(label '{APPROVAL_LABEL_PREFIX}{short_sha}' or cross-family verification)"
        )
    return violations


def format_summary(report: PolicyReport) -> str:
    short_sha = report.head_sha[:12] if report.head_sha else "HEAD"
    lines = ["### Protected Check-Path Policy", ""]
    if report.protected_paths:
        lines.append("Protected check paths modified:")
        lines.extend(f"- `{path}`" for path in report.protected_paths)
        lines.append("")
    if report.deleted_tests:
        lines.append("Deleted test files:")
        lines.extend(f"- `{path}`" for path in report.deleted_tests)
        lines.append("")
    lines.append(f"Required non-skippable scope switches: `{', '.join(report.required_switches)}`")
    if report.approved:
        lines.append(f"SHA-bound approval for `{short_sha}`: verified (`{report.approval_source}`)")
    else:
        lines.append(
            f"SHA-bound approval for `{short_sha}`: not present "
            f"(requires cross-family verification or label `{APPROVAL_LABEL_PREFIX}{short_sha}`)"
        )
    lines.append("")
    return "\n".join(lines)
