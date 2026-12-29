import { sha256Hex } from "@tiger/core/crypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ADDON_NAME_LIMITS, RESIST_SCHOOLS, type BossStrategy } from "@tiger/core/boss-strategy";
import { strictFields } from "@tiger/core/schema";
import { given } from "./capabilities/given.ts";
import { bearer, etagMatches, limited, refusal } from "./addon-http.ts";
import { reportDefect } from "./background-failures.ts";
import { authenticateAddonUpdateKey, countAddonAddress, countAddonMember } from "./domain/addon-sync.ts";
import { AddonSyncStore } from "./stores/addon-sync-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { StrategyAccessStore } from "./stores/strategy-access-store.ts";
import { StrategyStore, mapStrategyError } from "./stores/strategy-store.ts";
import { readRosterNames, strategyNames, type StrategyNames } from "./strategy-names.ts";

const REPLY_SCHEMA_VERSION = 1;

const ONE_NIGHT = "wednesday";

const ONE_NIGHT_LABEL = "All raids";

const text = Schema.String;

const replySchema = Schema.Struct({
  schema: Schema.Literal(REPLY_SCHEMA_VERSION),
  revision: Schema.String.check(Schema.isPattern(/^s1-[0-9a-f]{64}$/u)),
  nights: Schema.Tuple([Schema.Struct({ key: Schema.Literal(ONE_NIGHT), label: text })]),
  my_nights: Schema.Tuple([]),
  strategies: Schema.Array(Schema.Struct({
    id: Schema.Int,
    night: Schema.Literal(ONE_NIGHT),
    boss: text,
    boss_key: text,
    summary: Schema.optional(text),
    phases: Schema.Array(Schema.Struct({ name: text, lines: Schema.Array(text) })),
    cooldowns: Schema.Array(Schema.Struct({ when: text, player: text, ability: text, note: Schema.optional(text) })),
    pull_check: Schema.Struct({
      buffs: Schema.Array(text),
      consumables: Schema.Array(text),
      consumable_ids: Schema.optional(Schema.Array(Schema.Struct({ name: text, item_id: Schema.Int, aura_spell_id: Schema.optional(Schema.Int) }))),
      resistances: Schema.Array(Schema.Struct({ school: Schema.Literals(RESIST_SCHOOLS), min: Schema.Int })),
      min_durability_pct: Schema.optional(Schema.Int),
    }),
    confirmed_at: text,
  })),
});

const decodeReply = Schema.decodeUnknownSync(replySchema, strictFields);

type StrategyReply = typeof replySchema.Type;

export function escapeWowText(value: string): string {
  return value.replaceAll("|", "||");
}

type AddonStrategy = StrategyReply["strategies"][number];

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length;

function addonStrategy(id: number, bossKeyValue: string, confirmedAt: string, strategy: BossStrategy, names: StrategyNames): AddonStrategy {
  const check = strategy.pull_check;
  const limits = ADDON_NAME_LIMITS;
  const inSummary = (value: string): string => names.expand(value, expanded => expanded.length <= limits.summary);
  const inLine = (value: string): string => names.expand(value, expanded => expanded.length <= limits.line);
  const asOwner = (value: string): string => names.expand(value, expanded => expanded.length <= limits.player && utf8Bytes(expanded) <= limits.playerBytes);

  const pull = {
    buffs: check.buffs.map(escapeWowText),
    consumables: check.consumables.map(escapeWowText),
    resistances: check.resistances.map(item => ({ school: item.school, min: item.min })),
    ...given({ min_durability_pct: check.min_durability_pct }),
  };

  return {
    id,
    night: ONE_NIGHT,
    boss: escapeWowText(strategy.boss),
    boss_key: escapeWowText(bossKeyValue),
    phases: strategy.phases.map(phase => ({ name: escapeWowText(phase.name), lines: phase.lines.map(line => escapeWowText(inLine(line))) })),
    cooldowns: strategy.cooldowns.map(cooldown => ({
      when: escapeWowText(cooldown.when), player: escapeWowText(asOwner(cooldown.player)), ability: escapeWowText(cooldown.ability),
      ...given({ note: cooldown.note === undefined ? undefined : escapeWowText(cooldown.note) }),
    })),
    pull_check: check.consumable_ids === undefined ? pull : {
      ...pull,
      consumable_ids: check.consumable_ids.map(entry => ({
        name: escapeWowText(entry.name), item_id: entry.item_id, ...given({ aura_spell_id: entry.aura_spell_id }),
      })),
    },
    confirmed_at: confirmedAt,
    ...given({ summary: strategy.summary === undefined ? undefined : escapeWowText(inSummary(strategy.summary)) }),
  };
}

export type StrategyReplyStores = StrategyAccessStore | StrategyStore;

export function buildStrategyReply(): Effect.Effect<StrategyReply, D1Failed, StrategyReplyStores> {
  return Effect.gen(function* () {
    const records = yield* Effect.flatMap(StrategyStore, store => store.listLive()).pipe(Effect.mapError(mapStrategyError));
    const names = strategyNames(yield* readRosterNames());
    const nights = [{ key: ONE_NIGHT, label: ONE_NIGHT_LABEL }] as const;
    const strategies = records.map(record => addonStrategy(record.id, record.boss_key, record.decided_at ?? record.created_at, record.strategy, names));
    const content = { schema: REPLY_SCHEMA_VERSION, nights, my_nights: [], strategies } as const;
    const digest = yield* Effect.tryPromise({ try: () => sha256Hex(JSON.stringify(content)), catch: cause => new D1Failed({ operation: "addon-strategies.sha256Hex", cause }) });
    const revision = `s1-${digest}`;

    return yield* Effect.try({
      try: () => decodeReply({ schema: REPLY_SCHEMA_VERSION, revision, nights, my_nights: [], strategies }),
      catch: cause => new D1Failed({ operation: "addon-strategies.decodeReply", cause }),
    });
  });
}

export function handleStrategiesRequest(request: Request, now: string): Effect.Effect<Response, never, StrategyReplyStores | AddonSyncStore> {
  return Effect.gen(function* () {
    const addressRetry = yield* countAddonAddress("strategy", request.headers.get("CF-Connecting-IP") ?? "unknown", now);

    if (addressRetry !== null) return limited(addressRetry);
    const key = bearer(request);
    const member = key === null ? null : yield* authenticateAddonUpdateKey(key, now);

    if (member === null) return refusal("unauthorized", 401);
    const memberRetry = yield* countAddonMember("strategy", member.memberId, now);

    if (memberRetry !== null) return limited(memberRetry);
    const body = yield* buildStrategyReply();
    const etag = `"${body.revision}"`;
    const headers = { ETag: etag, "Cache-Control": "private, no-cache", "X-Robots-Tag": "noindex, nofollow" };

    if (etagMatches(request.headers.get("If-None-Match"), etag)) return new Response(null, { status: 304, headers });

    return Response.json(body, { headers });
  }).pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.map(reportDefect("addon_strategies_request", cause), () =>
    Response.json({ error: "retryable" }, { status: 503, headers: { "Cache-Control": "private, no-store" } }),
  )));
}
