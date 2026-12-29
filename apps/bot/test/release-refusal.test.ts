import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const SYNTHETIC_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

const SYNTHETIC_TOKEN = "synthetic-funnel-token-secret";

interface RecordedFetch {
  readonly url: string;
  readonly method: string | undefined;
  readonly redirect: string | undefined;
  readonly hasSignal: boolean;
  readonly authorization: string | undefined;
  readonly contentType: string | undefined;
  readonly body: string;
}

interface FunnelRunOptions {
  readonly payload?: string;
  readonly status?: number;
  readonly throwError?: string;
  readonly days?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function runFunnel(options: FunnelRunOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), "tiger-funnel-fetch-"));

  try {
    const requestFile = join(directory, "request.json");
    const preloadFile = join(directory, "preload.mjs");
    const payloadFile = join(directory, "payload.txt");
    const status = options.status ?? 200;
    const days = options.days ?? "7";

    const preload = `
import { readFileSync, writeFileSync } from "node:fs";

globalThis.fetch = async (input, init) => {
  const headers = new Headers(init?.headers);
  writeFileSync(
    ${JSON.stringify(requestFile)},
    JSON.stringify({
      url: String(input),
      method: init?.method,
      redirect: init?.redirect,
      hasSignal: init?.signal instanceof AbortSignal,
      authorization: headers.get("authorization") ?? undefined,
      contentType: headers.get("content-type") ?? undefined,
      body: typeof init?.body === "string" ? init.body : "",
    }),
  );
  const failure = ${JSON.stringify(options.throwError ?? null)};
  if (failure !== null) throw new Error(failure);
  return new Response(readFileSync(${JSON.stringify(payloadFile)}, "utf8"), { status: ${status} });
};
`;

    const envEntries = new Map<string, string>([
      ["PATH", process.env["PATH"] ?? ""],
      ["NODE_OPTIONS", `--import=${pathToFileURL(preloadFile).href}`],
      ["CLOUDFLARE_ACCOUNT_ID", SYNTHETIC_ACCOUNT_ID],
      ["CLOUDFLARE_API_TOKEN", SYNTHETIC_TOKEN],
    ]);

    if (options.env !== undefined) {
      for (const [key, value] of Object.entries(options.env)) {
        if (value === undefined) {
          envEntries.delete(key);
        } else {
          envEntries.set(key, value);
        }
      }
    }

    writeFileSync(payloadFile, options.payload ?? "");
    writeFileSync(preloadFile, preload);

    const result = spawnSync("bash", ["apps/bot/scripts/funnel.sh", days], {
      cwd: new URL("../../../", import.meta.url),
      env: Object.fromEntries(envEntries),
      encoding: "utf8",
    });

    const recorded: RecordedFetch | null = existsSync(requestFile)
      ? JSON.parse(readFileSync(requestFile, "utf8"))
      : null;

    return { result, recorded };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the funnel script posts SQL directly to Cloudflare Analytics Engine and formats sorted rows", () => {
  const { result, recorded } = runFunnel({
    payload: JSON.stringify({
      data: [
        { step: "sent", question: "", number: 0, drafts: "1" },
        { step: "answer", question: "role", number: 2, drafts: 3 },
        { step: "start", question: "", number: 0, drafts: 5 },
        { step: "stop_age", question: "age", number: 1, drafts: "0" },
      ],
    }),
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split("\n"), [
    "    5  start",
    "    3  answered Q2 role",
    "    0  stop_age at Q1",
    "    1  sent",
  ]);
  assert.ok(recorded !== null);
  assert.equal(recorded.url, `https://api.cloudflare.com/client/v4/accounts/${SYNTHETIC_ACCOUNT_ID}/analytics_engine/sql`);
  assert.equal(recorded.method, "POST");
  assert.equal(recorded.redirect, "error");
  assert.equal(recorded.hasSignal, true);
  assert.equal(recorded.authorization, `Bearer ${SYNTHETIC_TOKEN}`);
  assert.equal(recorded.contentType, "text/plain; charset=utf-8");
  assert.match(recorded.body, /COUNT\(DISTINCT blob3\) AS drafts/u);
  assert.match(recorded.body, /FROM tiger_team_apply_funnel/u);
  assert.match(recorded.body, /INTERVAL '7' DAY/u);
  assert.match(recorded.body, /FORMAT JSON/u);
});

test("the funnel script accepts an empty data array with empty stdout", () => {
  const { result } = runFunnel({ payload: '{"data":[]}' });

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
    JSON.stringify({ data: [{ step: "answer", question: "role\n\u001b[31mforged", number: 1, drafts: 1 }] }),
    `{"data":[{"step":"start","question":"${"a".repeat(1_100_000)}","number":0,"drafts":1}]}`,
    JSON.stringify({
      data: [
        { step: "start", question: "", number: 0, drafts: 2 },
        { step: "answer", question: "", number: 1, drafts: 1 },
      ],
    }),
  ];

  for (const payload of invalidPayloads) {
    const { result } = runFunnel({ payload });

    assert.equal(result.status, 1, payload);
    assert.equal(result.stdout, "", payload);
    assert.equal(result.stderr, "Invalid Analytics Engine funnel response.\n", payload);
  }
});

test("the funnel script refuses non-2xx HTTP and network errors without leaking credentials", () => {
  for (const status of [401, 403, 500]) {
    const { result } = runFunnel({
      status,
      payload: `error echoing ${SYNTHETIC_TOKEN}`,
    });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `Analytics Engine query failed (HTTP ${status}).\n`);
    assert.equal(result.stderr.includes(SYNTHETIC_TOKEN), false);
  }

  const network = runFunnel({ throwError: `connect failed for ${SYNTHETIC_TOKEN}` });

  assert.equal(network.result.status, 1);
  assert.equal(network.result.stdout, "");
  assert.equal(network.result.stderr, "Analytics Engine query failed.\n");
  assert.equal(network.result.stderr.includes(SYNTHETIC_TOKEN), false);
});

test("the funnel script refuses missing credentials, invalid account IDs, and invalid days before making a request", () => {
  const cases: readonly { readonly label: string; readonly options: FunnelRunOptions; readonly stderr: RegExp }[] = [
    {
      label: "missing account ID",
      options: { env: { CLOUDFLARE_ACCOUNT_ID: undefined } },
      stderr: /CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required/u,
    },
    {
      label: "missing API token",
      options: { env: { CLOUDFLARE_API_TOKEN: undefined } },
      stderr: /CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required/u,
    },
    {
      label: "invalid account ID with path traversal",
      options: { env: { CLOUDFLARE_ACCOUNT_ID: "../other" } },
      stderr: /Invalid CLOUDFLARE_ACCOUNT_ID/u,
    },
    {
      label: "short account ID",
      options: { env: { CLOUDFLARE_ACCOUNT_ID: "a" } },
      stderr: /Invalid CLOUDFLARE_ACCOUNT_ID/u,
    },
    {
      label: "uppercase account ID",
      options: { env: { CLOUDFLARE_ACCOUNT_ID: "0123456789ABCDEF0123456789ABCDEF" } },
      stderr: /Invalid CLOUDFLARE_ACCOUNT_ID/u,
    },
    {
      label: "oversized account ID",
      options: { env: { CLOUDFLARE_ACCOUNT_ID: `${SYNTHETIC_ACCOUNT_ID}0` } },
      stderr: /Invalid CLOUDFLARE_ACCOUNT_ID/u,
    },
    {
      label: "invalid days",
      options: { days: "abc" },
      stderr: /Days must be a whole number/u,
    },
  ];

  for (const entry of cases) {
    const { result, recorded } = runFunnel(entry.options);

    assert.equal(result.status, 1, entry.label);
    assert.equal(result.stdout, "", entry.label);
    assert.match(result.stderr, entry.stderr, entry.label);
    assert.equal(recorded, null, entry.label);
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
