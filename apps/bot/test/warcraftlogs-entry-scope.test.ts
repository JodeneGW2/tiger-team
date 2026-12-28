import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { countD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { createWclClient, d1Budget, wclConfig } from "../src/warcraftlogs-client.ts";
import { run, runWithStores, withTestStores } from "./run-effect.ts";
import { CODE, ENV_SECRETS, FakeWcl, NOW, fixture } from "./warcraftlogs-fixture.ts";

const now = (): number => Date.parse(NOW);

const config = wclConfig(ENV_SECRETS) ?? assert.fail("Missing test log configuration");

test("a client built in a closed entry reads the token store and the budget store of the entry that calls it", async () => {
  const first = countD1(fixture().db);
  const second = countD1(fixture().db);
  const fake = new FakeWcl().standard();

  const client = await withTestStores(first, async () => createWclClient(config, { fetch: fake.fetch, now, budget: d1Budget(now) }));
  const firstBefore = first.counts();
  const result = await run(second, client.reportFights(CODE));

  assert.equal(result.ok, true);
  assert.deepEqual(first.counts(), firstBefore, "the closed entry is not read");
  assert.ok(second.counts().statements > 0, "the calling entry is read");
});

test("a read interrupted during the token request leaves no token and no GraphQL request after the entry closed", async () => {
  const { db } = fixture();
  const tokens = countD1(db);
  const fake = new FakeWcl().standard();
  let release = (): void => undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  let asked = (): void => undefined;
  const tokenAsked = new Promise<void>(resolve => { asked = resolve; });

  const transport: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/oauth/token")) {
      asked();
      await held;
    }

    return fake.fetch(input, init);
  };

  await withTestStores(tokens, async stores => {
    const client = createWclClient(config, { fetch: transport, now, budget: d1Budget(now) });
    const read = runWithStores(stores, Effect.timeoutOption(client.reportFights(CODE), 50));

    await tokenAsked;
    assert.ok(Option.isNone(await read));
  });

  release();
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.equal(fake.calls.length, 0, "no GraphQL request after the entry closed");
  assert.deepEqual(await db.prepare("SELECT COUNT(*) AS saved FROM wcl_token").first(), { saved: 0 }, "no token saved after the entry closed");
});
