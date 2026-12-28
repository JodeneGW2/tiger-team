import * as Effect from "effect/Effect";
import type { RaidRosterProposal } from "./stores/raid-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { RosterCardStore } from "./stores/roster-card-store.ts";
import { cardProps } from "@tiger/ui/roster-cards";

interface CalendarEvent {
  id: string;
  options: readonly {
    confirmed_count: number;
    confirmed_rows: readonly { character?: string; group?: number }[];
  }[];
}

export function recordCalendarReceipt(member: string, events: readonly CalendarEvent[], now: string): Effect.Effect<void, D1Failed, RosterCardStore> {
  const layouts = events.flatMap(event => {
    if (event.options.some(option => option.confirmed_rows.length !== option.confirmed_count)) return [];
    const rows = event.options.flatMap(option => option.confirmed_rows);

    if (!rows.length || rows.some(row => !row.character || !row.group)) return [];

    return [{ id: event.id, seats: rows.map(row => [row.character, row.group]) }];
  });

  if (!layouts.length) return Effect.void;

  return Effect.flatMap(RosterCardStore, store => store.recordCalendarReceipt(member, now, JSON.stringify(layouts)));
}

export function syncCard(proposal: RaidRosterProposal, member: string, title: string) {
  return Effect.gen(function* () {
    const store = yield* RosterCardStore;
    const row = yield* store.readSyncCardState(proposal.id, member);

    if (!row || !proposal.confirmed_at) {
      return yield* Effect.fail(new D1Failed({ operation: "roster-sync.syncCard", cause: new Error("No confirmed proposal.") }));
    }

    const stateOf = () => {
      if (!proposal.members.some(m => m.raid_group)) return "ungrouped";

      if (!row.event_id) return "unlinked";

      if (row.changed) return "changed";

      return row.received_at ? "received" : "pending";
    };

    const card = cardProps("AddonSync", {
      title, confirmedAt: proposal.confirmed_at, receivedAt: row.received_at,
      state: stateOf(),
    });

    const receipt = card.receivedAt ? `<t:${Math.floor(Date.parse(card.receivedAt) / 1000)}:R>` : "";

    const messages = {
      ungrouped: "This roster has no saved groups. Assign groups in Events and confirm the new proposal.",
      unlinked: "This raid has no calendar event. The uploader cannot get this layout.",
      changed: "The signups changed after confirmation. Check the groups in Events.",
      pending: "No receipt yet. Run the uploader and check again after its next calendar sync.",
      received: `Your uploader received the groups. Receipt recorded ${receipt}.\nIn WoW, open **Raid Tools → Groups → Planned** and check the names before you select **Apply layout**.`,
    };

    return {
      title: `Addon sync · ${card.title}`.slice(0, 256),
      description: `Confirmed <t:${Math.floor(Date.parse(card.confirmedAt) / 1000)}:f>\n${messages[card.state]}`,
      footer: { text: "Discord cannot check which groups are active in WoW." },
    };
  });
}
