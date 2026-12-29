import * as Effect from "effect/Effect";
import { DISCORD_POST_MARKER_PREFIX, DiscordHttpError, discordFetchWithRetry, postOnce, PostOnceError, withHiddenMarker, type DiscordActionRow, type DiscordFetch, type DiscordMessagePayload, DISCORD_API } from "@tiger/core/discord";
import { parseStrategyEditText, renderBossStrategy, STRATEGY_LIMITS, strategyToEditText, type BossStrategy } from "@tiger/core/boss-strategy";
import { clearPostOnceAttempts, discordMessages, postOnceLedger, type DiscordMessagesEnv } from "./discord-rest.ts";
import { sha256Hex } from "@tiger/core/crypto";
import { ApprovalStore } from "./stores/approval-store.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { RaidStore } from "./stores/raid-store.ts";
import { StrategyAccessStore } from "./stores/strategy-access-store.ts";
import { StrategyStore, mapStrategyError, bossStrategyDraftFence, storedContent, type BossStrategyRecord } from "./stores/strategy-store.ts";
import { commandReply, parseCommandId, signCommandId, verifyCommandId, type CommandComponentInput, type CommandContext } from "./command-context.ts";
import { canDecidePrepDraft } from "./prep-draft-approval.ts";
import { readStrategyRoster, rosterWarnings, unseatedCooldownOwners } from "./strategy-roster.ts";
import { readRosterNames, strategyNames } from "./strategy-names.ts";
import { failureCode } from "./background-failures.ts";

const SCOPE = "strat";

const STRATEGY_BUTTONS: readonly (readonly [number, string, string])[] = [[3, "Confirm", "confirm"], [2, "Edit", "edit"], [4, "Discard", "discard"]];

const withStrategy = <A>(
  run: (store: typeof StrategyStore.Service) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, StrategyStore> =>
  Effect.flatMap(StrategyStore, run).pipe(
    Effect.mapError(mapStrategyError),
  );

export function strategyMarker(id: number): string {
  return `${DISCORD_POST_MARKER_PREFIX}boss-strategy:${id}`;
}

export async function strategyRevision(strategy: BossStrategy): Promise<string> {
  return (await sha256Hex(storedContent(strategy))).slice(0, 8);
}

export function strategyRef(id: number | bigint, revision: string): string {
  return `${id.toString(36)}_${revision}`;
}

function parseStrategyRef(reference: string): { readonly id: number; readonly revision: string } | null {
  const match = /^([0-9a-z]+)_([0-9a-f]{8})$/u.exec(reference);
  const rawId = match?.[1];
  const revision = match?.[2];

  if (rawId === undefined || revision === undefined) return null;
  const id = Number.parseInt(rawId, 36);

  return Number.isSafeInteger(id) && id > 0 && id.toString(36) === rawId ? { id, revision } : null;
}

async function strategyActionRows(record: BossStrategyRecord, secret: string): Promise<readonly DiscordActionRow[]> {
  const reference = strategyRef(record.id, await strategyRevision(record.strategy));

  const buttons = await Promise.all(STRATEGY_BUTTONS.map(async ([style, label, action]) => ({
    type: 2 as const,
    style,
    label,
    custom_id: await signCommandId(SCOPE, action, reference, secret),
  })));

  return [{ type: 1, components: buttons }];
}

async function refreshActionRows(record: BossStrategyRecord, secret: string): Promise<readonly DiscordActionRow[]> {
  const reference = strategyRef(record.id, await strategyRevision(record.strategy));

  return [{
    type: 1,
    components: [{
      type: 2,
      style: 2,
      label: "Refresh card",
      custom_id: await signCommandId(SCOPE, "refresh", reference, secret),
    }],
  }];
}

function draftPayload(record: BossStrategyRecord, line: string, components: readonly DiscordActionRow[]): DiscordMessagePayload {
  return {
    content: line,
    embeds: [{ description: renderBossStrategy(record.strategy) }],
    components,
    allowed_mentions: { parse: [] },
  };
}

export function postBossStrategyDraft<R>(
  env: DiscordMessagesEnv,
  transport: DiscordFetch<R>,
  input: { readonly record: BossStrategyRecord; readonly line: string; readonly secret: string; readonly now: string },
): Effect.Effect<string, D1Failed, PostOnceStore | StrategyStore | R> {
  return Effect.gen(function* () {
    const jobId = String(input.record.id);
    const jobKey = `boss-strategy:${input.record.id}`;

    const ledger = postOnceLedger({
      now: () => input.now,
      readResultRef: () => Effect.map(
        withStrategy(store => store.readBossStrategy(input.record.id)),
        current => current?.message_id ? `${current.thread_id}:${current.message_id}` : null,
      ),
      setResultRef: (_id, resultRef) => {
        const [, messageId] = resultRef.split(":");

        if (messageId === undefined || messageId.length === 0) {
          return Effect.fail(new D1Failed({ operation: "boss-strategy.setMessage", cause: new Error("Boss strategy message reference is invalid") }));
        }

        return withStrategy(store => store.setMessage(input.record.id, messageId));
      },
      fence: bossStrategyDraftFence(input.record.id),
    });

    const components = yield* tryD1("boss-strategy.buttons", () => strategyActionRows(input.record, input.secret));
    const message = draftPayload(input.record, input.line, components);
    const messages = discordMessages(env, transport);

    return yield* Effect.mapError(postOnce({ jobId, jobKey, channelId: input.record.thread_id, message }, {
      ledger,
      transport: { ...messages, isRefusal: error => error instanceof DiscordHttpError && error.status === 429 },
      botUserId: env.DISCORD_APPLICATION_ID,
    }), cause => new D1Failed({ operation: "boss-strategy.postOnce", cause })).pipe(
      Effect.tapError(failure =>
        failure.cause instanceof PostOnceError && failure.cause.reason === "unconfirmed"
          ? Effect.flatMap(withStrategy(store => store.discardUnposted(input.record.id, input.now)), discarded => discarded ? clearPostOnceAttempts(jobKey) : Effect.void)
          : Effect.void,
      ),
    );
  });
}

export interface StrategyContext {
  readonly env: Pick<CommandContext["env"], "FORM_SECRET" | "DISCORD_BOT_TOKEN">;
  readonly transport: DiscordFetch;
  readonly now: string;
}

function editMessage(ctx: StrategyContext, record: BossStrategyRecord, line: string, components: readonly DiscordActionRow[]): Effect.Effect<boolean> {
  if (record.message_id === null) return Effect.succeed(true);

  return discordFetchWithRetry(ctx.transport, `${DISCORD_API}/channels/${record.thread_id}/messages/${record.message_id}`, {
    method: "PATCH",
    headers: { Authorization: `Bot ${ctx.env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(withHiddenMarker(draftPayload(record, line, components), strategyMarker(record.id))),
  }, { retryRateLimits: false }).pipe(
    Effect.map(response => response.ok ? { ok: true as const } : { ok: false as const, status: response.status }),
    Effect.catch(error => Effect.succeed({ ok: false as const, status: null, code: failureCode(error) })),
    Effect.flatMap(outcome => outcome.ok ? Effect.succeed(true) : Effect.sync(() => {
      const entry = "code" in outcome
        ? { event: "boss_strategy_message_edit", outcome: "failure", status: outcome.status, code: outcome.code }
        : { event: "boss_strategy_message_edit", outcome: "failure", status: outcome.status };

      console.error(JSON.stringify(entry));

      return false;
    })),
  );
}

export type StrategyComponentStores = ApprovalStore | RaidStore | StrategyAccessStore | StrategyStore;

export function raidContext(record: BossStrategyRecord): Effect.Effect<string | undefined, D1Failed, StrategyAccessStore> {
  if (record.raid_id === null) return Effect.succeed(undefined);
  const raidId = record.raid_id;

  return Effect.flatMap(StrategyAccessStore, store => store.readRaidSummary(raidId)).pipe(
    Effect.map(raid => raid === null ? undefined : `${raid.title === "" ? raid.instance : raid.title} · <t:${Math.floor(Date.parse(raid.starts_at) / 1_000)}:F>`),
  );
}

export function draftLine(record: BossStrategyRecord, raid?: string): string {
  return `Boss strategy draft · ${record.boss}\n${raid === undefined ? "" : `For ${raid}, planned for its confirmed roster.\n`}A raid lead can confirm it, edit it or discard it. It is not live yet.`;
}

const CLOSED = "This strategy is closed already. Ask me for a new one if you need it.";

const CHANGED = "This strategy changed since this button was shown. Check the latest card and try again.";

function executeBossStrategyComponent(
  input: CommandComponentInput,
  ctx: StrategyContext,
  verified: { readonly scope: string; readonly action: string; readonly reference: string },
): Effect.Effect<Response | null, D1Failed, StrategyComponentStores> {
  const ref = parseStrategyRef(verified.reference);

  return Effect.gen(function* () {
    if (!(yield* canDecidePrepDraft(input.actorId))) return commandReply("Only a raid lead or the GM can decide on a boss strategy.");

    if (ref === null) return commandReply(CHANGED);
    const record = yield* withStrategy(store => store.readBossStrategy(ref.id));

    if (record === null) return commandReply("I can't find that strategy.");
    const currentRev = yield* tryD1("boss-strategy.revision", () => strategyRevision(record.strategy));

    if (verified.action === "refresh" && input.type === 3) {
      if (record.status !== "draft") return commandReply(CLOSED);
      const raid = yield* raidContext(record);
      const buttons = yield* tryD1("boss-strategy.buttons", () => strategyActionRows(record, ctx.env.FORM_SECRET));
      const updated = yield* editMessage(ctx, record, draftLine(record, raid), buttons);

      if (!updated) {
        const refreshRows = yield* tryD1("boss-strategy.refreshButton", () => refreshActionRows(record, ctx.env.FORM_SECRET));

        return commandReply("I still could not update the strategy card. Refresh the card before confirming.", refreshRows);
      }

      return commandReply("Card updated with the latest draft. Review it and confirm when ready.");
    }

    if (verified.action === "edit" && input.type === 3) {
      if (record.status !== "draft") return commandReply(CLOSED);

      if (currentRev !== ref.revision) return commandReply(CHANGED);
      const customId = yield* tryD1("boss-strategy.signEditId", () => signCommandId(SCOPE, "edit", strategyRef(record.id, currentRev), ctx.env.FORM_SECRET));

      return Response.json({ type: 9, data: {
        custom_id: customId, title: "Edit boss strategy",
        components: [{ type: 1, components: [{ type: 4, custom_id: "text", style: 2, label: record.boss.slice(0, 45), value: strategyToEditText(record.strategy), required: true, max_length: STRATEGY_LIMITS.editChars, placeholder: "## Phase name, - a line, CD: when | player | ability" }] }],
      } });
    }

    if (verified.action === "edit" && input.type === 5) {
      if (record.status !== "draft") return commandReply(CLOSED);

      if (currentRev !== ref.revision) return commandReply(CHANGED);
      const names = strategyNames(yield* readRosterNames());
      const parsed = parseStrategyEditText(names.shorten(input.values.get("text") ?? ""), record.strategy.boss, record.strategy.pull_check.consumable_ids);

      if (!parsed.ok) return commandReply(`I did not save it. ${parsed.error}`.slice(0, 1_900));

      if (!(yield* withStrategy(store => store.updateDraft(record.id, parsed.strategy, record.strategy)))) {
        const latest = yield* withStrategy(store => store.readBossStrategy(record.id));

        return commandReply(latest?.status === "draft" ? CHANGED : CLOSED);
      }

      const nextRecord = { ...record, strategy: parsed.strategy };
      const raid = yield* raidContext(nextRecord);
      const buttons = yield* tryD1("boss-strategy.buttons", () => strategyActionRows(nextRecord, ctx.env.FORM_SECRET));
      const updated = yield* editMessage(ctx, nextRecord, draftLine(nextRecord, raid), buttons);

      if (!updated) {
        const refreshRows = yield* tryD1("boss-strategy.refreshButton", () => refreshActionRows(nextRecord, ctx.env.FORM_SECRET));

        return commandReply("Saved, but I could not update the strategy card. Refresh the card before confirming.", refreshRows);
      }

      return commandReply("Saved. A raid lead can confirm it now.");
    }

    if (verified.action === "discard" && input.type === 3) {
      if (record.status !== "draft") return commandReply(CLOSED);

      if (currentRev !== ref.revision) return commandReply(CHANGED);
      const outcome = yield* withStrategy(store => store.discard(record.id, input.actorId, ctx.now, record.strategy));

      if (outcome === "changed") return commandReply(CHANGED);

      if (outcome !== "done") return commandReply(CLOSED);
      yield* editMessage(ctx, record, `Boss strategy · ${record.boss}\nDiscarded by <@${input.actorId}>.`, []);

      return commandReply("Discarded.");
    }

    if (verified.action === "confirm" && input.type === 3) {
      if (record.status === "live" && currentRev === ref.revision) return commandReply("This strategy is live already.");

      if (record.status !== "draft") return commandReply(CLOSED);

      if (currentRev !== ref.revision) return commandReply(CHANGED);

      if (record.raid_id !== null) {
        const roster = yield* readStrategyRoster(record.raid_id);

        if (roster.outcome !== "confirmed" || roster.ref !== record.roster_ref) return commandReply("The confirmed roster for this raid changed after the draft. Ask me for a new draft.");
        const names = strategyNames(yield* readRosterNames());
        const { unseated } = unseatedCooldownOwners(record.strategy, roster.seats, names);
        const warnings = rosterWarnings(record.strategy, roster.seats, names);

        if (unseated.length || warnings.length) return commandReply((warnings[0] ?? `Use a seated player in place of ${unseated.join(", ")}.`).slice(0, 1900));
      }

      const previous = yield* withStrategy(store => store.readLive(record.boss_key));
      const outcome = yield* withStrategy(store => store.confirm(record.id, input.actorId, ctx.now, record.strategy));

      if (outcome === "already_live") return commandReply("This strategy is live already.");

      if (outcome === "changed") return commandReply("This strategy changed while you confirmed it. Check the latest text and confirm again.");

      if (outcome === "superseded") return commandReply(`A newer strategy for ${record.boss} is live already. Ask me for a new draft if you want to change it.`);

      if (outcome === "roster_changed") return commandReply("The confirmed roster for this raid changed after the draft. Ask me for a new draft for the new roster. Discard this one.");

      if (outcome !== "done") return commandReply(CLOSED);
      const live = (yield* withStrategy(store => store.readBossStrategy(record.id))) ?? record;

      yield* editMessage(ctx, live, `Boss strategy · ${live.boss}\nLive for every raid. Confirmed by <@${input.actorId}>.`, []);

      if (previous !== null && previous.id !== live.id) {
        yield* editMessage(ctx, previous, `Boss strategy · ${previous.boss}\nReplaced by a newer strategy.`, []);
      }

      return commandReply("Done. It is live for every raid.");
    }

    return null;
  });
}

export async function prepareBossStrategyComponent(
  input: CommandComponentInput,
  ctx: StrategyContext,
): Promise<Effect.Effect<Response | null, D1Failed, StrategyComponentStores>> {
  if (parseCommandId(input.customId)?.scope !== SCOPE) return Effect.succeed(null);
  const verified = await verifyCommandId(input.customId, ctx.env.FORM_SECRET);

  return verified?.scope === SCOPE ? executeBossStrategyComponent(input, ctx, verified) : Effect.succeed(null);
}
