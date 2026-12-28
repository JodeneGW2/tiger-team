import * as Effect from "effect/Effect";
import { settleRaidsNow, type AddonEnv, type AddonServicesEnv } from "./addon-api.ts";
import { fitRows } from "./discord-format.ts";
import { assignAmbiguousEvents, heldEvents, type SyncStores } from "./domain/addon-sync.ts";
import { AddonStore } from "./stores/addon-store.ts";
import type { HeldInstallRow } from "./stores/addon-sync-store.ts";
import type { D1Failed } from "./stores/d1.ts";
import type { JobsStore } from "./stores/jobs-store.ts";

export type AssignHeldStores = AddonStore | JobsStore | SyncStores;

export const ADDON_LINK_REFUSAL = "Only officers and the GM can link the loot addon.";

export function linkReply(code: string): string {
  return `Your link code is \`${code}\`. It works once and lasts 10 minutes. On your PC, run \`qm-uploader link ${code}\`, and keep the code to yourself.`;
}

export function unlinkReply(count: number): string {
  return count === 0 ? "You have no linked loot uploader." : `Done. ${count === 1 ? "Your loot uploader is" : `Your ${count} loot uploaders are`} unlinked. Link again with \`/officer addon link\`.`;
}

export const HELD_REFUSALS = {
  not_authorized: ADDON_LINK_REFUSAL,
  no_raid: "That raid is not a scheduled raid, or it is cancelled. Nothing was changed.",
  none: "None of your uploaders has a held event. Nothing was changed.",
  slot_conflict: "A held event has a loot item that another raid already has. Nothing of that uploader was moved. Ask the loot officer to fix it.",
  bad_raid: "Give the raid number. Nothing was changed.",
  bad_uploader: "Give the uploader code from the list: at least 4 letters or digits. Nothing was changed.",
  no_uploader: "No held uploader of yours has that code. Run `/officer addon held` for the list. Nothing was changed.",
  none_in_time: "No held event of yours is from the time of that raid. Nothing was changed. Run `/officer addon held` to see when the held events are from.",
} as const;

function heldTime(seconds: number): string {
  return `${new Date(seconds * 1_000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function uploaderCode(install: HeldInstallRow, listed: readonly HeldInstallRow[]): string {
  let length = 8;

  while (length < install.installId.length && listed.some(other => other !== install && other.installId.startsWith(install.installId.slice(0, length)))) length += 1;

  return install.installId.slice(0, length);
}

function heldLine(install: HeldInstallRow, listed: readonly HeldInstallRow[]): string {
  return `• Uploader \`${uploaderCode(install, listed)}\` of ${install.owner}: ${install.events} event${install.events === 1 ? "" : "s"}, ${heldTime(install.firstAt)} to ${heldTime(install.lastAt)}`;
}

export function heldReply(installs: readonly HeldInstallRow[]): string {
  if (installs.length === 0) return "You have no held events. Every upload of yours fit one raid.";
  const total = installs.reduce((sum, install) => sum + install.events, 0);
  const heading = `${total} held event${total === 1 ? "" : "s"} fit more than one raid, so no raid has them yet.`;

  const instructions = [
    "Run `/officer addon held` again and pick the raid.",
    "Only events from that raid time move.",
    "For multiple uploaders, pick one with the uploader option.",
  ].join("\n");

  const rows = installs.map(install => heldLine(install, installs));

  return `${heading}\n\n${fitRows(rows, 1_900 - heading.length - instructions.length - 4)}\n\n${instructions}`;
}

export interface AddonCommandServicesContext {
  readonly env: Omit<AddonServicesEnv, "JOBS"> & { readonly JOBS?: AddonEnv["JOBS"] | undefined };
  readonly now: string;
}

function closedRaidNote(raidId: number, installId: string, seqs: readonly number[]): Effect.Effect<string, D1Failed, AddonStore> {
  return Effect.gen(function* () {
    const store = yield* AddonStore;

    if ((yield* store.readSettlementState(raidId)) !== "settled") return "";

    const open = yield* store.listOpenClosedRaidItems(raidId, installId, JSON.stringify(seqs));

    const listed = open.slice(0, 10).map(row => row.copies === 1 ? row.item_name : `${row.copies} × ${row.item_name}`);
    const more = open.length > listed.length ? ` and ${open.length - listed.length} more item names` : "";
    const attention = listed.length === 0 ? "" : ` These items still need an officer. Check them with \`/officer loot incidents\`. ${listed.join(", ")}${more}.`;

    return ` That raid was closed already: its attendance is counted again with these events, but its awards stay as they were.${attention}`;
  });
}

export function assignHeldEvents(ctx: AddonCommandServicesContext, actorId: string, raidId: number, raidLabel: string, uploader?: string): Effect.Effect<{ readonly moved: number; readonly text: string }, D1Failed, AssignHeldStores> {
  const code = uploader?.trim();

  if (code !== undefined && !/^[A-Za-z0-9_-]{4,64}$/u.test(code)) return Effect.succeed({ moved: 0, text: HELD_REFUSALS.bad_uploader });

  return Effect.gen(function* () {
    const inTime = yield* heldEvents(actorId, raidId);

    if (inTime.length === 0) return { moved: 0, text: (yield* heldEvents(actorId)).length === 0 ? HELD_REFUSALS.none : HELD_REFUSALS.none_in_time };
    const exact = inTime.find(install => install.installId === code);
    const named = exact !== undefined ? [exact] : code === undefined ? inTime : inTime.filter(install => install.installId.startsWith(code));

    if (named.length > 1) {
      const heading = `${named.length} uploaders have held events from the time of ${raidLabel}, so nothing was moved.\nRun the command again with the uploader option.`;

      return { moved: 0, text: `${heading}\n\n${fitRows(named.map(install => heldLine(install, named)), 1_900 - heading.length - 2)}` };
    }

    const [install] = named;

    if (install === undefined) return { moved: 0, text: HELD_REFUSALS.no_uploader };
    const result = yield* assignAmbiguousEvents({ installId: install.installId, seqs: "all", raidId, actorId, now: ctx.now });

    if (result.outcome !== "ok") return { moved: 0, text: result.outcome === "none" ? HELD_REFUSALS.none : HELD_REFUSALS[result.outcome] };

    yield* settleRaidsNow(ctx.env, [raidId], ctx.now);
    const left = (yield* heldEvents(actorId)).find(other => other.installId === install.installId)?.events ?? 0;
    const done = `Done. ${result.moved} held event${result.moved === 1 ? " is" : "s are"} in ${raidLabel} now: uploader \`${uploaderCode(install, inTime)}\` of ${install.owner}, ${heldTime(install.firstAt)} to ${heldTime(install.lastAt)}. The settlement of that raid reads ${result.moved === 1 ? "it" : "them"} on its next run.`;

    const more = left === 0 ? done : `${done} ${left} more held event${left === 1 ? "" : "s"} of that uploader ${left === 1 ? "is" : "are"} from another time and stayed held.`;

    return { moved: result.moved, text: `${more}${yield* closedRaidNote(raidId, install.installId, result.closedAwardSeqs ?? [])}` };
  });
}
