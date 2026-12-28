import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { URL } from "node:url";
import { stampDebugId } from "../../bot/sentry-debug-id.ts";
import { bundleDebugIds } from "../../bot/scripts/upload-sourcemaps.ts";
import { agentBuildId } from "../scripts/agent-build-id.ts";
import { agentBundle } from "../scripts/agent-config.ts";

const bundleFile = (name: string) => readFile(new URL(name, agentBundle), "utf8");

test("the deployed bundle is the Wrangler build plus its debug ID, and the map names the same ID", async () => {
  const raw = { code: await readFile(new URL("../dist/worker.js", import.meta.url), "utf8"), map: await readFile(new URL("../dist/worker.js.map", import.meta.url), "utf8") };
  const stamped = stampDebugId(raw.code, raw.map);

  assert.notEqual(stamped.code, raw.code);
  assert.equal(await bundleFile("worker.js"), stamped.code);
  assert.equal(await bundleFile("worker.js.map"), stamped.map);
  assert.deepEqual(bundleDebugIds(new URL(agentBundle).pathname), [stamped.debugId]);
});

test("the release ID of the Worker covers the stamped bytes, so one release ID names one map", async () => {
  const before = await agentBuildId();

  assert.match(before, /^[0-9a-f]{64}$/u);
  assert.equal(await agentBuildId(), before);
  assert.match(await bundleFile("worker.js"), new RegExp(`_sentryDebugIds\\[s\\]="${bundleDebugIds(new URL(agentBundle).pathname)[0]}"`, "u"));
});
