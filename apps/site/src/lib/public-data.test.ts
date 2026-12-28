import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import roster from "../data/roster.json" with { type: "json" };
import { loadPublicData, type BuildWait } from "./public-data.ts";

const decodeAddress = Schema.decodeUnknownSync(Schema.Struct({ port: positiveInt }));

const SHORT_WAIT: BuildWait = { totalMs: 400, firstDelayMs: 20, maxDelayMs: 50 };

const KEYS = ["PUBLIC_WORKER_URL", "PUBLIC_DATA_REQUIRE_LIVE", "PUBLIC_EXPECTED_RELEASE"] as const;

async function withEnv<T>(values: Partial<Record<(typeof KEYS)[number], string>>, body: () => Promise<T>): Promise<T> {
  const saved = KEYS.map(key => [key, process.env[key]] as const);

  for (const key of KEYS) {
    const value = values[key];

    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }

  try {
    return await body();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

interface Worker {
  readonly url: string;
  readonly requests: string[];
  close(): Promise<void>;
}

async function worker(up: boolean, release: (count: number) => string | undefined = () => "release-1"): Promise<Worker> {
  const requests: string[] = [];
  const counts = new Map<string, number>();

  const server = createServer((request, response) => {
    const path = request.url ?? "";
    const count = (counts.get(path) ?? 0) + 1;
    const id = release(count);

    counts.set(path, count);
    requests.push(path);
    response.setHeader("Content-Type", "application/json");

    if (id !== undefined) response.setHeader("X-Release-Id", id);
    response.end(JSON.stringify(
      Match.value(path).pipe(
        Match.when("/public/roster.json", () => roster),
        Match.when("/public/progress.json", () => ({ raids: [] })),
        Match.when("/public/prized.json", () => ({ revision: 0, prized: [] })),
        Match.orElse(() => ({ loot: [] })),
      ),
    ));
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = decodeAddress(server.address());
  const close = () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));

  if (up) return { url: `http://127.0.0.1:${port}`, requests, close };

  await close();

  return { url: `http://127.0.0.1:${port}`, requests, close: async () => undefined };
}

const strict = (url: string) => ({ PUBLIC_WORKER_URL: url, PUBLIC_DATA_REQUIRE_LIVE: "1", PUBLIC_EXPECTED_RELEASE: "release-1" });

test("a build with an unreachable Worker falls back to the checked-in state", async () => {
  const stand = await worker(false);
  const data = await withEnv({ PUBLIC_WORKER_URL: stand.url }, () => loadPublicData(SHORT_WAIT));

  assert.deepEqual([data.roster.source, data.progress.source, data.loot.source, data.prized.source], ["fallback", "fallback", "fallback", "fallback"]);
});

test("a build without the strict switch takes live data whatever the release ID", async () => {
  const stand = await worker(true, () => "another-release");

  try {
    const data = await withEnv({ PUBLIC_WORKER_URL: stand.url }, () => loadPublicData(SHORT_WAIT));

    assert.deepEqual([data.roster.source, data.progress.source, data.loot.source, data.prized.source], ["live", "live", "live", "live"]);
    assert.equal(stand.requests.length, 4);
  } finally {
    await stand.close();
  }
});

test("a refresh build needs the expected release ID", async () => {
  await assert.rejects(withEnv({ PUBLIC_WORKER_URL: "http://127.0.0.1:1", PUBLIC_DATA_REQUIRE_LIVE: "1" }, () => loadPublicData(SHORT_WAIT)), /needs PUBLIC_EXPECTED_RELEASE/u);
});

test("a refresh build accepts a Worker that answers with the expected release at once", async () => {
  const stand = await worker(true);

  try {
    const data = await withEnv(strict(stand.url), () => loadPublicData(SHORT_WAIT));

    assert.deepEqual([data.roster.release, data.progress.release, data.loot.release, data.prized.release], ["release-1", "release-1", "release-1", "release-1"]);
    assert.equal(stand.requests.length, 4);
  } finally {
    await stand.close();
  }
});

test("a refresh build retries while the previous Worker answers, then accepts the expected release", async () => {
  const stand = await worker(true, count => count <= 3 ? "release-0" : count === 4 ? undefined : "release-1");

  try {
    const data = await withEnv(strict(stand.url), () => loadPublicData({ totalMs: 5_000, firstDelayMs: 10, maxDelayMs: 20 }));

    assert.deepEqual([data.roster.release, data.progress.release, data.loot.release, data.prized.release], ["release-1", "release-1", "release-1", "release-1"]);
    assert.equal(stand.requests.length, 20);
  } finally {
    await stand.close();
  }
});

test("a refresh build fails after the bound when the Worker keeps answering with another release", async () => {
  const stand = await worker(true, () => "release-0");

  try {
    await assert.rejects(
      withEnv(strict(stand.url), () => loadPublicData(SHORT_WAIT)),
      /\/public\/(roster|progress|loot|prized)\.json from release release-1 at http:\/\/127\.0\.0\.1:\d+, but it saw release-0 for/u,
    );
    assert.ok(stand.requests.length > 4, "it asked more than once per feed");
  } finally {
    await stand.close();
  }
});

test("a missing build header is a mismatch", async () => {
  const stand = await worker(true, () => undefined);

  try {
    await assert.rejects(withEnv(strict(stand.url), () => loadPublicData(SHORT_WAIT)), /but it saw \(no header\) for/u);
  } finally {
    await stand.close();
  }
});

test("a refresh build with an unreachable Worker fails and names the fallback", async () => {
  const stand = await worker(false);

  await assert.rejects(withEnv(strict(stand.url), () => loadPublicData(SHORT_WAIT)), /but it saw \(fallback\) for/u);
});
