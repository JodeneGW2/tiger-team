#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
cleanup_script="${script_dir}/safe-worktree-cleanup.sh"

if [[ ! -x "$cleanup_script" ]]; then
  printf 'FAIL: cleanup script is not executable: %s\n' "$cleanup_script" >&2
  exit 1
fi

tmp_root="$(mktemp -d)"
cleanup_tmp() {
  rm -rf -- "$tmp_root"
}
trap cleanup_tmp EXIT

pass_count=0

pass() {
  pass_count=$((pass_count + 1))
  printf 'PASS: %s\n' "$1"
}

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    printf 'Expected output to contain: %s\n' "$needle" >&2
    printf 'Actual output:\n%s\n' "$haystack" >&2
    fail "$label"
  fi
}

assert_not_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    printf 'Expected output NOT to contain: %s\n' "$needle" >&2
    printf 'Actual output:\n%s\n' "$haystack" >&2
    fail "$label"
  fi
}

assert_dir_exists() {
  local path="$1"
  local label="$2"
  if [[ ! -d "$path" ]]; then
    fail "${label} (missing directory: ${path})"
  fi
}

assert_dir_missing() {
  local path="$1"
  local label="$2"
  if [[ -d "$path" ]]; then
    fail "${label} (directory still exists: ${path})"
  fi
}

assert_branch_exists() {
  local repo="$1"
  local branch="$2"
  local label="$3"
  if ! git -C "$repo" show-ref --verify --quiet "refs/heads/${branch}"; then
    fail "${label} (missing branch: ${branch})"
  fi
}

assert_branch_missing() {
  local repo="$1"
  local branch="$2"
  local label="$3"
  if git -C "$repo" show-ref --verify --quiet "refs/heads/${branch}"; then
    fail "${label} (branch still exists: ${branch})"
  fi
}

# Build an isolated bare origin and primary checkout.
origin_repo="${tmp_root}/origin.git"
primary_repo="${tmp_root}/primary"
git init --bare --initial-branch=main "$origin_repo" >/dev/null
git clone "$origin_repo" "$primary_repo" >/dev/null 2>&1
git -C "$primary_repo" config user.name "Test Runner"
git -C "$primary_repo" config user.email "test@example.invalid"

printf 'initial\n' > "${primary_repo}/README.txt"
git -C "$primary_repo" add README.txt
git -C "$primary_repo" commit -m "initial commit" >/dev/null
git -C "$primary_repo" push -u origin main >/dev/null 2>&1

# Create protected branches at the same merged commit.
git -C "$primary_repo" branch master main
git -C "$primary_repo" branch production main

# 1. Clean merged worktree + branch.
wt_merged="${tmp_root}/wt-merged"
git -C "$primary_repo" worktree add -b feat/merged "$wt_merged" main >/dev/null 2>&1

# 2. Clean merged standalone branch (no worktree).
git -C "$primary_repo" branch feat/merged-only main

# 3. Dirty worktree with modified tracked file.
wt_dirty_mod="${tmp_root}/wt-dirty-mod"
git -C "$primary_repo" worktree add -b feat/dirty-mod "$wt_dirty_mod" main >/dev/null 2>&1
printf 'modified\n' >> "${wt_dirty_mod}/README.txt"

# 4. Dirty worktree with untracked file.
wt_dirty_untracked="${tmp_root}/wt-dirty-untracked"
git -C "$primary_repo" worktree add -b feat/dirty-untracked "$wt_dirty_untracked" main >/dev/null 2>&1
printf 'untracked\n' > "${wt_dirty_untracked}/scratch.txt"

# 5. Unmerged worktree + branch (recent commit).
wt_unmerged="${tmp_root}/wt-unmerged"
git -C "$primary_repo" worktree add -b feat/unmerged "$wt_unmerged" main >/dev/null 2>&1
printf 'wip\n' > "${wt_unmerged}/wip.txt"
git -C "$wt_unmerged" add wip.txt
git -C "$wt_unmerged" commit -m "unmerged work" >/dev/null

# 6. Stale unmerged branch (> 7 days old, 10 days ago).
stale_epoch="$(( $(date +%s) - 10 * 86400 ))"
stale_date="${stale_epoch} +0000"
wt_stale="${tmp_root}/wt-stale-temp"
git -C "$primary_repo" worktree add -b feat/stale-unmerged "$wt_stale" main >/dev/null 2>&1
printf 'old wip\n' > "${wt_stale}/old.txt"
git -C "$wt_stale" add old.txt
GIT_AUTHOR_DATE="$stale_date" GIT_COMMITTER_DATE="$stale_date" \
  git -C "$wt_stale" commit -m "old unmerged work" >/dev/null
git -C "$primary_repo" worktree remove "$wt_stale"

# 7. Clean merged worktree from which caller invokes --repo "$primary_repo".
wt_caller="${tmp_root}/wt-caller"
git -C "$primary_repo" worktree add -b feat/caller-checkout "$wt_caller" main >/dev/null 2>&1

# 9. Worktrees with spaces in their paths (one clean merged, one dirty).
wt_spaces_clean="${tmp_root}/wt with spaces clean"
git -C "$primary_repo" worktree add -b feat/spaces-clean "$wt_spaces_clean" main >/dev/null 2>&1
wt_spaces_dirty="${tmp_root}/wt with spaces dirty"
git -C "$primary_repo" worktree add -b feat/spaces-dirty "$wt_spaces_dirty" main >/dev/null 2>&1
printf 'dirty\n' > "${wt_spaces_dirty}/untracked.txt"

# 10. Protected branch checked out in a linked worktree.
wt_protected="${tmp_root}/wt-protected-prod"
git -C "$primary_repo" worktree add "$wt_protected" production >/dev/null 2>&1

# 11. Ambiguous refnames: tag `foo`, merged branch `foo`, and unmerged branch `heads/foo`.
git -C "$primary_repo" tag foo main
git -C "$primary_repo" branch foo main
wt_heads_foo="${tmp_root}/wt-heads-foo-temp"
git -C "$primary_repo" worktree add -b heads/foo "$wt_heads_foo" main >/dev/null 2>&1
printf 'unmerged heads/foo\n' > "${wt_heads_foo}/heads-foo.txt"
git -C "$wt_heads_foo" add heads-foo.txt
git -C "$wt_heads_foo" commit -m "unmerged heads/foo" >/dev/null
git -C "$primary_repo" worktree remove "$wt_heads_foo"

# Default invocation must be dry-run and delete nothing.
dry_out="$("$cleanup_script" --repo "$primary_repo")"
assert_contains "$dry_out" "Mode:       DRY-RUN" "default mode is DRY-RUN"
assert_contains "$dry_out" "WOULD REMOVE: worktree ${wt_merged}" "dry-run reports merged worktree"
assert_contains "$dry_out" "WOULD REMOVE: worktree ${wt_spaces_clean}" "dry-run reports merged worktree with spaces"
assert_contains "$dry_out" "SKIPPED (dirty): worktree ${wt_spaces_dirty}" "dry-run skips dirty worktree with spaces"
assert_contains "$dry_out" "SKIPPED (protected): worktree ${wt_protected}" "dry-run skips linked worktree on protected branch"
assert_contains "$dry_out" "WOULD REMOVE: branch feat/merged" "dry-run reports merged worktree branch"
assert_contains "$dry_out" "WOULD REMOVE: branch feat/merged-only" "dry-run reports standalone merged branch"
assert_contains "$dry_out" "WOULD REMOVE: branch foo" "dry-run reports merged branch foo unambiguously"
assert_contains "$dry_out" "SKIPPED (unmerged): branch heads/foo" "dry-run skips unmerged branch heads/foo"
assert_contains "$dry_out" "SKIPPED (dirty): worktree ${wt_dirty_mod}" "dry-run skips modified worktree"
assert_contains "$dry_out" "SKIPPED (dirty): worktree ${wt_dirty_untracked}" "dry-run skips untracked worktree"
assert_contains "$dry_out" "SKIPPED (unmerged): worktree ${wt_unmerged}" "dry-run skips unmerged worktree"
assert_contains "$dry_out" "SKIPPED (protected): branch main" "dry-run skips protected main"
assert_contains "$dry_out" "SKIPPED (protected): branch master" "dry-run skips protected master"
assert_contains "$dry_out" "SKIPPED (protected): branch production" "dry-run skips protected production"
assert_contains "$dry_out" "STALE UNMERGED (>7d): branch feat/stale-unmerged" "dry-run reports stale unmerged branch"
assert_dir_exists "$wt_merged" "dry-run keeps merged worktree"
assert_dir_exists "$wt_spaces_clean" "dry-run keeps merged worktree with spaces"
assert_branch_exists "$primary_repo" "feat/merged" "dry-run keeps merged branch"
assert_branch_exists "$primary_repo" "feat/merged-only" "dry-run keeps standalone merged branch"
assert_branch_exists "$primary_repo" "foo" "dry-run keeps merged branch foo"
pass "default dry-run reports accurately and preserves everything"

# Running --apply from inside wt_caller with --repo primary_repo must protect wt_caller AND primary_repo.
apply_from_caller_out="$(cd "$wt_caller" && "$cleanup_script" --apply --repo "$primary_repo" --stale-days 7)"
assert_contains "$apply_from_caller_out" "SKIPPED (current): worktree ${wt_caller}" "caller checkout skipped even with --repo primary"
assert_contains "$apply_from_caller_out" "SKIPPED (primary): worktree ${primary_repo}" "primary worktree skipped"
assert_contains "$apply_from_caller_out" "SKIPPED (protected): worktree ${wt_protected}" "protected linked worktree skipped on apply"
assert_contains "$apply_from_caller_out" "REMOVED: worktree ${wt_spaces_clean}" "clean merged worktree with spaces removed"
assert_contains "$apply_from_caller_out" "SKIPPED (dirty): worktree ${wt_spaces_dirty}" "dirty worktree with spaces skipped on apply"
assert_contains "$apply_from_caller_out" "REMOVED: branch foo" "merged branch foo removed despite tag foo"
assert_contains "$apply_from_caller_out" "SKIPPED (unmerged): branch heads/foo" "unmerged branch heads/foo preserved"

assert_dir_exists "$wt_caller" "caller checkout preserved when invoked with --repo primary"
assert_branch_exists "$primary_repo" "feat/caller-checkout" "caller branch preserved when invoked with --repo primary"
assert_dir_exists "$wt_protected" "protected linked worktree preserved"
assert_dir_missing "$wt_spaces_clean" "clean merged worktree with spaces removed on apply"
assert_branch_missing "$primary_repo" "feat/spaces-clean" "clean merged spaces branch removed on apply"
assert_dir_exists "$wt_spaces_dirty" "dirty worktree with spaces preserved"
assert_branch_exists "$primary_repo" "feat/spaces-dirty" "dirty spaces branch preserved"
assert_branch_missing "$primary_repo" "foo" "merged branch foo removed"
assert_branch_exists "$primary_repo" "heads/foo" "unmerged branch heads/foo preserved"
if ! git -C "$primary_repo" show-ref --verify --quiet refs/tags/foo; then
  fail "tag foo preserved"
fi
pass "caller checkout with --repo primary, paths with spaces, protected linked worktree, and ambiguous tag/branch names handled safely"

# Running --apply with --repo wt_current must protect BOTH wt_current (current) and primary_repo (primary).
wt_current="${tmp_root}/wt-current"
git -C "$primary_repo" worktree add -b feat/current-checkout "$wt_current" main >/dev/null 2>&1
git -C "$primary_repo" worktree add -b feat/merged "$wt_merged" main >/dev/null 2>&1
git -C "$primary_repo" branch feat/merged-only main
apply_from_current_out="$("$cleanup_script" --apply --repo "$wt_current" --stale-days 7)"
assert_contains "$apply_from_current_out" "Mode:       APPLY" "apply mode active"
assert_contains "$apply_from_current_out" "SKIPPED (current): worktree ${wt_current}" "current worktree skipped"
assert_contains "$apply_from_current_out" "SKIPPED (primary): worktree ${primary_repo}" "primary worktree skipped"
assert_contains "$apply_from_current_out" "REMOVED: worktree ${wt_merged}" "merged worktree removed"
assert_contains "$apply_from_current_out" "REMOVED: branch feat/merged" "merged worktree branch removed"
assert_contains "$apply_from_current_out" "REMOVED: branch feat/merged-only" "standalone merged branch removed"
assert_contains "$apply_from_current_out" "STALE UNMERGED (>7d): branch feat/stale-unmerged" "stale unmerged branch reported in apply"

assert_dir_missing "$wt_merged" "merged worktree removed on apply"
assert_branch_missing "$primary_repo" "feat/merged" "merged branch removed on apply"
assert_branch_missing "$primary_repo" "feat/merged-only" "standalone merged branch removed on apply"

assert_dir_exists "$primary_repo" "primary checkout preserved"
assert_dir_exists "$wt_current" "current checkout preserved"
assert_branch_exists "$primary_repo" "feat/current-checkout" "current checkout branch preserved"
assert_dir_exists "$wt_dirty_mod" "modified worktree preserved"
assert_branch_exists "$primary_repo" "feat/dirty-mod" "modified worktree branch preserved"
assert_dir_exists "$wt_dirty_untracked" "untracked worktree preserved"
assert_branch_exists "$primary_repo" "feat/dirty-untracked" "untracked worktree branch preserved"
assert_dir_exists "$wt_unmerged" "unmerged worktree preserved"
assert_branch_exists "$primary_repo" "feat/unmerged" "unmerged worktree branch preserved"
assert_branch_exists "$primary_repo" "main" "main branch preserved"
assert_branch_exists "$primary_repo" "master" "master branch preserved"
assert_branch_exists "$primary_repo" "production" "production branch preserved"
assert_branch_exists "$primary_repo" "feat/stale-unmerged" "stale unmerged branch NEVER deleted"
pass "apply removes only clean merged targets and preserves all protected, current, primary, dirty, unmerged, and stale targets"

# Verify --stale-days threshold configurability.
stale_20_out="$("$cleanup_script" --dry-run --repo "$primary_repo" --stale-days 20)"
assert_not_contains "$stale_20_out" "STALE UNMERGED (>20d): branch feat/stale-unmerged" "10-day branch not flagged at --stale-days 20"
pass "--stale-days threshold is respected"

# Verify unregistered .jj directory inside a Git worktree is refused.
wt_unknown_jj="${tmp_root}/wt-unknown-jj"
git -C "$primary_repo" worktree add -b feat/unknown-jj "$wt_unknown_jj" main >/dev/null 2>&1
mkdir -p "${wt_unknown_jj}/.jj"
printf '.jj/\n' >> "${primary_repo}/.git/info/exclude"
jj_refusal_out="$("$cleanup_script" --apply --repo "$primary_repo")"
assert_contains "$jj_refusal_out" "SKIPPED (jj-workspace): worktree ${wt_unknown_jj}" "unregistered .jj worktree refused"
assert_dir_exists "$wt_unknown_jj" "unregistered .jj worktree preserved"
assert_branch_exists "$primary_repo" "feat/unknown-jj" "unregistered .jj branch preserved"
pass "unregistered .jj worktree is refused even when clean and merged"

# Verify Jujutsu workspace forget and preservation when jj is installed.
if command -v jj >/dev/null 2>&1; then
  jj_origin="${tmp_root}/jj-origin.git"
  jj_primary="${tmp_root}/jj-primary"
  git init --bare --initial-branch=main "$jj_origin" >/dev/null
  git clone "$jj_origin" "$jj_primary" >/dev/null 2>&1
  git -C "$jj_primary" config user.name "Test Runner"
  git -C "$jj_primary" config user.email "test@example.invalid"
  printf 'jj-init\n' > "${jj_primary}/README.txt"
  git -C "$jj_primary" add README.txt
  git -C "$jj_primary" commit -m "jj initial" >/dev/null
  git -C "$jj_primary" push -u origin main >/dev/null 2>&1

  jj --no-pager git init --colocate "$jj_primary" >/dev/null 2>&1

  jj_ws_clean="${tmp_root}/jj-ws-clean"
  jj --no-pager -R "$jj_primary" workspace add "$jj_ws_clean" --name clean-ws -r main >/dev/null 2>&1

  jj_ws_dirty="${tmp_root}/jj-ws-dirty"
  jj --no-pager -R "$jj_primary" workspace add "$jj_ws_dirty" --name dirty-ws -r main >/dev/null 2>&1
  printf 'dirty change\n' > "${jj_ws_dirty}/dirty.txt"

  jj_ws_unmerged="${tmp_root}/jj-ws-unmerged"
  jj --no-pager -R "$jj_primary" workspace add "$jj_ws_unmerged" --name unmerged-ws -r main >/dev/null 2>&1
  printf 'unmerged jj change\n' > "${jj_ws_unmerged}/unmerged.txt"
  jj --no-pager -R "$jj_ws_unmerged" commit -m "unmerged jj commit" >/dev/null 2>&1

  jj_dry_out="$("$cleanup_script" --dry-run --repo "$jj_primary")"
  assert_contains "$jj_dry_out" "WOULD REMOVE: worktree ${jj_ws_clean} (jj workspace: clean-ws)" "dry-run reports clean merged jj workspace"
  assert_contains "$jj_dry_out" "SKIPPED (dirty): worktree ${jj_ws_dirty}" "dry-run skips dirty jj workspace"
  assert_contains "$jj_dry_out" "SKIPPED (unmerged): worktree ${jj_ws_unmerged}" "dry-run skips unmerged jj workspace"
  assert_dir_exists "$jj_ws_clean" "dry-run keeps clean jj workspace"

  jj_apply_out="$("$cleanup_script" --apply --repo "$jj_primary")"
  assert_contains "$jj_apply_out" "REMOVED: worktree ${jj_ws_clean} (jj workspace: clean-ws)" "apply removes clean merged jj workspace"
  assert_contains "$jj_apply_out" "SKIPPED (dirty): worktree ${jj_ws_dirty}" "apply skips dirty jj workspace"
  assert_contains "$jj_apply_out" "SKIPPED (unmerged): worktree ${jj_ws_unmerged}" "apply skips unmerged jj workspace"
  assert_dir_missing "$jj_ws_clean" "clean jj workspace directory removed"
  assert_dir_exists "$jj_ws_dirty" "dirty jj workspace directory preserved"
  assert_dir_exists "$jj_ws_unmerged" "unmerged jj workspace directory preserved"

  remaining_ws="$(jj --no-pager -R "$jj_primary" workspace list -T 'name ++ "\n"')"
  assert_not_contains "$remaining_ws" "clean-ws" "clean-ws forgotten from jj workspace list"
  assert_contains "$remaining_ws" "dirty-ws" "dirty-ws remains in jj workspace list"
  assert_contains "$remaining_ws" "unmerged-ws" "unmerged-ws remains in jj workspace list"
  assert_contains "$remaining_ws" "default" "default workspace remains in jj workspace list"
  pass "Jujutsu registered workspaces are forgotten cleanly when safe and preserved when dirty or unmerged"
fi

printf '\nAll %d safe-worktree-cleanup tests passed.\n' "$pass_count"
