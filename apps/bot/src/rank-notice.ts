import type { KnownDuty } from "@tiger/core/duties";
import type { SettableRank } from "./stores/rank-policy.ts";
import { dutyLabel, rankLabel } from "./labels.ts";

const SITE = "https://tigerteam.gg";

const RANK_TEXT: Readonly<Record<SettableRank, string>> = {
  officer: "Officer tools live under `/officer` in the server. Only officers see it.",
  raider: "Sign up for raids with `/raid signup`. Get the loot addon at https://tigerteam.gg/addon to claim loot in the raid.",
  trial: "Sign up for raids with `/raid signup`. Officers go over your trial after your raid nights.",
  reserve: "You fill open seats when we need you. Sign up for the raids you can make with `/raid signup`.",
  member: "You don't have a raid seat anymore. Ask an officer if you want to raid again.",
};

const DUTY_COMMANDS: ReadonlyMap<string, string> = new Map<KnownDuty, string>([
  ["raid_lead", "`/officer raid roster`, `/officer raid plan`, and `/officer raid attendance`"],
  ["tank_lead", "`/officer raid assign` for tank duties"],
  ["healing_lead", "`/officer raid assign` for healing duties"],
  ["recruitment", "`/officer members trial`, and the application cards in #applications"],
  ["loot", "`/officer loot record`, `/officer loot prized`, and `/officer loot incident`"],
]);

export function rankChangeMessage(rank: SettableRank, duties: readonly string[]): string {
  const lines = [
    `Your rank on Tiger Team is now **${rankLabel(rank)}**.`,
    RANK_TEXT[rank],
  ];

  if (duties.length > 0) {
    lines.push("", `Your duties: ${duties.map(dutyLabel).join(", ")}.`);

    for (const duty of duties) {
      const commands = DUTY_COMMANDS.get(duty);

      if (commands !== undefined) lines.push(`• ${dutyLabel(duty)}: ${commands}.`);
    }
  }

  lines.push("", `Loot works the same for every rank: ${SITE}/loot-system`, "Commands work here in this DM: type /. Questions: @Tiger Team in any server channel.");

  return lines.join("\n");
}

const SHOWS_OFFICER = (1n << 33n) | (1n << 3n);

export function roleShowsOfficer(permissions: string): boolean {
  try {
    return (BigInt(permissions) & SHOWS_OFFICER) !== 0n;
  } catch {
    return false;
  }
}
