import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import * as Effect from "effect/Effect";
import type { AddonJson } from "../src/stores/addon-wire.ts";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { MAX_ADDON_REPLY_BYTES } from "../src/stores/craft-format.ts";
import { replayLegendaryRaid } from "../src/domain/legendary-reconciliation.ts";
import { award, claims, craftEvent, DEADLINE, given, INSTALL_ONE, INSTALL_TWO, lootSeen, memberCraftOperation, NAMES, OFFICERS, openFixture, RAID_CHANNEL, RAID_START, roster, seedCraftBooks, SETTLE, UPLOAD } from "./core/addon-fixture.ts";
import { prepareAddonRequest, processAddonSettlementJob, runAddonSettlementMaintenance, settleRaidsNow } from "../src/addon-api.ts";
import { handleAddonCommand } from "../src/addon-commands.ts";
import { heldReply } from "../src/addon-ops.ts";
import type { CommandInput } from "../src/command-context.ts";
import { resolveRecipe } from "../src/game-lookup.ts";
import { pruneBotHistory } from "../src/bot-history.ts";
import { deferred } from "./away-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runPreparedAddon } from "./run-effect.ts";

const SHIELD = { slot: "Creature-0-1:1", item: "Shield", itemId: 5001 } as const;

const SHIELD_SEEN = lootSeen(2, 2340, "One", [SHIELD]);

const SHIELD_CLAIMS = claims(3, 2390, { ...SHIELD, entries: [{ name: NAMES.m1, claim: "main" }, { name: NAMES.m2, claim: "main" }] });

const EVERYONE = [NAMES.m1, NAMES.m2, NAMES.m3, NAMES.m4, NAMES.m5];

const MEMBER_CRAFT_PATH = "/api/addon/crafts/sync";

const stateReply = looseStruct({ acked_seq: Schema.Finite, state: looseStruct({ awards: Schema.Array(looseStruct({ state: Schema.String, winner: Schema.NullOr(Schema.String), given_to: Schema.NullOr(Schema.String) })), season: Schema.NullOr(looseStruct({ ledger_revision: Schema.Finite })) }) });

async function fixture(t: TestContext) {
  const f = await openFixture();
  t.after(() => f.database.close());
  const queued: string[] = [];
  const delays: number[] = [];

  const env = { DB: f.d1, JOBS: { async send(message: { readonly id: string }, options?: { delaySeconds: number }) {
    if (options) delays.push(options.delaySeconds);
    else queued.push(message.id);
  } }, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS, DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL };

  async function link(memberId: string, address = "203.0.113.7"): Promise<string> {
    const issued = await f.data.issueLinkCode(memberId, UPLOAD);

    if (issued.outcome !== "ok") throw new Error("No link code");
    const response = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/link", { code: issued.code, install_name: "Test PC" }, undefined, address), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

    return Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)), member: Schema.String }))(await response?.json()).token;
  }

  async function runJobs(at: string): Promise<readonly unknown[]> {
    const outcomes: unknown[] = [];

    const settlements = queued.filter(job => job.startsWith("addon-settle:"));

    queued.splice(0, queued.length, ...queued.filter(job => !job.startsWith("addon-settle:")));

    for (const id of settlements) {
      const job = await runTestEffect(f.d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id })));

      if (job === null) continue;

      try {
        outcomes.push(await runTestEffect(env, processAddonSettlementJob(job, env, () => new Date(at))));
      } catch (error) {
        outcomes.push(error);
      }
    }

    return outcomes;
  }

  const shield = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);

  return { f, env, queued, delays, link, runJobs, winner: shield.winner, shield };
}

function request(path: string, text: string, token: string | undefined, address = "203.0.113.7"): Request {
  const headers = new Headers({ "content-type": "application/json", "CF-Connecting-IP": address });

  if (token !== undefined) headers.set("authorization", `Bearer ${token}`);

  return new Request(`https://tigerteam.gg${path}`, { method: "POST", body: text, headers });
}

function post(path: string, body: AddonJson, token?: string, address?: string): Request {
  return request(path, JSON.stringify(body), token, address);
}

test("a request without a valid token is refused with 401, and a revoked token too", async t => {
  const { f, env, link } = await fixture(t);

  const token = await link("officer");
  const body = { install_id: INSTALL_ONE, events: [] };

  for (const refused of [post("/api/addon/sync", body), post("/api/addon/sync", body, "0".repeat(64)), post("/api/addon/sync", body, "not-a-token"), new Request("https://tigerteam.gg/api/addon/state")]) {
    const response = await runPreparedAddon(env, prepareAddonRequest(refused, env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

    assert.equal(response?.status, 401);
    assert.deepEqual(await response?.json(), { error: "unauthorized" });
  }

  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", body, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200);
  await f.data.revokeDevices("officer", UPLOAD);
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events: [roster(1, 600, EVERYONE)] }, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 401, "a revoked token is refused");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0);
});

test("must fail: a sync with the install id of another device is refused with 409 install_in_use and stores nothing", async t => {
  const { f, env, link } = await fixture(t);

  const first = await link("officer");
  const second = await link("standin", "203.0.113.8");

  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events: [roster(1, 600, EVERYONE)] }, first), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200);
  const refused = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events: [roster(2, 700, EVERYONE)] }, second), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(refused?.status, 409);
  assert.deepEqual(await refused?.json(), { error: "install_in_use" });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 1);
});

test("the routes refuse a used code, a fresh code after 10 minutes, a big body, 501 events, the wrong method and an 11th link try", async t => {
  const { f, env, link } = await fixture(t);

  const token = await link("standin");
  const used = await f.data.issueLinkCode("officer", UPLOAD);

  if (used.outcome !== "ok") throw new Error("No code");
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/link", { code: used.code, install_name: "PC" }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200);
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/link", { code: used.code, install_name: "PC" }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 400, "a code works once");
  const fresh = await f.data.issueLinkCode("officer", UPLOAD);

  if (fresh.outcome !== "ok") throw new Error("No code");
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/link", { code: fresh.code, install_name: "PC" }, undefined, "203.0.113.9"), env, "2026-09-18T19:20:01.000Z", undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 400, "an unused code expires");
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(request("/api/addon/link", "not json", undefined), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 400);

  const tooMany = { install_id: INSTALL_ONE, events: Array.from({ length: 501 }, (_, index) => ({ seq: index + 1, kind: "roster", at: 1_790_000_000, members: [] })) };
  const refused = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", tooMany, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(refused?.status, 400);
  assert.deepEqual(await refused?.json(), { error: "too_many_events" });
  const refusedImport = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/legendary/import", { ...tooMany, raid_id: 1 }, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(refusedImport?.status, 400);
  assert.deepEqual(await refusedImport?.json(), { error: "bad_request" });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0, "501 events store nothing");
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(request("/api/addon/sync", JSON.stringify({ install_id: INSTALL_ONE, events: [{ pad: "x".repeat(270_000) }] }), token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 413);
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/sync", { headers: { authorization: `Bearer ${token}` } }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 405);
  assert.equal(await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/other"), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))), null);

  const statuses: number[] = [];

  for (let attempt = 0; attempt < 11; attempt += 1) statuses.push((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/link", { code: "ABCD-EFGH", install_name: "PC" }, undefined, "198.51.100.4"), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status ?? 0);
  assert.deepEqual(statuses, [...Array.from({ length: 10 }, () => 400), 429]);
});

test("must fail: two syncs of one minute start two settlement jobs, one for each acked seq", async t => {
  const { env, queued, link } = await fixture(t);

  const token = await link("officer");
  const sync = (events: AddonJson[]) => runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events }, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal((await sync([roster(1, 600, EVERYONE)]))?.status, 200);
  assert.equal((await sync([roster(2, 900, EVERYONE)]))?.status, 200);
  const jobs = queued.filter(id => id.startsWith("addon-settle:"));

  assert.equal(jobs.length, 2, "the second sync of the minute starts its own job");
  assert.equal(new Set(jobs).size, 2);
});

test("a sync with a gap in the seqs still kicks the settlement of its new events, and the event that fills the gap kicks again", async t => {
  const { env, queued, link } = await fixture(t);

  const token = await link("officer");
  const sync = (events: AddonJson[]) => runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events }, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const jobs = () => queued.filter(id => id.startsWith("addon-settle:"));

  assert.equal(Schema.decodeUnknownSync(stateReply)(await (await sync([roster(1, 600, EVERYONE)]))?.json()).acked_seq, 1);
  assert.equal(jobs().length, 1);
  assert.equal(Schema.decodeUnknownSync(stateReply)(await (await sync([roster(3, 900, EVERYONE)]))?.json()).acked_seq, 1, "seq 2 is missing, so the ack stays at 1");
  assert.equal(jobs().length, 2, "the new seq 3 has its own kick");
  assert.equal(Schema.decodeUnknownSync(stateReply)(await (await sync([roster(2, 700, EVERYONE)]))?.json()).acked_seq, 3);
  assert.equal(jobs().length, 3, "the event that fills the gap has its own kick");
  assert.equal(new Set(jobs()).size, 3);
});

test("a resend of stored events at the same time queues no job, moves no generation and reports no loot write", async t => {
  const { f, env, queued, link } = await fixture(t);

  const token = await link("officer");
  const writes: number[] = [];
  const sync = (events: AddonJson[]) => runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events }, token), env, UPLOAD, () => UPLOAD, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), () => writes.push(1)));
  const events = [roster(1, 600, EVERYONE), roster(2, 700, EVERYONE)];

  assert.equal((await sync(events))?.status, 200);
  assert.equal(queued.length, 1);
  assert.equal(writes.length, 1);

  assert.equal(Schema.decodeUnknownSync(stateReply)(await (await sync(events))?.json()).acked_seq, 2);
  assert.equal(queued.length, 1, "the resend starts no job");
  assert.equal(writes.length, 1, "the resend writes no loot");
  assert.deepEqual(f.rows("SELECT raid_id, upload_generation FROM addon_raid_settlements"), [{ raid_id: 1, upload_generation: 1 }]);
});

test("a queue that refuses the kick does not fail the sync, and the job waits for the recovery run", async t => {
  const { f, env, link } = await fixture(t);

  const token = await link("officer");
  const broken = { ...env, JOBS: { async send(): Promise<void> { throw new Error("queue down"); } } };
  const reply = await runPreparedAddon(broken, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events: [roster(1, 600, EVERYONE)] }, token), broken, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(reply?.status, 200);
  assert.deepEqual(f.rows("SELECT state FROM jobs WHERE id LIKE 'addon-settle:1:%'"), [{ state: "created" }]);
});

test("two raids with the same start: the sync stamps the raid of the upload, and the state follows the officer's raid or the one in raid_id", async t => {
  const { f, env, link } = await fixture(t);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  const token = await link("officer");
  const during = "2026-09-18T18:00:00.000Z";
  const events = [{ ...roster(1, 600, EVERYONE), raid_id: 2, package_id: "p2-1" }];
  const synced = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events }, token), env, during, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const raidOf = looseStruct({ state: looseStruct({ raid: Schema.NullOr(looseStruct({ id: Schema.Finite })), package_id: Schema.NullOr(Schema.String) }) });
  const reply = Schema.decodeUnknownSync(raidOf)(await synced?.json());

  assert.deepEqual([reply.state.raid?.id, reply.state.package_id], [2, "p2-1"], "the reply follows the raid that the upload named");
  assert.deepEqual(f.rows("SELECT raid_id, package_id FROM addon_events"), [{ raid_id: 2, package_id: "p2-1" }]);

  const read = async (query: string) => Schema.decodeUnknownSync(raidOf)(await (await runPreparedAddon(env, prepareAddonRequest(new Request(`https://tigerteam.gg/api/addon/state${query}`, { headers: { authorization: `Bearer ${token}` } }), env, during, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.json());

  assert.equal((await read("?raid_id=1")).state.raid?.id, 1, "raid_id picks the other raid");
  assert.equal((await read("?raid_id=nope")).state.raid?.id, 2, "a bad raid_id is ignored");
});

test("a complete raid settles once after five quiet minutes when the last upload is ten minutes after the end", async t => {
  const { f, env, queued, delays, link, runJobs, winner, shield } = await fixture(t);

  const token = await link("officer");
  const events = [roster(1, 600, EVERYONE), SHIELD_SEEN, SHIELD_CLAIMS, award(4, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(5, 2410, NAMES[winner], SHIELD)];
  const first = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events }, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const body = Schema.decodeUnknownSync(stateReply)(await first?.json());

  assert.equal(first?.status, 200);
  assert.equal(body.acked_seq, 5, "seq 1 to 5, with the loot window and the claims event");
  assert.deepEqual(body.state.awards.map(entry => [entry.state, entry.winner, entry.given_to]), [["pending", NAMES[winner], NAMES[winner]]]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0, "a sync books nothing");

  const [early] = await runJobs(UPLOAD);

  assert.equal(early, true);
  assert.deepEqual(delays, [5 * 60 + 5], "five quiet minutes plus the queue delay");

  const due = "2026-09-18T19:15:00.000Z";

  await runTestEffect(env, runAddonSettlementMaintenance(env, "2026-09-18T19:14:59.000Z"));
  assert.deepEqual(await runJobs("2026-09-18T19:14:59.000Z"), []);
  await runTestEffect(env, runAddonSettlementMaintenance(env, due));
  assert.deepEqual(await runJobs(due), [true]);
  assert.deepEqual(f.rows("SELECT state, settled_at FROM addon_raid_settlements WHERE raid_id = 1"), [{ state: "settled", settled_at: due }]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 1);
  assert.deepEqual(queued.filter(id => id.startsWith("gear-loot-")).length, 1, "the review job is sent");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'addon-loot-summary:%'"), 1);

  const before = f.accounts();

  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events }, token), env, "2026-09-18T21:00:00.000Z", undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200);
  await runTestEffect(env, runAddonSettlementMaintenance(env, DEADLINE));
  await runJobs(DEADLINE);
  await runTestEffect(env, runAddonSettlementMaintenance(env, "2026-09-19T01:05:00.000Z"));
  await runJobs("2026-09-19T01:05:00.000Z");
  assert.deepEqual(f.accounts(), before, "a resend books nothing");
  const summaries = f.rows("SELECT payload FROM jobs WHERE id = 'addon-loot-summary:1'");

  assert.equal(summaries.length, 1);
  assert.match(String(summaries[0]?.["payload"]), /Shield \(One\)/u);
  assert.match(String(summaries[0]?.["payload"]), new RegExp(RAID_CHANNEL, "u"), "the summary goes to the raid channel when the raid has no thread");
  const read = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/state", { headers: { authorization: `Bearer ${token}` } }), env, "2026-09-18T21:00:00.000Z", undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.deepEqual(Schema.decodeUnknownSync(stateReply)(await read?.json()).state.awards.map(entry => entry.state), ["delivered"]);
});

test("an award uploaded after settlement stays out of pending loot and alerts officers once", async t => {
  const { f, env, queued, link, runJobs, winner, shield } = await fixture(t);

  const token = await link("officer");
  const events = [roster(1, 600, EVERYONE), SHIELD_SEEN, SHIELD_CLAIMS, award(4, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(5, 2410, NAMES[winner], SHIELD)];

  await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events }, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  await runJobs("2026-09-18T19:15:00.000Z");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_raid_settlements WHERE state = 'settled'"), 1);
  const later = { slot: "Creature-0-2:1", item: "Late Shield", itemId: 5002 };
  const extra = [award(6, 3000, { ...later, order: 2, revision: f.revision(), ...shield.fields }), given(7, 3010, NAMES[winner], later)];
  const accounts = f.accounts();

  for (const at of ["2026-09-18T19:19:00.000Z", "2026-09-18T19:25:00.000Z"]) {
    const result = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events: extra }, token), env, at, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
    const reply = Schema.decodeUnknownSync(stateReply)(await result?.json());

    assert.equal(reply.acked_seq, 7);
    assert.deepEqual(reply.state.awards.map(row => row.state), ["delivered"]);
    await runTestEffect(env, runAddonSettlementMaintenance(env, at));
    await runJobs(at);
  }

  const notices = f.rows("SELECT id FROM jobs WHERE json_extract(payload, '$.channel_id') = ? AND payload LIKE '%Late Shield%'", OFFICERS);

  assert.equal(notices.length, 1);
  assert.equal(queued.filter(id => id === notices[0]?.["id"]).length, 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 1);
  assert.deepEqual(f.accounts(), accounts);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'addon-loot-summary:%'"), 1);
});

test("a stand-in officer with no loot duty runs the raid, and the award is recorded for them", async t => {
  const { f, env, link, runJobs, winner, shield } = await fixture(t);

  const token = await link("standin");

  await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events: [roster(1, 600, EVERYONE), SHIELD_SEEN, SHIELD_CLAIMS, award(4, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }), given(5, 2410, NAMES[winner], SHIELD)] }, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  await runTestEffect(env, runAddonSettlementMaintenance(env, SETTLE));
  await runJobs(SETTLE);
  assert.deepEqual(f.rows("SELECT recorded_by, evidence FROM qm_delivery_receipts"), [{ recorded_by: "standin", evidence: "addon_observed" }]);
  assert.deepEqual(f.rows("SELECT awarded_by FROM loot"), [{ awarded_by: "standin" }]);
});

test("a replay mismatch books nothing and sends the officers one conflict note", async t => {
  const { f, env, queued, link, runJobs, winner } = await fixture(t);

  const token = await link("officer");
  const loser = winner === "m1" ? "m2" : "m1";
  const before = f.accounts();
  const events = [roster(1, 600, EVERYONE), SHIELD_SEEN, SHIELD_CLAIMS, award(4, 2400, { ...SHIELD, order: 1, winner: NAMES[loser], revision: f.revision() }), given(5, 2410, NAMES[loser], SHIELD)];

  await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events }, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  await runTestEffect(env, runAddonSettlementMaintenance(env, SETTLE));
  await runJobs(SETTLE);
  await runTestEffect(env, runAddonSettlementMaintenance(env, "2026-09-18T20:50:00.000Z"));
  await runJobs("2026-09-18T20:50:00.000Z");

  const enrollment = ["ordinary", "prized", "offspec"].map(ledger => `${ledger} m5 0/1 8`);

  assert.deepEqual(f.accounts(), [...before, ...enrollment].sort(), "only the new member joins the back of each list at settlement");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM loot"), 0);
  const notes = f.rows("SELECT id, payload FROM jobs WHERE id LIKE 'addon-conflict:%'");

  assert.equal(notes.length, 1, "one note, even after a second run");
  assert.ok(queued.includes(String(notes[0]?.["id"])), "the note is sent");
  assert.match(String(notes[0]?.["payload"]), new RegExp(OFFICERS, "u"));
});

test("the maintenance run saves the loot snapshot once, from 30 minutes before the planned start", async t => {
  const { f, env } = await fixture(t);

  f.database.prepare("DELETE FROM raid_loot_snapshots").run();
  await runTestEffect(env, runAddonSettlementMaintenance(env, "2026-09-18T16:29:00.000Z"));
  assert.equal(f.count("SELECT COUNT(*) AS n FROM raid_loot_snapshots"), 0, "not before the freeze, 30 minutes before the planned start");
  await runTestEffect(env, runAddonSettlementMaintenance(env, "2026-09-18T16:35:00.000Z"));
  await runTestEffect(env, runAddonSettlementMaintenance(env, "2026-09-18T16:40:00.000Z"));
  assert.deepEqual(f.rows("SELECT raid_id, taken_at FROM raid_loot_snapshots"), [{ raid_id: 1, taken_at: "2026-09-18T16:35:00.000Z" }]);
});

test("a chain raid without a full loot report messages each GM and Loot & Gear Officer once", async t => {
  const { f, env, queued } = await fixture(t);
  const chainEnv = { ...env, DISCORD_BOT_TOKEN: "test" };
  const after = "2026-09-19T01:05:00.000Z";
  const notices = () => f.rows("SELECT id, payload FROM jobs WHERE id LIKE 'legendary:missing:%' ORDER BY id");

  await runTestEffect(env, runAddonSettlementMaintenance(env, "2026-09-18T16:35:00.000Z"));
  f.database.prepare("UPDATE raid_loot_snapshots SET payload = json_set(payload, '$.legendary', json('{}')) WHERE raid_id = 1").run();
  f.database.prepare("UPDATE raids SET title = 'Onyx raid' WHERE id = 1").run();

  f.database.prepare("INSERT INTO qm_chain_reports (raid_id, state, history, gaps, updated_at) VALUES (1, 'reconciled', '[]', '[]', ?)").run(after);
  await runTestEffect(chainEnv, runAddonSettlementMaintenance(chainEnv, after));
  assert.deepEqual(notices(), [], "a reconciled zero-copy raid gets no notice");

  f.database.prepare("UPDATE qm_chain_reports SET state = 'incomplete' WHERE raid_id = 1").run();
  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-standin', 'standin', 'hash-standin', 'PC', ?)").run(after);
  f.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES ('install-standin-01', 'dev-standin', ?)").run(after);
  f.database.prepare("INSERT INTO qm_chain_packages (raid_id, install_id, package_id, snapshot_id, data_schema, addon_version, bound_at) VALUES (1, 'install-standin-01', 'p', 's', 3, '0.14.16', ?)").run(after);
  await runTestEffect(chainEnv, runAddonSettlementMaintenance(chainEnv, after));
  const missing = notices();

  assert.deepEqual(missing.map(row => row["id"]), ["legendary:missing:1:gm", "legendary:missing:1:loot", "legendary:missing:1:officer", "legendary:missing:1:officers"],
    "one direct message to the GM and the Loot & Gear Officer, the two channel notices, and nothing to an officer without the loot duty");
  const text = String(Schema.decodeUnknownSync(Schema.Struct({ message: Schema.Struct({ content: Schema.String }) }))(JSON.parse(String(missing[0]?.["payload"]))).message.content);

  assert.match(text, /^Raid #1 \(Onyx, <t:\d+:D>\) has no Legendary loot report\./u);
  assert.match(text, /The loot master is unknown/u);
  assert.match(text, /runs the uploader/u);
  assert.doesNotMatch(text, /writer_lost/u, "no writer to record as lost");
  await runTestEffect(chainEnv, runAddonSettlementMaintenance(chainEnv, "2026-09-19T01:10:00.000Z"));
  assert.equal(notices().length, 4, "the notice is sent once per raid");

  f.database.prepare("DELETE FROM jobs WHERE id LIKE 'legendary:missing:%'").run();
  f.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-notice', 'officer', 'hash-notice', 'PC', ?)").run(after);
  f.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES ('install-notice-0001', 'dev-notice', ?)").run(after);
  f.database.prepare(`UPDATE qm_chain_reports SET state = 'incomplete', history = '["install-notice-0001"]',
      gaps = '[{"installId":"install-notice-0001","through":3,"unknownTail":true,"missing":[1],"lost":false}]', unreported_at = NULL WHERE raid_id = 1`).run();
  await runTestEffect(chainEnv, runAddonSettlementMaintenance(chainEnv, after));
  const incomplete = notices();

  assert.deepEqual(incomplete.filter(row => !String(row["id"]).endsWith(":loot") && !String(row["id"]).endsWith(":officers")).map(row => row["id"]),
    ["legendary:missing:1:gm", "legendary:missing:1:officer"], "the officer who is also the writer gets one message");
  const second = String(Schema.decodeUnknownSync(Schema.Struct({ message: Schema.Struct({ content: Schema.String }) }))(JSON.parse(String(incomplete[0]?.["payload"]))).message.content);

  assert.match(second, /has an incomplete Legendary loot report/u);
  assert.match(second, /Loot master addon: <@officer>\./u);
  assert.match(second, /action:writer_lost raid:1 install:install-notice-0001/u);

  f.database.prepare("UPDATE qm_chain_reports SET unreported_at = NULL").run();
  f.database.prepare("CREATE TRIGGER fail_notice BEFORE INSERT ON jobs WHEN NEW.id LIKE 'legendary:%' BEGIN SELECT RAISE(ABORT, 'notice down'); END").run();
  f.database.prepare("DELETE FROM jobs WHERE id LIKE 'legendary:missing:%'").run();
  f.database.prepare("DELETE FROM raid_loot_snapshots WHERE raid_id <> 1").run();
  f.database.prepare("INSERT OR REPLACE INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at) VALUES (1, 'collecting', '2026-09-18T20:00:00.000Z', '2026-09-18T20:00:00.000Z')").run();
  queued.length = 0;
  await assert.doesNotReject(runTestEffect(chainEnv, runAddonSettlementMaintenance(chainEnv, after)));
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_reports WHERE unreported_at IS NULL"), 1, "the notice runs again on the next sweep");
  assert.ok(queued.some(id => id.startsWith("addon-settle:1:")), "the raid settlement still starts");

  f.database.prepare("DROP TRIGGER fail_notice").run();
  f.database.prepare("DELETE FROM jobs WHERE id LIKE 'legendary:missing:%'").run();
  f.database.prepare("UPDATE qm_chain_reports SET gaps = '[{\"installId\":123,\"lost\":\"nope\"}]', unreported_at = NULL WHERE raid_id = 1").run();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (2, '2026-09-18T17:01:00.000Z', '2026-09-18T19:01:00.000Z', 'MC', 'Amber raid', 40, 0, 'planned')").run();
  f.database.prepare("INSERT INTO raid_loot_snapshots (raid_id, taken_at, payload) SELECT 2, taken_at, payload FROM raid_loot_snapshots WHERE raid_id = 1").run();
  f.database.prepare("INSERT INTO qm_chain_packages (raid_id, install_id, package_id, snapshot_id, data_schema, addon_version, bound_at) VALUES (2, 'install-standin-01', 'p2', 's2', 3, '0.14.16', ?)").run(after);
  f.database.prepare(`INSERT INTO qm_chain_reports (raid_id, state, history, gaps, updated_at) VALUES (2, 'incomplete', '["install-notice-0001"]', '[{"installId":"install-notice-0001","through":3,"unknownTail":true,"missing":[1],"lost":false}]', ?)`).run(after);
  await assert.doesNotReject(runTestEffect(chainEnv, runAddonSettlementMaintenance(chainEnv, after)));
  assert.equal(notices().filter(row => String(row["id"]).startsWith("legendary:missing:1:")).length, 0, "corrupt gaps must not queue incomplete notices");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_reports WHERE raid_id = 1 AND unreported_at IS NULL"), 1, "corrupt gaps must not mark the raid unreported");
  assert.equal(notices().filter(row => String(row["id"]).startsWith("legendary:missing:2:")).length, 4, "a corrupt earlier raid must not block later valid raids");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_chain_reports WHERE raid_id = 2 AND unreported_at IS NOT NULL"), 1, "later valid raid is marked unreported");
});

function command(path: readonly string[], actorId: string): CommandInput {
  return { id: "1", actorId, token: "t", channelId: "1", name: "addon", path, values: new Map(), users: {} };
}

test("/officer addon link shows the code once to an officer; a raider is refused; unlink revokes the devices", async t => {
  const { f, env } = await fixture(t);

  const context = { env, now: UPLOAD };
  const shown = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String, flags: Schema.Finite }) }))(await (await runTestEffect(context.env, handleAddonCommand(command(["addon", "link"], "standin"), context)))?.json());

  assert.equal(shown.data.flags, 64, "the reply is private");
  const code = /`([A-Z0-9]{4}-[A-Z0-9]{4})`/u.exec(shown.data.content)?.[1] ?? "";

  assert.notEqual(code, "");
  const linked = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/link", { code, install_name: "PC" }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(linked?.status, 200);
  const raider = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await (await runTestEffect(context.env, handleAddonCommand(command(["addon", "link"], "m1"), context)))?.json());

  assert.match(raider.data.content, /Only officers and the GM/u);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_link_codes WHERE member_id = 'm1'"), 0);

  const token = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }))(await linked?.json()).token;
  const unlinked = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await (await runTestEffect(context.env, handleAddonCommand(command(["addon", "unlink"], "standin"), context)))?.json());

  assert.match(unlinked.data.content, /unlinked/u);
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events: [] }, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 401);
});

test("/officer addon held lists the held events of the officer and puts them in the raid that the officer picks, and the raid settles them", async t => {
  const { f, env, queued } = await fixture(t);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  const officer = await f.device("officer");

  assert.equal((await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, [NAMES.m1]), roster(2, 700, [NAMES.m2])], UPLOAD)).ambiguous, 2);

  const context = { env, now: UPLOAD };
  const reply = async (actor: string, values: ReadonlyMap<string, string> = new Map()) => Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String, flags: Schema.Finite }) }))(await (await runTestEffect(context.env, handleAddonCommand({ ...command(["addon", "held"], actor), values }, context)))?.json());

  const listed = await reply("officer");

  assert.equal(listed.data.flags, 64);
  assert.match(listed.data.content, /2 held events fit more than one raid/u);
  assert.ok(listed.data.content.includes(`\`${INSTALL_ONE.slice(0, 8)}\` of officer: 2 events`), "the uploader, its owner, the count and the time range are listed");
  assert.match((await reply("m1")).data.content, /Only officers and the GM/u);
  assert.match((await reply("standin")).data.content, /no held events/u);
  assert.match((await reply("standin", new Map([["raid", "2"]]))).data.content, /None of your uploaders has a held event/u);
  assert.match((await reply("officer", new Map([["raid", "999"]]))).data.content, /not a scheduled raid/u);
  assert.match((await reply("officer", new Map([["raid", "next"]]))).data.content, /Give the raid number/u, "text is no raid: it never falls back to the next raid");
  assert.match((await reply("officer", new Map([["raid", "tomorrow"]]))).data.content, /Give the raid number/u);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE ambiguous = 1"), 2, "every refusal changed nothing");

  const assigned = await reply("officer", new Map([["raid", "2"]]));

  assert.match(assigned.data.content, /^Done\. 2 held events are in .* now: uploader /u);
  assert.deepEqual(f.rows("SELECT raid_id, ambiguous FROM addon_events ORDER BY seq"), [{ raid_id: 2, ambiguous: 0 }, { raid_id: 2, ambiguous: 0 }]);
  assert.deepEqual(f.rows("SELECT raid_id, upload_generation FROM addon_raid_settlements"), [{ raid_id: 2, upload_generation: 1 }]);
  assert.ok(queued.some(id => id.startsWith("addon-settle:2:")), "the settlement job of the raid is queued");
  assert.match((await reply("officer")).data.content, /no held events/u);
});

test("/officer addon held with two uploaders moves nothing until one is named, then keeps what moved and says what a refused uploader left", async t => {
  const { f, env, queued } = await fixture(t);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  const officer = await f.device("officer");

  assert.equal((await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600, [NAMES.m1]), roster(2, 700, [NAMES.m2])], UPLOAD)).ambiguous, 2);

  const put = (seq: number, raidId: number | null) => f.database.prepare(`INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous)
      VALUES (?, ?, ?, ?, 'award', (SELECT MAX(at) + 100 FROM addon_events), ?, 1, ?, ?, ?)`).run(`${INSTALL_TWO}:${seq}`, officer.id, INSTALL_TWO, seq, JSON.stringify({ kind: "award", slot_key: "Creature-0-9:1" }), raidId, UPLOAD, raidId === null ? 1 : 0);

  put(1, 1);
  put(2, null);

  const run = async (values: ReadonlyMap<string, string>) => Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await (await runTestEffect(env, handleAddonCommand({ ...command(["addon", "held"], "officer"), values }, { env, now: UPLOAD })))?.json()).data.content;
  const bulk = await run(new Map([["raid", "2"]]));

  assert.match(bulk, /2 uploaders have held events/u);
  assert.ok(bulk.includes(INSTALL_ONE.slice(0, 9)) && bulk.includes(INSTALL_TWO.slice(0, 9)), "both uploaders are listed");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE ambiguous = 1"), 3, "nothing moved without a named uploader");
  assert.match(await run(new Map([["raid", "2"], ["uploader", "xy"]])), /at least 4 letters or digits/u);
  assert.match(await run(new Map([["raid", "2"], ["uploader", "nobody-here"]])), /No held uploader of yours has that code/u);

  const text = await run(new Map([["raid", "2"], ["uploader", INSTALL_ONE.slice(0, 9)]]));

  assert.match(text, /^Done\. 2 held events are in .* now: uploader `[^`]+` of officer/u, "the two that moved are reported");
  assert.match(await run(new Map([["raid", "2"], ["uploader", INSTALL_TWO.slice(0, 9)]])), /another raid already has/u);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE install_id = '" + INSTALL_ONE + "' AND raid_id = 2 AND ambiguous = 0"), 2);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE ambiguous = 1"), 1);
  assert.ok(queued.some(id => id.startsWith("addon-settle:2:")), "the raid that got events settles them");
});

test("/officer addon held: the GM assigns the Onyx loot master's held events to the Onyx raid and the Amber loot master's events stay held", async t => {
  const { f, env } = await fixture(t);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  const onyx = await f.device("officer");
  const amber = await f.device("standin");

  assert.equal((await f.data.storeEvents(onyx, INSTALL_ONE, [roster(1, 600, [NAMES.m1])], UPLOAD)).ambiguous, 1);
  assert.equal((await f.data.storeEvents(amber, INSTALL_TWO, [roster(1, 650, [NAMES.m3])], UPLOAD)).ambiguous, 1);

  const run = async (actor: string, values: ReadonlyMap<string, string>) => Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await (await runTestEffect(env, handleAddonCommand({ ...command(["addon", "held"], actor), values }, { env, now: UPLOAD })))?.json()).data.content;

  const listed = await run("gm", new Map());

  assert.ok(listed.includes(`\`${INSTALL_ONE.slice(0, 9)}\` of officer`) && listed.includes(`\`${INSTALL_TWO.slice(0, 9)}\` of standin`), "the GM sees who owns each uploader");
  assert.match(await run("gm", new Map([["raid", "1"]])), /2 uploaders have held events/u, "no bulk move of both crews");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE ambiguous = 1"), 2);

  assert.match(await run("gm", new Map([["raid", "1"], ["uploader", INSTALL_ONE.slice(0, 9)]])), /^Done\. 1 held event is in .* now/u);
  assert.deepEqual(f.rows("SELECT install_id, raid_id, ambiguous FROM addon_events ORDER BY install_id"), [{ install_id: INSTALL_ONE, raid_id: 1, ambiguous: 0 }, { install_id: INSTALL_TWO, raid_id: null, ambiguous: 1 }], "Amber's roster is still held");
});

test("/officer addon held after the raid closed says that the attendance is counted again and names the items that still need an officer", async t => {
  const { f, env } = await fixture(t);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  const officer = await f.device("officer");
  const { slot, item, itemId } = SHIELD;

  await f.data.storeEvents(officer, INSTALL_ONE, [{ ...award(5, 2400, { slot, item, itemId, order: 1, revision: f.revision(), winner: null }), raid_id: 1, package_id: "p1-1" }], UPLOAD);
  await f.data.storeEvents(officer, INSTALL_ONE, [roster(6, 600, EVERYONE)], UPLOAD);
  assert.equal((await f.settlement.settle(1, "2026-09-19T01:30:00.000Z", { officers: null, raid: null })).outcome, "settled");
  assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards"), [{ slot_key: slot, state: "conflict" }]);

  const text = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await (await runTestEffect(env, handleAddonCommand({ ...command(["addon", "held"], "officer"), values: new Map([["raid", "1"]]) }, { env, now: "2026-09-19T01:40:00.000Z" })))?.json()).data.content;

  assert.match(text, /^Done\. 1 held event is in .* now/u);
  assert.match(text, /That raid was closed already: its attendance is counted again/u);
  assert.match(text, /still need an officer.*Shield/u);
});

test("/officer addon held: a backlog of two nights moves only the events from the night of the raid", async t => {
  const { f, env } = await fixture(t);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (3, '2026-09-11T17:00:00Z', '2026-09-11T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (4, '2026-09-11T17:00:00Z', '2026-09-11T19:00:00Z', 'Synthetic test', 10, 'done')").run();
  const officer = await f.device("officer");
  const week = 7 * 86_400;

  assert.equal((await f.data.storeEvents(officer, INSTALL_ONE, [roster(1, 600 - week, [NAMES.m1]), roster(2, 700 - week, [NAMES.m2]), roster(3, 600, [NAMES.m3]), roster(4, 700, [NAMES.m4])], UPLOAD)).ambiguous, 4);

  const text = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await (await runTestEffect(env, handleAddonCommand({ ...command(["addon", "held"], "officer"), values: new Map([["raid", "2"]]) }, { env, now: UPLOAD })))?.json()).data.content;

  assert.match(text, /^Done\. 2 held events are in .* now/u);
  assert.match(text, /2 more held events of that uploader are from another time and stayed held/u);
  assert.deepEqual(f.rows("SELECT seq, raid_id, ambiguous FROM addon_events ORDER BY seq"), [
    { seq: 1, raid_id: null, ambiguous: 1 }, { seq: 2, raid_id: null, ambiguous: 1 }, { seq: 3, raid_id: 2, ambiguous: 0 }, { seq: 4, raid_id: 2, ambiguous: 0 },
  ], "the events of the other night are untouched");

  const other = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await (await runTestEffect(env, handleAddonCommand({ ...command(["addon", "held"], "officer"), values: new Map([["raid", "1"]]) }, { env, now: UPLOAD })))?.json()).data.content;

  assert.match(other, /No held event of yours is from the time of that raid/u, "a raid with no held event from its time refuses, and lists nothing as moved");
});

test("a sync stamps its events when the body is in, not when the request started, so a slow body cannot carry an early receive time", async t => {
  const { f, env, link } = await fixture(t);

  const token = await link("officer");
  const bodyIn = "2026-09-18T19:20:00.000Z";
  let reads = 0;

  const clock = () => {
    reads += 1;

    return bodyIn;
  };

  const response = await runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events: [roster(1, 600, EVERYONE)] }, token), env, UPLOAD, clock, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(response?.status, 200);
  assert.ok(reads > 0, "the sync reads the clock after the body");
  assert.deepEqual(f.rows("SELECT DISTINCT received_at FROM addon_events"), [{ received_at: bodyIn }]);
  assert.deepEqual(f.rows("SELECT last_upload_at FROM addon_raid_settlements"), [{ last_upload_at: bodyIn }]);
});

test("an active raid gets no job for craft receipts and one job for a mixed upload", async t => {
  const { f, env, link, queued } = await fixture(t);

    const token = await link("officer");
  const now = new Date((RAID_START + 3000) * 1000).toISOString();
  const scan = craftEvent(1, NAMES.m1, RAID_START + 2000, { op: "book", profession: "tailoring", recipes: [{ recipe_name: "Runecloth Bag" }] });
  const send = (events: AddonJson[]) => runPreparedAddon(env, prepareAddonRequest(post("/api/addon/sync", { install_id: INSTALL_ONE, events }, token), env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const craftOnly = await send([scan, { ...scan, seq: 2, ["__proto__"]: "unknown key" }]);

  assert.equal(craftOnly?.status, 200);
  assert.equal(Schema.decodeUnknownSync(stateReply)(await craftOnly?.json()).acked_seq, 2);
  assert.deepEqual(f.rows("SELECT valid, raid_id FROM addon_events ORDER BY seq"), [{ valid: 1, raid_id: null }, { valid: 0, raid_id: null }]);
  assert.deepEqual(f.rows("SELECT * FROM addon_raid_settlements"), []);
  assert.deepEqual(queued, []);
  const rank = craftEvent(3, NAMES.m1, RAID_START + 2001, { op: "rank", profession: "tailoring", skill: 225, max_skill: 300 });
  const mixed = await send([rank, roster(4, 2600, EVERYONE)]);

  assert.equal(mixed?.status, 200);
  assert.equal(Schema.decodeUnknownSync(stateReply)(await mixed?.json()).acked_seq, 4);
  assert.deepEqual(f.rows("SELECT raid_id FROM addon_events ORDER BY seq"), [
    { raid_id: null }, { raid_id: null }, { raid_id: null }, { raid_id: 1 },
  ]);
  assert.deepEqual(f.rows("SELECT raid_id, upload_generation FROM addon_raid_settlements"), [{ raid_id: 1, upload_generation: 1 }]);
  assert.equal(queued.length, 1);
  assert.match(queued[0] ?? "", /^addon-settle:1:/u);
});

test("the sync API accepts exactly 256 KiB of UTF-8 and refuses the next byte", async t => {
  const { f, env, link, queued } = await fixture(t);

    const token = await link("officer");

  const makeBody = (seq: number) => JSON.stringify({ install_id: INSTALL_ONE, events: [
    craftEvent(seq, NAMES.m1, RAID_START, { op: "book", profession: "tailoring", recipes: [{ recipe_name: "Étoffe" }] }),
  ] });

  const first = makeBody(1);
  const pad = " ".repeat(262_144 - Buffer.byteLength(first));
  const send = (text: string) => runPreparedAddon(env, prepareAddonRequest(request("/api/addon/sync", text, token), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const accepted = await send(first + pad);
  const refused = await send(makeBody(2) + pad + " ");

  assert.equal(accepted?.status, 200);
  assert.equal(Schema.decodeUnknownSync(stateReply)(await accepted?.json()).acked_seq, 1);
  assert.equal(refused?.status, 413);
  assert.deepEqual(await refused?.json(), { error: "too_large" });
  assert.equal(await f.data.ackedSeq(INSTALL_ONE), 1);
  assert.deepEqual(queued, []);
});

test("the state reply reserves the 6 MiB target for the base state before adding craft books", async t => {
  const { f, env, link } = await fixture(t);

    const token = await link("officer");
  const now = "2026-09-20T12:00:00.000Z";
  const before = await f.data.state(null, now);
  const insert = f.database.prepare("INSERT INTO qm_items (name, status, first_seen_at) VALUES (?, 'prized', ?)");
  let room = MAX_ADDON_REPLY_BYTES - 1024 - Buffer.byteLength(JSON.stringify({ acked_seq: 0, state: before }));

  for (let i = 0; room > 32; i += 1) {
    const add = Math.min(room, 100_000);
    const prefix = "Prized " + i + " ";

    insert.run(prefix + "x".repeat(add - prefix.length - 3), UPLOAD);
    room -= add;
  }

  seedCraftBooks(f, 4, 30, false);

  const get = () => runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/state", {
    headers: { authorization: "Bearer " + token },
  }), env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  const response = await get();
  const text = await response?.text() ?? "";

  assert.equal(response?.status, 200);
  assert.ok(Buffer.byteLength(text) <= MAX_ADDON_REPLY_BYTES);
  assert.ok(Buffer.byteLength(text) > MAX_ADDON_REPLY_BYTES - 1024);

  const reply = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.Struct({ crafts: Schema.Struct({ complete: Schema.Boolean, dictionary: Schema.Array(Schema.Json), rows: Schema.Array(Schema.Array(Schema.Json)) }) }) }))(JSON.parse(text));

  assert.equal(reply.state.crafts.complete, false);
  assert.deepEqual(reply.state.crafts.dictionary, []);
  assert.equal(reply.state.crafts.rows.length, 4);
  assert.ok(reply.state.crafts.rows.every(row => row[9] === "-"));

  insert.run("Large " + "y".repeat(2000), UPLOAD);
  const largerBase = await (await get())?.text() ?? "";

  assert.ok(Buffer.byteLength(largerBase) > MAX_ADDON_REPLY_BYTES);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ state: Schema.Struct({ crafts: Schema.optional(Schema.Json) }) }))(JSON.parse(largerBase)).state.crafts, undefined);
});

test("member craft sync returns ordered results and writes only guild crafts", async t => {
  const { f, env, queued, link } = await fixture(t);

    const installer = await f.memberInstall("m1");
  const officer = await link("officer");
  const send = (body: AddonJson, key = installer.update_key) => runPreparedAddon(env, prepareAddonRequest(post(MEMBER_CRAFT_PATH, body, key), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const add = f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, 'plain', ?, ?, 'mage', 'frost', 'ranged', 0, ?)");

  add.run(100, "ALDER", "Glade", null);
  add.run(101, "Gone", "Crafter", UPLOAD);
  const content = { op: "book", profession: "tailoring", recipes: [{ recipe_name: "Runecloth Bag", item_id: 14046 }] } as const;
  const shared = memberCraftOperation("alDeR sTOnE", RAID_START, content);

  const operations = [
    shared, null, { ...shared, seq: 1 }, memberCraftOperation("Alder", RAID_START, content),
    memberCraftOperation(NAMES.m2, RAID_START, content), memberCraftOperation("Gone Crafter", RAID_START, content),
    memberCraftOperation("Missing Crafter", RAID_START, content), shared,
  ];

  const response = await send({ operations });

  const decoded = Schema.decodeUnknownSync(Schema.Struct({
  changed: Schema.Literal(true),
  etag: Schema.String.check(Schema.isPattern(/^c1-[0-9a-f]{64}$/u)),
  results: Schema.Array(Schema.Json),
  crafts: Schema.Struct({ v: Schema.Literal(1), complete: Schema.Literal(true), dictionary: Schema.Array(Schema.Json), rows: Schema.Array(Schema.Array(Schema.Json)) }),
}))(await response?.json());

  assert.equal(response?.status, 200);
  assert.deepEqual(decoded.results, [
    { index: 0, status: "applied" },
    { index: 1, status: "rejected", reason: "invalid_content" },
    { index: 2, status: "rejected", reason: "invalid_content" },
    { index: 3, status: "rejected", reason: "unregistered" },
    { index: 4, status: "rejected", reason: "not_owned" },
    { index: 5, status: "rejected", reason: "unregistered" },
    { index: 6, status: "rejected", reason: "unregistered" },
    { index: 7, status: "duplicate" },
  ]);
  assert.deepEqual(decoded.crafts.dictionary, [["Runecloth Bag", "", 14046, 0, ""]]);
  assert.deepEqual(decoded.crafts.rows.map(row => [row[0], row[1], row[9]]), [[NAMES.m1, "tailoring", "1"]]);
  const replay = await send({ known_etag: decoded.etag, operations: [shared] });

  assert.equal(replay?.status, 200);
  assert.deepEqual(await replay?.json(), { changed: false, etag: decoded.etag, results: [{ index: 0, status: "duplicate" }] });

  for (const key of [installer.grant, officer, "0".repeat(64)]) {
    assert.equal((await send({ operations: [] }, key))?.status, 401);
  }

  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post(MEMBER_CRAFT_PATH, { operations: [] }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 401);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = 'm1'").run(UPLOAD);
  assert.equal((await send({ operations: [] }))?.status, 401);
  f.database.prepare("UPDATE members SET left_at = NULL WHERE id = 'm1'").run();
  assert.equal(await f.data.forgetUpdateKey(installer.update_key), true);
  assert.equal((await send({ operations: [] }))?.status, 401);

  for (const table of ["addon_events", "addon_installs", "addon_raid_settlements", "addon_awards", "loot", "jobs"]) {
    assert.equal(f.count(`SELECT COUNT(*) AS n FROM ${table}`), 0, table);
  }

  assert.deepEqual(queued, []);
});

test("member craft sync enforces method, strict envelope, UTF-8 and body size", async t => {
  const { f, env } = await fixture(t);

    const { update_key: key } = await f.memberInstall("m1");
  const run = (input: Request) => runPreparedAddon(env, prepareAddonRequest(input, env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const method = await run(new Request(`https://tigerteam.gg${MEMBER_CRAFT_PATH}`));

  assert.equal(method?.status, 405);
  assert.equal(method?.headers.get("Allow"), "POST");

  for (const envelope of [null, {}, { operations: {} }, { operations: [], extra: true }, { operations: [], ["__proto__"]: true },
    { operations: [], known_etag: null }, { operations: [], known_etag: "é".repeat(65) }, { operations: Array.from({ length: 17 }, () => null) }]) {
    assert.equal((await run(post(MEMBER_CRAFT_PATH, envelope, key)))?.status, 400);
  }

  assert.equal((await run(post(MEMBER_CRAFT_PATH, { operations: Array.from({ length: 16 }, () => null), known_etag: "é".repeat(64) }, key)))?.status, 200);
  assert.equal((await run(request(MEMBER_CRAFT_PATH, "bad json", key)))?.status, 400);

  const invalidUtf8 = new Request(`https://tigerteam.gg${MEMBER_CRAFT_PATH}`, {
    method: "POST", headers: { Authorization: `Bearer ${key}` }, body: new Uint8Array([0xff]),
  });

  assert.equal((await run(invalidUtf8))?.status, 400);
  const envelope = '{"operations":[]}';
  const atLimit = envelope.padEnd(256 * 1024, " ");

  assert.equal((await run(request(MEMBER_CRAFT_PATH, atLimit, key)))?.status, 200);
  const tooLarge = await run(request(MEMBER_CRAFT_PATH, atLimit + " ", key));

  assert.equal(tooLarge?.status, 413);
  assert.deepEqual(await tooLarge?.json(), { error: "too_large" });
});

test("craft rate buckets share member limits across keys and reset at the window boundary", async t => {
  const { f, env } = await fixture(t);

    const one = await f.memberInstall("m1", "First PC");
  const two = await f.memberInstall("m1", "Second PC");
  const other = await f.memberInstall("m2");
  const now = "2026-09-18T19:11:30.125Z";
  const next = "2026-09-18T19:20:00.000Z";
  const limitedIp = "198.51.100.89";
  const goodIp = "198.51.100.90";
  const empty = { operations: [] };

  for (let attempt = 0; attempt < 30; attempt++) {
    const update = attempt % 2 === 0 ? one : two;

    assert.equal((await runPreparedAddon(env, prepareAddonRequest(post(MEMBER_CRAFT_PATH, empty, update.update_key, goodIp), env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200);
  }

  const unread = request(MEMBER_CRAFT_PATH, "bad json", two.update_key, "198.51.100.91");
  const memberLimited = await runPreparedAddon(env, prepareAddonRequest(unread, env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(memberLimited?.status, 429);
  assert.equal(memberLimited?.headers.get("Retry-After"), "510");
  assert.equal(unread.bodyUsed, false);
  assert.deepEqual(await memberLimited?.json(), { error: "too_many_requests" });

  for (let attempt = 0; attempt < 120; attempt++) {
    assert.equal((await runPreparedAddon(env, prepareAddonRequest(post(MEMBER_CRAFT_PATH, empty, undefined, limitedIp), env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 401);
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const ipLimited = await runPreparedAddon(env, prepareAddonRequest(post(MEMBER_CRAFT_PATH, empty, other.update_key, limitedIp), env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

    assert.equal(ipLimited?.status, 429);
    assert.equal(ipLimited?.headers.get("Retry-After"), "510");
    assert.deepEqual(await ipLimited?.json(), { error: "too_many_requests" });
  }

  assert.deepEqual(f.rows("SELECT requests FROM addon_link_rates ORDER BY requests"), [
    { requests: 1 }, { requests: 30 }, { requests: 30 }, { requests: 120 },
  ]);
  assert.deepEqual(f.rows("SELECT last_used_at FROM addon_update_keys WHERE member_id = 'm2'"), [{ last_used_at: null }]);
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post(MEMBER_CRAFT_PATH, empty, other.update_key, limitedIp), env, next, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200);
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post(MEMBER_CRAFT_PATH, empty, two.update_key, goodIp), env, next, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 200);
  assert.deepEqual(f.rows("SELECT DISTINCT expires_at FROM addon_link_rates ORDER BY expires_at"), [{ expires_at: "2026-09-18T19:20:00.000Z" }, { expires_at: "2026-09-18T19:30:00.000Z" }], "a request no longer removes the old window");
  await runTestEffect(env.DB, pruneBotHistory(next));
  assert.deepEqual(f.rows("SELECT DISTINCT expires_at FROM addon_link_rates"), [{ expires_at: "2026-09-18T19:30:00.000Z" }]);
});

test("rate limit cleanup removes only expired rows, a bounded number each run, and a request never removes any", async t => {
  const { f, env } = await fixture(t);

    const now = "2026-09-18T19:11:30.125Z";
  const count = () => Number(f.rows("SELECT COUNT(*) AS n FROM addon_link_rates")[0]?.n);
  const empty = { operations: [] };

  f.database.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3600)
    INSERT INTO addon_link_rates (bucket_hash, requests, expires_at) SELECT 'old' || i, 1, '2026-09-18T19:10:00.000Z' FROM n`).run();
  f.database.prepare("INSERT INTO addon_link_rates (bucket_hash, requests, expires_at) VALUES ('live', 5, '2026-09-18T19:20:00.000Z')").run();
  assert.equal((await runPreparedAddon(env, prepareAddonRequest(post(MEMBER_CRAFT_PATH, empty, undefined, "198.51.100.91"), env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))))?.status, 401);
  assert.equal(count(), 3_602, "a request removes no expired row");

  await runTestEffect(env.DB, pruneBotHistory(now));
  assert.equal(count(), 602, "one run removes at most 3000 rows");
  await runTestEffect(env.DB, pruneBotHistory(now));
  assert.equal(count(), 2, "the next run removes the rest and keeps the live rows");
  assert.equal(f.rows("SELECT requests FROM addon_link_rates WHERE bucket_hash = 'live'")[0]?.requests, 5);
});

test("member craft sync stops at key revocation between recipes and a new key can complete the book", async t => {
  const { f, env } = await fixture(t);

  
  const book = memberCraftOperation(NAMES.m1, RAID_START, {
    op: "book", profession: "alchemy",
    recipes: [
      { recipe_name: "First flask", recipe_id: 17635, reagents: [{ name: "Gromsblood", count: 30 }] },
      { recipe_name: "Second flask", recipe_id: 17636, reagents: [{ name: "Dreamfoil", count: 20 }] },
    ],
  });

  const send = (key: string) => runPreparedAddon(env, prepareAddonRequest(post(MEMBER_CRAFT_PATH, { operations: [book] }, key), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  f.database.exec(`CREATE TRIGGER revoke_after_recipe AFTER INSERT ON addon_recipe_reagents
    BEGIN DELETE FROM addon_update_keys WHERE member_id = NEW.member_id; END;`);
  const refused = await send((await f.memberInstall("m1")).update_key);

  assert.equal(refused?.status, 401);
  assert.deepEqual(await refused?.json(), { error: "unauthorized" });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_recipe_reagents"), 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_seen_characters"), 0);
  f.database.exec("DROP TRIGGER revoke_after_recipe");
  const retry = await send((await f.memberInstall("m1")).update_key);

  assert.equal(retry?.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(Schema.Struct({ results: Schema.Array(Schema.Json) }))(await retry?.json()).results, [{ index: 0, status: "duplicate" }]);
  assert.deepEqual(f.rows("SELECT recipe_id FROM addon_recipe_reagents ORDER BY recipe_id"), [{ recipe_id: 17635 }, { recipe_id: 17636 }]);
});

test("member craft sync retries a failed reagent write without replacing the saved book", async t => {
  const { f, env } = await fixture(t);

    const { update_key: key } = await f.memberInstall("m1");
  const name = "Flask of the Titans";

  const book = memberCraftOperation(NAMES.m1, RAID_START, {
    op: "book", profession: "alchemy",
    recipes: [
      { recipe_name: name, recipe_id: 17635, reagents: [{ item_id: 8846, name: "Gromsblood", count: 30 }] },
      { recipe_name: "Second flask", recipe_id: 17636, reagents: [{ name: "Dreamfoil", count: 20 }] },
    ],
  });

  const send = (now: string) => runPreparedAddon(env, prepareAddonRequest(post(MEMBER_CRAFT_PATH, { operations: [book] }, key), env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  f.database.exec(`CREATE TRIGGER reject_reagents BEFORE INSERT ON addon_recipe_reagents
    WHEN EXISTS (SELECT 1 FROM addon_recipe_reagents)
    BEGIN SELECT RAISE(ABORT, 'test reagent failure'); END;`);
  const failed = await send(UPLOAD);

  assert.equal(failed?.status, 503);
  assert.deepEqual(await failed?.json(), { error: "retryable" });
  const saved = () => f.rows("SELECT recipes_scanned_at, updated_at FROM addon_character_crafts");

  assert.deepEqual(saved(), [{ recipes_scanned_at: RAID_START, updated_at: UPLOAD }]);
  assert.deepEqual(f.rows("SELECT recipe_id FROM addon_recipe_reagents"), []);
  f.database.exec("DROP TRIGGER reject_reagents");
  const retry = await send("2026-09-18T19:11:00.000Z");

  assert.equal(retry?.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(Schema.Struct({ results: Schema.Array(Schema.Json) }))(await retry?.json()).results, [{ index: 0, status: "duplicate" }]);
  assert.deepEqual(saved(), [{ recipes_scanned_at: RAID_START, updated_at: UPLOAD }]);
  assert.deepEqual(f.rows("SELECT recipe_id FROM addon_recipe_reagents ORDER BY recipe_id"), [{ recipe_id: 17635 }, { recipe_id: 17636 }]);
  const recipe = await runTestEffect(f.d1, resolveRecipe(async () => assert.fail("unexpected external lookup"), name));

  assert.ok("basis" in recipe && recipe.basis === "in_game_scan");
  assert.deepEqual(recipe.reagents, [{ item: "Gromsblood", itemId: 8846, count: 30 }]);
});

test("member craft sync uses the receive clock and rolls back a failed projection batch", async t => {
  const { f, env } = await fixture(t);

    const { update_key: key } = await f.memberInstall("m1");
  const receive = "2026-09-18T19:20:00.000Z";
  const observedAt = Date.parse(receive) / 1000 + 300;
  const rank = memberCraftOperation(NAMES.m1, observedAt, { op: "rank", profession: "tailoring", skill: 225, max_skill: 300 });
  const book = memberCraftOperation(NAMES.m1, observedAt, { op: "book", profession: "tailoring", recipes: [{ recipe_name: "Silk Bag" }] });
  f.database.exec(`
    CREATE TRIGGER reject_test_recipe BEFORE INSERT ON addon_learned_recipes
    BEGIN SELECT RAISE(ABORT, 'test database failure'); END;
  `);

  const sync = () => {
    const upload = post(MEMBER_CRAFT_PATH, { operations: [rank, book] }, key);

    return runPreparedAddon(env, prepareAddonRequest(upload, env, UPLOAD, () => upload.bodyUsed ? receive : UPLOAD, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  };

  const failed = await sync();

  assert.equal(failed?.status, 503);
  assert.deepEqual(await failed?.json(), { error: "retryable" });
  assert.deepEqual(f.rows("SELECT scanned_at FROM addon_character_crafts"), []);
  f.database.exec("DROP TRIGGER reject_test_recipe");
  const retried = await sync();

  assert.equal(retried?.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(Schema.Struct({ results: Schema.Array(Schema.Json) }))(await retried?.json()).results, [
    { index: 0, status: "applied" }, { index: 1, status: "applied" },
  ]);
  assert.deepEqual(f.rows("SELECT scanned_at, recipes_scanned_at, updated_at FROM addon_character_crafts"), [
    { scanned_at: observedAt, recipes_scanned_at: observedAt, updated_at: receive },
  ]);
});

test("the full uploader ID selects that uploader when a second ID starts with it", async t => {
  const { f, env } = await fixture(t);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) SELECT 2, starts_at, ends_at, instance, size, status FROM raids WHERE id = 1").run();
  const device = await f.device("officer");

  for (const id of [INSTALL_ONE, INSTALL_ONE + "0"]) await f.data.storeEvents(device, id, [roster(1, 600, EVERYONE)], UPLOAD);
  const values = new Map([["raid", "1"], ["uploader", INSTALL_ONE]]);
  const response = await runTestEffect(env, handleAddonCommand({ ...command(["addon", "held"], "officer"), values }, { env, now: UPLOAD }));
  const reply = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response?.json());

  assert.match(reply.data.content, /^Done\. 1 held event/u);
  assert.deepEqual(f.rows("SELECT install_id FROM addon_events WHERE ambiguous = 1"), [{ install_id: INSTALL_ONE + "0" }]);
});

test("the closed-raid recovery reply counts both copies of a whole recovered award before the queued settlement runs", async t => {
  const { f, env } = await fixture(t);

  f.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) SELECT 2, starts_at, ends_at, instance, size, status FROM raids WHERE id = 1").run();
  const device = await f.device("officer");
  await f.data.storeEvents(device, INSTALL_ONE, [{ ...roster(1, 600, EVERYONE), raid_id: 1, package_id: "p1-1" }], UPLOAD);
  const after = "2026-09-19T01:40:00Z";

  assert.equal((await f.settle(after)).outcome, "settled");
  const both = [SHIELD, { ...SHIELD, slot: "Creature-0-1:2" }];
  const awards = both.map((item, index) => award(5 + index, 2400 + index, { ...item, order: index + 1, revision: f.revision(), winner: null }));

  await f.data.storeEvents(device, INSTALL_ONE, [lootSeen(2, 2300, "One", both), ...awards], UPLOAD);
  const response = await runTestEffect(env, handleAddonCommand({ ...command(["addon", "held"], "officer"), values: new Map([["raid", "1"]]) }, { env, now: after }));
  const reply = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response?.json());

  assert.match(reply.data.content, /2 × Shield/u);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_awards"), 0);
});

test("GET /api/addon/state returns ETag and 304 Not Modified, and POST /api/addon/sync accepts gzip bodies", async t => {
  const { env, link } = await fixture(t);

  const token = await link("officer");

  const first = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/state", {
    headers: { authorization: `Bearer ${token}` },
  }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(first?.status, 200);
  const etag = first?.headers.get("ETag");
  assert.ok(etag && etag.startsWith('"') && etag.endsWith('"'), `expected strong ETag, got ${etag}`);

  const oneSecondLater = new Date(Date.parse(UPLOAD) + 1000).toISOString();

  const second = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/state", {
    headers: { authorization: `Bearer ${token}`, "If-None-Match": etag },
  }), env, oneSecondLater, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(second?.status, 304);
  assert.equal(second?.headers.get("ETag"), etag);
  assert.equal(await second?.text(), "");

  const payload = JSON.stringify({ install_id: INSTALL_ONE, events: [roster(1, 600, EVERYONE)] });
  const compressed = new Blob([payload]).stream().pipeThrough(new CompressionStream("gzip"));
  const gzipBytes = new Uint8Array(await new Response(compressed).arrayBuffer());

  const synced = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/sync", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "Content-Type": "application/json", "Content-Encoding": "gzip" },
    body: gzipBytes,
  }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(synced?.status, 200);

  const third = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/state", {
    headers: { authorization: `Bearer ${token}`, "If-None-Match": etag },
  }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(third?.status, 200, "new state produces a new ETag");
  assert.notEqual(third?.headers.get("ETag"), etag);
});

test("GET /api/addon/orders/* returns ETag and 304 Not Modified, and crafts/talents sync accept gzip", async t => {
  const { f, env } = await fixture(t);

  const { update_key: key } = await f.memberInstall("m1");

  const first = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/orders/available?limit=25", {
    headers: { authorization: `Bearer ${key}`, "CF-Connecting-IP": "203.0.113.41" },
  }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(first?.status, 200);
  const etag = first?.headers.get("ETag");

  assert.ok(etag !== null && etag.startsWith('"') && etag.endsWith('"'), `expected strong ETag, got ${etag}`);

  const second = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/orders/available?limit=25", {
    headers: { authorization: `Bearer ${key}`, "CF-Connecting-IP": "203.0.113.42", "If-None-Match": etag },
  }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(second?.status, 304);
  assert.equal(second?.headers.get("ETag"), etag);
  assert.equal(await second?.text(), "");

  const gzipBody = async (json: string) => {
    const stream = new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"));

    return new Uint8Array(await new Response(stream).arrayBuffer());
  };

  const craftsRes = await runPreparedAddon(env, prepareAddonRequest(new Request(`https://tigerteam.gg${MEMBER_CRAFT_PATH}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "CF-Connecting-IP": "203.0.113.43",
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
    },
    body: await gzipBody(JSON.stringify({ operations: [] })),
  }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(craftsRes?.status, 200);

  const talentsRes = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/talents/sync", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "CF-Connecting-IP": "203.0.113.44",
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
    },
    body: await gzipBody(JSON.stringify({ observations: [] })),
  }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(talentsRes?.status, 400);
});

test("POST /api/addon/sync refuses a gzip body that grows past the limit, and an encoding it does not know", async t => {
  const { env, link } = await fixture(t);

  const token = await link("officer");

  const sync = (headers: Record<string, string>, body: BodyInit) => runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/sync", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
    body,
  }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  const payload = JSON.stringify({ install_id: INSTALL_ONE, events: [], padding: "a".repeat(512 * 1024) });
  const gzipBytes = new Uint8Array(await new Response(new Blob([payload]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());

  assert.ok(gzipBytes.byteLength < 262_144);
  assert.equal((await sync({ "Content-Encoding": "gzip" }, gzipBytes))?.status, 413);
  assert.equal((await sync({ "Content-Encoding": "br" }, JSON.stringify({ install_id: INSTALL_ONE, events: [] })))?.status, 400);
});

test("held uploads keep each uploader row whole and leave the instructions visible", () => {
  const installs = Array.from({ length: 50 }, (_, index) => ({ installId: `test-install-${index}`, owner: "Alder Stone", firstAt: 100, lastAt: 200, events: 1 }));
  const text = heldReply(installs);
  const shown = text.split("\n").filter(line => line.startsWith("• "));

  assert.ok(text.length <= 1_900);
  assert.ok(shown.length > 0 && shown.every(line => line.endsWith(" UTC")));
  assert.ok(text.includes(`\n+${installs.length - shown.length} more\n\nRun \`/officer addon held\``));
  assert.ok(text.endsWith("uploader option."));
});

test("Legendary replay and resend do not repeat notice jobs or ledger bookings", async t => {
  const { f, env, queued, winner, shield } = await fixture(t);
  const chainEnv = { ...env, DISCORD_BOT_TOKEN: "test" };
  const after = "2026-09-19T01:05:00.000Z";

  f.database.exec(`DELETE FROM raid_loot_snapshots;
      UPDATE qm_chain_member_history SET at = '2026-09-01T00:00:00Z';
      UPDATE qm_chain_character_history SET at = '2026-09-01T00:00:00Z';
      INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at)
        VALUES (1, 1, 1, '["WARRIOR"]', '["dps"]', '[]', 'gm', 'Test', '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z');
      INSERT INTO qm_chain_activation VALUES (1, 'gm', '2026-09-04T00:00:00Z', 'Test');`);
  const officer = await f.device("officer");
  const state = await f.data.state(officer.id, "2026-09-18T16:30:00.000Z", { raidId: 1, installId: INSTALL_ONE, addonVersion: "0.14.16" });
  assert.equal(state.schema, 3);
  const source = "Creature-notice";
  const key = `1:${source}:266151:1`;
  const slot_key = key;
  const identity = { chain_id: 1, attempt: 1, slot_key, copy_key: key };
  const item = { item_id: 266151, name: "Twisted Bough of the World Tree", boss: "Nythus" };

  const base = [
    roster(1, 600, EVERYONE), SHIELD_SEEN, SHIELD_CLAIMS,
    award(4, 2400, { ...SHIELD, order: 1, revision: f.revision(), ...shield.fields }),
    given(5, 2410, NAMES[winner], SHIELD),
    { kind: "loot_seen", seq: 6, at: RAID_START + 2500, boss: "Nythus", items: [{ ...item, ...identity, source_guid: source }] },
    { kind: "chain_start", seq: 7, at: RAID_START + 2501, ...identity, roster_ref: `${INSTALL_ONE}:1`, loot_seen_ref: `${INSTALL_ONE}:6`, possession: ["m2"] },
    { kind: "given", seq: 8, at: RAID_START + 2502, ...identity, ...item, to: NAMES.m1, how: "master_loot" },
    { kind: "raid_end", seq: 9, at: RAID_START + 7200, final_rseq: 9, copies: [key], handoffs: [] },
  ];

  const events = base.map((row, index) => ({ ...row, raid_id: 1, rseq: index + 1, snapshot_id: "snapshot-1", package_id: "p1-1" }));
  await f.data.storeEvents(officer, INSTALL_ONE, events, UPLOAD);
  const settled = await f.settlement.settle(1, after, { officers: null, raid: null });
  assert.equal(settled.outcome, "settled");
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 1);
  await runTestEffect(chainEnv, runAddonSettlementMaintenance(chainEnv, after));
  assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'legendary:member:%'"), 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'legendary:incident:%'"), 2);
  const jobs = f.rows("SELECT id, payload FROM jobs ORDER BY id");
  const ledger = f.accounts();
  const enqueued = [...queued];

  const later = "2026-09-19T01:10:00.000Z";
  await runTestEffect(f.d1, replayLegendaryRaid(1, later));
  await runTestEffect(f.d1, replayLegendaryRaid(1, later));
  assert.equal((await f.data.storeEvents(officer, INSTALL_ONE, events, later)).stored, 0);
  await runTestEffect(chainEnv, runAddonSettlementMaintenance(chainEnv, later));
  assert.deepEqual(f.rows("SELECT id, payload FROM jobs ORDER BY id"), jobs);
  assert.deepEqual(queued, enqueued);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM qm_drops"), 1);
  assert.deepEqual(f.accounts(), ledger);
});

test("a raidless duplicate holder notice describes the holder record", async t => {
  const { f, env } = await fixture(t);

  f.database.prepare("INSERT INTO qm_chain_incidents (incident_key, kind, evidence) VALUES ('synthetic-duplicate', 'duplicate_holder', 'm1')").run();
  await runTestEffect(env, runAddonSettlementMaintenance({ ...env, DISCORD_BOT_TOKEN: "synthetic" }, UPLOAD));
  const row = f.rows("SELECT payload FROM jobs WHERE id LIKE 'legendary:incident:%'")[0];
  const payload = Schema.decodeUnknownSync(Schema.Struct({ message: Schema.Struct({ content: Schema.String }) }))(JSON.parse(String(row?.["payload"])));
  assert.match(payload.message.content, /duplicate holder/u);
  assert.doesNotMatch(payload.message.content, /matches more than one raid/u);
});

test("runAddonSettlementMaintenance isolates a first queue failure, starts independent raids, reports the error, and retries", async t => {
  const { f, env, queued, runJobs } = await fixture(t);

  const end = "2026-09-18T19:00:00.000Z";
  const start = "2026-09-18T17:00:00.000Z";
  const upload = "2026-09-18T19:05:00.000Z";

  f.database.exec(`
      INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, season_id) VALUES
        (2, '${start}', '2026-09-18T19:01:00.000Z', 'Synthetic test', 10, 0, 'done', 1),
        (3, '2026-09-18T20:00:00.000Z', '2026-09-18T20:05:00.000Z', 'Synthetic test', 10, 1, 'done', 1),
        (4, '${start}', '${end}', 'Synthetic test', 10, 0, 'done', 1);
      INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, settled_at, upload_generation, late_read_generation) VALUES
        (1, 'collecting', '${upload}', '${upload}', NULL, 1, 0),
        (2, 'collecting', '${upload}', '${upload}', NULL, 1, 0),
        (3, 'collecting', '${upload}', '${upload}', NULL, 1, 0),
        (4, 'settled', '${upload}', '${upload}', '2026-09-18T19:10:00.000Z', 2, 1);
    `);

  const now = "2026-09-18T20:20:00.000Z";
  let failFirst = true;
  const logged: string[] = [];
  const originalError = console.error;

  const flakyEnv = {
    ...env,
    JOBS: {
      async send(message: { readonly id: string }, options?: { delaySeconds: number }) {
        if (failFirst && message.id.startsWith("addon-settle:1:")) throw new Error("queue down for raid 1");
        await env.JOBS.send(message, options);
      },
    },
  };

  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };

  try {
    await assert.rejects(runTestEffect(flakyEnv, runAddonSettlementMaintenance(flakyEnv, now)), /queue down for raid 1/u);
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(f.rows("SELECT state FROM jobs WHERE id LIKE 'addon-settle:1:%'"), [{ state: "created" }], "failed raid keeps a created job for recovery");
  assert.deepEqual(queued.map(id => id.split(":")[1]), ["2", "3", "4"], "independent raids still enqueue");
  assert.ok(logged.some(line => line.includes('"event":"addon_settlement_start"') && line.includes('"raidId":1') && line.includes('"failure":"unknown"') && !line.includes("queue down for raid 1")), "failure is logged with fixed code and no raw error text");

  failFirst = false;
  await runTestEffect(flakyEnv, runAddonSettlementMaintenance(flakyEnv, now));
  assert.deepEqual(queued.map(id => id.split(":")[1]), ["2", "3", "4", "1"], "same-tick retry enqueues raid 1 without re-sending already enqueued raids");
  assert.deepEqual(f.rows("SELECT state FROM jobs WHERE id LIKE 'addon-settle:1:%'"), [{ state: "enqueued" }]);
  f.database.prepare("UPDATE jobs SET state = 'created', attempts = 1 WHERE id LIKE 'addon-settle:1:%'").run();
  await runTestEffect(flakyEnv, runAddonSettlementMaintenance(flakyEnv, now));
  assert.deepEqual(queued.map(id => id.split(":")[1]), ["2", "3", "4", "1"], "a created job already claimed for queue retry is not sent twice in the same tick");
  f.database.prepare("UPDATE jobs SET state = 'enqueued', attempts = 0 WHERE id LIKE 'addon-settle:1:%'").run();
  assert.equal((await runJobs("2026-09-19T03:00:00.000Z")).length, 4);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_raid_settlements WHERE state = 'settled'"), 4);
});

test("runAddonSettlementMaintenance keeps a later dependent raid behind a failed first raid while starting an optional raid", async t => {
  const { f, env, queued, runJobs } = await fixture(t);

  const officer = await f.device("officer");
  const revision = f.revision();
  const first = (await f.night()).decide("ordinary", "main", ["m1", "m2"]);
  const second = (await f.night()).decide("ordinary", "main", ["m1", "m3"], { deliver: false });
  const belt = { slot: "Creature-0-2:1", item: "Belt", itemId: 5002 };

  f.database.exec(`
      INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, season_id) VALUES
        (2, '2026-09-18T19:10:00Z', '2026-09-18T21:10:00Z', 'Synthetic test', 10, 0, 'done', 1),
        (3, '2026-09-18T19:10:00Z', '2026-09-18T21:10:00Z', 'Synthetic test', 10, 1, 'done', 1);
    `);

  const bind = <T extends object>(raidId: number, event: T) => ({ ...event, raid_id: raidId, package_id: `p${raidId}-1` });

  await f.data.storeEvents(officer, INSTALL_ONE, [
    bind(1, roster(1, 600, EVERYONE)),
    bind(1, lootSeen(2, 2300, "One", [SHIELD])),
    bind(1, claims(3, 2390, { ...SHIELD, entries: [{ name: NAMES.m1, claim: "main" }, { name: NAMES.m2, claim: "main" }] })),
    bind(1, award(4, 2400, { ...SHIELD, order: 1, revision, ...first.fields })),
    bind(1, given(5, 2410, NAMES[first.winner], SHIELD)),
    bind(2, roster(6, 8400, EVERYONE)),
    bind(2, lootSeen(7, 9000, "Two", [belt])),
    bind(2, claims(8, 9090, { ...belt, batch: "batch-2", entries: [{ name: NAMES.m1, claim: "main" }, { name: NAMES.m3, claim: "main" }] })),
    bind(2, award(9, 9100, { ...belt, boss: "Two", order: 1, revision, ...second.fields })),
    bind(2, given(10, 9110, NAMES[second.winner], belt)),
  ], "2026-09-18T21:15:00.000Z");
  f.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation, late_read_generation) VALUES (3, 'collecting', '2026-09-18T21:15:00.000Z', '2026-09-18T21:15:00.000Z', 1, 0)").run();

  const before = f.accounts();
  const tick1 = "2026-09-18T21:25:00.000Z";
  let failFirst = true;

  const flakyEnv = {
    ...env,
    JOBS: {
      async send(message: { readonly id: string }, options?: { delaySeconds: number }) {
        if (failFirst && message.id.startsWith("addon-settle:1:")) throw new Error("network connection lost");
        await env.JOBS.send(message, options);
      },
    },
  };

  const originalError = console.error;

  console.error = () => undefined;

  try {
    await assert.rejects(runTestEffect(flakyEnv, runAddonSettlementMaintenance(flakyEnv, tick1)), /network connection lost/u);
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(queued.map(id => id.split(":")[1]), ["3"], "only independent optional raid 3 enqueues while raid 1 is blocked");
  await runJobs(tick1);
  assert.deepEqual(f.accounts(), before, "ledger does not change before raid 1 settles");
  assert.equal(f.rows("SELECT state FROM addon_raid_settlements WHERE raid_id = 3")[0]?.["state"], "settled");

  failFirst = false;
  const tick2 = "2026-09-18T21:30:00.000Z";

  await runTestEffect(flakyEnv, runAddonSettlementMaintenance(flakyEnv, tick2));
  assert.deepEqual(queued.map(id => id.split(":")[1]), ["1"], "next tick retries raid 1 before raid 2");
  await runJobs(tick2);
  assert.deepEqual(f.rows("SELECT slot_key, state FROM addon_awards WHERE raid_id = 1"), [{ slot_key: SHIELD.slot, state: "delivered" }]);

  const tick3 = "2026-09-18T21:35:00.000Z";

  await runTestEffect(flakyEnv, runAddonSettlementMaintenance(flakyEnv, tick3));
  assert.deepEqual(queued.filter(id => id.startsWith("addon-settle:")).map(id => id.split(":")[1]), ["2"], "raid 2 runs after raid 1 settles");
  await runJobs(tick3);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_raid_settlements WHERE state = 'settled'"), 3);
});

test("must fail: concurrent settlement retries send the same job once and release failed sends for retry", async t => {
  const { f, env, queued } = await fixture(t);

  const now = "2026-09-18T20:20:00.000Z";

  const runConcurrent = async (key?: string): Promise<readonly string[]> => {
    const sent: string[] = [];
    const firstEntered = deferred();
    const gate = deferred();

    const racingEnv = {
      ...env,
      JOBS: {
        async send(message: { readonly id: string }) {
          sent.push(message.id);

          if (sent.length === 1) {
            firstEntered.resolve();
            await gate.promise;
          }
        },
      },
    };

    const first = runTestEffect(racingEnv, settleRaidsNow(racingEnv, [1], now, key));

    await firstEntered.promise;
    await runTestEffect(racingEnv, settleRaidsNow(racingEnv, [1], now, key));
    gate.resolve();
    await first;

    return sent;
  };

  assert.deepEqual(await runConcurrent("call-1"), ["addon-settle:1:season-call:call-1"]);
  assert.deepEqual(f.rows("SELECT state FROM jobs WHERE id = 'addon-settle:1:season-call:call-1'"), [{ state: "enqueued" }]);

  const legacyId = `addon-settle:1:season-${Math.floor(Date.parse(now) / 1_000)}`;

  assert.deepEqual(await runConcurrent(), [legacyId]);

  const failingEnv = { ...env, JOBS: { async send(): Promise<void> { throw new Error("queue down"); } } };

  await assert.rejects(runTestEffect(failingEnv, settleRaidsNow(failingEnv, [1], now, "call-retry")), /queue down/u);
  assert.deepEqual(f.rows("SELECT state, attempts FROM jobs WHERE id = 'addon-settle:1:season-call:call-retry'"), [{ state: "created", attempts: 0 }]);

  assert.deepEqual(await runConcurrent("call-retry"), ["addon-settle:1:season-call:call-retry"]);
  assert.deepEqual(f.rows("SELECT state FROM jobs WHERE id = 'addon-settle:1:season-call:call-retry'"), [{ state: "enqueued" }]);

  f.database.prepare("UPDATE jobs SET state = 'created', attempts = 1 WHERE id = 'addon-settle:1:season-call:call-retry'").run();
  await runTestEffect(env, settleRaidsNow(env, [1], now, "call-retry"));
  assert.deepEqual(queued, []);
});

test("must fail: conflicting same-seq events in one sync request are refused with 409 conflicting_seq while identical duplicates stay idempotent", async t => {
  const { f, env, link } = await fixture(t);

  const token = await link("officer");
  const first = roster(1, 600, [NAMES.m1, NAMES.m2]);
  const conflicting = roster(1, 600, [NAMES.m3, NAMES.m4]);

  const refused = await runPreparedAddon(env, prepareAddonRequest(
    post("/api/addon/sync", { install_id: INSTALL_ONE, events: [first, conflicting] }, token),
    env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()),
  ));

  assert.equal(refused?.status, 409);
  assert.deepEqual(await refused?.json(), { error: "conflicting_seq" });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0);

  const malformedConflicting = { seq: 1, kind: "roster", members: [NAMES.m3, NAMES.m4] };

  const refusedMalformed = await runPreparedAddon(env, prepareAddonRequest(
    post("/api/addon/sync", { install_id: INSTALL_ONE, events: [first, malformedConflicting] }, token),
    env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()),
  ));

  assert.equal(refusedMalformed?.status, 409);
  assert.deepEqual(await refusedMalformed?.json(), { error: "conflicting_seq" });
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0);

  const reordered = { members: first["members"], at: first["at"], kind: first["kind"], seq: first["seq"] };

  const duplicate = await runPreparedAddon(env, prepareAddonRequest(
    post("/api/addon/sync", { install_id: INSTALL_ONE, events: [first, reordered] }, token),
    env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()),
  ));

  assert.equal(duplicate?.status, 200);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 1);
});
