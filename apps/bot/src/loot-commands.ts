import { dieOnLeaseStop } from "./lease-stop.ts";
import type { BotOperation } from "./operation-layer.ts";
import * as Context from "effect/Context";
import { Hex } from "effect/encoding";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import { isActiveMember, isServingOfficer } from "./domain/members.ts";
import { creditText, credit, type ClaimGroupName, type Ledger } from "@tiger/core/quartermaster";
import { lastAward, lootItems, mapItemSeason, openingOrder, preview, readMemberStanding, seasons, startSeason as startLootSeason, type ItemPreview } from "./domain/quartermaster.ts";
import type { ClaimChoice, DropResult, DropView } from "./stores/quartermaster-store.ts";
import { commandReply, stringOption, verifyCommandId, type CommandComponentInput, type CommandContext, type CommandInput } from "./command-context.ts";
import { settleRaidsNow } from "./addon-api.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import { RequestTime, runEffect as runCapability } from "./capabilities/contract.ts";
import { LootCaller, LootStanding, myLoot } from "./capabilities/loot.ts";
import type { MyLootOutput } from "./capabilities/loot-contracts.ts";
import { ambiguousItemText, isSeasonShow, itemRef, MAP_REFUSALS, mapReply, notFoundText, prizedSaved, seasonReply, seasonShowReply, setPrizedByRef } from "./loot-items-ops.ts";
import { lootGuideCommandReply, lootGuideComponentReply, signGuideIds } from "./loot-guide-commands.ts";
import { listText } from "./loot-records-ops.ts";
import { historyReply, standingsReply } from "./loot-standings-commands.ts";
import type { D1Failed } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { MembershipStore } from "./stores/membership-store.ts";
import { QmItemsStore } from "./stores/qm-items-store.ts";
import { QuartermasterStore } from "./stores/quartermaster-store.ts";

const SCOPE = "loot";

const SITE = "https://tigerteam.gg";

const GROUP_LABELS: Readonly<Record<ClaimGroupName, string>> = {
  "main": "Main spec",
  "offspec": "Offspec",
  "qualified main": "Qualified main spec",
  "recruit main": "Recruit main spec",
  "qualified offspec": "Qualified offspec",
  "recruit offspec": "Recruit offspec",
};

const LEDGER_LABELS: Readonly<Record<Ledger, string>> = {
  ordinary: "Ordinary main-spec ledger",
  prized: "Prized main-spec ledger",
  offspec: "Offspec ledger",
};

const CLAIM_LABELS: Readonly<Record<ClaimChoice, string>> = { main: "Need", offspec: "Offspec", pass: "Pass" };

function signedCredit(entry: { readonly num: string; readonly den: string }): string {
  return creditText(credit(BigInt(entry.num), BigInt(entry.den)));
}

function resultLines(result: DropResult): string[] {
  if (result.group === null) return ["No valid claims. Use the unclaimed-item rule (bank or disenchant). Nobody's credit or turn changes."];

  const lines = [`**${GROUP_LABELS[result.group]}** group · ${result.ledger === null ? "" : LEDGER_LABELS[result.ledger]}`];

  for (const entry of result.entries) {
    const record = entry.before === undefined ? "" : ` · credit ${signedCredit(entry.before)} · turn ${entry.before.turn}`;

    lines.push(`• ${entry.name} · ${CLAIM_LABELS[entry.claim]}${record} — ${entry.reason}`);
  }

  return lines;
}

function startSeason(input: CommandInput, ctx: CommandContext): Effect.Effect<Response, D1Failed, MembershipStore | QuartermasterStore> {
  const show = stringOption(input, "show");

  if (show !== undefined) {
    return Effect.gen(function* () {
      if (!(yield* isServingOfficer(input.actorId))) return commandReply("Only the Loot & Gear Officer or the Guild Master can read the season lists.");

      return commandReply(isSeasonShow(show) ? seasonShowReply(show, yield* openingOrder()) : "Choose a list or the explainer.");
    });
  }

  return Effect.gen(function* () {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const seed = Hex.encode(bytes);
    const name = stringOption(input, "name")?.trim() || "Season 1";
    const started = yield* startLootSeason({ member_id: input.actorId }, { name, seed, now: ctx.now });
    const opening = started.outcome === "ok" ? yield* openingOrder(name) : null;
    const reply = seasonReply(started, name, seed, opening);

    return commandReply(reply.text, undefined, reply.embed === undefined ? undefined : [reply.embed]);
  });
}

function setItemSeason(input: CommandInput, ctx: CommandContext, itemName: string): Effect.Effect<Response, D1Failed, JobsStore | QmItemsStore | QuartermasterStore> {
  const season = stringOption(input, "season")?.trim() ?? "";

  if (season === "") return Effect.succeed(commandReply("Give the season name in the season option."));
  const callKey = `command:${input.id}`;

  return Effect.gen(function* () {
    const mapped = yield* mapItemSeason({ member_id: input.actorId }, { refs: [itemRef(itemName)], season, now: ctx.now, callKey });

    if (mapped.outcome === "ambiguous") return commandReply(ambiguousItemText(mapped.ambiguous));

    if (mapped.outcome !== "ok") return commandReply(MAP_REFUSALS[mapped.outcome]);
    yield* settleRaidsNow(ctx.env, mapped.value.raidIds, ctx.now, callKey);
    const closed = mapped.replayed === true ? mapped.closed : (yield* seasons()).some(row => row.name === season && row.status === "closed");

    return commandReply(mapReply(season, mapped.value, closed));
  });
}

function setPrized(input: CommandInput, ctx: CommandContext): Effect.Effect<Response, D1Failed, JobsStore | QmItemsStore | QuartermasterStore> {
  const itemName = stringOption(input, "item")?.trim() ?? "";
  const list = stringOption(input, "list") ?? "add";

  if (itemName === "") return Effect.succeed(commandReply("Choose the item."));

  if (list === "season") return setItemSeason(input, ctx, itemName);

  if (list !== "add" && list !== "remove") return Effect.succeed(commandReply("Choose Add, Remove, or Set season."));
  const prized = list !== "remove";

  return Effect.map(setPrizedByRef({ member_id: input.actorId }, itemName, prized, ctx.now, `command:${input.id}`), result => {
    if (result.outcome === "not_authorized") return commandReply("Only the Loot & Gear Officer or the Guild Master changes the prized list.");

    if (result.outcome === "not_found") return commandReply(notFoundText(itemName, prized));

    if (result.outcome === "ambiguous") return commandReply(ambiguousItemText(result.ambiguous));

    return commandReply(`${prized ? `${itemName} is on the prized list.` : `${itemName} is off the prized list.`} ${prizedSaved(result.revision)}`);
  });
}

function publishedList(): Effect.Effect<Response, D1Failed, QmItemsStore> {
  return Effect.map(lootItems("prized"), ({ revision, items }) => {
    const head = `**Prized list v${revision}**\nLegendary items are prized without a list entry. A change applies from the next raid.`;
    const lines = items.map(item => `${item.name}${item.item_id === null ? "" : ` (id ${item.item_id})`}`);

    return commandReply(listText(head, lines, `${head}\nNo item is on the list yet.`));
  });
}

function standingText(result: MyLootOutput): string {
  if (result.season === null) return "The loot season hasn't started.";

  const qualification = result.qualified
    ? `Qualified for prized priority (${result.creditedRaids} credited raids).`
    : `Recruit: ${result.creditedRaids} of ${result.qualifiesAfterRaids} credited raids. Prized priority starts at the raid after your sixth.`;

  const ledgers = result.ledgers.length === 0
    ? "You join each ledger at the back when you first claim."
    : result.ledgers.map(entry => `• ${LEDGER_LABELS[entry.ledger]}: credit ${entry.credit} · turn ${entry.turn} of ${entry.of}`).join("\n");

  return `**${result.season}**\n${qualification}\n\n${ledgers}\n\nHigher credit wins a contested item; the earlier turn breaks an exact tie. ${SITE}/loot-system`;
}

export function myLootServices(memberId: string, now: string): Context.Context<LootCaller | LootStanding | RequestTime> {
  const actor = { member_id: memberId };

  return Context.make(LootCaller, {
    memberId,
    isActiveMember: isActiveMember(memberId),
  }).pipe(
    Context.add(LootStanding, { read: at => readMemberStanding(actor, at) }),
    Context.add(RequestTime, { now }),
  );
}

function myStanding(input: CommandInput, ctx: Pick<CommandContext, "now">): Effect.Effect<Response, never, BotOperation> {
  return Effect.gen(function* () {
    const services = myLootServices(input.actorId, ctx.now);
    const result = yield* Effect.result(dieOnLeaseStop(runCapability(myLoot, {}, services)));

    if (Result.isFailure(result)) {
      if (Predicate.hasProperty(result.failure, "_tag")) return commandReply("The bot didn't get an answer. Try again in a minute.");

      return commandReply("This command is for active members.");
    }

    return commandReply(standingText(result.success));
  }).pipe(
    Effect.catchDefect(defect => defect instanceof LeaseLost ? Effect.die(defect) : Effect.succeed(commandReply("The bot didn't get an answer. Try again in a minute."))),
  );
}

function previewText(preview: ItemPreview): string {
  const lines = [`**${preview.itemName}** · ${preview.prized ? "prized item" : "ordinary item"}`];

  if (preview.need === null) {
    lines.push("The loot season hasn't started.");
  } else {
    lines.push(`If you claim **Need** in the raid, you are in the ${GROUP_LABELS[preview.need.group]} group, on the ${LEDGER_LABELS[preview.need.ledger]}.`);
    lines.push(preview.standing === null
      ? "You have no account there yet. You join at the back when you first claim."
      : `Your credit there: ${creditText(preview.standing.credit)} · turn ${preview.standing.position} of ${preview.standing.members}.`);
  }

  lines.push("", "You claim in the game: Need, Offspec or Pass in the addon's claim window when the item drops. The claims at the drop decide.");

  return lines.join("\n");
}

function whyText(view: DropView | null, itemName: string): string {
  if (view?.drop.result === null || view === null) return `No decided award for ${itemName} yet.`;

  return [`**${view.drop.item_name}** · ${view.drop.boss} · ${view.raidTitle}`, ...resultLines(view.drop.result)].join("\n");
}

const LOOT_RETRY = "The bot didn't get an answer. Try again in a minute.";

const catchLoot = (program: Effect.Effect<Response | null, D1Failed, BotOperation>): Effect.Effect<Response | null, never, BotOperation> =>
  program.pipe(
    Effect.catchDefect(() => Effect.succeed<Response | null>(commandReply(LOOT_RETRY))),
    Effect.catch(() => Effect.succeed<Response | null>(commandReply(LOOT_RETRY))),
  );

function handleLootCommand(input: CommandInput, ctx: CommandContext): Effect.Effect<Response | null, never, BotOperation> {
  if (input.name !== "qm") return Effect.succeed(null);
  const action = input.path[1];

  if (action === "me") return myStanding(input, ctx);

  if (action === "season") return catchLoot(startSeason(input, ctx));

  if (action === "prized") return catchLoot(setPrized(input, ctx));

  if (action === "published") return catchLoot(publishedList());

  if (action === "item" || action === "why" || action === "standings" || action === "history") {
    return catchLoot(Effect.gen(function* () {
      if (!(yield* isActiveMember(input.actorId))) return commandReply("This command is for active members.");

      if (action === "standings") return yield* standingsReply(input, ctx);

      if (action === "history") return yield* historyReply(input, ctx);
      const itemName = stringOption(input, "item")?.trim() ?? "";

      if (itemName === "") return commandReply("Choose the item.");

      if (action === "item") return commandReply(previewText(yield* preview(input.actorId, itemName, ctx.now)).slice(0, 1_950));

      return commandReply(whyText(yield* lastAward(itemName), itemName).slice(0, 1_950));
    }));
  }

  const itemName = stringOption(input, "item")?.trim() ?? "";

  return Effect.succeed(itemName === "" ? commandReply("Choose the item.") : null);
}

export async function prepareLootCommand(input: CommandInput, ctx: CommandContext): Promise<Effect.Effect<Response | null, never, BotOperation>> {
  if (input.name === "qm" && input.path[1] === "guide") {
    try {
      return Effect.succeed(lootGuideCommandReply(input, await signGuideIds(ctx.env.FORM_SECRET)));
    } catch {
      return Effect.succeed(commandReply(LOOT_RETRY));
    }
  }

  return handleLootCommand(input, ctx);
}

export async function handleLootComponent(input: CommandComponentInput, ctx: CommandContext): Promise<Response | null> {
  const verified = await verifyCommandId(input.customId, ctx.env.FORM_SECRET);

  if (verified === null || verified.scope !== SCOPE || verified.action !== "guide") return null;

  return lootGuideComponentReply(verified.reference, await signGuideIds(ctx.env.FORM_SECRET));
}
