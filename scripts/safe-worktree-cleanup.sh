#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/safe-worktree-cleanup.sh [OPTIONS]

Safely clean up merged, clean Git/Jujutsu worktrees and local branches.
Defaults to --dry-run; pass --apply to delete eligible targets.

Options:
  --dry-run           Report planned removals without deleting (default)
  --apply             Delete eligible worktrees and branches
  --base <ref>        Base ref that HEAD/branch must be merged into (default: origin/main)
  --stale-days <N>    Report unmerged branches older than N days (default: 7)
  --repo <path>       Repository path to inspect (default: current directory)
  -h, --help          Show this help message
EOF
}

canonical_path() {
  local target="$1"
  if command -v realpath >/dev/null 2>&1; then
    realpath "$target"
  else
    (cd "$target" && pwd -P)
  fi
}

is_protected_branch() {
  local branch="$1"
  case "$branch" in
    main|master|production) return 0 ;;
    *) return 1 ;;
  esac
}

is_jj_workspace_clean_and_merged() {
  local ws_path="$1"
  local primary="$2"
  local base="$3"
  local ws_state
  ws_state="$(jj --no-pager -R "$ws_path" log -r '@' --no-graph -T 'empty ++ "|" ++ description' 2>/dev/null || true)"
  if [[ "$ws_state" != "true|" ]]; then
    return 1
  fi
  local parent_count=0
  local parent_sha
  while IFS= read -r parent_sha; do
    [[ -z "$parent_sha" ]] && continue
    parent_count=$((parent_count + 1))
    if ! git -C "$primary" merge-base --is-ancestor "$parent_sha" "$base" 2>/dev/null; then
      return 2
    fi
  done < <(jj --no-pager -R "$ws_path" log -r '@-' --no-graph -T 'commit_id ++ "\n"' 2>/dev/null || true)
  if [[ "$parent_count" -eq 0 ]]; then
    return 2
  fi
  return 0
}

apply=0
base_ref="origin/main"
stale_days=7
repo_arg="."

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      apply=0
      shift
      ;;
    --apply)
      apply=1
      shift
      ;;
    --base)
      if [[ $# -lt 2 ]]; then
        printf 'Error: --base requires a ref argument\n' >&2
        exit 2
      fi
      base_ref="$2"
      shift 2
      ;;
    --stale-days)
      if [[ $# -lt 2 ]]; then
        printf 'Error: --stale-days requires a non-negative integer\n' >&2
        exit 2
      fi
      stale_days="$2"
      shift 2
      ;;
    --repo)
      if [[ $# -lt 2 ]]; then
        printf 'Error: --repo requires a path argument\n' >&2
        exit 2
      fi
      repo_arg="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Error: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! "$stale_days" =~ ^[0-9]+$ ]]; then
  printf 'Error: --stale-days must be a non-negative integer, got: %s\n' "$stale_days" >&2
  exit 2
fi

if [[ ! -d "$repo_arg" ]]; then
  printf 'Error: repository path does not exist: %s\n' "$repo_arg" >&2
  exit 2
fi

repo_raw="$(git -C "$repo_arg" rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -z "$repo_raw" ]]; then
  printf 'Error: not a Git repository: %s\n' "$repo_arg" >&2
  exit 2
fi
repo_root="$(canonical_path "$repo_raw")"

caller_pwd="$(canonical_path "$PWD")"
caller_root=""
caller_raw="$(git rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -n "$caller_raw" && -d "$caller_raw" ]]; then
  caller_root="$(canonical_path "$caller_raw")"
fi

is_current_checkout() {
  local wt_path="$1"
  if [[ "$wt_path" == "$repo_root" ]]; then
    return 0
  fi
  if [[ -n "$caller_root" && "$wt_path" == "$caller_root" ]]; then
    return 0
  fi
  if [[ "$caller_pwd" == "$wt_path" || "$caller_pwd" == "${wt_path}/"* ]]; then
    return 0
  fi
  return 1
}

# Parse null-delimited `git worktree list --porcelain -z` into parallel arrays.
wt_paths=()
wt_branch_refs=()
wt_bare=()
wt_locked=()
wt_prunable=()

cur_path=""
cur_branch_ref=""
cur_bare=0
cur_locked=0
cur_prunable=0

flush_worktree() {
  if [[ -n "$cur_path" ]]; then
    wt_paths+=("$cur_path")
    wt_branch_refs+=("$cur_branch_ref")
    wt_bare+=("$cur_bare")
    wt_locked+=("$cur_locked")
    wt_prunable+=("$cur_prunable")
  fi
  cur_path=""
  cur_branch_ref=""
  cur_bare=0
  cur_locked=0
  cur_prunable=0
}

while IFS= read -r -d '' line; do
  if [[ -z "$line" ]]; then
    flush_worktree
    continue
  fi
  case "$line" in
    worktree\ *)
      cur_path="${line#worktree }"
      ;;
    branch\ refs/heads/*)
      cur_branch_ref="${line#branch }"
      ;;
    bare)
      cur_bare=1
      ;;
    locked|locked\ *)
      cur_locked=1
      ;;
    prunable|prunable\ *)
      cur_prunable=1
      ;;
  esac
done < <(git -C "$repo_root" worktree list --porcelain -z)
flush_worktree

if [[ ${#wt_paths[@]} -eq 0 ]]; then
  printf 'Error: failed to read Git worktree list for: %s\n' "$repo_root" >&2
  exit 2
fi

primary_root="$(canonical_path "${wt_paths[0]}")"

if ! git -C "$primary_root" rev-parse --verify "${base_ref}^{commit}" >/dev/null 2>&1; then
  printf 'Error: base ref does not resolve to a commit: %s\n' "$base_ref" >&2
  exit 2
fi

# Discover Jujutsu workspaces registered with the primary repository.
declare -A jj_ws_by_path=()
declare -A jj_ws_path_by_name=()
jj_repo_present=0
jj_available=0

if [[ -e "$primary_root/.jj" ]]; then
  jj_repo_present=1
  if command -v jj >/dev/null 2>&1; then
    jj_available=1
    while IFS= read -r ws_name; do
      [[ -z "$ws_name" ]] && continue
      ws_root="$(jj --no-pager -R "$primary_root" workspace root --name "$ws_name" 2>/dev/null || true)"
      if [[ -n "$ws_root" && -d "$ws_root" ]]; then
        ws_canon="$(canonical_path "$ws_root")"
        jj_ws_by_path["$ws_canon"]="$ws_name"
        jj_ws_path_by_name["$ws_name"]="$ws_canon"
      else
        jj_ws_path_by_name["$ws_name"]=""
      fi
    done < <(jj --no-pager -R "$primary_root" workspace list -T 'name ++ "\n"' 2>/dev/null || true)
  fi
fi

mode_label="DRY-RUN"
action_verb="WOULD REMOVE"
if [[ "$apply" -eq 1 ]]; then
  mode_label="APPLY"
  action_verb="REMOVED"
fi

printf 'Safe Worktree & Branch Cleanup\n'
printf '  Mode:       %s\n' "$mode_label"
printf '  Primary:    %s\n' "$primary_root"
printf '  Repo:       %s\n' "$repo_root"
if [[ -n "$caller_root" ]]; then
  printf '  Caller:     %s\n' "$caller_root"
fi
printf '  Base ref:   %s\n' "$base_ref"
printf '  Stale days: >%sd (report only)\n\n' "$stale_days"

declare -A seen_wt_paths=()
declare -A kept_branch_refs=()

removed_worktrees=0
removed_branches=0
skipped_count=0
stale_count=0

for i in "${!wt_paths[@]}"; do
  wt_raw="${wt_paths[$i]}"
  wt_branch_ref="${wt_branch_refs[$i]}"
  wt_branch="${wt_branch_ref#refs/heads/}"
  is_bare="${wt_bare[$i]}"
  is_locked="${wt_locked[$i]}"
  is_prunable="${wt_prunable[$i]}"

  if [[ "$is_bare" -eq 1 ]]; then
    printf 'SKIPPED (primary): worktree %s (bare)\n' "$wt_raw"
    skipped_count=$((skipped_count + 1))
    continue
  fi

  if [[ "$is_prunable" -eq 1 || ! -d "$wt_raw" ]]; then
    printf 'SKIPPED (prunable): worktree %s\n' "$wt_raw"
    skipped_count=$((skipped_count + 1))
    if [[ -n "$wt_branch_ref" ]]; then
      kept_branch_refs["$wt_branch_ref"]="prunable"
    fi
    continue
  fi

  wt_canon="$(canonical_path "$wt_raw")"
  seen_wt_paths["$wt_canon"]=1

  branch_note=""
  if [[ -n "$wt_branch_ref" ]]; then
    branch_note=" (branch: ${wt_branch})"
  fi

  if [[ "$wt_canon" == "$primary_root" ]]; then
    printf 'SKIPPED (primary): worktree %s%s\n' "$wt_canon" "$branch_note"
    skipped_count=$((skipped_count + 1))
    [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="primary"
    continue
  fi

  if is_current_checkout "$wt_canon"; then
    printf 'SKIPPED (current): worktree %s%s\n' "$wt_canon" "$branch_note"
    skipped_count=$((skipped_count + 1))
    [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="current"
    continue
  fi

  if [[ -n "$wt_branch_ref" ]] && is_protected_branch "$wt_branch"; then
    printf 'SKIPPED (protected): worktree %s%s\n' "$wt_canon" "$branch_note"
    skipped_count=$((skipped_count + 1))
    kept_branch_refs["$wt_branch_ref"]="protected"
    continue
  fi

  if [[ "$is_locked" -eq 1 ]]; then
    printf 'SKIPPED (locked): worktree %s%s\n' "$wt_canon" "$branch_note"
    skipped_count=$((skipped_count + 1))
    [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="locked"
    continue
  fi

  if ! status_out="$(git -C "$wt_canon" status --porcelain 2>&1)"; then
    printf 'SKIPPED (dirty): worktree %s%s (git status failed)\n' "$wt_canon" "$branch_note"
    skipped_count=$((skipped_count + 1))
    [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="dirty"
    continue
  fi

  if [[ -n "$status_out" ]]; then
    printf 'SKIPPED (dirty): worktree %s%s\n' "$wt_canon" "$branch_note"
    skipped_count=$((skipped_count + 1))
    [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="dirty"
    continue
  fi

  wt_head="$(git -C "$wt_canon" rev-parse --verify "HEAD^{commit}" 2>/dev/null || true)"
  if [[ -z "$wt_head" ]] || ! git -C "$primary_root" merge-base --is-ancestor "$wt_head" "$base_ref" 2>/dev/null; then
    printf 'SKIPPED (unmerged): worktree %s%s\n' "$wt_canon" "$branch_note"
    skipped_count=$((skipped_count + 1))
    [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="unmerged"
    continue
  fi

  ws_name="${jj_ws_by_path[$wt_canon]:-}"
  if [[ -n "$ws_name" ]]; then
    if [[ "$ws_name" == "default" ]]; then
      printf 'SKIPPED (primary): worktree %s%s (jj workspace: default)\n' "$wt_canon" "$branch_note"
      skipped_count=$((skipped_count + 1))
      [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="primary"
      continue
    fi
    jj_check_rc=0
    is_jj_workspace_clean_and_merged "$wt_canon" "$primary_root" "$base_ref" || jj_check_rc=$?
    if [[ "$jj_check_rc" -eq 1 ]]; then
      printf 'SKIPPED (dirty): worktree %s%s (jj workspace: %s)\n' "$wt_canon" "$branch_note" "$ws_name"
      skipped_count=$((skipped_count + 1))
      [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="dirty"
      continue
    elif [[ "$jj_check_rc" -ne 0 ]]; then
      printf 'SKIPPED (unmerged): worktree %s%s (jj workspace: %s)\n' "$wt_canon" "$branch_note" "$ws_name"
      skipped_count=$((skipped_count + 1))
      [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="unmerged"
      continue
    fi
  elif [[ -e "$wt_canon/.jj" ]]; then
    printf 'SKIPPED (jj-workspace): worktree %s%s (unregistered .jj workspace)\n' "$wt_canon" "$branch_note"
    skipped_count=$((skipped_count + 1))
    [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="jj-workspace"
    continue
  fi

  jj_note=""
  if [[ -n "$ws_name" ]]; then
    jj_note=" (jj workspace: ${ws_name})"
  fi

  if [[ "$apply" -eq 1 ]]; then
    # Re-verify cleanliness and HEAD OID immediately before non-forced removal.
    if ! recheck_status="$(git -C "$wt_canon" status --porcelain 2>&1)" || [[ -n "$recheck_status" ]]; then
      printf 'SKIPPED (dirty): worktree %s%s%s\n' "$wt_canon" "$branch_note" "$jj_note"
      skipped_count=$((skipped_count + 1))
      [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="dirty"
      continue
    fi
    recheck_head="$(git -C "$wt_canon" rev-parse --verify "HEAD^{commit}" 2>/dev/null || true)"
    if [[ "$recheck_head" != "$wt_head" ]]; then
      printf 'SKIPPED (changed): worktree %s%s%s\n' "$wt_canon" "$branch_note" "$jj_note"
      skipped_count=$((skipped_count + 1))
      [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="changed"
      continue
    fi
    if [[ -n "$ws_name" ]] && ! is_jj_workspace_clean_and_merged "$wt_canon" "$primary_root" "$base_ref"; then
      printf 'SKIPPED (changed): worktree %s%s%s\n' "$wt_canon" "$branch_note" "$jj_note"
      skipped_count=$((skipped_count + 1))
      [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="changed"
      continue
    fi

    if ! git -C "$primary_root" worktree remove "$wt_canon" >/dev/null 2>&1; then
      printf 'SKIPPED (dirty): worktree %s%s%s\n' "$wt_canon" "$branch_note" "$jj_note"
      skipped_count=$((skipped_count + 1))
      [[ -n "$wt_branch_ref" ]] && kept_branch_refs["$wt_branch_ref"]="dirty"
      continue
    fi

    if [[ -n "$ws_name" ]]; then
      jj --no-pager -R "$primary_root" workspace forget "$ws_name" >/dev/null 2>&1
    fi
  fi

  printf '%s: worktree %s%s%s\n' "$action_verb" "$wt_canon" "$branch_note" "$jj_note"
  removed_worktrees=$((removed_worktrees + 1))
done

# Report non-Git Jujutsu workspaces without blind recursive deletion.
if [[ "$jj_repo_present" -eq 1 && "$jj_available" -eq 1 ]]; then
  for ws_name in "${!jj_ws_path_by_name[@]}"; do
    ws_canon="${jj_ws_path_by_name[$ws_name]}"
    if [[ -n "$ws_canon" && -n "${seen_wt_paths[$ws_canon]:-}" ]]; then
      continue
    fi
    if [[ "$ws_name" == "default" ]]; then
      printf 'SKIPPED (primary): jj-workspace %s\n' "$ws_name"
      skipped_count=$((skipped_count + 1))
      continue
    fi
    printf 'SKIPPED (jj-workspace): jj-workspace %s (non-git or missing workspace)\n' "$ws_name"
    skipped_count=$((skipped_count + 1))
  done
fi

repo_branch_ref="$(git -C "$repo_root" symbolic-ref --quiet HEAD 2>/dev/null || true)"
primary_branch_ref="$(git -C "$primary_root" symbolic-ref --quiet HEAD 2>/dev/null || true)"
caller_branch_ref=""
if [[ -n "$caller_root" ]]; then
  caller_branch_ref="$(git -C "$caller_root" symbolic-ref --quiet HEAD 2>/dev/null || true)"
fi

now_epoch="$(date +%s)"
stale_seconds=$((stale_days * 86400))

stale_reports=()

while IFS=$'\t' read -r branch_ref branch_sha commit_epoch; do
  [[ -z "$branch_ref" ]] && continue
  branch_name="${branch_ref#refs/heads/}"

  if is_protected_branch "$branch_name"; then
    printf 'SKIPPED (protected): branch %s\n' "$branch_name"
    skipped_count=$((skipped_count + 1))
    continue
  fi

  if [[ -n "$primary_branch_ref" && "$branch_ref" == "$primary_branch_ref" ]]; then
    printf 'SKIPPED (primary): branch %s\n' "$branch_name"
    skipped_count=$((skipped_count + 1))
    continue
  fi

  if [[ ( -n "$repo_branch_ref" && "$branch_ref" == "$repo_branch_ref" ) || ( -n "$caller_branch_ref" && "$branch_ref" == "$caller_branch_ref" ) ]]; then
    printf 'SKIPPED (current): branch %s\n' "$branch_name"
    skipped_count=$((skipped_count + 1))
    continue
  fi

  is_merged=0
  if git -C "$primary_root" merge-base --is-ancestor "$branch_sha" "$base_ref" 2>/dev/null; then
    is_merged=1
  fi

  kept_reason="${kept_branch_refs[$branch_ref]:-}"
  if [[ -n "$kept_reason" ]]; then
    printf 'SKIPPED (%s): branch %s\n' "$kept_reason" "$branch_name"
    skipped_count=$((skipped_count + 1))
    if [[ "$is_merged" -eq 0 && "$commit_epoch" =~ ^[0-9]+$ ]]; then
      age_seconds=$((now_epoch - commit_epoch))
      if [[ "$age_seconds" -gt "$stale_seconds" ]]; then
        age_days=$((age_seconds / 86400))
        stale_reports+=("STALE UNMERGED (>${stale_days}d): branch ${branch_name} (last commit ${age_days}d ago)")
        stale_count=$((stale_count + 1))
      fi
    fi
    continue
  fi

  if [[ "$is_merged" -eq 0 ]]; then
    printf 'SKIPPED (unmerged): branch %s\n' "$branch_name"
    skipped_count=$((skipped_count + 1))
    if [[ "$commit_epoch" =~ ^[0-9]+$ ]]; then
      age_seconds=$((now_epoch - commit_epoch))
      if [[ "$age_seconds" -gt "$stale_seconds" ]]; then
        age_days=$((age_seconds / 86400))
        stale_reports+=("STALE UNMERGED (>${stale_days}d): branch ${branch_name} (last commit ${age_days}d ago)")
        stale_count=$((stale_count + 1))
      fi
    fi
    continue
  fi

  if [[ "$apply" -eq 1 ]]; then
    if ! git -C "$primary_root" update-ref -d "$branch_ref" "$branch_sha" 2>/dev/null; then
      printf 'SKIPPED (changed): branch %s\n' "$branch_name"
      skipped_count=$((skipped_count + 1))
      continue
    fi
  fi

  printf '%s: branch %s\n' "$action_verb" "$branch_name"
  removed_branches=$((removed_branches + 1))
done < <(git -C "$primary_root" for-each-ref --format='%(refname)%09%(objectname)%09%(committerdate:unix)' refs/heads)

if [[ ${#stale_reports[@]} -gt 0 ]]; then
  printf '\n'
  for report_line in "${stale_reports[@]}"; do
    printf '%s\n' "$report_line"
  done
fi

printf '\nSummary:\n'
if [[ "$apply" -eq 1 ]]; then
  printf '  Mode:           APPLY\n'
  printf '  Removed:        %d worktree(s), %d branch(es)\n' "$removed_worktrees" "$removed_branches"
else
  printf '  Mode:           DRY-RUN (pass --apply to delete)\n'
  printf '  Would remove:   %d worktree(s), %d branch(es)\n' "$removed_worktrees" "$removed_branches"
fi
printf '  Skipped:        %d\n' "$skipped_count"
printf '  Stale unmerged: %d (>%sd, report only)\n' "$stale_count" "$stale_days"
