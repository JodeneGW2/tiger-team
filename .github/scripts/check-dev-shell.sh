#!/usr/bin/env sh
# Run inside `nix develop` (default shell) or `nix develop .#addon` (pass "addon").
# Fails when a tool the project uses is missing from the shell, or when the Go
# of the shell is not the Go that CI installs for the uploader build.
set -eu
shell=${1:-default}
cd "$(dirname "$0")/../.."

case "$(node --version)" in
  v26.*) ;;
  *) echo "Node is not 26: $(node --version)"; exit 1 ;;
esac
go version
lua -v
luacheck --version | head -n 1
zip -v | head -n 2
unzip -v | head -n 1
rcodesign --version
want_rcodesign=$(sed -n 's/^version=//p' .github/scripts/install-rcodesign.sh)
case "$(rcodesign --version)" in
  "apple-codesign $want_rcodesign"|"apple-codesign $want_rcodesign "*) ;;
  *) echo "The shell rcodesign differs from .github/scripts/install-rcodesign.sh ($want_rcodesign)"; exit 1 ;;
esac

if [ -n "${GOROOT:-}" ]; then
  echo "GOROOT is set: $GOROOT"
  exit 1
fi
if [ "${GOTOOLCHAIN:-}" != local ]; then
  echo "GOTOOLCHAIN is not local: ${GOTOOLCHAIN:-unset}"
  exit 1
fi

if [ "$shell" = default ]; then
  want_bun=$(sed -n 's|.*releases/download/bun-v\([0-9.]*\)/bun-linux-x64-baseline.zip$|\1|p' .github/workflows/ci.yml)
  have_bun=$(bun --version)
  if [ "$have_bun" != "$want_bun" ]; then
    echo "Bun $have_bun differs from the CI pin ($want_bun)"
    exit 1
  fi
  python3 --version
  jq --version
  actionlint -version | head -n 1
  shellcheck --version | head -n 2
  z3 --version
  want=$(sed -n 's/^version=//p' .github/scripts/install-go.sh)
  case "$(go version)" in
    "go version go$want "*) ;;
    *) echo "The shell Go differs from .github/scripts/install-go.sh ($want)"; exit 1 ;;
  esac
fi
