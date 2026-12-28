import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { bossKey, parseStrategyEditText } from "@tiger/core/boss-strategy";
import { failureCode, reportDefect } from "./background-failures.ts";
import { D1Failed } from "./stores/d1.ts";
import { ApprovalStore } from "./stores/approval-store.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { StrategyAccessStore } from "./stores/strategy-access-store.ts";
import {
  STRATEGY_EDIT_CLAIM_SECONDS,
  STRATEGY_EDIT_RETRY_HOURS,
  StrategyStore,
  mapStrategyError,
  type BossStrategyRecord,
  type PendingStrategyEdit,
  type StrategyEditOutcome,
} from "./stores/strategy-store.ts";
import { DiscordHttpError, type DiscordFetch } from "@tiger/core/discord";

import { draftLine, postBossStrategyDraft, raidContext } from "./boss-strategy-commands.ts";
import { canDecidePrepDraft } from "./prep-draft-approval.ts";
import { readRosterNames, strategyNames } from "./strategy-names.ts";
import { adminDiscord } from "./discord-admin-http.ts";

const BATCH = 5;

export interface StrategyEditEnv {
  readonly DISCORD_BOT_TOKEN?: string;
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly FORM_SECRET?: string;
}

export type StrategyEditStores = ApprovalStore | PostOnceStore | StrategyAccessStore | StrategyStore;

const offsetIso = (now: string, offsetMs: number, operation: string): Effect.Effect<string, D1Failed> =>
  Effect.try({
    try: () => new Date(Date.parse(now) - offsetMs).toISOString(),
    catch: cause => new D1Failed({ operation, cause }),
  });

function refused(reason: string, detail?: string, strategyId?: number): StrategyEditOutcome {
  const result: Extract<StrategyEditOutcome, { readonly outcome: "refused" }> = { outcome: "refused", reason };

  if (detail !== undefined) return strategyId === undefined ? { ...result, detail } : { ...result, detail, strategyId };

  return result;
}

function editFailure(event: "strategy_edit_note" | "strategy_edit_item" | "strategy_edit", eventId?: string) {
  return (cause: Cause.Cause<D1Failed>) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    const found = Cause.findErrorOption(cause);
    const error = Option.isSome(found) ? found.value.cause : Cause.squash(cause);

    return Effect.map(reportDefect(event, cause), () => {
      console.error(JSON.stringify({ event: event === "strategy_edit_item" ? "strategy_edit" : event, outcome: "failure", eventId, error: failureCode(error) }));
    });
  };
}

function note(token: string, base: BossStrategyRecord, text: string, transport: DiscordFetch): Effect.Effect<void> {
  return Effect.asVoid(adminDiscord({ DISCORD_BOT_TOKEN: token }, transport, `/channels/${base.thread_id}/messages`, "POST", { content: text, allowed_mentions: { parse: [] } }).pipe(
    Effect.mapError(cause => new D1Failed({ operation: "strategy-edit.note", cause })),
  )).pipe(Effect.catchCause(editFailure("strategy_edit_note")));
}

function refuseWithNote(
  env: StrategyEditEnv & { readonly DISCORD_BOT_TOKEN: string },
  transport: DiscordFetch,
  pending: PendingStrategyEdit,
  base: BossStrategyRecord,
  result: StrategyEditOutcome,
  text: string,
  now: string,
): Effect.Effect<StrategyEditOutcome, D1Failed, StrategyStore> {
  return Effect.gen(function* () {
    const store = yield* StrategyStore;

    yield* store.recordEditOutcome(pending.eventId, result, now);
    yield* note(env.DISCORD_BOT_TOKEN, base, text, transport);

    return result;
  });
}

function decide(
  env: StrategyEditEnv & { readonly DISCORD_BOT_TOKEN: string; readonly FORM_SECRET: string },
  transport: DiscordFetch,
  memberId: string,
  pending: PendingStrategyEdit,
  now: string,
): Effect.Effect<StrategyEditOutcome | null, D1Failed, StrategyEditStores> {
  return Effect.gen(function* () {
    const { edit } = pending;

    if (!(yield* canDecidePrepDraft(memberId))) return refused("not_allowed");
    const store = yield* StrategyStore;
    const setup = yield* store.readSetup();

    if (setup === null) return refused("not_set_up");

    const base = yield* store.readBossStrategy(edit.strategy_id);

    if (base === null) return refused("base_missing");

    if (base.boss_key !== bossKey(edit.boss_key)) return yield* refuseWithNote(env, transport, pending, base, refused("base_mismatch"), `An edit from the game was not saved, because it named another boss than ${base.boss}. Nothing was changed. Send the edit again from the game.`, now);
    const newer = yield* store.findNewer(base.boss_key, base.id, memberId);

    if (newer !== null) return yield* refuseWithNote(env, transport, pending, base, refused("newer_exists", `#${newer}`), `An edit of ${base.boss} from the game was not saved as a draft, because a newer strategy (#${newer}) exists for this boss. Nothing was changed. Send the edit again from the game if you still want it.`, now);

    const names = strategyNames(yield* readRosterNames());
    const parsed = parseStrategyEditText(names.shorten(edit.text), base.strategy.boss, base.strategy.pull_check.consumable_ids);

    if (!parsed.ok) return yield* refuseWithNote(env, transport, pending, base, refused("bad_text", parsed.error), `An edit of ${base.boss} from the game was not saved. ${parsed.error} Nothing was changed. Fix the text in the game and send it again.`.slice(0, 1_900), now);

    const roster = base.raid_id !== null && base.roster_proposal_id !== null && base.roster_ref !== null
      ? { raidId: base.raid_id, proposalId: base.roster_proposal_id, ref: base.roster_ref }
      : undefined;

    const record = yield* store.saveDraft({ strategy: parsed.strategy, threadId: base.thread_id, draftedBy: memberId, now, roster }).pipe(Effect.mapError(mapStrategyError));

    if (record.message_id !== null) return { outcome: "drafted", strategyId: record.id };
    const line = `${draftLine(record, yield* raidContext(record))}\nMade from an edit in the raid by <@${memberId}>.`;

    return yield* postBossStrategyDraft(env, transport, { record, line, secret: env.FORM_SECRET, now }).pipe(
      Effect.as({ outcome: "drafted" as const, strategyId: record.id }),
      Effect.catch(failure =>
        failure.cause instanceof DiscordHttpError && (failure.cause.status === 403 || failure.cause.status === 404)
          ? Effect.succeed(refused("cannot_post", `Discord ${failure.cause.status}`, record.id))
          : Effect.fail(failure),
      ),
    );
  });
}

export function processStrategyEdits(
  env: StrategyEditEnv,
  transport: DiscordFetch,
  device: { readonly id: string; readonly memberId: string },
  now: string,
): Effect.Effect<void, never, StrategyEditStores> {
  const { DISCORD_BOT_TOKEN: token, FORM_SECRET: secret } = env;

  return Effect.gen(function* () {
    const store = yield* StrategyStore;
    const since = yield* offsetIso(now, STRATEGY_EDIT_RETRY_HOURS * 3_600_000, "strategy-edit.listPendingEdits");
    const pending = yield* store.listPendingEdits(device.id, since, BATCH);

    if (pending.length === 0) return;

    if (token === undefined || token === "" || secret === undefined || secret === "" || env.DISCORD_APPLICATION_ID === "" || env.DISCORD_GUILD_ID === "") {
      console.warn(JSON.stringify({ event: "strategy_edit_waiting", reason: "discord_not_configured", count: pending.length }));

      return;
    }

    for (const item of pending) {
      const expired = yield* offsetIso(now, STRATEGY_EDIT_CLAIM_SECONDS * 1_000, "strategy-edit.claimEdit");

      if (!(yield* store.claimEdit(item.eventId, now, expired))) continue;
      let decided = false;

      yield* Effect.gen(function* () {
        const result = yield* decide({ ...env, DISCORD_BOT_TOKEN: token, FORM_SECRET: secret }, transport, device.memberId, item, now);

        if (result !== null) {
          yield* store.recordEditOutcome(item.eventId, result, now);
          decided = true;
        }
      }).pipe(Effect.catchCause(editFailure("strategy_edit_item", item.eventId)));

      if (!decided) yield* store.releaseEdit(item.eventId);
    }
  }).pipe(Effect.catchCause(editFailure("strategy_edit")));
}
