import * as Effect from "effect/Effect";
import { LEDGERS, type Ledger } from "@tiger/core/quartermaster";
import { commandReply, stringOption, type CommandInput } from "./command-context.ts";
import { fitRows, section } from "./discord-format.ts";
import { currentSeason, ledgerStandings, prizedItemCount, seasonAwards } from "./domain/quartermaster.ts";
import { awardGroups, creditCell, ledgerTitle, MESSAGE_LIMIT, tableLines } from "./loot-standings-text.ts";
import { type D1Failed } from "./stores/d1.ts";
import type { QuartermasterStore } from "./stores/quartermaster-store.ts";

interface LootReadContext {
  readonly now: string;
}

const HISTORY_LIMIT = 10;

const NO_SEASON = "The loot season hasn't started.";

function isLedger(value: string | undefined): value is Ledger {
  return LEDGERS.some(ledger => ledger === value);
}

export function standingsReply(input: CommandInput, ctx: LootReadContext): Effect.Effect<Response, D1Failed, QuartermasterStore> {
  return Effect.gen(function* () {
    const asked = stringOption(input, "ledger");
    const ledger: Ledger = isLedger(asked) ? asked : "ordinary";
    const season = yield* currentSeason();

    if (season === null) return commandReply(NO_SEASON);
    const rows = (yield* ledgerStandings(season.id, ctx.now))[ledger];
    const prized = ledger === "prized" ? yield* prizedItemCount() : 0;
    const own = rows.find(row => row.memberId === input.actorId);

    const you = own === undefined
      ? "You are not on this list yet."
      : section("You", [`Place ${own.position} · credit ${creditCell(own.creditDecimal)} · turn ${own.turn}`, ...(own.isNew ? ["New, at the back"] : []), ...(ledger === "prized" && !own.qualified ? ["Recruit"] : [])]);

    const head = `${ledgerTitle(ledger, rows.length, prized)}\n\n${you}`;

    const foot = ledger === "prized"
      ? "More credit wins a contested item. Same credit: the earlier turn wins.\nLegendary lists use this season's opening Prized Main Spec order, not live standings. See `/loot legendary`.\n✓ qualified"
      : "More credit wins a contested item. Same credit: the earlier turn wins.\n✓ qualified";

    if (rows.length === 0) return commandReply(`${head}\n\nNobody is on this list yet.\n\n${foot}`);
    const lines = tableLines(ledger, rows);
    const full = lines.join("\n");

    const note = "The Standings page in the addon has the full list.";
    const room = MESSAGE_LIMIT - head.length - foot.length - note.length - 6;
    const shown = full.length <= room ? full : fitRows(lines, room);

    return commandReply(`${head}\n\n${shown}${shown === full ? "" : `\n${note}`}\n\n${foot}`);
  });
}

export function historyReply(input: CommandInput, _ctx: LootReadContext): Effect.Effect<Response, D1Failed, QuartermasterStore> {
  return Effect.gen(function* () {
    const season = yield* currentSeason();

    if (season === null) return commandReply(NO_SEASON);
    const memberId = stringOption(input, "member");
    const itemName = stringOption(input, "item")?.trim();
    const awards = yield* seasonAwards({ seasonId: season.id, memberId, itemName, limit: HISTORY_LIMIT });
    const filters = [memberId === undefined ? null : `won by <@${memberId}>`, itemName === undefined || itemName === "" ? null : itemName].filter(entry => entry !== null);
    const title = `**Loot history** · ${season.name}${filters.length === 0 ? "" : ` · ${filters.join(" · ")}`}`;

    if (awards.length === 0) return commandReply(`${title}\n\nNo award matches yet.`);
    const foot = "Why someone won: `/loot why` with the item name.";

    for (let count = awards.length; count > 0; count--) {
      const more = awards.length - count;
      const text = `${title}\n\n${awardGroups(awards.slice(0, count)).join("\n")}${more === 0 ? "" : `\n\n+${more} more`}\n\n${foot}`;

      if (text.length <= MESSAGE_LIMIT) return commandReply(text);
    }

    return commandReply(title);
  });
}
