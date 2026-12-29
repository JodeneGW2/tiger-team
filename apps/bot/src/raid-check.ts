import { MembershipStore } from "./stores/membership-store.ts";
import * as Effect from "effect/Effect";
import { crewOfRaidTitle } from "@tiger/core/crews";
import { Temporal } from "@js-temporal/polyfill";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { readRoster, resolveCommandRaids } from "./domain/raid-commands.ts";
import { postName } from "@tiger/core/game-name";
import { dateLabel, rankLabel, roleLabel } from "./labels.ts";
import { type D1Failed } from "./stores/d1.ts";
import { RaidStore, signedForRole } from "./stores/raid-store.ts";
import { SignupStore, type RaidCheckMemberRow } from "./stores/signup-store.ts";

export type RaidCheckStores = RaidStore | SignupStore | MembershipStore;

function names(rows: readonly RaidCheckMemberRow[]): string {
  return rows.length === 0 ? "None" : rows.map(row => `${postName(row.display_name, row.character_name)} (${rankLabel(row.rank)})`).join(", ");
}

function fitReply(lines: readonly string[]): string {
  const kept: string[] = [];
  let length = 0;

  for (const line of lines) {
    if (length + line.length + 1 > 1_950) return `${kept.join("\n")}\n… more cut for length.`;

    kept.push(line);
    length += line.length + 1;
  }

  return kept.join("\n");
}

export const raidCheckReport = (
  actorId: string,
  selector: string | undefined,
  now: string,
): Effect.Effect<string, D1Failed, RaidCheckStores> =>
  Effect.gen(function* () {
    const signups = yield* SignupStore;
    const allowed = yield* Effect.flatMap(MembershipStore, store => store.isServingOfficer(actorId));

    if (!allowed) return "Only an Officer or the GM can check a raid.";

    const raids = yield* resolveCommandRaids(selector, now, GUILD_TIME_ZONE, actorId);

    if (raids.length !== 1) return raids.length === 0 ? "Couldn't find that raid." : "Pick one raid to check.";
    const raid = raids[0];

    if (raid === undefined || raid.status === "cancelled") return "Couldn't find an active raid.";

    const localDate = Temporal.Instant.from(raid.starts_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();
    const roster = yield* readRoster({ member_id: actorId }, raid.id, localDate);

    if (roster === null) return "Couldn't find that raid.";

    const crew = raid.is_optional ? null : crewOfRaidTitle(raid.title);
    const { missing, away, noSpec, plans, assignments } = yield* signups.readRaidCheckDetails(raid.id, localDate, crew);

    const seats = roster.targets.map(target => {
      const signed = signedForRole(roster.members, target.role);

      return `${roleLabel(target.role)} ${signed}/${target.raid_seats}`;
    });

    const planNames = new Set(plans.map(plan => plan.boss));
    const bosses = new Set([...planNames, ...assignments.map(assignment => assignment.boss)]);
    const title = raid.title.trim() || raid.instance;

    const standby = [
      ...roster.members.flatMap(member => member.state === "reserve" && !member.absent ? [postName(member.display_name, member.character_name)] : []),
      ...missing.flatMap(row => row.mains === 1 && row.rank === "reserve" ? [postName(row.display_name, row.character_name)] : []),
    ];

    const lines = [
      `**Raid check · ${title} (#${raid.id}) · ${dateLabel(localDate)}**`,
      `Seats signed up or late: ${seats.join(" · ")}`,
      ...(raid.is_optional ? [`No sign-up and no away notice: ${names(missing)}`] : [
        `Available by default: ${names(missing.filter(row => row.mains === 1 && row.rank !== "reserve"))}`,
        `Standby: ${standby.join(", ") || "None"}`,
        `Check main character: ${names(missing.filter(row => row.mains !== 1))}`,
      ]),
      `Away: ${names(away)}`,
      `Mains without a spec: ${names(noSpec)}`,
      "Boss plans:",
    ];

    if (bosses.size === 0) lines.push("None posted yet.");

    for (const boss of [...bosses].sort()) {
      const assigned = assignments.filter(assignment => assignment.boss === boss);
      const unread = assigned.filter(assignment => assignment.read_at === null).map(assignment => postName(assignment.display_name, assignment.character_name));
      const read = assigned.length - unread.length;
      const plan = planNames.has(boss) ? "" : " (no plan posted)";
      const waiting = unread.length === 0 ? "" : ` · Not read: ${unread.join(", ")}`;

      lines.push(`• ${boss}${plan}: ${read}/${assigned.length} read${waiting}`);
    }

    return fitReply(lines);
  });
