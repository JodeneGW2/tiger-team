import * as Effect from "effect/Effect";
import type { DiscordButtonComponent, DiscordEmbed } from "@tiger/core/discord";
import type { RaidRosterProposal } from "./stores/raid-store.ts";
import { type D1Failed } from "./stores/d1.ts";
import { RosterCardStore, type ProposalMemberStatusRow, type RosterPlayerRow } from "./stores/roster-card-store.ts";
import { PARTY_BUFF_RULES, RAID_BUFF_RULES } from "@tiger/core/raid-buffs";
import { readiness } from "@tiger/core/raid-readiness";
import { cardProps } from "@tiger/ui/roster-cards";
import { commandReply, signCommandId, type CommandReplyActionRow } from "./command-context.ts";
import { fitRows } from "./discord-format.ts";
import { syncCard } from "./roster-sync.ts";

export interface RaidInfo {
  title: string;
  day: string;
  size: number;
  optional: boolean;
}

export const DRIFT_NOTICE = "Signups changed after confirmation. Check the groups in Events.";

function confirmedBlocked(member: ProposalMemberStatusRow): string | null {
  if (member.blocked !== null) return member.blocked;

  if (member.signup_character_id !== member.id) return "Unavailable";

  if (member.seat_kind === "main") {
    return member.signup_state === "in" || member.signup_state === "late" || member.signup_state === "reserve" ? null : "Unavailable";
  }

  return member.signup_state === "reserve" ? null : "Unavailable";
}

export function reportBoard(proposal: RaidRosterProposal, raid: RaidInfo) {
  return Effect.gen(function* () {
    const confirmed = proposal.status === "confirmed";
    const grouped = proposal.members.some(member => member.raid_group !== null);
    const store = yield* RosterCardStore;

    const { proposalMembers, externalAbsences, driftChanged } = yield* store.readReportBoard(proposal.id, proposal.raid_id, raid.day, raid.optional, confirmed, grouped);

    const byCharacter = new Map(proposalMembers.map(member => [member.id, member]));

    const players: RosterPlayerRow[] = [
      ...proposalMembers.map(member => ({
        id: member.id, class: member.class, spec: member.spec, name: member.name,
        blocked: confirmed ? confirmedBlocked(member) : member.blocked,
      })),
      ...externalAbsences,
    ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id));

    const seats = proposal.members.map(member => {
      const current = byCharacter.get(member.character_id);
      const reserve = member.seat_kind === "reserve" || (confirmed && current?.signup_state === "reserve");

      return { id: member.character_id, role: member.role, group: reserve ? null : member.raid_group ?? 0 };
    });

    return { ...raid, players, seats, changed: driftChanged };
  });
}

function rosterReport(proposal: RaidRosterProposal, raid: RaidInfo) {
  return Effect.map(reportBoard(proposal, raid), board => ({
    report: cardProps("RaidReadiness", readiness(board)),
    changed: board.changed,
  }));
}

type Report = Effect.Success<ReturnType<typeof rosterReport>>["report"];

function totals(report: Report) {
  return `**${report.filled}/${report.size} seated** · ${report.size - report.filled} open
Tanks ${report.tanks} · Healers ${report.healers} · DPS ${report.damage} · Reserves ${report.reserves}`;
}

function gaps(report: Report) {
  const missing = RAID_BUFF_RULES.filter(rule => !report.provided.includes(rule.name));

  return missing.length ? `**Missing raid buffs** · ${missing.map(rule => rule.name).join(", ")}` : "All raid buffs covered";
}

export function proposalEmbed(proposal: RaidRosterProposal, raid: RaidInfo, source: string, footer: string): Effect.Effect<DiscordEmbed, D1Failed, RosterCardStore> {
  return Effect.gen(function* () {
    const { report, changed } = yield* rosterReport(proposal, raid);

    const card = cardProps("RosterProposal", {
      report,
      confirmed: proposal.status === "confirmed",
      seats: proposal.members.map(m => ({
        name: m.character_name, role: m.role, group: m.seat_kind === "reserve" ? null : m.raid_group ?? 0,
      })),
    });

    const sections = new Map<string, string[]>();

    for (const seat of [...card.seats].sort((a, b) => (a.group ?? 9) - (b.group ?? 9))) {
      const label = seat.group === null ? "Reserves" : seat.group ? `Group ${seat.group}` : "Main roster";
      const names = sections.get(label) ?? [];
      names.push(`${seat.name} (${seat.role})`);
      sections.set(label, names);
    }

    const lines = [...sections].map(([label, names]) => `**${label}** · ${fitRows(names, 1200, ", ", "player")}`);
    const header = [source, totals(card.report), gaps(card.report), changed ? DRIFT_NOTICE : ""].filter(Boolean).join("\n");

    return {
      title: `Roster ${card.confirmed ? "confirmed" : "proposal"} · ${card.report.title} · ${card.report.size} players`.slice(0, 256),
      description: [header, fitRows(lines, 4090 - header.length - footer.length, "\n\n", "section"), footer].filter(Boolean).join("\n\n"),
    };
  });
}

const labels = { ready: "Readiness", buffs: "Group buffs", sync: "Addon sync" };

type View = keyof typeof labels;

export async function reportButtons(reference: string, secret: string, confirmed: boolean, detail: View = "ready"): Promise<DiscordButtonComponent[]> {
  const actions: View[] = confirmed ? [detail, "sync"] : [detail];

  const buttons: DiscordButtonComponent[] = await Promise.all(actions.map(async action => ({
    type: 2, style: 2, label: labels[action], custom_id: await signCommandId("raid", action, reference, secret),
  })));

  buttons.push({ type: 2, style: 2, label: "Ask", custom_id: await signCommandId("raid", "ask", reference, secret) });

  return buttons;
}

export function privateReport(proposal: RaidRosterProposal, raid: RaidInfo, member: string, action: View, reference: string, secret: string) {
  return Effect.gen(function* () {
    const confirmed = proposal.status === "confirmed";
    const buttons = yield* Effect.promise(() => reportButtons(reference, secret, confirmed, action === "ready" ? "buffs" : "ready"));
    const controls: readonly CommandReplyActionRow[] = [{ type: 1, components: buttons }];

    if (action === "sync") {
      if (!confirmed) return commandReply("Confirm the groups before you check the uploader.");

      return commandReply("", controls, [yield* syncCard(proposal, member, raid.title)]);
    }

    const { report, changed } = yield* rosterReport(proposal, raid);

    const lines = report.groups.map(group => {
      const summary = `**Group ${group.group}** · ${group.count}/${group.capacity}`;

      if (action === "buffs") return `${summary} · ${group.provided.length}/${PARTY_BUFF_RULES.length} buffs\n${group.provided.join(", ") || "None"}`;

      return group.count && !group.healers ? summary + " · No healer" : summary;
    });

    if (!lines.length) lines.push("No groups assigned.");
    const notes = [totals(report), gaps(report)];

    if (changed) notes.push(DRIFT_NOTICE);

    if (report.away.length) notes.push("Away · " + fitRows(report.away, 450, ", ", "player"));

    if (report.withdrawn.length) notes.push("Withdrawn · " + fitRows(report.withdrawn, 450, ", ", "player"));
    const header = notes.join("\n");

    return commandReply("", controls, [{
      title: `${labels[action]} · ${report.title}`.slice(0, 256),
      description: header + "\n\n" + fitRows(lines, 4094 - header.length, "\n", "group"),
      footer: { text: !confirmed ? "Draft roster" : changed ? "Confirmed roster · signups changed" : "Confirmed roster" },
    }]);
  });
}
