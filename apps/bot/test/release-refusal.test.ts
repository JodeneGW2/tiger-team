import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function runFunnelWithPayload(payload: string, days = "7") {
  const directory = mkdtempSync(join(tmpdir(), "tiger-funnel-cli-"));

  const script = `#!/usr/bin/env bash
set -euo pipefail
[[ "$1 $2 $3 $4 $5 $6" = "--no-install cf analytics-engine sql query --file" ]]
grep -q "INTERVAL '${days}' DAY" "$7"
cat "$TIGER_FUNNEL_PAYLOAD_FILE"
`;

  const payloadFile = join(directory, "payload.json");

  try {
    writeFileSync(payloadFile, payload);
    writeFileSync(join(directory, "npx"), script, { mode: 0o755 });

    return spawnSync("bash", ["apps/bot/scripts/funnel.sh", days], {
      cwd: new URL("../../../", import.meta.url),
      env: { PATH: `${directory}:${process.env.PATH ?? ""}`, TIGER_FUNNEL_PAYLOAD_FILE: payloadFile },
      encoding: "utf8",
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the funnel script uses the renamed command and a synthetic SQL file", () => {
  const result = runFunnelWithPayload(JSON.stringify({
    data: [
      { step: "sent", question: "", number: 0, drafts: "1" },
      { step: "answer", question: "role", number: 2, drafts: 3 },
      { step: "start", question: "", number: 0, drafts: 5 },
      { step: "stop_age", question: "age", number: 1, drafts: "0" },
    ],
  }));

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split("\n"), [
    "    5  start",
    "    3  answered Q2 role",
    "    0  stop_age at Q1",
    "    1  sent",
  ]);
});

test("the funnel script accepts an empty data array with empty stdout", () => {
  const result = runFunnelWithPayload('{"data":[]}');

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("the funnel script rejects malformed responses before printing any row", () => {
  const invalidPayloads = [
    "not-json",
    "null",
    "[]",
    "{}",
    JSON.stringify({ data: null }),
    JSON.stringify({ data: "bad" }),
    JSON.stringify({ data: [null] }),
    JSON.stringify({ data: [[]] }),
    JSON.stringify({ data: [{ step: "unknown", question: "", number: 0, drafts: 1 }] }),
    JSON.stringify({ data: [{ step: "answer", question: "", number: 1, drafts: 1 }] }),
    JSON.stringify({ data: [{ step: "answer", question: "role", number: 0, drafts: 1 }] }),
    JSON.stringify({ data: [{ step: "stop_schedule", question: "", number: 2, drafts: 1 }] }),
    JSON.stringify({ data: [{ step: "start", question: "", number: -1, drafts: 1 }] }),
    JSON.stringify({ data: [{ step: "start", question: "", number: 1.5, drafts: 1 }] }),
    JSON.stringify({ data: [{ step: "start", question: "", number: 0, drafts: -1 }] }),
    JSON.stringify({ data: [{ step: "start", question: "", number: 0, drafts: "01" }] }),
    JSON.stringify({ data: [{ step: "start", question: "", number: 0, drafts: "1.5" }] }),
    JSON.stringify({
      data: [
        { step: "start", question: "", number: 0, drafts: 2 },
        { step: "answer", question: "", number: 1, drafts: 1 },
      ],
    }),
  ];

  for (const payload of invalidPayloads) {
    const result = runFunnelWithPayload(payload);

    assert.equal(result.status, 1, payload);
    assert.equal(result.stdout, "", payload);
    assert.equal(result.stderr, "Invalid Analytics Engine funnel response.\n", payload);
  }
});

test("production release refuses a missing proxy and CLI overrides before any credential operation", () => {
  for (const args of [[], ["--adopt"], ["--stage", "other"]]) {
    const result = spawnSync("bash", ["apps/bot/scripts/deploy.sh", ...args], {
      cwd: new URL("../../../", import.meta.url),
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });

    assert.equal(result.status, args.length ? 64 : 1);
    assert.match(result.stderr, args.length ? /CLI override flags/u : /Agent Vault proxy/u);
    assert.equal(result.stdout, "");
  }
});

test("the GitHub Actions release job needs a real token, not the proxy marker", () => {
  const result = spawnSync("bash", ["apps/bot/scripts/deploy.sh"], {
    cwd: new URL("../../../", import.meta.url),
    env: { PATH: process.env.PATH ?? "", GITHUB_ACTIONS: "true", CLOUDFLARE_API_TOKEN: "vault-managed-placeholder" },
    encoding: "utf8",
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Agent Vault proxy or the GitHub Actions release job/u);
  assert.equal(result.stdout, "");
});
