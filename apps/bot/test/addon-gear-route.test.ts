import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { looseStruct } from "@tiger/core/schema";
import { prepareAddonRequest } from "../src/addon-api.ts";
import type { AddonJson } from "../src/stores/addon-wire.ts";
import { openFixture, UPLOAD } from "./core/addon-fixture.ts";
import { runPreparedAddon } from "./run-effect.ts";

const PATH = "/api/addon/gear/sync";

const NOW = Date.parse(UPLOAD) / 1000;

const HELM = { slot: 1, item_id: 100, item_name: "Helm of Light", quality: 4, enchant_id: 0, enchant_name: null, can_enchant: true, missing_enchant: true };

const CHEST = { slot: 5, item_id: 102, item_name: "Chestplate", quality: 4, enchant_id: 1891, enchant_name: "Greater Stats +4", can_enchant: true, missing_enchant: false };

const results = Schema.decodeUnknownSync(Schema.Struct({ results: Schema.Array(looseStruct({ index: Schema.Finite, status: Schema.String, reason: Schema.optional(Schema.String) })) }));

function observation(character: string, rows: AddonJson[] = [HELM, CHEST], scannedAt = NOW) {
  return { character, scanned_at: scannedAt, rows };
}

async function fixture() {
  const f = await openFixture();
  const env = { DB: f.d1, JOBS: { async send() {} } };
  const installer = await f.memberInstall("m1");
  const clock = { now: UPLOAD };

  function request(init: RequestInit) {
    const prepared = prepareAddonRequest(new Request(`https://tigerteam.gg${PATH}`, init), env, UPLOAD, () => clock.now, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()));

    return runPreparedAddon(env, prepared);
  }

  function sendText(text: string, key: string | null = installer.update_key) {
    const headers = new Headers({ "content-type": "application/json", "CF-Connecting-IP": "203.0.113.7" });

    if (key !== null) headers.set("authorization", `Bearer ${key}`);

    return request({ method: "POST", body: text, headers });
  }

  const send = (body: AddonJson, key: string | null = installer.update_key) => sendText(JSON.stringify(body), key);
  const items = () => String(f.database.prepare("SELECT items FROM character_gear WHERE character_id = 1").get()?.["items"]);

  return { f, installer, request, send, sendText, clock, items };
}

test("a failed gear-route write logs only the service and failure class", async t => {
  const { f, send } = await fixture();
  t.after(() => f.database.close());
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => errors.push(line));
  f.database.exec("CREATE TRIGGER fail_write BEFORE INSERT ON character_gear BEGIN SELECT RAISE(ABORT, 'private fixture text'); END");

  assert.equal((await send({ observations: [observation("Alder")] }))?.status, 503);
  assert.equal(errors.length, 1);
  assert.match(errors.join(""), /addon_member_scans/u);
  assert.doesNotMatch(errors.join(""), /private fixture text/u);
});

test("the gear route keeps the scans of the key's member, in order, and answers each observation", async t => {
  const { f, send } = await fixture();

  t.after(() => f.database.close());
  const response = await send({ observations: [observation("Alder Stone"), observation("Birch Vale"), observation("Nobody Here"), observation("Alder", [HELM, { ...CHEST, quality: 9 }]), observation("Alder Stone", [HELM], NOW - 3600), observation("Alder Stone")] });

  assert.equal(response?.status, 200);
  assert.deepEqual(results(await response?.json()).results, [
    { index: 0, status: "applied" },
    { index: 1, status: "rejected", reason: "not_owned" },
    { index: 2, status: "rejected", reason: "unregistered" },
    { index: 3, status: "rejected", reason: "invalid_content" },
    { index: 4, status: "superseded" },
    { index: 5, status: "duplicate" },
  ]);
  assert.deepEqual(f.rows("SELECT character_id, scanned_at FROM character_gear"), [{ character_id: 1, scanned_at: NOW }]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0, "a gear scan is not an event");
});

test("the gear route takes a scan from a PC that is ahead, and keeps the new gear after the clock is fixed", async t => {
  const { f, send, clock, items } = await fixture();

  t.after(() => f.database.close());

  const run = async (rows: AddonJson[], scannedAt: number, serverSeconds: number) => {
    clock.now = new Date((NOW + serverSeconds) * 1000).toISOString();

    return results(await (await send({ observations: [observation("Alder", rows, scannedAt)] }))?.json()).results[0];
  };

  assert.deepEqual(await run([HELM], NOW + 290, 0), { index: 0, status: "applied" });
  assert.deepEqual(await run([CHEST], NOW + 1100, 100), { index: 0, status: "applied" }, "a PC far ahead is not refused");
  assert.deepEqual(await run([HELM, CHEST], NOW + 200, 200), { index: 0, status: "applied" }, "the clock is fixed and the new gear wins");
  assert.deepEqual(JSON.parse(items()), [HELM, CHEST]);
});

test("the gear route changes no character, loot or spec data", async t => {
  const { f, send } = await fixture();

  t.after(() => f.database.close());

  const snapshot = () => JSON.stringify([
    f.database.prepare("SELECT * FROM characters ORDER BY id").all(),
    ...["loot", "addon_events", "addon_awards", "qm_claims", "character_talents"].map(table => f.count(`SELECT COUNT(*) AS n FROM ${table}`)),
  ]);

  const before = snapshot();

  await send({ observations: [observation("Alder Stone"), observation("Ash Grove")] });
  assert.equal(snapshot(), before);
});

test("the gear route refuses what the talent route refuses: no key, a wrong key, a grant, a bad envelope and a wrong method", async t => {
  const { f, installer, request, send, sendText } = await fixture();

  t.after(() => f.database.close());

  for (const key of [null, "0".repeat(64), "not-a-key", installer.grant]) assert.equal((await send({ observations: [observation("Alder")] }, key))?.status, 401);

  for (const body of [{ observations: [] }, { observations: Array.from({ length: 11 }, () => observation("Alder")) }, { observations: [observation("Alder")], extra: 1 }, []]) {
    assert.equal((await send(body))?.status, 400);
  }

  for (const text of ["not json", "{"]) assert.equal((await sendText(text))?.status, 400);

  assert.equal((await sendText(JSON.stringify({ observations: [observation("Alder")], pad: "x".repeat(262_144) })))?.status, 413);
  assert.equal((await request({ headers: { authorization: `Bearer ${installer.update_key}` } }))?.status, 405);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(UPLOAD);
  assert.equal((await send({ observations: [observation("Alder")] }))?.status, 401, "a member who left has no key");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM character_gear"), 0);
});

test("the gear route allows 30 requests for a member in a ten-minute window and then waits", async t => {
  const { f, send } = await fixture();

  t.after(() => f.database.close());

  for (let i = 0; i < 30; i += 1) assert.equal((await send({ observations: [observation("Alder")] }))?.status, 200);
  const limited = await send({ observations: [observation("Alder")] });

  assert.equal(limited?.status, 429);
  assert.match(limited?.headers.get("Retry-After") ?? "", /^\d+$/u);
});

test("the gear route reads a gzip body like the other sync routes", async t => {
  const { f, installer, request } = await fixture();

  t.after(() => f.database.close());
  const body = new Blob([JSON.stringify({ observations: [observation("Alder Stone")] })]).stream().pipeThrough(new CompressionStream("gzip"));
  const headers = new Headers({ "content-type": "application/json", "content-encoding": "gzip", "CF-Connecting-IP": "203.0.113.8", authorization: `Bearer ${installer.update_key}` });
  const response = await request({ method: "POST", body: await new Response(body).arrayBuffer(), headers });

  assert.equal(response?.status, 200);
  assert.deepEqual(results(await response?.json()).results, [{ index: 0, status: "applied" }]);
});
