import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { createAwayDraft, editAwayDraft } from "../../src/away-draft-action.ts";
import { D1Failed } from "../../src/stores/d1.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import {
  AWAY_DRAFT_FORBIDDEN_MESSAGE,
  AwayDraftAccess,
  AwayDraftRequest,
  awayDraftEdit,
  type AuthorizedAwayDraft,
  type AwayDraftAccessRequest,
  type AwayDraftSource,
} from "../../src/capabilities/away-draft.ts";
import { InvalidInput, RequestTime, runEffect } from "../../src/capabilities/contract.ts";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";

const NOW = "2026-12-16T18:00:00.000Z";

const OWNER = "410000000000000001";

const OTHER = "410000000000000002";

const PLAIN = "410000000000000003";

const DRAFT_ID = "draft00000000001";

function makeStubHandle(overrides: Partial<AuthorizedAwayDraft> = {}): AuthorizedAwayDraft {
  const unexpected = () => Effect.die(new Error("Draft operation before authorization"));

  return { memberId: OWNER, rank: "raider", create: unexpected, get: unexpected, edit: unexpected, ...overrides };
}

function openSeededDb() {
  const { database, d1 } = openMigratedDatabase();

  for (const [id, rank] of [
    [OWNER, "raider"],
    [OTHER, "officer"],
    [PLAIN, "member"],
  ] as const) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, NULL)")
      .run(id, `Member ${id.slice(-1)}`, rank, "2026-09-01T00:00:00.000Z");
  }

  return { database, d1 };
}

function wrapInsertFailure(base: D1Database, onDraftInsert: () => Promise<D1Result>): D1Database {
  const wrapStatement = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values) => wrapStatement(query, stmt.bind(...values)),
    first: <T extends object>() => stmt.first<T>(),
    all: <T extends object>() => stmt.all<T>(),
    run: async () => query.includes("INSERT INTO member_command_actions") ? onDraftInsert() : stmt.run(),
  });

  return {
    prepare: query => wrapStatement(query, base.prepare(query)),
  };
}

it.effect("awayDraftEdit runEffect rejects invalid input before authorization, enforces raid rank, and dies on empty memberId", () =>
  Effect.gen(function* () {
    const authRequests: AwayDraftAccessRequest[] = [];

    const servicesOf = (source: AwayDraftSource, handle: AuthorizedAwayDraft = makeStubHandle()) =>
      Context.make(AwayDraftRequest, { source }).pipe(
        Context.add(AwayDraftAccess, {
          authorize: (request: AwayDraftAccessRequest) => {
            authRequests.push(request);

            return Effect.succeed(handle);
          },
        }),
        Context.add(RequestTime, { now: NOW }),
      );

    for (const bad of [{}, { draftId: "" }, { draftId: "bad/id" }, { draftId: "a".repeat(65) }, { draftId: "abc", extra: 1 }]) {
      const editRes = yield* Effect.result(runEffect(awayDraftEdit, { fromDate: null, toDate: null, reasonClass: null, ...bad }, servicesOf("discord")));
      assert.ok(Result.isFailure(editRes) && editRes.failure instanceof InvalidInput, `edit:${JSON.stringify(bad)}`);
    }

    assert.equal(authRequests.length, 0);

    let handleCalls = 0;

    const plainHandle = makeStubHandle({
      rank: "member",
      edit: () => {
        handleCalls += 1;

        return Effect.die(new Error("must not edit"));
      },
    });

    const forbidden = yield* Effect.result(runEffect(
      awayDraftEdit,
      { draftId: DRAFT_ID, fromDate: "2026-12-20", toDate: "2026-12-21", reasonClass: "work" },
      servicesOf("discord", plainHandle),
    ));

    assert.ok(Result.isFailure(forbidden) && !(forbidden.failure instanceof InvalidInput));
    assert.deepEqual(forbidden.failure, {
      outcome: "refused",
      source: "discord",
      reason: "forbidden",
      status: 403,
      message: AWAY_DRAFT_FORBIDDEN_MESSAGE,
    });
    assert.equal(handleCalls, 0);
    assert.deepEqual(authRequests, [{ source: "discord", operation: "edit", draftId: DRAFT_ID }]);

    const emptyHandle = makeStubHandle({ memberId: "   " });

    const emptyExit = yield* Effect.exit(runEffect(
      awayDraftEdit,
      { draftId: DRAFT_ID, fromDate: null, toDate: null, reasonClass: null },
      servicesOf("addon", emptyHandle),
    ));

    assert.ok(Exit.isFailure(emptyExit));
    const emptyFault = Cause.squash(emptyExit.cause);
    assert.ok(emptyFault instanceof Error);
    assert.match(emptyFault.message, /empty memberId/u);
  }));

it.effect("createAwayDraft preserves distinct failure causes when a single Effect is executed repeatedly", () =>
  Effect.gen(function* () {
    const { d1 } = yield* Effect.acquireRelease(
      Effect.sync(openSeededDb),
      ({ database }) => Effect.sync(() => database.close()),
    );

    const causeFirst = new Error("repeat-cause-1");
    const causeSecond = new Error("repeat-cause-2");
    let attempt = 0;

    const repeatDb = wrapInsertFailure(d1, async () => {
      attempt += 1;
      throw attempt === 1 ? causeFirst : causeSecond;
    });

    const repeatedEffect = createAwayDraft({ memberId: OWNER, source: "chat", fromDate: null, toDate: null, reasonClass: null, now: NOW }).pipe(Effect.provide(botStoresLayer({ DB: repeatDb })));
    const repOne = yield* Effect.result(repeatedEffect);
    const repTwo = yield* Effect.result(repeatedEffect);

    assert.ok(
      Result.isFailure(repOne)
      && !(repOne.failure instanceof InvalidInput)
      && repOne.failure.cause instanceof D1Failed
      && repOne.failure.cause.operation === "member-command.awayCreate"
      && repOne.failure.cause.cause === causeFirst,
    );
    assert.ok(
      Result.isFailure(repTwo)
      && !(repTwo.failure instanceof InvalidInput)
      && repTwo.failure.cause instanceof D1Failed
      && repTwo.failure.cause.operation === "member-command.awayCreate"
      && repTwo.failure.cause.cause === causeSecond,
    );
  }));

it.effect("createAwayDraft and editAwayDraft compose, rerun cleanly, invoke handlers, and reject blank memberId", () =>
  Effect.gen(function* () {
    const { d1 } = yield* Effect.acquireRelease(
      Effect.sync(openSeededDb),
      ({ database }) => Effect.sync(() => database.close()),
    );

    const layer = botStoresLayer({ DB: d1 });
    const first = yield* createAwayDraft({ memberId: OWNER, source: "chat", fromDate: "2026-12-24", toDate: "2026-12-25", reasonClass: "family", now: NOW }).pipe(Effect.provide(layer));
    const second = yield* editAwayDraft({ memberId: OWNER, source: "chat", draftId: first.draft.id, fromDate: "2026-12-24", toDate: "2026-12-25", reasonClass: "family", now: NOW }).pipe(Effect.provide(layer));

    assert.equal(second.draft.id, first.draft.id);

    const reusable = createAwayDraft({ memberId: OTHER, source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW }).pipe(Effect.provide(layer));
    const runOne = yield* reusable;
    const runTwo = yield* reusable;

    assert.notEqual(runOne.draft.id, runTwo.draft.id);

    const blankEffect = createAwayDraft({ memberId: " ", source: "discord", fromDate: null, toDate: null, reasonClass: null, now: NOW }).pipe(Effect.provide(layer));
    const blankExit = yield* Effect.exit(blankEffect);

    assert.ok(Exit.isFailure(blankExit));
    const blankFault = Cause.squash(blankExit.cause);
    assert.ok(blankFault instanceof Error);
    assert.match(blankFault.message, /memberId must not be empty/u);
  }));
