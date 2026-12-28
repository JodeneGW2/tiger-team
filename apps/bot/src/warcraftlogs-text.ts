import { bullets, fitCount, fitRows, section } from "./discord-format.ts";
import { LIVE_COVERAGE } from "./warcraftlogs-reads.ts";
import type { Read } from "./warcraftlogs-reads.ts";
import type { BossLine, Comparison, FightLine, FightSection, NightSummary, PlayerNight, PullCard } from "./capabilities/log-results.ts";
import * as Match from "effect/Match";

const LIMIT = 1_900;

export function clock(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));

  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function abbreviate(value: number): string {
  if (value >= 999_500) return `${(value / 1_000_000).toFixed(1)}M`;

  return value >= 1_000 ? `${Math.round(value / 1_000)}k` : String(Math.round(value));
}

const roomAfter = (limit: number, ...fixed: readonly string[]): number => limit - fixed.reduce((sum, block) => sum + block.length + 2, 0);

function listSection(title: string, entries: readonly string[], room: number): string[] {
  return entries.length === 0 ? [] : [section(title, [fitRows(entries, room - title.length - 5)])];
}

const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

function bossText(line: BossLine): string {
  const parts: string[] = [];

  if (line.kills > 0) parts.push(`killed${line.killDurationSeconds === null ? "" : ` in ${clock(line.killDurationSeconds)}`}`);

  if (line.wipes > 0) parts.push(`${line.wipes} ${line.wipes === 1 ? "wipe" : "wipes"}${line.kills === 0 && line.bestWipePercent !== null ? ` · best ${line.bestWipePercent}% left` : ""}`);

  return `• **${line.boss}** · ${parts.join(" · ")}`;
}

export const MENU_PULLS = 25;

const PROGRESS_PULLS = 10;

function progressText(fight: FightLine): string {
  const labels = {
    kill: "kill",
    wipe: fight.wipePercent === null ? "wipe" : `${fight.wipePercent}%`,
    in_progress: "live",
    unknown: "?",
  } satisfies Record<FightLine["result"], string>;

  return `#${fight.fight} ${labels[fight.result]}`;
}

function progressRow(fights: readonly FightLine[]): string {
  const shown = fights.slice(-PROGRESS_PULLS);

  return `${fights.length > shown.length ? `+${fights.length - shown.length} earlier · ` : ""}${shown.map(progressText).join(" · ")}`;
}

function bossBlock(line: BossLine, fights: readonly FightLine[]): string {
  return [bossText(line), ...(fights.length === 0 ? [] : [progressRow(fights)])].join("\n");
}

function renderSummary(data: NightSummary, limit: number): string {
  const { report, totals, deaths } = data;
  const head = section("Raid log", [report.title, ...(report.zone === null ? [] : [report.zone]), report.url]);

  const night = section("Night", [
    `Pulls: ${totals.pulls}`,
    `Kills: ${totals.kills}`,
    `Wipes: ${totals.wipes}`,
    deaths.total === null ? "Deaths: not read" : `Deaths: ${deaths.total}${deaths.fightsCounted < deaths.fightsTotal ? ` (counted in ${deaths.fightsCounted} of ${deaths.fightsTotal} fights)` : ""}`,
    ...(data.live ? ["The report is recent, so the numbers can still change."] : []),
  ]);

  const foot = data.fights.length > MENU_PULLS ? `Pick a pull in the menu for its card. The menu shows the last ${MENU_PULLS} pulls. For an older pull, give its fight number.` : "Pick a pull in the menu for its card.";
  const bosses = listSection("Bosses", data.bosses.map(line => bossBlock(line, data.fights.filter(fight => fight.boss === line.boss))), roomAfter(limit, head, night, foot));

  return [head, night, ...bosses, foot].join("\n\n");
}

function valueText(data: FightSection, row: FightSection["rows"][number], value: number): string {
  if (data.section === "deaths") return clock(value);

  if (data.section === "buffs" || data.section === "consumables") return `${clock(value)}${row.count === null ? "" : ` · ${row.count} ${row.count === 1 ? "use" : "uses"}`}`;

  return data.section === "parses" ? `${Math.round(value)}%` : abbreviate(value);
}

function renderFight(data: FightSection, limit: number): string {
  const { fight } = data;
  const head = section(fight.boss, [`Fight #${fight.id} · ${fight.result} · ${clock(fight.durationSeconds)}`]);
  const title = sentence(data.section.replaceAll("_", " "));

  if (data.rows.length === 0) return `${head}\n\n**${title}**\nNo rows.`;
  const unit = `Unit: ${data.unit}`;
  const count = (shown: number) => `Showing the first ${shown} of ${data.totalRows}`;
  const rows = data.rows.map((row, index) => `${index + 1}. ${row.name}${row.label === null ? "" : ` · ${row.label}`} · ${row.value === null ? "no value" : valueText(data, row, row.value)}`);
  const room = roomAfter(limit, head) - title.length - unit.length - 6;

  if (!data.truncated) return [head, section(title, [unit, fitRows(rows, room)])].join("\n\n");
  const kept = fitCount(rows, room - count(rows.length).length - 2);

  return [head, section(title, [unit, ...rows.slice(0, kept)]), count(kept)].join("\n\n");
}

function deathsSection(data: NonNullable<PullCard["deaths"]>): string {
  return section("Deaths", [
    `Total: ${data.total}`,
    ...(data.first === null ? [] : [`First: ${data.first.name} at ${clock(data.first.at)}${data.first.by === null ? "" : ` to ${data.first.by}`}`]),
    ...(data.cluster === null ? [] : [`Cluster: ${data.cluster.count} deaths within 10 s from ${clock(data.cluster.at)}`]),
    ...(data.causes.length === 0 ? [] : ["Killed by:", ...bullets(data.causes.map(cause => `${cause.name} · ${cause.count}`))]),
  ]);
}

function takenSection(data: PullCard["damageTaken"]): string {
  if (data === null) return section("Damage taken", ["Not read"]);

  if (data.top.length === 0) return section("Damage taken", ["No ability rows"]);

  return section("Damage taken", [...bullets(data.top.map(item => `${item.name} · ${abbreviate(item.value)}`)), ...(data.mostHit === null ? [] : [`Most hit by ${data.mostHit.name}: ${data.mostHit.players} ${data.mostHit.players === 1 ? "player" : "players"}`])]);
}

function renderPull(data: PullCard): string {
  const { fight, pull, best } = data;

  const result = Match.value(fight.result).pipe(
    Match.when("kill", () => "Kill"),
    Match.when("wipe", () => `Wipe · boss at ${fight.wipePercent === null ? "?" : `${fight.wipePercent}%`}`),
    Match.when("in_progress", () => "Still running"),
    Match.orElse(() => "Result not known"),
  );

  const bestText = best.killed ? "Boss killed this night" : best.wipePercent === null ? "No best wipe" : `Best wipe ${best.wipePercent}%`;

  return [
    section(fight.boss, [`Pull ${pull.number} of ${pull.of} · fight #${fight.id}`, `${result} · ${clock(fight.durationSeconds)}`, bestText]),
    data.deaths === null ? section("Deaths", ["Not read"]) : deathsSection(data.deaths),
    takenSection(data.damageTaken),
    section("Utility", [`Interrupts: ${data.interrupts ?? "not read"}`, `Dispels: ${data.dispels ?? "not read"}`]),
  ].join("\n\n");
}

function renderPlayer(data: PlayerNight, limit: number): string {
  const { totals } = data;

  const head = section(data.player, [
    totals.fightsRead < totals.fightsTotal
      ? `${totals.fightsRead} of ${totals.fightsTotal} boss ${totals.fightsTotal === 1 ? "fight" : "fights"}`
      : `${totals.fightsRead} boss ${totals.fightsRead === 1 ? "fight" : "fights"}`,
    `Damage: ${totals.damage === null ? "not read" : abbreviate(totals.damage)}`,
    `Healing: ${totals.healing === null ? "not read" : abbreviate(totals.healing)}`,
    `Deaths: ${totals.deaths ?? "not read"}`,
  ]);

  const fights = data.fights.map(fight => [
    `• **#${fight.fight} ${fight.boss}** · ${fight.result}`,
    `Damage ${fight.damage === null ? "?" : abbreviate(fight.damage)} · healing ${fight.healing === null ? "?" : abbreviate(fight.healing)}${fight.diedAtSeconds === null ? "" : ` · died at ${clock(fight.diedAtSeconds)}${fight.diedTo === null ? "" : ` to ${fight.diedTo}`}`}`,
  ].join("\n"));

  return [head, ...listSection("Fights", fights, roomAfter(limit, head))].join("\n\n");
}

function renderComparison(data: Comparison, limit: number): string {
  const head = section(`Compare with ${data.baseline === "last_week" ? "last week's raid" : "the best kills of the last eight weeks"}`, [`${data.reportsChecked} ${data.reportsChecked === 1 ? "report" : "reports"} read`, ...(data.against === null ? [] : [data.against.url])]);

  const lines = data.lines.map(line => {
    if (line.baseline === null) return `• **${line.boss}** · no baseline for this boss`;
    const kill = line.killDeltaSeconds === null ? [] : [`Kill ${clock(line.current.killDurationSeconds ?? 0)} against ${clock(line.baseline.killDurationSeconds ?? 0)} (${line.killDeltaSeconds <= 0 ? "" : "+"}${line.killDeltaSeconds} s)`];
    const wipe = line.wipeDeltaPercent === null ? [] : [`Best wipe ${line.current.bestWipePercent}% against ${line.baseline.bestWipePercent}% left`];

    return [`• **${line.boss}**`, ...kill, ...wipe, ...(kill.length === 0 && wipe.length === 0 ? ["Kill and wipe cannot be compared with each other"] : [])].join("\n");
  });

  return [head, ...listSection("Bosses", lines, roomAfter(limit, head))].join("\n\n");
}

export function readText<T>(read: Read<T>, render: (data: T, limit: number) => string): string {
  if (!("data" in read)) return read.message;

  const live = read.notes[0] === LIVE_COVERAGE;
  const notes = [...(read.status === "partial" ? ["Partial result: some data is missing."] : []), ...read.notes.slice(live ? 1 : 0)];
  const fixed = [...(live ? [LIVE_COVERAGE] : []), ...(notes.length === 0 ? [] : [notes.join("\n")])];

  return [...(live ? [LIVE_COVERAGE] : []), render(read.data, roomAfter(LIMIT, ...fixed)), ...(notes.length === 0 ? [] : [notes.join("\n")])].join("\n\n");
}

export const summaryText = (read: Read<NightSummary>): string => readText(read, renderSummary);

export const pullText = (read: Read<PullCard>): string => readText(read, renderPull);

export const fightText = (read: Read<FightSection>): string => readText(read, renderFight);

export const playerText = (read: Read<PlayerNight>): string => readText(read, renderPlayer);

export const comparisonText = (read: Read<Comparison>): string => readText(read, renderComparison);
