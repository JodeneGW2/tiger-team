import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { AddonState } from "../../../../src/domain/addon-sync.ts";
import type { Drop } from "../oracle.ts";
import {
  asBook, assignmentsOf, availableActions, closedSeasonItem, compareMember, emptySlot, epoch, gameName, itemName, itemSeasons, opensInSeason, players, prizedList, proposed,
  publicKind, reasons, roster, rosterTimes, startingTurns, type Change, type PublicLine, type RaidInput, type Result, type Slot,
} from "../replay.ts";

const claimantSchema = Schema.Struct({
  name: Schema.String, claim: Schema.optional(Schema.String), included: Schema.Boolean, reason: Schema.optional(Schema.String),
  credit_before: Schema.optional(Schema.String), credit_after: Schema.optional(Schema.String),
  turn_before: Schema.optional(Schema.Finite), turn_after: Schema.optional(Schema.Finite),
});

const outputSchema = Schema.Struct({
  slots: Schema.Array(Schema.Struct({ slot: Schema.String, name: Schema.optional(Schema.String), status: Schema.String, winner: Schema.optional(Schema.String), ledger: Schema.optional(Schema.String),
    group: Schema.optional(Schema.String), actual: Schema.optional(Schema.String), claimants: Schema.Array(claimantSchema),
    assigned: Schema.optional(Schema.Boolean), assigned_in_raid: Schema.optional(Schema.Boolean), closed_season: Schema.optional(Schema.Boolean) })),
  book: Schema.Array(Schema.Struct({ ledger: Schema.String, name: Schema.String, credit: Schema.String, turn: Schema.Finite })),
  orders: Schema.Array(Schema.Struct({ boss: Schema.String, slots: Schema.Array(Schema.String) })),
  claims: Schema.Array(Schema.Struct({ slot: Schema.String, name: Schema.String, reason: Schema.String })),
  optional: Schema.Array(Schema.String),
  contradictions: Schema.Array(Schema.Struct({ slot: Schema.String, expected: Schema.optional(Schema.String), actual: Schema.String })),
  refusals: Schema.Array(Schema.Struct({ slot: Schema.String, name: Schema.String, reason: Schema.String, at: Schema.Finite })),
  writer: Schema.optional(Schema.String),
  attendance: Schema.Array(Schema.Struct({ name: Schema.String, minutes: Schema.Finite })),
  outbox: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
});

const decodeOutput = Schema.decodeUnknownSync(outputSchema);

const decodeNumbers = Schema.decodeUnknownSync(Schema.mutable(Schema.Array(Schema.Finite)));

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

export type AddonRun = Result & { readonly outbox: readonly Readonly<Record<string, LuaValue>>[] };

type LuaValue = Schema.Json;

type Command = { readonly kind: string; readonly at: number; readonly [key: string]: LuaValue };

const driver = fileURLToPath(new URL("./driver.lua", import.meta.url));

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));

export function findLua(): string | undefined {
  for (const program of ["lua5.1", "lua"]) {
    const result = spawnSync(program, ["-e", "assert(_VERSION == 'Lua 5.1')"], { encoding: "utf8" });

    if (result.status === 0) return program;

    if (result.error && "code" in result.error && result.error.code !== "ENOENT") throw result.error;
  }

  return undefined;
}

function luaValue(value: LuaValue): string {
  if (value === null) return "nil";

  if (Predicate.isString(value)) return `"${[...Buffer.from(value)].map((byte) => `\\${String(byte).padStart(3, "0")}`).join("")}"`;

  if (Predicate.isNumber(value) || Predicate.isBoolean(value)) return String(value);

  if (Array.isArray(value)) return `{${value.map(luaValue).join(",")}}`;

  return `{${Object.entries(value).map(([key, entry]) => `[${luaValue(key)}]=${luaValue(entry)}`).join(",")}}`;
}

function send<T>(lua: string, inputs: readonly LuaValue[], decode: (value: Schema.Json) => T): T[] {
  const dir = mkdtempSync(join(tmpdir(), "loot-sim-"));

  try {
    const file = join(dir, "replay.lua");

    writeFileSync(file, `return {${inputs.map(luaValue).join(",\n")}}`);
    const run = spawnSync(lua, [driver, file], { cwd: root, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });

    if (run.error) throw run.error;

    if (run.status !== 0) throw new Error(`Lua replay exited with code ${String(run.status)}.\n${run.stderr}`);
    const lines = run.stdout.trim().split("\n");

    if (lines.length !== inputs.length) throw new Error(`Lua returned ${lines.length} results for ${inputs.length} raids.`);

    return lines.map((line) => decode(decodeJson(JSON.parse(line))));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function data(input: RaidInput, people: ReturnType<typeof players>) {
  const [start, end] = input.raid.scheduled ?? input.raid.actual;

  return {
    schema: 2, generated_at: epoch + start - 60, acked: {}, guild: "Tiger Team",
    raid: input.raid.scheduled ? { id: input.raidId, title: input.raid.id, starts_at: epoch + start, ends_at: epoch + end } : null,
    characters: people.characters, prized: [...prizedList(input.raid).ids, ...prizedList(input.raid).names],
    assignments: assignmentsOf(input.raid).map(({ itemId, member }) => ({ item_id: itemId, item_name: `Item ${itemId}`, member: people.name(member), member_id: member })),
    item_seasons: itemSeasons(input), season: { id: 1, ledger_revision: input.ledgerRevision }, ledgers: startingTurns(input, people),
    awards: [], notes: [],
  };
}

function addonInput(input: RaidInput, state?: AddonState) {
  const { raid } = input;
  const people = players(input);
  const commands: Command[] = rosterTimes(raid).map((at) => ({ kind: "roster", at: epoch + at, members: roster(input, people, at) }));
  const allDrops = new Map<string, Drop>();

  for (const boss of raid.batches) {
    const items = boss.drops.filter((drop) => opensInSeason(input, drop) || closedSeasonItem(input, drop)).map((drop) => {
      allDrops.set(drop.slotKey, drop);
      const barred = new Set(drop.needs.filter(({ entitled }) => !entitled).map(({ member }) => member));

      return { slot_key: drop.slotKey, item_id: drop.itemId, multi_slot: drop.multiSlot, quality: drop.quality ?? 4, name: itemName(drop),
        candidates: people.characters.flatMap(({ member_id, name }) => barred.has(member_id) ? [] : [name]),
      };
    });

    if (!items.length) continue;
    commands.push({ kind: "open", at: epoch + boss.openedAt, boss: boss.id, items });

    for (const drop of boss.drops.filter(({ slotKey }) => allDrops.has(slotKey))) {
      for (const claim of drop.claims) {
        const sender = people.byCharacter.get(claim.character);

        if (!sender?.hasAddon) continue;
        commands.push({ kind: "click", at: epoch + claim.at, slot: drop.slotKey, choice: claim.choice,
          name: gameName(claim.character), reason: claim.reason ?? "",
        });
      }
    }

    commands.push({ kind: "close", at: epoch + Math.min(boss.closedAt, boss.openedAt + 30), reason: boss.closedBy ?? "timer" });
  }

  for (const action of availableActions(input)) {
    const at = epoch + action.at;

    if (action.kind === "handoff") {
      const to = people.name(action.to);
      const online = roster(input, people, action.at).some((entry) => entry.name === to && entry.online);
      commands.push({ kind: "handoff", at, method: action.method, to, online, rank: input.raid.officers.includes(action.to) ? 1 : 0 });
      continue;
    }

    const by = people.name(action.by);
    const slot = action.slotKey;
    const drop = allDrops.get(slot);

    if (action.kind === "proxy" || action.kind === "correction") {
      const common = { kind: action.kind, at, by, slot, name: people.name(action.member) };

      commands.push(Match.value(action).pipe(
        Match.discriminatorsExhaustive("kind")({
          proxy: proxy => ({ ...common, choice: proxy.choice }),
          correction: correction => ({ ...common, reason: correction.reason }),
        }),
      ));
    }

    if (!drop || (action.kind !== "given" && action.kind !== "give-selected")) continue;
    const report = input.report.batches.find((boss) => boss.order.includes(slot));
    const attempt = report?.attempts.find(({ action: original }) => original === action);

    const target = action.kind === "given" ? action.to
      : report && attempt?.result === "accepted" ? proposed(report, slot)?.winner : undefined;

    if (!target) continue;
    const to = people.name(target);
    const inGame = roster(input, people, action.at).some((entry) => entry.name === to && entry.online);

    if (!inGame) continue;
    commands.push({ kind: "given", at, by, slot, item_id: drop.itemId, name: itemName(drop), to });
  }

  if (raid.completed) commands.push({ kind: "end", at: epoch + raid.actual[1] });

  const ordered = commands.sort((left, right) => left.at - right.at ||
    Number(right.kind === "roster") - Number(left.kind === "roster") ||
    Number(right.kind === "close") - Number(left.kind === "close"));

  return {
    start: epoch + raid.actual[0], cap: 5000, writer: people.name(raid.writer),
    data: state === undefined ? data(input, people) : decodeJson(state), commands: ordered,
    ranks: Object.fromEntries(raid.officers.map((id) => [people.name(id).toLowerCase(), 1])),
  };
}

const statuses = new Map(Object.entries({
  give_to: "pending", given: "delivered", confirmed: "delivered", no_claims: "unclaimed", waiting: "blocked", wrong_recipient: "conflict",
}));

function addonOutput(input: RaidInput, output: typeof outputSchema.Type): AddonRun {
  const people = players(input);
  const memberOf = (name: string) => people.member.get(name) ?? name;
  const order = Object.fromEntries(output.orders.map(({ boss, slots }) => [boss, slots]));

  const slots: Record<string, Slot> = Object.fromEntries(output.slots.map((record) => {
    const closed = record.closed_season === true;
    const status = closed ? "conflict" : statuses.get(record.status) ?? record.status;
    const exclusions = new Set<string>();
    const changes: Change[] = [];

    for (const row of record.claimants) {
      const member = memberOf(row.name);

      if (row.included && row.credit_before && row.credit_after && row.turn_before !== undefined && row.turn_after !== undefined) {
        changes.push({ before: { member, credit: row.credit_before, turn: row.turn_before },
          after: { member, credit: row.credit_after, turn: row.turn_after } });
      } else if (row.reason && row.reason !== "Passed." && row.claim !== "pass") {
        exclusions.add(`${member}:${reasons.get(row.reason) ?? row.reason}`);
      }
    }

    for (const refusal of output.refusals.filter(({ slot }) => slot === record.slot)) {
      const alt = people.characters.some(({ name, main }) => name === refusal.name && !main);
      const reason = refusal.reason === "sender_not_eligible" && alt ? "wrong-character" : reasons.get(refusal.reason);

      if (reason) exclusions.add(`${memberOf(refusal.name)}:${reason}`);
    }

    const { winner, group, ledger, actual } = record;

    if (record.assigned === true) {
      const given = record.status === "given" || record.status === "confirmed";
      const wrong = record.status === "wrong_recipient" && winner && actual;

      const statusOf = () => {
        if (wrong) return "conflict";

        if (given) return "delivered";

        return record.assigned_in_raid === false ? "held" : "pending";
      };

      return [record.slot, { status: statusOf(), exclusions: [],
        incidents: wrong ? [`wrong-recipient:${memberOf(winner)}:${memberOf(actual)}`] : [], assignee: winner ? memberOf(winner) : undefined }];
    }

    const incidents = new Set<string>(closed ? ["closed-season"] : status === "conflict" && winner && actual ? [`wrong-recipient:${memberOf(winner)}:${memberOf(actual)}`] : []);

    for (const { slot, expected, actual: late } of output.contradictions) {
      if (slot === record.slot && expected) incidents.add(`wrong-recipient:${memberOf(expected)}:${memberOf(late)}`);
    }


    const claimFacts = output.claims.flatMap(({ slot, name, reason }) => slot === record.slot ? [`${memberOf(name)}:${reason}`] : []).sort();
    const base = { status, exclusions: [...exclusions].sort(), incidents: [...incidents].sort(), claimFacts };

    const selected = winner && group && ledger && (status === "delivered" || status === "pending")
      ? { winner: memberOf(winner), group, ledger, changes: changes.sort((a, b) => compareMember(a.before, b.before)) } : undefined;

    return [record.slot, { ...base, selection: selected }];
  }));

  for (const slot of output.optional) slots[slot] = emptySlot("optional");

  const publicLog: PublicLine[] = output.slots.flatMap((record): PublicLine[] => {
    const given = record.status === "given" || record.status === "confirmed";

    if (!record.winner || !record.name || !given) return [];

    if (record.assigned === true) return [{ slot: record.slot, line: `${record.name}|${memberOf(record.winner)}|assigned` }];

    return record.ledger === "ordinary" || record.ledger === "prized" || record.ledger === "offspec"
      ? [{ slot: record.slot, line: `${record.name}|${memberOf(record.winner)}|${publicKind(record.ledger)}` }] : [];
  });

  return {
    slots, order, publicLog, book: asBook((ledger) => output.book.filter((row) => row.ledger === ledger)
      .map(({ name, credit, turn }) => ({ member: memberOf(name), credit, turn })).sort(compareMember)),
    attendance: Object.fromEntries(output.attendance.map(({ name, minutes }) => [memberOf(name), minutes * 60])),
    writer: output.writer ? memberOf(output.writer) : undefined, outbox: output.outbox,
  };
}

export function runAddon(lua: string, inputs: readonly RaidInput[]): AddonRun[] {
  if (!inputs.length) return [];
  const results = send(lua, inputs.map((input) => addonInput(input)), decodeOutput);

  return results.map((result, index) => {
    const input = inputs[index];

    if (!input) throw new Error(`Missing input for Lua result ${index}.`);

    return addonOutput(input, result);
  });
}

export function runAddonPackage(lua: string, input: RaidInput, state: AddonState): AddonRun {
  const [result] = send(lua, [addonInput(input, state)], decodeOutput);

  if (!result) throw new Error("Lua returned no raid result.");

  return addonOutput(input, result);
}

export function runRetention(lua: string, input: RaidInput, cap: number, now: number): number[] {
  const start = epoch + input.raid.actual[0];
  const events = ["roster", "loot_seen", "given", "roster", "claims"].map((kind, index) => ({ kind, at: start + index }));

  const [result] = send(lua, [{ start, cap, data: data(input, players(input)),
    retention: { events, acked: 2, ackAt: start + 10, now: start + 10 + now } }], decodeNumbers);

  if (!result) throw new Error("Lua returned no retention result.");

  return result;
}
