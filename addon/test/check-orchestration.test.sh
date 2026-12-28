#!/usr/bin/env sh
# Use stand-ins so this test exercises the runner without starting another suite.
set -eu
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/addon" "$tmp/bin"
cp addon/check.sh "$tmp/addon/"
cd "$tmp"
cat > bin/stub <<'STUB'
#!/bin/sh
echo "${0##*/} $*" >> calls
case "$*" in
    addon/test/package.test.sh)
        echo package-output
        if [ "$GITHUB_ACTIONS" = true ]; then
            touch package-started
            for i in $(seq 1 100); do
                [ -e source-started ] && break
                sleep 0.02
            done
            [ -e source-started ] || exit 5
        fi
        [ "$fault" != package ] || exit 7 ;;
    addon/test/qa/run.lua*) echo simulator-output; [ "$fault" != simulator ] || exit 9 ;;
    addon/test/client.test.lua*) echo client-output; [ "$fault" != client ] || exit 10 ;;
    addon/test/stress.test.lua*) echo stress-output; [ "$fault" != stress ] || exit 11 ;;
    "run test:loot") echo loot-output; [ "$fault" != loot ] || exit 12 ;;
    addon/test/manifest.test.lua*)
        touch source-started
        if [ "$GITHUB_ACTIONS" = true ]; then
            for i in $(seq 1 100); do
                [ -e package-started ] && break
                sleep 0.02
            done
            [ -e package-started ] || exit 6
        fi
        [ "$fault" != source ] || exit 8 ;;
esac
STUB
chmod +x bin/stub
for name in sh luac lua node npm; do ln -s stub "bin/$name"; done
run_checks() {
    rm -f calls source-started package-started
    PATH="$tmp/bin:$PATH" GITHUB_ACTIONS=$1 fault=$2 /bin/sh addon/check.sh > log 2>&1
}
run_checks false none
sort calls > expected
[ "$(grep -Fxc 'sh addon/test/package.test.sh' expected)" = 1 ]
grep -Fqx "lua addon/test/qa-pending-delivery.test.lua" expected
grep -Fqx 'lua addon/test/syncbus.test.lua --old-reader' expected
grep -Fqx 'lua addon/test/design-source.test.lua' expected
grep -Fqx 'npm run test:loot' expected
for fault in none package source simulator client stress loot; do
    result=0
    run_checks true "$fault" || result=$?
    if [ "$fault" = none ]; then [ "$result" = 0 ]; else [ "$result" = 1 ]; fi
    sort calls > actual
    diff -u expected actual
    for suite in package simulator client stress loot; do
        grep -q "$suite-output" log
    done
done
