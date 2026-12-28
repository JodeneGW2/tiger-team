import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function release(failPass: number | undefined, extraEnv: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "tiger-deploy-order-"));
  const log = join(directory, "passes");
  const orderLog = join(directory, "order");

  try {
    writeFileSync(join(directory, "node"), `#!/usr/bin/env bash
if [[ "\${1:-}" == "./scripts/release-workspace.ts" ]]; then exit "\${SYNTHETIC_PREFLIGHT_EXIT:-0}"; fi
if [[ "\${1:-}" == "../agent/scripts/deploy-pi.ts" ]]; then
  echo pi >> "${orderLog}"
  exit "\${SYNTHETIC_PI_EXIT:-0}"
fi
echo bot >> "${orderLog}"
echo "refresh=\${TIGER_TEAM_SITE_REFRESH:-unset} release=\${TIGER_TEAM_RELEASE_ID:-unset}" >> "${log}"
[[ "$(wc -l < "${log}")" != "${failPass ?? 0}" ]]
`, { mode: 0o755 });

    const result = spawnSync("bash", ["apps/bot/scripts/deploy.sh"], {
      cwd: new URL("../../../", import.meta.url),
      env: { PATH: `${directory}:${process.env.PATH ?? ""}`, GITHUB_ACTIONS: "true", CLOUDFLARE_API_TOKEN: "synthetic-token", ...extraEnv },
      encoding: "utf8",
    });

    let passes: string[] = [];
    let order: string[] = [];

    try { passes = readFileSync(log, "utf8").trim().split("\n"); } catch {}

    try { order = readFileSync(orderLog, "utf8").trim().split("\n"); } catch {}

    return { result, passes, order };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const parse = (passes: string[]) => passes.map(line => /^refresh=(\S+) release=(\S+)$/u.exec(line)?.slice(1) ?? []);

test("a failed workspace check prevents every deployment pass", () => {
  const { result, passes } = release(undefined, { SYNTHETIC_PREFLIGHT_EXIT: "1" });

  assert.equal(result.status, 1);
  assert.deepEqual(passes, []);
});

test("the release checks Pi before the bot deploy and the site refresh", () => {
  const { result, passes, order } = release(undefined);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(order, ["pi", "bot", "bot"]);
  assert.deepEqual(parse(passes).map(([refresh]) => refresh), ["unset", "1"]);
});

test("the release stops before the bot when Pi fails its release check", () => {
  const { result, order } = release(undefined, { SYNTHETIC_PI_EXIT: "1" });

  assert.equal(result.status, 1);
  assert.deepEqual(order, ["pi"]);
});

test("both passes share one release ID that starts with the commit, and a second deploy of that commit gets another", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const first = release(undefined, { GITHUB_SHA: sha });
  const second = release(undefined, { GITHUB_SHA: sha });
  const ids = [...parse(first.passes), ...parse(second.passes)].map(([, id]) => id);

  assert.equal(first.result.status, 0, first.result.stderr);
  assert.match(ids[0] ?? "", new RegExp(`^${sha}-[0-9a-f]{12}$`, "u"));
  assert.equal(ids[0], ids[1]);
  assert.equal(ids[2], ids[3]);
  assert.notEqual(ids[0], ids[2]);
});

test("without a commit, both passes share one unique release ID that differs per release", () => {
  const first = release(undefined);
  const second = release(undefined);
  const ids = [...parse(first.passes), ...parse(second.passes)].map(([, id]) => id);

  assert.match(ids[0] ?? "", /^\d{8}T\d{6}Z-[0-9a-f]{12}$/u);
  assert.equal(ids[0], ids[1]);
  assert.equal(ids[2], ids[3]);
  assert.notEqual(ids[0], ids[2]);
});

test("an inherited release ID does not name the release", () => {
  const { passes } = release(undefined, { TIGER_TEAM_RELEASE_ID: "inherited" });

  assert.notEqual(parse(passes)[0]?.[1], "inherited");
});

test("production release refuses a release ID that a header or cache key can not carry", () => {
  const { result, passes } = release(undefined, { GITHUB_SHA: "bad id\nx" });

  assert.equal(result.status, 1);
  assert.deepEqual(passes, []);
  assert.match(result.stderr, /release ID/u);
});

test("production release stops after a failed Worker pass and does not refresh the site", () => {
  const { result, passes } = release(1);

  assert.notEqual(result.status, 0);
  assert.equal(passes.length, 1);
});

test("production release fails visibly when the site refresh fails", () => {
  const { result, passes } = release(2);

  assert.equal(result.status, 1);
  assert.equal(passes.length, 2);
  assert.match(result.stderr, /Site refresh failed\. The Worker is deployed/u);
});
