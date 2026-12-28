import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { nonNegativeInt } from "@tiger/core/schema";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import {
  EVENT_SIGNUP_OPERATION_NOT_FOUND,
  type EventSignupChoice,
  type EventSignupFailure,
  EventSignupAuthorization,
  EventSignupCommitUnknown,
  EventSignupDenied,
  EventSignupEvidenceUnavailable,
  EventSignupOwner,
  EventSignupRequest,
  MAX_EVENT_SIGNUP_OPERATION_ID,
  eventSignup,
  eventSignupContract,
  type AuthorizedEventSignup,
  type EventSignupApplyRequest,
  type EventSignupAuthorizationRequest,
  type EventSignupOperation,
  type EventSignupOwnerResult,
  type EventSignupReceipt,
  type EventSignupSource,
} from "../src/capabilities/event-signup.ts";
import type { EventActor } from "../src/events-access.ts";
import { decodeEventInput } from "../src/events-domain.ts";
import { SIGNUP_OPERATION_NOT_FOUND_ERROR, type EventSignupChange, type SignupOperation, type SignupReceipt } from "../src/events-signup-owner.ts";
import { EventStore } from "../src/events-store.ts";
import type { WithdrawSource } from "../src/raid-signup-evidence.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";

import { invokeCapability as invoke, projectCapability as projection, runCapability as run } from "./run-effect.ts";

const EVENT_ID = "0123456789abcdef";

const CHANNEL_ID = "123456789012345678";

const CREATOR_ID = "223456789012345678";

const MEMBER_A = "323456789012345678";

const MEMBER_B = "423456789012345678";

const ROLE_REQUIRED = "523456789012345678";

const T0 = "2026-12-16T18:00:00.000Z";

const T1 = "2026-12-16T18:01:00.000Z";

const T2 = "2026-12-16T18:02:00.000Z";

const T3 = "2026-12-16T18:03:00.000Z";

const AFTER_CLOSE = "2026-12-17T20:00:00.000Z";

const STARTS_AT = "2026-12-17T19:00:00.000Z";

const ENDS_AT = "2026-12-17T22:00:00.000Z";

const countSchema = Schema.Struct({ total: nonNegativeInt });

type Compatible<Expected, Actual extends Expected> = Actual;

type AdapterContracts = [
  Compatible<WithdrawSource, EventSignupSource>,
  Compatible<EventSignupSource, WithdrawSource>,
  Compatible<AuthorizedEventSignup["actor"], EventActor>,
  Compatible<SignupOperation, EventSignupOperation>,
  Compatible<EventSignupReceipt, SignupReceipt>,
  Compatible<EventSignupOwnerResult, EventSignupChange>,
];

function actorOf(memberId: string, displayName: string, roles: readonly string[] = []): EventActor {
  return { memberId, displayName, roles, canManage: false, isOwner: false };
}

interface StoreHarness {
  readonly db: DatabaseSync;
  readonly store: EventStore;
  readonly receiptCount: () => number;
  readonly seedEvent: (overrides?: {
    readonly id?: string;
    readonly requiredRoleIds?: readonly string[];
    readonly singleOption?: boolean;
  }) => void;
}

function createStoreHarness(): StoreHarness {
  const db = new DatabaseSync(":memory:");
  const store = new EventStore(sqliteEventSql(db));

  return {
    db,
    store,
    receiptCount: () => Schema.decodeUnknownSync(countSchema)(db.prepare("SELECT COUNT(*) AS total FROM event_signup_receipts").get()).total,
    seedEvent: (overrides = {}) => {
      const id = overrides.id ?? EVENT_ID;

      const parsed = decodeEventInput(overrides.singleOption === true
        ? {
          kind: "general",
          title: "Synthetic Gathering",
          startsAt: STARTS_AT,
          endsAt: ENDS_AT,
          timeZone: "UTC",
          channelId: CHANNEL_ID,
          status: "published",
          options: [{ id: "join", label: "Going", capacity: 10 }],
          requiredRoleIds: [...(overrides.requiredRoleIds ?? [])],
        }
        : {
          kind: "dungeon",
          title: "Synthetic Run",
          startsAt: STARTS_AT,
          endsAt: ENDS_AT,
          timeZone: "UTC",
          channelId: CHANNEL_ID,
          status: "published",
          capacity: 5,
          createThread: true,
          reminderMinutes: [],
          options: [
            { id: "tank", label: "Tank", capacity: 1 },
            { id: "healer", label: "Healer", capacity: 1 },
            { id: "dps", label: "DPS", capacity: 3 },
          ],
          requiredRoleIds: [],
        });

      const created = store.create(id, parsed, CREATOR_ID, T0);

      assert.ok("event" in created, "synthetic event must be created");
    },
  };
}

interface ServiceOptions {
  readonly store: EventStore;
  readonly source?: AdapterContracts[0];
  readonly now?: string;
  readonly actor?: EventActor;
  readonly characterRoles?: ReadonlyMap<number, string>;
  readonly authorize?: (request: EventSignupAuthorizationRequest) => Effect.Effect<AuthorizedEventSignup, EventSignupDenied | EventSignupEvidenceUnavailable>;
  readonly apply?: (request: EventSignupApplyRequest) => Effect.Effect<EventSignupOwnerResult, EventSignupEvidenceUnavailable | EventSignupCommitUnknown>;
}

function refusalOf<A>(result: Result.Result<A, InvalidInput | EventSignupFailure>) {
  assert.ok(Result.isFailure(result) && !(result.failure instanceof InvalidInput));
  assert.equal(result.failure.outcome, "refused");

  return result.failure;
}

function buildServices(options: ServiceOptions) {
  const authCalls: EventSignupAuthorizationRequest[] = [];
  const ownerCalls: EventSignupApplyRequest[] = [];
  const actor = options.actor ?? actorOf(MEMBER_A, "Synthetic Alpha");

  const defaultAuthorize = (request: EventSignupAuthorizationRequest): Effect.Effect<AuthorizedEventSignup, EventSignupDenied | EventSignupEvidenceUnavailable> => {
    if (request.choice.kind === "withdraw") return Effect.succeed({ actor, optionId: null });
    const event = options.store.read();

    if (event === null) return Effect.fail(new EventSignupDenied({ status: 404, reason: "not_found", message: "Event not found." }));

    if (request.choice.option !== undefined) {
      const wanted = request.choice.option.trim().toLowerCase();
      const found = event.options.find(option => option.id.toLowerCase() === wanted || option.label.toLowerCase() === wanted);

      if (found === undefined) {
        return Effect.fail(new EventSignupDenied({ status: 400, reason: "invalid", message: "Choose an event option." }));
      }

      return Effect.succeed({ actor, optionId: found.id });
    }

    if (request.choice.characterId !== undefined) {
      const role = options.characterRoles?.get(request.choice.characterId);

      if (role === undefined) {
        return Effect.fail(new EventSignupDenied({ status: 404, reason: "not_found", message: "Character not found." }));
      }

      return Effect.succeed({ actor, optionId: role });
    }

    const only = event.options.length === 1 ? event.options[0] : undefined;

    if (only === undefined) {
      return Effect.fail(new EventSignupDenied({ status: 400, reason: "invalid", message: "Choose an event option." }));
    }

    return Effect.succeed({ actor, optionId: only.id });
  };

  const defaultApply = (request: EventSignupApplyRequest): Effect.Effect<EventSignupOwnerResult, EventSignupEvidenceUnavailable | EventSignupCommitUnknown> => (
    Effect.succeed(options.store.signup(
      request.memberId,
      request.displayName,
      request.optionId,
      request.now,
      request.roles,
      undefined,
      request.replayOnly === true ? { operation: request.operation, replayOnly: true } : { operation: request.operation },
    ))
  );

  const services = Context.make(EventSignupRequest, { source: options.source ?? "command" }).pipe(
    Context.add(RequestTime, { now: options.now ?? T1 }),
    Context.add(EventSignupAuthorization, {
      authorize: request => Effect.suspend(() => {
        authCalls.push(request);

        return (options.authorize ?? defaultAuthorize)(request);
      }),
    }),
    Context.add(EventSignupOwner, {
      apply: request => Effect.suspend(() => {
        ownerCalls.push(request);

        return (options.apply ?? defaultApply)(request);
      }),
    }),
  );

  return { services, authCalls, ownerCalls };
}

test("capability imports stay free of bot adapters and host bindings and keep contract alignment", () => {
  const source = readFileSync(new URL("../src/capabilities/event-signup.ts", import.meta.url), "utf8");
  const specifiers = [...source.matchAll(/from "([^"]+)"/gu)].map(match => match[1] ?? "");

  for (const specifier of specifiers) {
    assert.ok(!specifier.startsWith("../"), `unexpected parent import: ${specifier}`);
  }

  assert.equal(eventSignupContract.name, "event_signup");
  assert.deepEqual(eventSignupContract.annotations, { readOnly: false, destructive: false, idempotent: true, openWorld: false });
  assert.equal(EVENT_SIGNUP_OPERATION_NOT_FOUND, SIGNUP_OPERATION_NOT_FOUND_ERROR);

});

test("strict decode rejects invalid inputs, caller or source spoofing, and internal transitions before any service runs", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seedEvent();

  const invalidCases = [
    ["null payload", null],
    ["array payload", []],
    ["string payload", "signup"],
    ["number payload", 1],
    ["boolean payload", true],
    ["empty object", {}],
    ["missing operationId", { eventId: EVENT_ID, choice: { kind: "withdraw" } }],
    ["empty operationId", { operationId: "", eventId: EVENT_ID, choice: { kind: "withdraw" } }],
    ["whitespace operationId", { operationId: "   ", eventId: EVENT_ID, choice: { kind: "withdraw" } }],
    ["leading space operationId", { operationId: " op-1", eventId: EVENT_ID, choice: { kind: "withdraw" } }],
    ["trailing space operationId", { operationId: "op-1 ", eventId: EVENT_ID, choice: { kind: "withdraw" } }],
    ["internal space operationId", { operationId: "op 1", eventId: EVENT_ID, choice: { kind: "withdraw" } }],
    ["control char operationId", { operationId: "op\n1", eventId: EVENT_ID, choice: { kind: "withdraw" } }],
    ["overlong operationId", { operationId: "a".repeat(MAX_EVENT_SIGNUP_OPERATION_ID + 1), eventId: EVENT_ID, choice: { kind: "withdraw" } }],
    ["uppercase eventId", { operationId: "op-1", eventId: EVENT_ID.toUpperCase(), choice: { kind: "withdraw" } }],
    ["short eventId", { operationId: "op-1", eventId: "0123456789abcde", choice: { kind: "withdraw" } }],
    ["non-hex eventId", { operationId: "op-1", eventId: "0123456789abcdeg", choice: { kind: "withdraw" } }],
    ["missing choice", { operationId: "op-1", eventId: EVENT_ID }],
    ["departure transition kind", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "departure" } }],
    ["promote transition kind", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "promote" } }],
    ["withdraw with option", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "withdraw", option: "tank" } }],
    ["withdraw with characterId", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "withdraw", characterId: 7 } }],
    ["withdraw with departure reason", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "withdraw", reason: "departure" } }],
    ["signup with empty option", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "signup", option: "" } }],
    ["signup with blank option", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "signup", option: "   " } }],
    ["signup with overlong option", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "signup", option: "x".repeat(61) } }],
    ["signup with trailing newline option", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "signup", option: "tank\n" } }],
    ["signup with internal newline option", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "signup", option: "tank\nhealer" } }],
    ["signup with zero characterId", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "signup", option: "tank", characterId: 0 } }],
    ["signup with fractional characterId", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "signup", option: "tank", characterId: 1.5 } }],
    ["signup with overlong characterId", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "signup", option: "tank", characterId: 1_000_000_000_000 } }],
    ["signup with string characterId", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "signup", option: "tank", characterId: "42" } }],
    ["signup with replaceReply", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "signup", option: "tank", replaceReply: T0 } }],
    ["spoofed memberId", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "withdraw" }, memberId: MEMBER_B }],
    ["spoofed caller", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "withdraw" }, caller: MEMBER_B }],
    ["spoofed source", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "withdraw" }, source: "addon" }],
    ["spoofed roles", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "withdraw" }, roles: [ROLE_REQUIRED] }],
    ["spoofed reason", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "withdraw" }, reason: "departure" }],
    ["spoofed now", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "withdraw" }, now: T0 }],
    ["spoofed operation", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "withdraw" }, legacyOperation: { id: "op-1", digest: "forged" } }],
    ["spoofed digest", { operationId: "op-1", eventId: EVENT_ID, choice: { kind: "withdraw" }, digest: "forged" }],
  ] as const;

  const { services, authCalls, ownerCalls } = buildServices({ store: harness.store });

  for (const [label, payload] of invalidCases) {
    const result = await run(eventSignup, payload, services);

    assert.ok(Result.isFailure(result), `${label} must fail decode`);
    assert.ok(result.failure instanceof InvalidInput, `${label} must fail with InvalidInput`);
    assert.equal(result.failure.capability, "event_signup");
  }

  await assert.rejects(
    invoke(eventSignup, { operationId: " ", eventId: EVENT_ID, choice: { kind: "withdraw" } }, services),
    error => error instanceof InvalidInput && error.capability === "event_signup",
  );

  assert.equal(authCalls.length, 0, "authorization must not run on invalid input");
  assert.equal(ownerCalls.length, 0, "owner must not run on invalid input");
  assert.equal(harness.receiptCount(), 0, "no receipt may be written on invalid input");
  assert.equal(harness.store.read()?.version, 1, "event version must stay unchanged");
});

test("trusted adapters preserve the original receipt identity and reject a mismatched operation before dispatch", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seedEvent();
  const { services, ownerCalls } = buildServices({ store: harness.store });
  const input = { operationId: "command-id", eventId: EVENT_ID, choice: { kind: "signup", option: "tank" } };

  for (const source of ["addon", "command"] as const) {
    const legacyOperation = { id: source === "addon" ? "addon:command-id" : "command-id", digest: "f".repeat(64) };
    const trusted = Context.add(services, EventSignupRequest, { source, legacyOperation });
    const result = await run(eventSignup, input, trusted);

    assert.ok(Result.isSuccess(result));
    assert.deepEqual(result.success.operation, legacyOperation);
    assert.deepEqual(ownerCalls.at(-1)?.operation, legacyOperation);
    await assert.rejects(run(eventSignup, { ...input, operationId: "other" }, trusted), /Invalid legacy signup operation/u);
  }

  assert.equal(ownerCalls.length, 2);
  assert.equal(harness.receiptCount(), 2);
});

test("valid choices return confirmed, waiting, unchanged, and withdrawn with owner receipt details and no personal names", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seedEvent();

  const encode = projection(eventSignup);
  const firstRun = buildServices({ store: harness.store, source: "command", now: T1, actor: actorOf(MEMBER_A, "Private Name Alpha") });

  const confirmed = await run(eventSignup, {
    operationId: "op-alpha-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: " Tank ", characterId: 42 },
  }, firstRun.services);

  assert.ok(Result.isSuccess(confirmed));
  assert.equal(confirmed.success.outcome, "confirmed");
  assert.equal(confirmed.success.source, "command");
  assert.equal(confirmed.success.eventId, EVENT_ID);
  assert.equal(confirmed.success.replayed, false);
  assert.equal(confirmed.success.characterId, 42);
  assert.equal(confirmed.success.operation.id, "command:op-alpha-1");
  assert.match(confirmed.success.operation.digest, /^[a-f0-9]{64}$/u);
  assert.deepEqual(confirmed.success.receipt, {
    outcome: "applied",
    decisionSeq: 1,
    eventVersion: 2,
    changed: true,
    optionLabel: "Tank",
    unofficial: false,
    previous: null,
    after: { optionId: "tank", status: "confirmed", joinedAt: T1, sequence: 1 },
  });
  assert.doesNotMatch(JSON.stringify(confirmed.success), /Private Name Alpha/u);

  const secondRun = buildServices({ store: harness.store, source: "website", now: T2, actor: actorOf(MEMBER_B, "Private Name Beta") });

  const waiting = await run(eventSignup, {
    operationId: "op-beta-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "tank" },
  }, secondRun.services);

  assert.ok(Result.isSuccess(waiting));
  assert.equal(waiting.success.outcome, "waiting");
  assert.equal(waiting.success.receipt.decisionSeq, 2);
  assert.equal(waiting.success.receipt.eventVersion, 3);
  assert.equal(waiting.success.receipt.after.status, "waiting");
  assert.equal(waiting.success.receipt.after.sequence, 2);

  const repeatSameChoice = await invoke(eventSignup, {
    operationId: "op-alpha-2",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "tank" },
  }, firstRun.services);

  assert.equal(repeatSameChoice.outcome, "unchanged");
  assert.equal(repeatSameChoice.replayed, false);
  assert.equal(repeatSameChoice.receipt.changed, false);
  assert.equal(repeatSameChoice.receipt.decisionSeq, 3);
  assert.equal(repeatSameChoice.receipt.eventVersion, 3);

  const withdrew = await encode({
    operationId: "op-alpha-3",
    eventId: EVENT_ID,
    choice: { kind: "withdraw" },
  }, buildServices({ store: harness.store, source: "raid_card", now: T3, actor: actorOf(MEMBER_A, "Private Name Alpha") }).services);

  assert.ok(Result.isSuccess(withdrew));
  assert.equal(withdrew.success.value.outcome, "withdrawn");
  assert.equal(withdrew.success.value.replayed, false);
  assert.equal(withdrew.success.value.receipt.changed, true);
  assert.equal(withdrew.success.value.receipt.after, null);
  assert.equal(withdrew.success.value.receipt.optionLabel, null);
  assert.equal(withdrew.success.value.receipt.previous?.optionId, "tank");
  assert.equal(harness.store.read()?.attendees.find(attendee => attendee.memberId === MEMBER_B)?.status, "confirmed");

  const emptyWithdraw = await run(eventSignup, {
    operationId: "op-alpha-4",
    eventId: EVENT_ID,
    choice: { kind: "withdraw" },
  }, firstRun.services);

  assert.ok(Result.isSuccess(emptyWithdraw));
  assert.equal(emptyWithdraw.success.outcome, "unchanged");
  assert.equal(emptyWithdraw.success.receipt.changed, false);
  assert.equal(emptyWithdraw.success.receipt.previous, null);
  assert.equal(emptyWithdraw.success.receipt.after, null);
});

test("signup supports single-option default and character-derived role without explicit option", async t => {
  const single = createStoreHarness();
  const raidLike = createStoreHarness();

  t.after(() => {
    single.db.close();
    raidLike.db.close();
  });

  single.seedEvent({ singleOption: true });
  raidLike.seedEvent();

  const soleResult = await invoke(eventSignup, {
    operationId: "op-sole-1",
    eventId: EVENT_ID,
    choice: { kind: "signup" },
  }, buildServices({ store: single.store, source: "chat" }).services);

  assert.equal(soleResult.outcome, "confirmed");
  assert.equal(soleResult.receipt.after.optionId, "join");

  const charResult = await invoke(eventSignup, {
    operationId: "op-char-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", characterId: 77 },
  }, buildServices({ store: raidLike.store, source: "command", characterRoles: new Map([[77, "healer"]]) }).services);

  assert.equal(charResult.outcome, "confirmed");
  assert.equal(charResult.characterId, 77);
  assert.equal(charResult.receipt.after.optionId, "healer");
});

test("conflicting operation key refuses with key_conflict without mutating, while different members or sources stay isolated", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seedEvent();

  const alphaAddon = buildServices({ store: harness.store, source: "addon", now: T1, actor: actorOf(MEMBER_A, "Alpha") });

  const initial = await run(eventSignup, {
    operationId: "cmd-shared-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "tank", characterId: 11 },
  }, alphaAddon.services);

  assert.ok(Result.isSuccess(initial));
  const versionAfterInitial = harness.store.read()?.version;
  const receiptsAfterInitial = harness.receiptCount();

  const conflicts = [
    { kind: "signup" as const, option: "healer", characterId: 11 },
    { kind: "signup" as const, option: "tank", characterId: 12 },
    { kind: "withdraw" as const },
  ];

  for (const choice of conflicts) {
    const conflict = refusalOf(await run(eventSignup, {
      operationId: "cmd-shared-1",
      eventId: EVENT_ID,
      choice,
    }, alphaAddon.services));

    assert.equal(conflict.reason, "key_conflict");
    assert.equal(conflict.status, 409);
    assert.equal(conflict.replayed, false);
    assert.equal(conflict.receipt, undefined);
    assert.equal(conflict.operation?.id, "addon:cmd-shared-1");
    assert.notEqual(conflict.operation?.digest, initial.success.operation.digest);
  }

  assert.equal(harness.store.read()?.version, versionAfterInitial);
  assert.equal(harness.receiptCount(), receiptsAfterInitial);
  assert.equal(harness.store.read()?.attendees.find(attendee => attendee.memberId === MEMBER_A)?.optionId, "tank");

  const betaSameKey = await run(eventSignup, {
    operationId: "cmd-shared-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "healer" },
  }, buildServices({ store: harness.store, source: "addon", now: T2, actor: actorOf(MEMBER_B, "Beta") }).services);

  assert.ok(Result.isSuccess(betaSameKey));
  assert.equal(betaSameKey.success.outcome, "confirmed");
  assert.equal(betaSameKey.success.receipt.after.optionId, "healer");

  const alphaChatSameKey = await run(eventSignup, {
    operationId: "cmd-shared-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "dps" },
  }, buildServices({ store: harness.store, source: "chat", now: T3, actor: actorOf(MEMBER_A, "Alpha") }).services);

  assert.ok(Result.isSuccess(alphaChatSameKey));
  assert.equal(alphaChatSameKey.success.outcome, "confirmed");
  assert.equal(alphaChatSameKey.success.operation.id, "chat:cmd-shared-1");
  assert.equal(alphaChatSameKey.success.receipt.after.optionId, "dps");
});

test("authorization and owner denials return explicit refusal without protected writes, and keyed owner refusals replay", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seedEvent({ singleOption: true, requiredRoleIds: [ROLE_REQUIRED] });

  const deniedRun = buildServices({
    store: harness.store,
    source: "activity",
    authorize: () => Effect.fail(new EventSignupDenied({ status: 403, reason: "not_allowed", message: "Current membership required." })),
  });

  const authDenied = refusalOf(await run(eventSignup, {
    operationId: "op-denied-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "join" },
  }, deniedRun.services));

  assert.equal(authDenied.status, 403);
  assert.equal(authDenied.reason, "not_allowed");
  assert.equal(authDenied.replayed, false);
  assert.equal(authDenied.operation, undefined);
  assert.equal(authDenied.receipt, undefined);
  assert.equal(deniedRun.ownerCalls.length, 0);
  assert.equal(harness.receiptCount(), 0);
  assert.equal(harness.store.read()?.version, 1);

  const missingRoleRun = buildServices({
    store: harness.store,
    source: "website",
    now: T1,
    actor: actorOf(MEMBER_A, "Alpha", []),
  });

  const ownerRefused = refusalOf(await run(eventSignup, {
    operationId: "op-role-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "join" },
  }, missingRoleRun.services));

  assert.equal(ownerRefused.status, 403);
  assert.equal(ownerRefused.reason, "not_allowed");
  assert.equal(ownerRefused.replayed, false);
  assert.equal(ownerRefused.receipt?.outcome, "refused");
  assert.equal(ownerRefused.receipt?.decisionSeq, 1);
  assert.equal(harness.store.read()?.attendees.length, 0);

  const grantedLaterRun = buildServices({
    store: harness.store,
    source: "website",
    now: T2,
    actor: actorOf(MEMBER_A, "Alpha", [ROLE_REQUIRED]),
  });

  const replayedRefusal = refusalOf(await run(eventSignup, {
    operationId: "op-role-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "join" },
  }, grantedLaterRun.services));

  assert.equal(replayedRefusal.replayed, true);
  assert.equal(replayedRefusal.receipt?.decisionSeq, 1);

  const closedRun = buildServices({
    store: harness.store,
    source: "reminder",
    now: AFTER_CLOSE,
    actor: actorOf(MEMBER_A, "Alpha", [ROLE_REQUIRED]),
  });

  const closed = refusalOf(await run(eventSignup, {
    operationId: "op-closed-1",
    eventId: EVENT_ID,
    choice: { kind: "withdraw" },
  }, closedRun.services));

  assert.equal(closed.status, 409);
  assert.equal(closed.reason, "conflict");

  const emptyHarness = createStoreHarness();

  t.after(() => emptyHarness.db.close());

  const missingEvent = refusalOf(await run(eventSignup, {
    operationId: "op-missing-1",
    eventId: EVENT_ID,
    choice: { kind: "withdraw" },
  }, buildServices({ store: emptyHarness.store, source: "command" }).services));

  assert.equal(missingEvent.status, 404);
  assert.equal(missingEvent.reason, "not_found");
  assert.equal(missingEvent.receipt, undefined);

  const encode = projection(eventSignup);

  const deleting = await encode({
    operationId: "op-gone-1",
    eventId: EVENT_ID,
    choice: { kind: "withdraw" },
  }, buildServices({
    store: emptyHarness.store,
    source: "command",
    apply: () => Effect.succeed({ error: "This run was deleted or is being deleted.", status: 410 }),
  }).services);

  assert.ok(Result.isSuccess(deleting));
  assert.equal(deleting.success.value.outcome, "refused");
  assert.equal(deleting.success.value.status, 410);
  assert.equal(deleting.success.value.reason, "gone");
});

test("unavailable evidence stays distinct from refusal and unknown commit with no protected write", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seedEvent();

  const authOutage = buildServices({
    store: harness.store,
    source: "chat",
    authorize: () => Effect.fail(new EventSignupEvidenceUnavailable({ reason: "membership", message: "Discord membership lookup unavailable." })),
  });

  const fromAuth = await run(eventSignup, {
    operationId: "op-outage-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "tank" },
  }, authOutage.services);

  assert.ok(Result.isFailure(fromAuth));
  assert.ok(!(fromAuth.failure instanceof InvalidInput));
  assert.equal(fromAuth.failure.outcome, "unavailable_evidence");
  assert.equal(fromAuth.failure.operation, undefined);
  assert.equal(authOutage.ownerCalls.length, 0);
  assert.equal(harness.receiptCount(), 0);
  assert.equal(harness.store.read()?.version, 1);

  const missingBinding = buildServices({
    store: harness.store,
    source: "chat",
    apply: () => Effect.fail(new EventSignupEvidenceUnavailable({ reason: "binding", message: "Event owner binding is unavailable." })),
  });

  const fromOwner = await run(eventSignup, {
    operationId: "op-outage-2",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "tank" },
  }, missingBinding.services);

  assert.ok(Result.isFailure(fromOwner));
  assert.ok(!(fromOwner.failure instanceof InvalidInput));
  assert.equal(fromOwner.failure.outcome, "unavailable_evidence");
  assert.equal(fromOwner.failure.operation?.id, "chat:op-outage-2");

  const encodedOutage = await projection(eventSignup)({
    operationId: "op-outage-3",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "tank" },
  }, missingBinding.services);

  assert.ok(Result.isSuccess(encodedOutage));
  assert.equal(encodedOutage.success.value.outcome, "unavailable_evidence");
  assert.equal(harness.receiptCount(), 0);
  assert.equal(harness.store.read()?.version, 1);
});

test("lost response returns unknown_commit and matching replay returns the original receipt even after a later withdrawal", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seedEvent();

  const encode = projection(eventSignup);
  let dropNextReply = true;

  const flakyApply = (request: EventSignupApplyRequest): Effect.Effect<EventSignupOwnerResult, EventSignupEvidenceUnavailable | EventSignupCommitUnknown> => {
    const committed = harness.store.signup(
      request.memberId,
      request.displayName,
      request.optionId,
      request.now,
      request.roles,
      undefined,
      { operation: request.operation },
    );

    if (dropNextReply) {
      dropNextReply = false;

      return Effect.fail(new EventSignupCommitUnknown({ message: "The signup change could not be confirmed." }));
    }

    assert.ok("event" in committed || "error" in committed);

    return Effect.succeed(committed);
  };

  const lost = await encode({
    operationId: "op-lost-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "tank", characterId: 9 },
  }, buildServices({ store: harness.store, source: "addon", now: T1, actor: actorOf(MEMBER_A, "Alpha"), apply: flakyApply }).services);

  assert.ok(Result.isSuccess(lost));
  assert.equal(lost.success.value.outcome, "unknown_commit");
  assert.equal(lost.success.value.operation.id, "addon:op-lost-1");
  assert.equal(harness.receiptCount(), 1);
  assert.equal(harness.store.read()?.version, 2);

  const replayed = await run(eventSignup, {
    operationId: "op-lost-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: " tank ", characterId: 9 },
  }, buildServices({ store: harness.store, source: "addon", now: T2, actor: actorOf(MEMBER_A, "Alpha Renamed") }).services);

  assert.ok(Result.isSuccess(replayed));
  assert.equal(replayed.success.outcome, "confirmed");
  assert.equal(replayed.success.replayed, true);
  assert.equal(replayed.success.characterId, 9);
  assert.deepEqual(replayed.success.operation, lost.success.value.operation);
  assert.deepEqual(replayed.success.receipt, {
    outcome: "applied",
    decisionSeq: 1,
    eventVersion: 2,
    changed: true,
    optionLabel: "Tank",
    unofficial: false,
    previous: null,
    after: { optionId: "tank", status: "confirmed", joinedAt: T1, sequence: 1 },
  });
  assert.equal(harness.store.read()?.version, 2);

  const withdraw = await invoke(eventSignup, {
    operationId: "op-withdraw-2",
    eventId: EVENT_ID,
    choice: { kind: "withdraw" },
  }, buildServices({ store: harness.store, source: "addon", now: T3, actor: actorOf(MEMBER_A, "Alpha Renamed") }).services);

  assert.equal(withdraw.outcome, "withdrawn");
  assert.equal(harness.store.read()?.version, 3);
  assert.equal(harness.store.read()?.attendees.length, 0);

  const lateReplay = await run(eventSignup, {
    operationId: "op-lost-1",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "tank", characterId: 9 },
  }, buildServices({ store: harness.store, source: "addon", now: T3, actor: actorOf(MEMBER_A, "Alpha Renamed") }).services);

  assert.ok(Result.isSuccess(lateReplay));
  assert.equal(lateReplay.success.outcome, "confirmed");
  assert.equal(lateReplay.success.replayed, true);
  assert.equal(lateReplay.success.receipt.decisionSeq, 1);
  assert.equal(lateReplay.success.receipt.eventVersion, 2);
  assert.equal(harness.store.read()?.version, 3, "late replay must not revert the later withdrawal");
  assert.equal(harness.store.read()?.attendees.length, 0, "member must remain withdrawn after late replay");
});

test("owner or authorization contract violations reject as defects instead of fabricating outcomes", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seedEvent();

  const cases: readonly [string, EventSignupChoice, Omit<ServiceOptions, "store">, RegExp][] = [
    ["op-defect-1", { kind: "signup", option: "tank" }, {
      apply: () => Effect.succeed({ event: { id: EVENT_ID, version: 2 } }),
    }, /without an applied receipt/u],
    ["op-defect-2", { kind: "signup", option: "tank" }, {
      apply: () => Effect.succeed({
        event: { id: "fedcba9876543210", version: 2 },
        receipt: { outcome: "applied", decisionSeq: 1, eventVersion: 2, changed: false, optionLabel: "Tank", unofficial: false, previous: null, after: null },
      }),
    }, /different event/u],
    ["op-defect-3", { kind: "withdraw" }, {
      authorize: () => Effect.succeed({ actor: actorOf(MEMBER_A, "Alpha"), optionId: "tank" }),
    }, /null optionId/u],
    ["op-defect-4", { kind: "signup", option: "tank" }, {
      authorize: () => Effect.succeed({ actor: actorOf(MEMBER_A, "Alpha"), optionId: null }),
    }, /non-empty optionId/u],
    ["op-defect-5", { kind: "withdraw" }, {
      authorize: () => Effect.succeed({ actor: actorOf(MEMBER_A, "Alpha"), optionId: null, unresolvedOption: "bad" }),
    }, /null optionId/u],
    ["op-defect-6", { kind: "signup", option: "old" }, {
      authorize: () => Effect.succeed({ actor: actorOf(MEMBER_A, "Alpha"), optionId: null, unresolvedOption: "   " }),
    }, /non-empty unresolvedOption/u],
    ["op-defect-7", { kind: "signup", option: "old" }, {
      authorize: () => Effect.succeed({ actor: actorOf(MEMBER_A, "Alpha"), optionId: null, unresolvedOption: "Choose one." }),
      apply: () => Effect.succeed({
        event: { id: EVENT_ID, version: 2 },
        replayed: false,
        receipt: { outcome: "applied", decisionSeq: 1, eventVersion: 2, changed: false, optionLabel: null, unofficial: false, previous: null, after: null },
      }),
    }, /non-replayed decision for replayOnly/u],
    ["op-defect-8", { kind: "signup", option: "old" }, {
      authorize: () => Effect.succeed({ actor: actorOf(MEMBER_A, "Alpha"), optionId: null, unresolvedOption: "Choose one." }),
      apply: () => Effect.succeed({
        error: "nope",
        status: 400,
        replayed: false,
        receipt: { outcome: "refused", decisionSeq: 1, eventVersion: 1, changed: false, error: "nope", status: 400 },
      }),
    }, /non-replayed refusal receipt for replayOnly/u],
  ];

  for (const [operationId, choice, overrides, message] of cases) {
    const { services } = buildServices({ store: harness.store, ...overrides });
    await assert.rejects(run(eventSignup, { operationId, eventId: EVENT_ID, choice }, services), message, operationId);
  }
});

test("unresolvedOption runs read-only replayOnly lookup, replays saved decisions, flags conflicts, and refuses misses without writing", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seedEvent({ singleOption: true, requiredRoleIds: [ROLE_REQUIRED] });

  const initial = await run(eventSignup, {
    operationId: "op-rename-applied",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "Going" },
  }, buildServices({ store: harness.store, source: "chat", now: T1, actor: actorOf(MEMBER_A, "Alpha", [ROLE_REQUIRED]) }).services);

  assert.ok(Result.isSuccess(initial));
  assert.equal(initial.success.outcome, "confirmed");

  const initialRefusal = refusalOf(await run(eventSignup, {
    operationId: "op-rename-refused",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "Going" },
  }, buildServices({ store: harness.store, source: "chat", now: T1, actor: actorOf(MEMBER_B, "Beta", []) }).services));

  assert.equal(initialRefusal.status, 403);

  const unresolvedAuth = (actor: EventActor) => (): Effect.Effect<AuthorizedEventSignup, EventSignupDenied | EventSignupEvidenceUnavailable> => (
    Effect.succeed({ actor, optionId: null, unresolvedOption: "Choose one of these options: Attending." })
  );

  const replayAppliedRun = buildServices({
    store: harness.store,
    source: "chat",
    now: T2,
    actor: actorOf(MEMBER_A, "Alpha", [ROLE_REQUIRED]),
    authorize: unresolvedAuth(actorOf(MEMBER_A, "Alpha", [ROLE_REQUIRED])),
  });

  const replayedApplied = await run(eventSignup, {
    operationId: "op-rename-applied",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "Going" },
  }, replayAppliedRun.services);

  assert.ok(Result.isSuccess(replayedApplied));
  assert.equal(replayedApplied.success.outcome, "confirmed");
  assert.equal(replayedApplied.success.replayed, true);
  assert.equal(replayedApplied.success.receipt.decisionSeq, 1);
  assert.equal(replayAppliedRun.ownerCalls[0]?.replayOnly, true);

  const replayedRefusal = refusalOf(await run(eventSignup, {
    operationId: "op-rename-refused",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "Going" },
  }, buildServices({
    store: harness.store,
    source: "chat",
    now: T2,
    actor: actorOf(MEMBER_B, "Beta", [ROLE_REQUIRED]),
    authorize: unresolvedAuth(actorOf(MEMBER_B, "Beta", [ROLE_REQUIRED])),
  }).services));

  assert.equal(replayedRefusal.status, 403);
  assert.equal(replayedRefusal.replayed, true);

  const conflict = refusalOf(await run(eventSignup, {
    operationId: "op-rename-applied",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "Different" },
  }, buildServices({
    store: harness.store,
    source: "chat",
    now: T2,
    actor: actorOf(MEMBER_A, "Alpha", [ROLE_REQUIRED]),
    authorize: unresolvedAuth(actorOf(MEMBER_A, "Alpha", [ROLE_REQUIRED])),
  }).services));

  assert.equal(conflict.reason, "key_conflict");
  assert.equal(conflict.status, 409);

  const versionBeforeMiss = harness.store.read()?.version;
  const receiptsBeforeMiss = harness.receiptCount();

  const miss = refusalOf(await run(eventSignup, {
    operationId: "op-rename-miss",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "Going" },
  }, buildServices({
    store: harness.store,
    source: "chat",
    now: T2,
    actor: actorOf(MEMBER_A, "Alpha", [ROLE_REQUIRED]),
    authorize: unresolvedAuth(actorOf(MEMBER_A, "Alpha", [ROLE_REQUIRED])),
  }).services));

  assert.equal(miss.reason, "invalid");
  assert.equal(miss.status, 400);
  assert.equal(miss.message, "Choose one of these options: Attending.");
  assert.equal(miss.replayed, false);
  assert.equal(harness.store.read()?.version, versionBeforeMiss);
  assert.equal(harness.receiptCount(), receiptsBeforeMiss);

  const unavailable = await run(eventSignup, {
    operationId: "op-rename-outage",
    eventId: EVENT_ID,
    choice: { kind: "signup", option: "Going" },
  }, buildServices({
    store: harness.store,
    source: "chat",
    now: T2,
    actor: actorOf(MEMBER_A, "Alpha", [ROLE_REQUIRED]),
    authorize: unresolvedAuth(actorOf(MEMBER_A, "Alpha", [ROLE_REQUIRED])),
    apply: () => Effect.fail(new EventSignupEvidenceUnavailable({ reason: "read", message: "The event could not be read. Try again." })),
  }).services);

  assert.ok(Result.isFailure(unavailable));
  assert.ok(!(unavailable.failure instanceof InvalidInput));
  assert.equal(unavailable.failure.outcome, "unavailable_evidence");
});
