import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DiscordHttpError, postOnce, type DiscordFetch } from "@tiger/core/discord";
import { NAMED_METRICS, type GoalLine, type SaveGoalInput } from "./capabilities/member-goals.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { LeaseLost } from "./capabilities/lease.ts";
import type { LogRefusal } from "./capabilities/warcraftlogs.ts";
import { discordMessages, discordRequest, postOnceLedger, recoveryMessageSchema } from "./discord-rest.ts";
import { CharacterStore } from "./stores/character-store.ts";
import { D1Failed } from "./stores/d1.ts";
import type { LogReportStore } from "./stores/log-report-store.ts";
import { MemberGoalStore, OPEN_GOALS, type Candidate, type Checked, type GoalMetric, type GoalRow, type PendingNote } from "./stores/member-goal-store.ts";
import type { PostOnceStore } from "./stores/post-once-store.ts";
import type { ReportFight, ReportMeta, WclEnv } from "./warcraftlogs-client.ts";
import { bestOf, bossFights } from "./warcraftlogs-compare.ts";
import { aliveOf, consumablesOf, round, SHARED_DEBUFF } from "./warcraftlogs-player-review-math.ts";
import { readSheet, type AnySheet } from "./warcraftlogs-player-review.ts";
import { isRecent, isRefusal, loadRaidReport, plain, wclRuntime, type WclRuntime, type WclStores } from "./warcraftlogs-reads.ts";
import { openSession, percentileIn, readContext, readMaster, roleIn, type Context, type Entry, type Master, type Pull, type Session, type Work } from "./warcraftlogs-review-reads.ts";

const EXPIRES_DAYS = 28;

const WIPE_SECONDS = 60;

const CHECK_TRIES = 8;

const SEND_TRIES = 6;

const DAY_MS = 86_400_000;

const COUNTS: ReadonlySet<GoalMetric> = new Set(["cooldown_uses", "combat_potions", "seconds_low_mana", "parse"]);

const LOWER: ReadonlySet<GoalMetric> = new Set(["overheal_percent", "seconds_low_mana"]);

const PERCENT: ReadonlySet<GoalMetric> = new Set(["uptime", "active_percent", "overheal_percent", "parse"]);

const LABELS: Readonly<Record<GoalMetric, (name: string) => string>> = {
  cooldown_uses: name => `${name} uses`,
  casts_per_minute: name => `${name} casts per minute`,
  uptime: name => `${name} uptime %`,
  active_percent: () => "active time %",
  combat_potions: () => "combat potions",
  overheal_percent: () => "overheal %",
  seconds_low_mana: () => "seconds under 20% mana",
  parse: () => "parse",
};

const lineOf = (row: GoalRow): GoalLine => ({
  goalId: row.id, character: row.character, boss: row.boss, metric: row.metric, name: row.metric_name,
  direction: row.direction, target: row.target, before: row.value_then, state: row.state, now: row.checked_value,
});

function uptimeOf(sheet: AnySheet, name: string): number | null {
  const hit = sheet.debuffs?.find(aura => aura.name === name) ?? sheet.buffs?.find(aura => aura.name === name);

  if (hit !== undefined) return hit.pct;

  if (SHARED_DEBUFF.test(name) || sheet.debuffs === null) return null;

  return sheet.buffs !== null && sheet.casts !== null && !sheet.casts.some(cast => cast.name === name) ? 0 : null;
}

interface Reading {
  readonly name: string;
  readonly sheet: AnySheet;
  readonly context: Context;
  readonly entry: Entry;
}

const usesOf = ({ name, sheet }: Reading): number | null => sheet.casts === null ? null : sheet.casts.filter(cast => cast.name === name).length;

const MEASURES: Readonly<Record<GoalMetric, (reading: Reading) => number | null>> = {
  cooldown_uses: usesOf,
  casts_per_minute: reading => {
    const [made, alive] = [usesOf(reading), aliveOf(reading.sheet.seconds, reading.sheet.deadSeconds)];

    return made === null || alive === null ? null : round(made / alive * 60);
  },
  uptime: ({ name, sheet }) => uptimeOf(sheet, name),
  active_percent: ({ sheet }) => sheet.activePct,
  combat_potions: ({ sheet }) => {
    const items = consumablesOf(sheet);

    return items === null ? null : items.reduce((total, item) => total + (item.kind === "potion" ? item.at?.length ?? 0 : 0), 0);
  },
  overheal_percent: ({ sheet }) => sheet.role === "healer" ? sheet.healing?.overhealPct ?? null : null,
  seconds_low_mana: ({ sheet }) => sheet.role === "healer" ? sheet.mana?.secondsUnder20 ?? null : null,
  parse: ({ context, entry }) => percentileIn(context, entry.name),
};

const entryOf = (context: Context, fullName: string): Entry | undefined => context.roster.find(entry => entry.name.toLowerCase() === fullName.toLowerCase());

const fitsRole = (metric: GoalMetric, role: string): boolean =>
  metric === "parse" ? role === "damage" : metric === "overheal_percent" || metric === "seconds_low_mana" ? role === "healer" : true;

interface Measured {
  readonly entry: Entry;
  readonly master: Master | null;
  readonly sheet: AnySheet;
}

function sheetFor<R>(session: Session<R>, code: string, pull: Pull, entry: Entry): Work<Measured, R> {
  return Effect.gen(function*() {
    const master = yield* readMaster(session, code, pull.context);

    return { entry, master, sheet: yield* readSheet(session, code, pull.fight.id, pull.context, master, entry) };
  });
}

interface Saver {
  readonly requester: string;
  readonly raid: number;
  readonly id: string;
  readonly now: string;
}

const refusedBy = (error: string): Effect.Effect<never, LogRefusal> => Effect.fail({ error: `${error} Nothing was saved.` });

export function saveGoal<R>(rt: WclRuntime<R>, saver: Saver, input: SaveGoalInput): Effect.Effect<GoalLine, D1Failed | LogRefusal | LeaseLost, LogReportStore | CharacterStore | MemberGoalStore | R> {
  return Effect.gen(function*() {
    const loaded = yield* loadRaidReport(rt, saver.raid, "optional");

    if (isRefusal(loaded)) return yield* refusedBy(loaded.message);
    const code = loaded.meta.code;
    const boss = plain(input.boss, 60).toLowerCase();
    const fight = bestOf(bossFights(loaded.meta).filter(item => item.inProgress !== true && plain(item.name, 60).toLowerCase().includes(boss)))?.fight;

    if (fight === undefined) return yield* refusedBy("That raid's report has no ended pull of that boss.");

    if (COUNTS.has(input.metric) && fight.kill !== true) return yield* refusedBy(`${input.metric} is measured on a kill, and that raid has no kill of the boss.`);
    const session = openSession(rt);
    const context = yield* session.within(readContext(session, code, fight.id), null);

    if (context === null) return yield* refusedBy(session.state.failure?.message ?? "The fight could not be read.");
    const pull = { fight, context };
    const characters = yield* Effect.flatMap(CharacterStore, store => store.listActiveCharacters(saver.requester));
    const wanted = input.player === undefined ? null : plain(input.player, 40).toLowerCase();

    const own = characters.flatMap(character => {
      const full = `${character.first_name} ${character.last_name}`.trim();

      if (wanted !== null && wanted !== full.toLowerCase() && wanted !== character.first_name.toLowerCase()) return [];
      const entry = entryOf(context, full);

      return entry === undefined ? [] : [{ character, entry }];
    });

    const [mine, other] = own;

    if (mine === undefined) return yield* refusedBy("None of the caller's characters on record is in that fight.");

    if (other !== undefined && other.entry.id !== mine.entry.id) return yield* refusedBy("More than one of the caller's characters is in that fight. Pass player.");
    const role = roleIn(context, mine.entry);

    if (!fitsRole(input.metric, role)) return yield* refusedBy(`${input.metric} does not fit the ${role} role of that fight.`);
    const measured = yield* session.within(sheetFor(session, code, pull, mine.entry), null);

    if (measured === null) return yield* refusedBy("Warcraft Logs was slow. Ask again.");
    const asked = input.name === undefined ? null : plain(input.name, 60).toLowerCase();
    const spell = NAMED_METRICS.has(input.metric) ? measured.master?.spells.find(item => item.name.toLowerCase() === asked)?.name : undefined;

    if (NAMED_METRICS.has(input.metric) && spell === undefined) return yield* refusedBy("No spell of that name is in that report. Use the name as the log shows it.");

    if (PERCENT.has(input.metric) && input.target > 100) return yield* refusedBy("A percent or a parse is at most 100.");
    const value = MEASURES[input.metric]({ name: spell ?? "", sheet: measured.sheet, context, entry: mine.entry });

    if (value === null) return yield* refusedBy("That number could not be measured on that fight.");
    const direction = LOWER.has(input.metric) ? "at_most" as const : "at_least" as const;
    const store = yield* MemberGoalStore;
    const name = spell ?? null;

    const id = yield* store.save({
      id: saver.id, memberId: saver.requester, characterId: mine.character.id, encounter: fight.encounterID, boss: plain(fight.name, 60),
      role, metric: input.metric, name, target: input.target, direction, value, raid: saver.raid, now: saver.now,
    });

    if (id === null) return yield* refusedBy(`The caller has ${OPEN_GOALS} open goals already. Offer to drop one with drop_goal.`);

    return { goalId: id, character: mine.entry.name, boss: plain(fight.name, 60), metric: input.metric, name, direction, target: input.target, before: value, state: "open", now: null };
  });
}

export const listGoals = (memberId: string) => Effect.gen(function*() {
  const store = yield* MemberGoalStore;
  const goals = yield* store.list(memberId);

  return { goals: goals.map(lineOf), messages: (yield* store.muted(memberId)) ? "off" as const : "on" as const };
});

export const dropGoal = (memberId: string, id: string) => Effect.flatMap(MemberGoalStore, store => store.drop(memberId, id));

export const setGoalMessages = (memberId: string, value: "on" | "off", now: string) =>
  Effect.map(
    Effect.flatMap(MemberGoalStore, store => store.setMuted(memberId, value === "off", now)),
    changed => ({
      outcome: changed ? "saved" as const : "unchanged" as const,
      message: changed ? `Goal messages: ${value}.` : `Goal messages are already ${value}.`,
    }),
  );

export interface GoalCheckEnv extends WclEnv {
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
}

function fightFor(meta: ReportMeta, goal: GoalRow): ReportFight | null {
  const own = bossFights(meta).filter(fight => fight.inProgress !== true && fight.encounterID === goal.encounter_id);
  const kill = own.find(fight => fight.kill === true);

  if (kill !== undefined || COUNTS.has(goal.metric)) return kill ?? null;

  return own.filter(fight => fight.endTime - fight.startTime >= WIPE_SECONDS * 1_000).sort((a, b) => b.endTime - b.startTime - (a.endTime - a.startTime))[0] ?? null;
}

function checkGoal<R>(session: Session<R>, meta: ReportMeta, goal: GoalRow): Work<Checked | null, R> {
  return Effect.gen(function*() {
    const fight = fightFor(meta, goal);
    const context = fight === null ? null : yield* readContext(session, meta.code, fight.id);

    if (fight === null || context === null) return null;
    const pull = { fight, context };
    const entry = entryOf(context, goal.character);

    if (entry === undefined || roleIn(context, entry) !== goal.role) return null;
    const { sheet } = yield* sheetFor(session, meta.code, pull, entry);
    const value = MEASURES[goal.metric]({ name: goal.metric_name ?? "", sheet, context, entry });

    if (value === null) return null;
    const met = goal.direction === "at_least" ? value >= goal.target : value <= goal.target;

    return { id: goal.id, state: met ? "met" : "missed", value };
  });
}

const noteOf = (candidate: Candidate, goals: readonly GoalRow[], checked: readonly Checked[]): string => [
  `Goal check from the ${plain(candidate.instance, 40)} raid on <t:${Math.floor(Date.parse(candidate.starts_at) / 1_000)}:D>:`,
  ...checked.flatMap(result => {
    const goal = goals.find(item => item.id === result.id);

    if (goal === undefined) return [];
    const bound = goal.direction === "at_least" ? "at least" : "at most";

    return [`• ${goal.boss} on ${goal.character}: ${LABELS[goal.metric](goal.metric_name ?? "")}, ${result.value} now and ${goal.value_then} before (goal: ${bound} ${goal.target}). ${result.state === "met" ? "Met, nice work." : "Not yet, and that is fine."}`];
  }),
  "Want to look closer? Just ask. You can also tell me to stop goal messages.",
].join("\n");

function check(env: GoalCheckEnv, now: string, transport: DiscordFetch, candidate: Candidate): Effect.Effect<void, D1Failed | LeaseLost, MemberGoalStore | WclStores | CharacterStore> {
  return Effect.gen(function*() {
    const store = yield* MemberGoalStore;
    const key = { raid: candidate.raid_id, member: candidate.member_id };
    const rt = yield* wclRuntime(env, transport, now);

    if (rt.client === null) return;
    const loaded = yield* loadRaidReport(rt, candidate.raid_id, "optional");

    if (isRefusal(loaded)) return yield* store.retry(key, loaded.status !== "deferred" && loaded.status !== "not_ready", CHECK_TRIES, now);

    if (isRecent(loaded.meta, rt.nowMs)) return yield* store.retry(key, false, CHECK_TRIES, now);
    const goals = yield* store.openBefore(candidate.member_id, candidate.starts_at);
    const session = openSession(rt);
    const results = yield* session.within(Effect.forEach(goals, goal => checkGoal(session, loaded.meta, goal)), null);
    const { failure } = session.state;

    if (results === null || failure !== null) return yield* store.retry(key, failure?.status !== "deferred", CHECK_TRIES, now);
    const checked = results.flatMap(result => result === null ? [] : [result]);

    if (checked.length === 0 && goals.length > 0 && session.state.partial) return yield* store.retry(key, true, CHECK_TRIES, now);
    const quiet = checked.length === 0 || (yield* store.muted(candidate.member_id));

    yield* store.record(key, quiet ? null : noteOf(candidate, goals, checked), checked, now);
  });
}

const decodeDm = Schema.Struct({ id: Snowflake });

function deliver(env: GoalCheckEnv, now: string, transport: DiscordFetch, note: PendingNote): Effect.Effect<void, D1Failed, MemberGoalStore | PostOnceStore> {
  return Effect.gen(function*() {
    const store = yield* MemberGoalStore;
    const key = { raid: note.raid_id, member: note.member_id };

    if (yield* store.muted(note.member_id)) return yield* store.skip(key, now);
    const jobId = `goal-check:${note.raid_id}:${note.member_id}`;

    const send = Effect.gen(function*() {
      const channel = yield* discordRequest(env, "/users/@me/channels", "POST", decodeDm, { recipient_id: note.member_id }, transport);
      const ledger = postOnceLedger({ now: () => now, readResultRef: () => store.messageRef(key), setResultRef: (_id, ref) => store.setMessageRef(key, ref) });

      yield* postOnce({ jobId, jobKey: jobId, channelId: channel.id, message: { content: note.body, allowed_mentions: { parse: [] } } }, {
        ledger, transport: discordMessages(env, transport, recoveryMessageSchema), botUserId: env.DISCORD_APPLICATION_ID,
      });
    });

    yield* send.pipe(
      Effect.andThen(store.sent(key, now)),
      Effect.catch(error => {
        const final = error instanceof DiscordHttpError && [400, 403, 404].includes(error.status);

        console.warn(JSON.stringify({ event: "goal_note", outcome: final ? "failed" : "retry", raid: note.raid_id }));

        return store.sendFailed(key, final, SEND_TRIES, now);
      }),
    );
  });
}

export function runGoalChecks(env: GoalCheckEnv, now: string, transport: DiscordFetch): Effect.Effect<void, D1Failed, MemberGoalStore | PostOnceStore | WclStores | CharacterStore> {
  return Effect.gen(function*() {
    const store = yield* MemberGoalStore;

    yield* store.expire(new Date(Date.parse(now) - EXPIRES_DAYS * DAY_MS).toISOString());

    if (yield* store.raidHours(now)) return;
    const note = yield* store.pending(now);

    if (note !== null) return yield* deliver(env, now, transport, note);
    const candidate = yield* store.candidate(now);

    if (candidate !== null) yield* check(env, now, transport, candidate).pipe(Effect.catch(error => error instanceof LeaseLost ? Effect.die(error) : Effect.fail(error)));
  });
}
