import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { drawOrder } from "@tiger/core/quartermaster";
import { signRequestHook } from "@tiger/core/request-hooks";
import { replyWithEtag } from "../src/addon-api.ts";
import { callDigest } from "../src/agent-parity-shared.ts";
import { applicationDigest, applicationSignatures } from "../src/application-security.ts";
import { eventCreateOccurrenceId, eventCreateSeriesId, eventCreateSeriesOccurrenceId } from "../src/capabilities/event-create.ts";
import { eventSignupOperation } from "../src/capabilities/event-signup.ts";
import { rosterSaveProposalId } from "../src/capabilities/roster-save.ts";
import { nonceFor } from "../src/nonce.ts";
import { prizedVersion } from "../src/domain/qm-items.ts";
import { sha256Hex } from "../src/sha256-hex.ts";
import { characterVersion } from "../src/stores/member-policy.ts";

test("sha256Hex, prizedVersion, and drawOrder keep identical hex outputs", async () => {
  assert.equal(await sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(await sha256Hex("tiger-team:sync:é"), "6fced255d82b105816c6fff06bb1eb23de5683fba3a795ba92706c7306390def");

  assert.equal(await prizedVersion({ ids: [], names: [] }), "e3b0c44298fc1c14");
  assert.equal(await prizedVersion({ ids: [19019, 17182], names: ["Thunderfury", "Sulfuras"] }), "9ac029a44f5c67f6");

  assert.deepEqual(
    await drawOrder("seed-fixed-1", "prized", ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"]),
    ["m7", "m2", "m4", "m5", "m3", "m1", "m8", "m6"],
  );
  assert.deepEqual(await drawOrder("00ff", "ordinary", ["a", "b", "c", "d"]), ["a", "c", "b", "d"]);
});

test("converted request, digest, nonce, and etag helpers match node:crypto hex", async () => {
  const secret = "synthetic-secret-value-at-least-32-chars";

  assert.equal(
    await signRequestHook(secret, "1700000000", "{\"ok\":true}"),
    createHmac("sha256", secret).update("1700000000.{\"ok\":true}").digest("hex"),
  );
  assert.equal(
    await nonceFor("reply:key:1"),
    createHash("sha256").update("reply:key:1").digest("hex").slice(0, 24),
  );
  assert.equal(
    await callDigest("req-1", { id: "call-1" }),
    createHash("sha256").update("req-1:call-1").digest("hex").slice(0, 20),
  );
  assert.equal(
    await applicationDigest("synthetic-payload"),
    createHash("sha256").update("synthetic-payload").digest("hex"),
  );

  const signatures = applicationSignatures(secret);
  const signed = await signatures.sign("csrf", "token-1");

  assert.equal(signed, createHmac("sha256", secret).update("csrf:token-1").digest("hex"));
  assert.equal(await signatures.verify("csrf", "token-1", signed), true);
  assert.equal(
    await sha256Hex("synthetic-incident"),
    createHash("sha256").update("synthetic-incident").digest("hex"),
  );

  const body = { version: 1, items: ["a", "b"] };
  const etagResponse = await replyWithEtag(new Request("https://tigerteam.gg/addon/test"), body);
  const expectedEtag = `"${createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 32)}"`;

  assert.equal(etagResponse.headers.get("ETag"), expectedEtag);
  assert.equal(
    await eventCreateOccurrenceId("actor-1", "key-1", 2),
    createHash("sha256").update("event:actor-1:key-1:2").digest("hex").slice(0, 16),
  );
  assert.equal(
    await eventCreateSeriesId("actor-1", "key-1"),
    createHash("sha256").update("event-series:actor-1:key-1").digest("hex").slice(0, 16),
  );
  assert.equal(
    await eventCreateSeriesOccurrenceId("series-1", 0),
    createHash("sha256").update("event-series:series-1:0").digest("hex").slice(0, 16),
  );

  const signup = await eventSignupOperation("member-1", "chat", {
    operationId: "op-1",
    eventId: "event-1",
    choice: { kind: "withdraw" },
  });

  assert.deepEqual(signup, {
    id: "chat:op-1",
    digest: createHash("sha256")
      .update(JSON.stringify(["event-signup:v1", "member-1", "chat", "event-1", "withdraw", null, null]))
      .digest("hex"),
  });

  const proposalPayload = JSON.stringify(["member-1", 7, "idem-1", { revision: "rev-1", seats: [{ id: 1, group: 1, role: "tank" }] }]);

  assert.equal(
    await rosterSaveProposalId("member-1", 7, "idem-1", "rev-1", [{ id: 1, group: 1, role: "tank" }]),
    `rp${createHash("sha256").update(proposalPayload).digest("hex").slice(0, 24)}`,
  );
  assert.equal(
    await characterVersion({ id: 3, firstName: "Alder", lastName: "Stone", className: "warrior", spec: "protection", role: "tank", isMain: true }),
    createHash("sha256").update("3|Alder|Stone|warrior|protection|tank|1").digest("hex").slice(0, 10),
  );
});
