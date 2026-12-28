import assert from "node:assert/strict";
import { describe, it } from "@effect/vitest";
import { Temporal } from "@js-temporal/polyfill";
import { Arbitrary, Effect, Predicate, Schema } from "effect";
import { dungeonSignupAction, eventRoster, type RosterAttendee } from "@tiger/core/event-roster";
import { foldName, nameIncludes, plainName } from "@tiger/core/name-fold";
import { GUILD_TIME_ZONE, raidForDate } from "@tiger/core/raid-schedule";
import { rosterAbsences } from "@tiger/core/roster-absences";
import { signRunToken, verifyRunToken, type RunClaims } from "@tiger/core/run-token";
import { analyzeSource } from "../../../../tools/architecture/analyzer.ts";
import {
  classifyLayer,
  classifyWorkspace,
  normalizeRepoPath,
  type SourceInput,
} from "../../../../tools/architecture/model.ts";
import { evaluateFence } from "../../../../tools/architecture/rules.ts";

function assertProperty<A>(
  arb: Arbitrary.Arbitrary<A>,
  predicate: (value: A) => boolean,
  seed: number,
  runs = 60,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const result = yield* Arbitrary.checkEffect(arb, predicate, { seed, runs });

    if (!Predicate.isTagged(result, "Passed")) {
      assert.fail(Arbitrary.formatCheckFailure(result));
    }
  });
}

function assertAsyncProperty<A>(
  arb: Arbitrary.Arbitrary<A>,
  predicate: (value: A) => Promise<boolean>,
  seed: number,
  runs = 30,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const result = yield* Arbitrary.checkEffect(arb, value => Effect.promise(() => predicate(value)), { seed, runs });

    if (!Predicate.isTagged(result, "Passed")) {
      assert.fail(Arbitrary.formatCheckFailure(result));
    }
  });
}

const identifierArb = Arbitrary.schema(
  Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{1,12}$/u)),
);

const syntheticSourceArb: Arbitrary.Arbitrary<SourceInput> = Arbitrary.all({
  kind: Arbitrary.schema(Schema.Literals(["cap-clean", "cap-bad", "core-clean", "bypass-bad", "escape-bad"])),
  name: identifierArb,
}).pipe(
  Arbitrary.map(({ kind, name }) => {
    switch (kind) {
      case "cap-clean":
        return {
          path: `apps/bot/src/capabilities/${name}.ts`,
          content: `import { raidForDate } from "@tiger/core/raid-schedule";\nexport const fn = raidForDate;`,
        };
      case "cap-bad":
        return {
          path: `apps/bot/src/capabilities/${name}.ts`,
          content: `import { DurableObject } from "cloudflare:workers";\nexport const leak = DurableObject;`,
        };
      case "core-clean":
        return {
          path: `packages/core/src/${name}.ts`,
          content: `export const label = "${name}";`,
        };
      case "bypass-bad":
        return {
          path: `apps/bot/src/${name}.ts`,
          content: `// @ts-ignore\nexport const value = 1;`,
        };
      case "escape-bad":
        return {
          path: `apps/site/src/lib/${name}.ts`,
          content: `export const read = (v: string | undefined) => v!;`,
        };
    }
  }),
);

describe("architecture fence properties", () => {
  it.effect("produces identical violations regardless of file ordering", () => {
    const graphArb = Arbitrary.all({
      sources: Arbitrary.array(syntheticSourceArb, { minLength: 1, maxLength: 10 }),
      rotateBy: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))),
    }).pipe(
      Arbitrary.map(({ sources, rotateBy }) => {
        const deduped = new Map<string, SourceInput>();

        for (const source of sources) deduped.set(source.path, source);

        const unique = [...deduped.values()];
        const shift = unique.length === 0 ? 0 : rotateBy % unique.length;
        const rotated = [...unique.slice(shift), ...unique.slice(0, shift)];
        const reversed = [...unique].reverse();

        return { unique, rotated, reversed };
      }),
    );

    return assertProperty(
      graphArb,
      ({ unique, rotated, reversed }) => {
        const left = evaluateFence(unique.map(analyzeSource));
        const right = evaluateFence(rotated.map(analyzeSource));
        const flipped = evaluateFence(reversed.map(analyzeSource));

        return JSON.stringify(left) === JSON.stringify(right)
          && JSON.stringify(left) === JSON.stringify(flipped);
      },
      1001,
      50,
    );
  });

  it.effect("reports a forbidden entrypoint import for every generated feature name", () => {
    return assertProperty(identifierArb, name => {
      const path = `apps/bot/src/feature-${name}.ts`;
      const feature = analyzeSource({ path, content: 'import type { Env } from "./index.ts";' });

      return evaluateFence([feature]).some(item => item.rule === "bot-entrypoint-isolation" && item.path === path);
    }, 1002);
  });

  it.effect("never reports false positives for fake imports or bypass directives inside string literals", () => {
    const payloadArb = Arbitrary.all({
      snippet: Arbitrary.schema(
        Schema.Literals([
          `import { DurableObject } from "cloudflare:workers";`,
          `// @ts-ignore`,
          `// @ts-nocheck`,
          `/* oxlint-disable */`,
          `// eslint-disable-next-line no-control-regex`,
          `const x: any = value!;`,
        ]),
      ),
      extra: Arbitrary.schema(Schema.String.check(Schema.isMaxLength(40))),
      name: identifierArb,
    });

    return assertProperty(
      payloadArb,
      ({ snippet, extra, name }) => {
        const safeJson = JSON.stringify(`${snippet} ${extra}`);

        const source: SourceInput = {
          path: `apps/bot/src/capabilities/${name}.ts`,
          content: `export const sample = ${safeJson};\nexport const multi = [${safeJson}, ${safeJson}];`,
        };

        return evaluateFence([analyzeSource(source)]).length === 0;
      },
      1003,
      80,
    );
  });

  it.effect("normalizes repository paths idempotently and classifies capability paths into bot-capability", () => {
    const pathCaseArb = Arbitrary.all({
      segmentA: identifierArb,
      segmentB: identifierArb,
    });

    return assertProperty(
      pathCaseArb,
      ({ segmentA, segmentB }) => {
        const raw = `./apps/bot/src/capabilities/${segmentA}//./${segmentB}.ts`;
        const once = normalizeRepoPath(raw);
        const twice = normalizeRepoPath(once);

        return once === twice
          && classifyWorkspace(once) === "bot"
          && classifyLayer(once) === "bot-capability";
      },
      1004,
      60,
    );
  });

  it.effect("rejects placeholder reasons and accepts substantive multi-word explanations on scoped suppressions", () => {
    const reasonCaseArb = Arbitrary.all({
      placeholder: Arbitrary.schema(Schema.Literals(["", "todo", "fixme", "hack", "temp", "wip", "ignore", "short"])),
      noun: Arbitrary.schema(Schema.Literals(["serializer", "parser", "decoder", "guard", "adapter"])),
      verb: Arbitrary.schema(Schema.Literals(["handles", "preserves", "validates", "escapes", "forwards"])),
      target: Arbitrary.schema(Schema.Literals(["control bytes", "bigint fractions", "runtime primitives", "legacy payloads"])),
    });

    return assertProperty(
      reasonCaseArb,
      ({ placeholder, noun, verb, target }) => {
        const bad = evaluateFence([
          analyzeSource({
            path: "apps/bot/src/sample.ts",
            content: `// oxlint-disable-next-line no-control-regex -- ${placeholder}\nexport const x = 1;`,
          }),
        ]);

        const good = evaluateFence([
          analyzeSource({
            path: "apps/bot/src/sample.ts",
            content: `// oxlint-disable-next-line no-control-regex -- ${noun} ${verb} ${target}\nexport const x = 1;`,
          }),
        ]);

        return bad.length === 1 && bad[0]?.rule === "explicit-bypass-reason" && good.length === 0;
      },
      1005,
      60,
    );
  });
});

describe("core domain generative invariants", () => {
  it.effect("keeps name folding and plain-name normalization idempotent and reflexive", () => {
    const nameArb = Arbitrary.schema(Schema.String.check(Schema.isMaxLength(48)));

    return assertProperty(
      nameArb,
      raw => {
        const folded = foldName(raw);
        const plain = plainName(raw);

        return foldName(folded) === folded
          && foldName(raw.toUpperCase()) === folded
          && foldName(`  ${raw}  `) === folded
          && plainName(plain) === plain
          && nameIncludes(raw, raw)
          && nameIncludes(raw, "");
      },
      2001,
      80,
    );
  });

  it.effect("conserves attendees, preserves sequence order, and enforces capacity in eventRoster", () => {
    const roleIds = ["tank", "healer", "dps"] as const;

    const attendeeArb: Arbitrary.Arbitrary<RosterAttendee> = Arbitrary.all({
      memberId: identifierArb,
      displayName: identifierArb,
      optionId: Arbitrary.schema(Schema.Literals([...roleIds, "unknown-role"])),
      status: Arbitrary.schema(Schema.Literals(["confirmed", "waiting"])),
      sequence: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
    });

    const rosterCaseArb = Arbitrary.all({
      unofficial: Arbitrary.schema(Schema.Boolean),
      globalCapacity: Arbitrary.schema(Schema.Union([Schema.Null, Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))])),
      capacities: Arbitrary.all([
        Arbitrary.schema(Schema.Union([Schema.Null, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))])),
        Arbitrary.schema(Schema.Union([Schema.Null, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))])),
        Arbitrary.schema(Schema.Union([Schema.Null, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 }))])),
      ]),
      attendees: Arbitrary.array(attendeeArb, { minLength: 0, maxLength: 20 }),
    });

    return assertProperty(
      rosterCaseArb,
      ({ unofficial, globalCapacity, capacities, attendees }) => {
        const options = roleIds.map((id, index) => ({
          id,
          label: id.toUpperCase(),
          capacity: capacities[index] ?? null,
        }));

        const roster = eventRoster({ unofficial, capacity: globalCapacity, options, attendees });
        const validInputCount = attendees.filter(item => item.optionId !== "unknown-role").length;
        const confirmedTotal = attendees.filter(item => item.status === "confirmed").length;
        const globalFull = unofficial && globalCapacity !== null && confirmedTotal >= globalCapacity;
        let outputCount = 0;

        for (const bucket of roster) {
          outputCount += bucket.confirmed.length + bucket.waiting.length;

          for (let index = 1; index < bucket.confirmed.length; index += 1) {
            if ((bucket.confirmed[index - 1]?.sequence ?? 0) > (bucket.confirmed[index]?.sequence ?? 0)) return false;
          }

          for (let index = 1; index < bucket.waiting.length; index += 1) {
            if ((bucket.waiting[index - 1]?.sequence ?? 0) > (bucket.waiting[index]?.sequence ?? 0)) return false;
          }

          if (globalFull && bucket.open !== 0) return false;

          if (!globalFull && bucket.capacity !== null) {
            const expectedOpen = Math.max(0, bucket.capacity - bucket.confirmed.length);

            if (bucket.open !== expectedOpen) return false;
          }

          const actionWhenOther = dungeonSignupAction(bucket);

          if ((bucket.open === 0 && actionWhenOther !== "Waitlist") || (bucket.open !== 0 && actionWhenOther !== "Join")) {
            return false;
          }

          if (dungeonSignupAction(bucket, { optionId: bucket.id, status: "confirmed" }) !== "Joined") return false;

          if (dungeonSignupAction(bucket, { optionId: bucket.id, status: "waiting" }) !== "Waiting") return false;
        }

        return outputCount === validInputCount;
      },
      2002,
      80,
    );
  });

  it.effect("partitions away and withdrawn roster absences without overlap", () => {
    const playerArb = Arbitrary.all({
      id: identifierArb,
      blocked: Arbitrary.schema(Schema.Union([Schema.Null, Schema.Literals(["Away", "Signed out", "Tentative"])])),
    });

    const absenceCaseArb = Arbitrary.all({
      players: Arbitrary.array(playerArb, { minLength: 0, maxLength: 20 }),
      optional: Arbitrary.schema(Schema.Boolean),
    });

    return assertProperty(
      absenceCaseArb,
      ({ players, optional }) => {
        const result = rosterAbsences(players, optional);
        const awaySet = new Set(result.away);
        const overlap = result.withdrawn.some(player => awaySet.has(player));
        const expectedAway = players.filter(player => player.blocked === "Away" || (!optional && player.blocked === "Signed out")).length;
        const expectedWithdrawn = optional ? players.filter(player => player.blocked === "Signed out").length : 0;

        return !overlap
          && result.away.length === expectedAway
          && result.withdrawn.length === expectedWithdrawn;
      },
      2003,
      80,
    );
  });

  it.effect("maintains exact two-hour half-open raid windows across calendar dates and DST transitions", () => {
    const dateCaseArb = Arbitrary.all({
      dayOffset: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1460 }))),
      insideMs: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7_199_999 }))),
    });

    const epochDate = Temporal.PlainDate.from("2025-01-01");

    return assertProperty(
      dateCaseArb,
      ({ dayOffset, insideMs }) => {
        const date = epochDate.add({ days: dayOffset });
        const window = raidForDate(date);
        const isRaidDay = date.dayOfWeek === 3 || date.dayOfWeek === 7;

        if (!isRaidDay) return window === null;

        if (window === null) return false;

        const durationMs = window.endsAt.epochMilliseconds - window.startsAt.epochMilliseconds;
        const probe = Temporal.Instant.fromEpochMilliseconds(window.startsAt.epochMilliseconds + insideMs);

        const local = probe.toZonedDateTimeISO(GUILD_TIME_ZONE);

        return durationMs === 7_200_000 && local.toPlainDate().equals(date)
          && local.hour >= 20 && local.hour < 22
          && window.startsAt.toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainTime().equals("20:00")
          && window.endsAt.toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainTime().equals("22:00");
      },
      2004,
      100,
    );
  });

  it.effect("round-trips signed run tokens before expiry and rejects expired, wrong-secret, or tampered tokens", () => {
    const snowflakeArb = Arbitrary.schema(Schema.String.check(Schema.isPattern(/^[1-9][0-9]{16,19}$/u)));

    const tokenCaseArb = Arbitrary.all({
      requester: snowflakeArb,
      guild: snowflakeArb,
      channel: snowflakeArb,
      run: snowflakeArb,
      dm: Arbitrary.schema(Schema.Boolean),
      exp: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1_700_000_000, maximum: 1_900_000_000 }))),
      secret: Arbitrary.schema(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{16,32}$/u))),
    });

    return assertAsyncProperty(
      tokenCaseArb,
      async ({ requester, guild, channel, run, dm, exp, secret }) => {
        const claims: RunClaims = { v: 1, requester, guild, channel, dm, run, exp };
        const token = await signRunToken(secret, claims);
        const beforeExpiry = await verifyRunToken(secret, token, exp * 1_000 - 1);
        const atExpiry = await verifyRunToken(secret, token, exp * 1_000);
        const wrongSecret = await verifyRunToken(`${secret}-other`, token, exp * 1_000 - 1);
        const lastChar = token.endsWith("0") ? "1" : "0";
        const tampered = await verifyRunToken(secret, `${token.slice(0, -1)}${lastChar}`, exp * 1_000 - 1);

        return JSON.stringify(beforeExpiry) === JSON.stringify(claims)
          && atExpiry === null
          && wrongSecret === null
          && tampered === null;
      },
      2005,
      30,
    );
  });
});
