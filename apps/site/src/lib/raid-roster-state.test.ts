import { cardProps, rosterCards } from "@tiger/ui/roster-cards";
import { optimizeGroups } from "./raid-planning.ts";
import { readiness } from "@tiger/core/raid-readiness";
import { readRosterStream } from "./roster-stream.ts";
import { replyLine } from "./roster-chat.ts";
import { rosterAbsences } from "@tiger/core/roster-absences";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { moveRosterSeat, rosterChanges, rosterSnapshot } from "./raid-roster-state.ts";

test("absence groups distinguish optional withdrawals from counting raids", () => {
  const players = [
    { name: "Away", blocked: "Away" },
    { name: "Signed out", blocked: "Signed out" },
    { name: "Omitted", blocked: null },
    { name: "Other", blocked: "Other" },
  ];

  assert.deepEqual(rosterAbsences(players, false), { away: players.slice(0, 2), withdrawn: [] });
  assert.deepEqual(rosterAbsences(players, true), { away: players.slice(0, 1), withdrawn: players.slice(1, 2) });
});

test("reserve and group seats move in both directions and retain roles", () => {
  const seats = [
    { id: 1, group: 1, role: "tank" },
    { id: 2, group: null, role: "healer" },
  ];

  const swapped = moveRosterSeat(seats, 2, "healer", 1, 5, 1);
  assert.deepEqual(swapped, [
    { id: 1, group: null, role: "tank" },
    { id: 2, group: 1, role: "healer" },
  ]);
  assert.ok(swapped !== null);
  assert.deepEqual(moveRosterSeat(swapped, 2, "healer", null, 5), [
    { id: 1, group: null, role: "tank" },
    { id: 2, group: null, role: "healer" },
  ]);
  assert.equal(seats[0]?.group, 1);
});

test("a full group rejects a move without a swap", () => {
  const seats = Array.from({ length: 5 }, (_, id) => ({
    id: id + 1,
    group: 1,
    role: "melee",
  }));

  assert.equal(moveRosterSeat(seats, 6, "healer", 1, 5), null);
});

test("assistant highlights only actual additions, moves, role changes and removals", () => {
  const before = [1, 2, 3, 4].map(id => ({ id, role: "tank", group: 1 }));

  const after = [
    { id: 2, group: 1, role: "tank" },
    { id: 1, group: null, role: "tank" },
    { id: 3, group: 1, role: "healer" },
    { id: 5, group: 2, role: "melee" },
  ];

  assert.deepEqual([...rosterChanges(before, after).keys()], [1, 3, 4, 5]);
});

test("assistant rejects a late reply and Undo keeps the earlier unsaved role", () => {
  const seat = { id: 1, role: "tank", group: 1 };
  const board = { id: 3, seats: [seat], dirty: true, revision: "draft" };
  const snapshot = rosterSnapshot(board);

  assert.ok(snapshot.matches(board));
  assert.ok(!snapshot.matches(null));
  assert.ok(!snapshot.matches({ ...board, id: 4 }));
  assert.ok(!snapshot.matches({ ...board, revision: "updated" }));
  seat.role = "healer";
  assert.ok(!snapshot.matches(board));
  assert.equal(snapshot.seats[0]?.role, "tank");
  assert.equal(snapshot.dirty, true);
});

test("chat keeps roster notes readable and treats markup as text", () => {
  assert.equal(replyLine("  "), null);
  assert.equal(replyLine("### Group 3")?.kind, "h3");
  assert.equal(replyLine("1. Keep the tank")?.kind, "ol");
  assert.equal(replyLine("- **Windfury** needs a Shaman")?.kind, "ul");
  assert.deepEqual(replyLine("- **Windfury** needs a Shaman")?.parts[1], { text: "Windfury", bold: true });
  assert.deepEqual(replyLine("<a>**unfinished")?.parts, [{ text: "<a>**unfinished", bold: false }]);
});

test("group suggestions improve healer and buff coverage without touching reserves or absences", () => {
  const board = {
    title: "Synthetic raid", optional: false, size: 8,
    players: ["shaman", "shaman", "rogue", "rogue", "mage", "druid"].map((name, index) => ({
      id: index + 1, name, class: name, spec: null, blocked: index === 5 ? "Away" : null,
    })),
    seats: [1, 1, 2, 2, null].map((group, index) => ({ id: index + 1, group, role: index < 2 ? "healer" : "melee" })),
  };

  const original = structuredClone(board);
  const before = cardProps("RaidReadiness", readiness(board));
  const seats = optimizeGroups(board);
  const after = readiness({ ...board, seats });

  assert.deepEqual(board, original);
  assert.equal(before.filled, 4);
  assert.equal(before.reserves, 1);
  assert.deepEqual(before.away, ["druid"]);
  assert.deepEqual(before.groups.map(group => group.healers), [2, 0]);
  assert.deepEqual(after.groups.map(group => [group.healers, group.count, group.capacity]), [[1, 2, 5], [1, 2, 3]]);
  const beforeGroup = before.groups[1];
  const afterGroup = after.groups[1];
  assert.ok(beforeGroup !== undefined && afterGroup !== undefined);
  assert.ok(afterGroup.provided.length > beforeGroup.provided.length);
  assert.deepEqual(seats.map(({ id, role }) => [id, role]), board.seats.map(({ id, role }) => [id, role]));
  assert.deepEqual(seats.at(-1), board.seats.at(-1));
  assert.deepEqual(optimizeGroups({ ...board, seats }), seats);
  assert.equal(rosterCards.validate({ type: "Publish", props: before }).success, false);
});

test("the roster stream handles split UTF-8 and preserves terminal errors", async () => {
  const bytes = new TextEncoder().encode('{"delta":"Hé"}\n{"delta":"!"}\n{"status":403,"result":{"error":"Access lost"}}\n');
  const updates: string[] = [];

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });

  const headers = { "Content-Type": "application/x-ndjson" };
  const result = await readRosterStream(new Response(stream, { headers }), text => updates.push(text));

  assert.deepEqual(updates, ["Hé", "Hé!"]);
  assert.equal(result.status, 403);
  assert.deepEqual(await result.json(), { error: "Access lost" });
  await assert.rejects(readRosterStream(new Response('{"delta":"Hi"}\n', { headers }), () => undefined), /ended early/u);
  const legacy = Response.json({ reply: "Done" });

  assert.equal(await readRosterStream(legacy, () => assert.fail()), legacy);
});
