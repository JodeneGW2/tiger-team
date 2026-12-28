#!/usr/bin/env bash
# Deploy the prod stage with Alchemy. The stack also syncs the Discord commands.
#
# App secrets remain in Cloudflare through strict named inheritance.
# Agent Vault supplies API authentication through its native proxy.
# Alchemy applies any new D1 migration as part of the deploy.
# The deploy runs Alchemy twice: the second run rebuilds the site from the live Worker.
set -euo pipefail

cd "$(dirname "$0")/.."

node ./scripts/release-workspace.ts

if [[ $# != 0 ]]; then
  echo "Production release refused. This launcher accepts no CLI override flags." >&2
  exit 64
fi

# API authentication comes from the Agent Vault proxy, or from the repository
# token inside the GitHub Actions release job. App secrets stay in Cloudflare.
proxy=0
if [[ "${AGENT_VAULT_VAULT:-}" == tiger-team && -n "${HTTPS_PROXY:-}" && "${NODE_USE_ENV_PROXY:-}" == 1 ]]; then proxy=1; fi
actions=0
if [[ "${GITHUB_ACTIONS:-}" == true && -n "${CLOUDFLARE_API_TOKEN:-}" && "${CLOUDFLARE_API_TOKEN:-}" != vault-managed-placeholder ]]; then actions=1; fi
if [[ $proxy == 0 && $actions == 0 ]]; then
  echo "Production release refused. Use the Tiger Team Agent Vault proxy or the GitHub Actions release job." >&2
  exit 1
fi

# This is a proxy marker, not an application secret. Vault supplies the API token.
export CLOUDFLARE_API_TOKEN=${CLOUDFLARE_API_TOKEN:-vault-managed-placeholder}
export CI=true
export ALCHEMY_TELEMETRY_DISABLED=1
export ASTRO_TELEMETRY_DISABLED=1

# One release ID names this deploy in both passes. The Worker returns it in X-Release-Id and the
# refresh build waits for it. It starts with the commit in CI, or the time for a local release, and
# ends with a random suffix, so a second deploy of the same commit never matches the first one's cache.
release_id=${GITHUB_SHA:-$(date -u +%Y%m%dT%H%M%SZ)}-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
if [[ ! "$release_id" =~ ^[A-Za-z0-9._-]{1,80}$ ]]; then
  echo "Production release refused. The release ID has characters that a header or cache key can not carry." >&2
  exit 1
fi
export TIGER_TEAM_RELEASE_ID=$release_id

node ../agent/scripts/deploy-pi.ts

deploy_pass() {
  node --import ./scripts/release-guard.ts ../../node_modules/alchemy/bin/cli.js deploy --stage prod --yes
}

# The second pass waits up to three minutes for this release ID.
# Fail the deploy if the Worker still serves old data.
deploy_pass
if ! TIGER_TEAM_SITE_REFRESH=1 deploy_pass; then
  echo "Site refresh failed. The Worker is deployed, but the pages still carry the previous data. Run the deploy again." >&2
  exit 1
fi
