import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { INSTALL_ONE, NAMES, openFixture, roster, UPLOAD } from "./core/addon-fixture.ts";
import { prepareAddonRequest } from "../src/addon-api.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runPreparedAddon } from "./run-effect.ts";

const stateReply = looseStruct({ acked_seq: Schema.Finite, state: looseStruct({ raid: looseStruct({ id: Schema.Finite }), characters: Schema.Array(Schema.Unknown) }) });

async function fixture() {
  const statements: string[] = [];

  const f = await openFixture({ db: d1 => ({
    prepare(query) {
      statements.push(query);

      return d1.prepare(query);
    },
    batch: batch => d1.batch?.(batch) ?? Promise.resolve([]),
  }) });

  const token = await f.deviceToken("officer");
  const auth = await f.data.authenticate(token);

  if (auth.outcome !== "ok") throw new Error("No device");
  const names = Object.values(NAMES);

  assert.equal((await f.data.storeEvents(auth.device, INSTALL_ONE, [roster(1, 600, names), roster(2, 700, names), roster(3, 800, names)], UPLOAD)).stored, 3);

  function poll(token: string, etag?: string) {
    const headers = new Headers({ "CF-Connecting-IP": "203.0.113.23", authorization: `Bearer ${token}` });

    if (etag !== undefined) headers.set("If-None-Match", etag);

    return runPreparedAddon(f.d1, prepareAddonRequest(new Request(`https://tigerteam.gg/api/addon/state?install_id=${INSTALL_ONE}`, { headers }), { JOBS: { async send() {} } }, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  }

  const seen = () => statements.splice(0, statements.length);
  const count = (queries: readonly string[], part: string) => queries.filter(query => query.includes(part)).length;

  return { f, token, poll, seen, count };
}

test("an unchanged officer poll reads the raid snapshot and the roster once, and the season at the start and at the end", async t => {
  const { f, token, poll, seen, count } = await fixture();

  t.after(() => f.database.close());
  const first = await poll(token);
  const tag = first?.headers.get("ETag");

  assert.equal(first?.status, 200);
  assert.ok(tag);
  const body = Schema.decodeUnknownSync(stateReply)(await first?.json());

  assert.equal(body.acked_seq, 3);
  assert.equal(body.state.raid.id, 1);
  assert.ok(body.state.characters.length > 0);
  seen();

  const second = await poll(token, tag);
  const queries = seen();

  assert.equal(second?.status, 304);
  assert.equal(count(queries, "FROM raid_loot_snapshots"), 1, "the awards use the roster that the state read");
  assert.equal(count(queries, "FROM qm_seasons"), 2, "the season is read again at the end, and a booking in between starts the read again");
});

test("a revoked device token reads nothing after its own check, and a repeated tag does not skip the check", async t => {
  const { f, token, poll, seen } = await fixture();

  t.after(() => f.database.close());
  const tag = (await poll(token))?.headers.get("ETag") ?? undefined;

  seen();
  await f.data.revokeDevices("officer", UPLOAD);
  seen();

  const refused = await poll(token, tag);

  assert.equal(refused?.status, 401);
  assert.deepEqual(seen().map(query => query.includes("FROM addon_devices d")), [true], "only the device check ran");
});
