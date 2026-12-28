import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { strictFields } from "../src/capabilities/contract.ts";
import { partialReply } from "../src/events-roster-stream.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMoves, AssistantInput, checkSeats } from "../src/events-roster-assistant.ts";
import type { Seat } from "../src/capabilities/roster-seat.ts";

const player = (id: number, role = "ranged", blocked: string | null = null) => ({ id, name: `P${id}`, class: "mage", spec: null, role, crew: null, state: "in", blocked });

const players = Array.from({ length: 12 }, (_, index) => player(index + 1));

const seat = (id: number, group: number | null, role: Seat["role"] = "ranged"): Seat => ({ id, group, role });

test("moves fill the groups to their size and no further", () => {
  const full = [1, 2, 3, 4, 5].map(id => seat(id, 1));

  assert.deepEqual(applyMoves(full, [{ id: 6, group: 1 }], [], players, 20), { error: "A group is full." });
  assert.deepEqual(applyMoves(full, [{ id: 5, group: 2 }, { id: 6, group: 1 }], [], players, 20), { seats: [...full.slice(0, 4).map(item => seat(item.id, 1)), seat(5, 2), seat(6, 1)] });
  assert.ok("error" in applyMoves([], [{ id: 1, group: 3 }], [], players, 10));
  assert.ok("seats" in applyMoves([], [{ id: 1, group: 2 }], [], players, 10));
  assert.ok("seats" in applyMoves(full, [{ id: 6, group: 3 }], [], players, 12), "a twelve player raid has a third group of two seats");
  assert.ok("error" in applyMoves(full, [{ id: 6, group: 4 }], [], players, 12), "and no fourth");
  assert.ok("error" in applyMoves([], [{ id: 6, group: 3 }, { id: 7, group: 3 }, { id: 8, group: 3 }], [], players, 12));
});

test("a move keeps the seat role, and a new seat takes the player's role", () => {
  const tank = [seat(1, 1, "tank")];
  const named = [...players, player(20, "healer"), player(21, "dps")];

  assert.deepEqual(applyMoves(tank, [{ id: 1, group: 0 }, { id: 20, group: 2 }], [], named, 10), { seats: [seat(1, null, "tank"), seat(20, 2, "healer")] });
  assert.deepEqual(applyMoves(tank, [{ id: 21, group: 2 }], [], named, 10), { error: "A moved player has no raid role." });
});

test("blocked, unknown and double changes are refused and the input is not changed", () => {
  const all = [...players, player(30, "tank", "Away")];
  const start = [seat(1, 1)];

  assert.ok("error" in applyMoves(start, [{ id: 30, group: 1 }], [], all, 10));
  assert.ok("error" in applyMoves(start, [{ id: 99, group: 1 }], [], all, 10));
  assert.ok("error" in applyMoves(start, [{ id: 2, group: 1 }, { id: 2, group: 2 }], [], all, 10));
  assert.ok("error" in applyMoves(start, [{ id: 1, group: 2 }], [1], all, 10));
  assert.ok("error" in applyMoves(start, [], [2], all, 10));
  assert.deepEqual(start, [seat(1, 1)]);
});

test("seat checks refuse unavailable players, repeats and missing groups", () => {
  assert.equal(checkSeats([], players, 10), null);
  assert.equal(checkSeats([seat(1, 1), seat(2, null)], players, 10), null);
  assert.ok(checkSeats([seat(1, 1), seat(1, 2)], players, 10));
  assert.ok(checkSeats([seat(30, 1)], [player(30, "tank", "Signed out")], 10));
  assert.ok(checkSeats([seat(1, 3)], players, 10));
});

test("reply fragments wait for complete escapes and never include moves", () => {
  assert.equal(partialReply('{"moves":[],"reply":"Hi"}'), "");
  assert.equal(partialReply('{"reply":"A\\u00'), "A");
  assert.equal(partialReply('{"reply":"A\\ud83d'), "A");
  assert.equal(partialReply('```json\n{"reply":"A\\ud83d\\ude00\\"","moves":['), 'A😀"');
});

test("the assistant accepts an empty roster and checks seat, message and history limits", () => {
  const decode = Schema.decodeUnknownOption(AssistantInput, strictFields);
  const base = { revision: "😀".repeat(64), seats: [], message: "  move  ", history: [] };
  const history = Array.from({ length: 6 }, () => ({ role: "user", text: "😀".repeat(2000) }));
  const seats = Array.from({ length: 100 }, (_, index) => seat(index + 1, null));

  assert.deepEqual(Option.getOrThrow(decode(base)), { ...base, message: "move" });
  assert.ok(Option.isSome(decode({ ...base, history, seats, message: "😀".repeat(1000) })));

  for (const patch of [
    { revision: "😀".repeat(63) },
    { seats: [...seats, seat(101, 1)] },
    { seats: [{ ...seat(1, 1), extra: true }] },
    { seats: [seat(1, 9)] },
    { message: "  " },
    { message: "😀".repeat(1001) },
    { history: [...history, history[0]] },
    { history: [{ role: "user", text: "😀".repeat(2001) }] },
    { history: [{ role: "user", text: "", extra: true }] },
    { extra: true },
  ]) {
    assert.ok(Option.isNone(decode({ ...base, ...patch })));
  }
});
