import type { LeaseLost } from "./capabilities/lease.ts";
import { dieOnLeaseStop } from "./lease-stop.ts";
import { Hex } from "effect/encoding";
import * as Effect from "effect/Effect";
import { raidWriteSelectionMessage, resolveCommandRaids, resolveRaidWrite } from "./domain/raid-commands.ts";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { isActiveMember, isServingOfficer } from "./domain/members.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { LogReportStore } from "./stores/log-report-store.ts";
import { MembershipStore } from "./stores/membership-store.ts";
import { RaidStore } from "./stores/raid-store.ts";
import type { DiscordButtonComponent } from "@tiger/core/discord";
import { commandReply, integerOption, signCommandId, stringOption, verifyCommandId, type CommandComponentInput, type CommandInput, type CommandReplyActionRow } from "./command-context.ts";
import type { WclEnv } from "./warcraftlogs-client.ts";
import { SECTIONS, type Section } from "./capabilities/warcraftlogs-sections.ts";
import { MEMBERS_ONLY } from "./capabilities/warcraftlogs.ts";
import { readComparison, readFight, readPlayer, readPull, readSummary, resolveRaidReport, dieOnLease, wclRuntime, type Read, type ResolvedRaidReport, type WclRuntime, type WclStores } from "./warcraftlogs-reads.ts";
import type { NightSummary, PullPosition } from "./capabilities/log-results.ts";
import { MENU_PULLS, clock, comparisonText, fightText, playerText, pullText, summaryText } from "./warcraftlogs-text.ts";
import { linkRaidReport } from "./warcraftlogs-officer.ts";
import * as Match from "effect/Match";

export interface LogCommandContext {
  readonly env: WclEnv & { readonly FORM_SECRET: string };
  readonly transport: typeof fetch;
  readonly now: string;
}

const isSection = (value: string): value is Section => SECTIONS.some(section => section === value);

const SLASH_READ_MS = 16_000;

const SLASH_CALL_MS = 4_000;

function selectVisibleRaid(selector: string | undefined, actorId: string, ctx: LogCommandContext) {
  if (selector === undefined) return Effect.succeed(null);

  return Effect.map(resolveCommandRaids(selector, ctx.now, GUILD_TIME_ZONE, actorId), raids => raids.length === 1 ? raids[0] ?? null : null);
}

const VIEWS = ["card", "deaths", "taken", "buffs"] as const;

type View = typeof VIEWS[number];

const VIEW_LABEL: Readonly<Record<View, string>> = { card: "Card", deaths: "Deaths", taken: "Damage taken", buffs: "Buffs" };

const VIEW_SECTION: Readonly<Record<Exclude<View, "card">, Section>> = { deaths: "deaths", taken: "damage_taken", buffs: "buffs" };

const isView = (value: string): value is View => VIEWS.some(view => view === value);

const SCOPE = "wcl";

const STALE_REPORT_MESSAGE = "The raid's report has changed since this summary was opened. Run /raid log to reopen the summary.";

export async function reportControlTag(code: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`wcl-report:${code}`)));

  return Hex.encode(bytes.slice(0, 4));
}

const stepId = (secret: string, raid: number, fight: number, view: View, reportTag: string) => signCommandId(SCOPE, "pull", `${raid}_${fight}_${view}_${reportTag}`, secret);

async function pullButtons(secret: string, raid: number, fight: number, pull: PullPosition, view: View, reportCode: string): Promise<readonly CommandReplyActionRow[]> {
  const reportTag = await reportControlTag(reportCode, secret);
  const views: DiscordButtonComponent[] = await Promise.all(VIEWS.map(async item => ({ type: 2, style: item === view ? 1 : 2, label: VIEW_LABEL[item], custom_id: await stepId(secret, raid, fight, item, reportTag) })));
  const before: DiscordButtonComponent = { type: 2, style: 2, label: pull.prev === null ? "< First pull" : `< Pull ${pull.number - 1}`, disabled: pull.prev === null, custom_id: pull.prev === null ? "tiger-team:command:wcl:none:prev" : await stepId(secret, raid, pull.prev, view, reportTag) };
  const after: DiscordButtonComponent = { type: 2, style: 2, label: pull.next === null ? "Last pull >" : `Pull ${pull.number + 1} >`, disabled: pull.next === null, custom_id: pull.next === null ? "tiger-team:command:wcl:none:next" : await stepId(secret, raid, pull.next, view, reportTag) };

  return [{ type: 1, components: views }, { type: 1, components: [before, after] }];
}

async function pullMenu(secret: string, data: NightSummary): Promise<readonly CommandReplyActionRow[]> {
  const options = data.fights.slice(-MENU_PULLS).map(fight => {
    const result = Match.value(fight.result).pipe(
      Match.when("kill", () => "Kill"),
      Match.when("wipe", () => `Wipe${fight.wipePercent === null ? "" : ` ${fight.wipePercent}%`}`),
      Match.when("in_progress", () => "Live"),
      Match.orElse(() => "Unknown"),
    );

    return { value: String(fight.fight), label: `#${fight.fight} ${fight.boss}`.slice(0, 100), description: `${result} · ${clock(fight.durationSeconds)}` };
  });

  if (options.length === 0) return [];
  const reportTag = await reportControlTag(data.report.code, secret);

  return [{ type: 1, components: [{ type: 3, custom_id: await signCommandId(SCOPE, "fight", `${data.raid}_${reportTag}`, secret), placeholder: "Open a pull", min_values: 1, max_values: 1, options }] }];
}

function pullReply<R>(rt: WclRuntime<R>, secret: string, raid: number, fight: number, view: View, preResolved?: ResolvedRaidReport): Effect.Effect<Response, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function* () {
    const resolved = preResolved ?? (yield* resolveRaidReport(raid)) ?? undefined;
    const code = resolved?.link.code;

    if (view === "card") {
      const read = yield* readPull(rt, raid, fight, resolved);

      return commandReply(pullText(read), "data" in read && code !== undefined ? yield* tryD1("warcraftlogs-commands.pullButtons", () => pullButtons(secret, raid, read.data.fight.id, read.data.pull, view, code)) : []);
    }

    const read = yield* readFight(rt, raid, fight, VIEW_SECTION[view], resolved);

    return commandReply(fightText(read), "data" in read && code !== undefined ? yield* tryD1("warcraftlogs-commands.pullButtons", () => pullButtons(secret, raid, read.data.fight.id, read.data.pull, view, code)) : []);
  });
}

const viewOfSection = (section: string): View | null => Match.value(section).pipe(
  Match.withReturnType<View | null>(),
  Match.when("deaths", () => "deaths"),
  Match.when("damage_taken", () => "taken"),
  Match.when("buffs", () => "buffs"),
  Match.orElse(() => null),
);

function summaryReply<R>(rt: WclRuntime<R>, secret: string, raid: number): Effect.Effect<Response, D1Failed | LeaseLost, LogReportStore | R> {
  return Effect.gen(function* () {
    const read: Read<NightSummary> = yield* readSummary(rt, raid);

    return commandReply(summaryText(read), "data" in read ? yield* tryD1("warcraftlogs-commands.pullMenu", () => pullMenu(secret, read.data)) : undefined);
  });
}

export type LogCommandStores = WclStores | MembershipStore | RaidStore;

function show(input: CommandInput, ctx: LogCommandContext): Effect.Effect<Response, D1Failed, LogCommandStores> {
  return dieOnLease(Effect.gen(function* () {
    if (!(yield* isActiveMember(input.actorId))) return commandReply(MEMBERS_ONLY);
    const raid = yield* selectVisibleRaid(stringOption(input, "raid"), input.actorId, ctx);

    if (raid === null) return commandReply("Couldn't find that raid.");
    const rt = yield* wclRuntime(ctx.env, ctx.transport, ctx.now, { readMs: SLASH_READ_MS, timeoutMs: SLASH_CALL_MS });
    const player = stringOption(input, "player");

    if (player !== undefined) return commandReply(playerText(yield* readPlayer(rt, raid.id, player)));
    const what = stringOption(input, "show") ?? "summary";
    const fight = integerOption(input, "fight") ?? null;

    if (what === "summary") return fight === null ? yield* summaryReply(rt, ctx.env.FORM_SECRET, raid.id) : yield* pullReply(rt, ctx.env.FORM_SECRET, raid.id, fight, "card");

    if (what === "last_week" || what === "best_kill") return commandReply(comparisonText(yield* readComparison(rt, raid.id, what, fight, input.actorId)));

    if (!isSection(what)) return commandReply("Pick what to show.");

    if (fight === null) return commandReply("Give the fight number from the summary.");
    const view = viewOfSection(what);

    if (view !== null) return yield* pullReply(rt, ctx.env.FORM_SECRET, raid.id, fight, view);

    return commandReply(fightText(yield* readFight(rt, raid.id, fight, what)));
  }));
}

async function parseComponentTarget(input: CommandComponentInput, secret: string): Promise<{ readonly raid: number; readonly fight: number; readonly view: View; readonly reportTag: string } | null> {
  const verified = await verifyCommandId(input.customId, secret);

  if (verified === null || verified.scope !== SCOPE) return null;

  if (verified.action === "fight") {
    const match = /^(\d{1,9})_([0-9a-f]{8})$/u.exec(verified.reference);

    if (match !== null && /^\d{1,5}$/u.test(input.selectedValues[0] ?? "")) {
      return { raid: Number(match[1]), fight: Number(input.selectedValues[0]), view: "card", reportTag: match[2] ?? "" };
    }
  }

  if (verified.action === "pull") {
    const match = /^(\d{1,9})_(\d{1,5})_([a-z]+)_([0-9a-f]{8})$/u.exec(verified.reference);
    const view = match?.[3];

    if (match !== null && view !== undefined && isView(view)) {
      return { raid: Number(match[1]), fight: Number(match[2]), view, reportTag: match[4] ?? "" };
    }
  }

  return null;
}

function runVerifiedComponent(input: CommandComponentInput, ctx: LogCommandContext, selected: { readonly raid: number; readonly fight: number; readonly view: View; readonly reportTag: string }): Effect.Effect<Response, D1Failed, LogCommandStores> {
  return dieOnLease(Effect.gen(function* () {
    if (!(yield* isActiveMember(input.actorId))) return commandReply(MEMBERS_ONLY, []);
    const raid = yield* selectVisibleRaid(String(selected.raid), input.actorId, ctx);

    if (raid === null) return commandReply("Couldn't find that raid.", []);
    const current = yield* resolveRaidReport(raid.id);

    if (current === null) return commandReply(STALE_REPORT_MESSAGE, []);
    const currentTag = yield* tryD1("warcraftlogs-commands.reportControlTag", () => reportControlTag(current.link.code, ctx.env.FORM_SECRET));

    if (currentTag !== selected.reportTag) return commandReply(STALE_REPORT_MESSAGE, []);
    const rt = yield* wclRuntime(ctx.env, ctx.transport, ctx.now, { readMs: SLASH_READ_MS, timeoutMs: SLASH_CALL_MS });

    return yield* pullReply(rt, ctx.env.FORM_SECRET, raid.id, selected.fight, selected.view, current);
  }));
}

export async function prepareWarcraftLogsComponent(input: CommandComponentInput, ctx: LogCommandContext): Promise<Effect.Effect<Response | null, D1Failed, LogCommandStores>> {
  const selected = await parseComponentTarget(input, ctx.env.FORM_SECRET);

  return selected === null ? Effect.succeed(null) : runVerifiedComponent(input, ctx, selected);
}

function link(input: CommandInput, ctx: LogCommandContext): Effect.Effect<Response, D1Failed, LogCommandStores> {
  return Effect.gen(function* () {
    if (!(yield* isServingOfficer(input.actorId))) return commandReply("Only current officers and the GM can link a report.");
    const selected = yield* resolveRaidWrite(stringOption(input, "raid"), ctx.now, input.actorId);

    if (selected.kind !== "selected") return commandReply(raidWriteSelectionMessage(selected));
    const report = stringOption(input, "report");

    if (report === undefined) return commandReply("Give the report address.");
    const result = yield* dieOnLeaseStop(linkRaidReport({ env: ctx.env, transport: ctx.transport, actor: input.actorId, raid: selected.raid, report, confirm: input.values.get("confirm") === true, replaces: stringOption(input, "replaces"), now: ctx.now }));

    return commandReply(result.message.slice(0, 1_900));
  });
}

export function handleWarcraftLogsCommand(input: CommandInput, ctx: LogCommandContext): Effect.Effect<Response | null, D1Failed, LogCommandStores> {
  if (input.name !== "wcl") return Effect.succeed(null);

  if (input.path[1] === "show") return show(input, ctx);

  if (input.path[1] === "link") return link(input, ctx);

  return Effect.succeed(commandReply("Pick raid log or officer raid log."));
}
