#!/bin/sh
# Run one QA command and keep its output for the nightly summary.
# Usage: qa-step.sh LOG_DIR NAME COMMAND [ARG...]
# The exit status is the command's, so the caller decides when to stop.
set -eu
if [ "$#" -lt 3 ]; then
    echo "Usage: qa-step.sh LOG_DIR NAME COMMAND [ARG...]" >&2
    exit 2
fi
dir=$1
name=$2
shift 2
case $name in
    '' | *[!a-z0-9-]*) echo "A step name uses lowercase letters, digits and hyphens: $name" >&2; exit 2 ;;
esac
mkdir -p "$dir"
echo "+ $*"
status=0
"$@" >"$dir/$name.log" 2>&1 || status=$?
cat "$dir/$name.log"
printf '%s\t%s\t%s\n' "$name" "$status" "$*" >>"$dir/steps.tsv"
exit "$status"
