import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { SeatsStore } from "../src/stores/seats-store.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import type { CommandInput } from "../src/command-context.ts";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import { routeCommand } from "../src/command-routes.ts";
import { handleSeatsCommand, SEATS_FORBIDDEN, SEATS_INVALID } from "../src/seats-command.ts";
import { run } from "./run-effect.ts";

const NOW = "2026-10-04T12:00:00.000Z";

function setup() {
  const opened = openMigratedDatabase();

  for (const [id, rank, left] of [["gm", "gm", null], ["off", "officer", null], ["old", "officer", "2026-09-01T00:00:00Z"], ["raider", "raider", null]] as const) {
    opened.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', '2026-01-01T00:00:00Z', ?)").run(id, id, rank, left);
  }

  const context = { env: { DB: opened.d1, SEAT_CLASSES_JSON: '{"tank":["warrior"]}' }, now: NOW };

  const input = (actorId: string, values: Record<string, string>): CommandInput => ({ id: "1", actorId, token: "t", channelId: "c", name: "seats", path: ["seats"], values: new Map(Object.entries(values)), users: {} });
  const reply = async (actorId: string, values: Record<string, string>) => String(JSON.parse(await (await run(context.env.DB, handleSeatsCommand(input(actorId, values), context))).text()).data.content);

  return { ...opened, context, reply };
}

test("/officer raid seats is an officer subcommand with required role and classes, routed to the seats handler", async () => {
  const officer = COMMAND_DEFINITIONS.find(command => command.name === "officer");
  const raid = officer !== undefined && "options" in officer ? officer.options.find(option => option.name === "raid") : undefined;
  const seats = raid !== undefined && "options" in raid ? raid.options.find(option => option.name === "seats") : undefined;

  assert.ok(seats !== undefined && "options" in seats);
  assert.deepEqual(seats.options?.map(option => [option.name, option.required]), [["role", true], ["classes", true]]);
  assert.deepEqual(seats.options?.[0] !== undefined && "choices" in seats.options[0] ? seats.options[0].choices?.map(choice => choice.value) : [], ["tank", "healer", "melee", "ranged"]);
  const { d1, database } = openMigratedDatabase();
  const routed = await run(d1, routeCommand({ id: "1", actorId: "gm", token: "t", channelId: "c", name: "officer", path: ["officer", "raid", "seats"], values: new Map(), users: {} }, NOW));

  assert.equal(routed.name, "seats");
  database.close();
});

test("the GM and officers set one role's classes; the private reply shows the effective list", async () => {
  const { database, d1, reply } = setup();

  assert.equal(await reply("gm", { role: "tank", classes: " Druid, warrior ,DRUID" }), "Tanks: we take Druid, Warrior. Saved.");
  assert.equal(await reply("off", { role: "healer", classes: "priest" }), "Healers: we take Priest. Saved.");
  assert.deepEqual((await run(d1, Effect.flatMap(SeatsStore, store => store.readSeatClasses('{"tank":["warrior"]}')))).classes.tank, ["druid", "warrior"], "the D1 override wins over the prod var");
  assert.equal(database.prepare("SELECT updated_by FROM settings WHERE key = 'seat_classes'").get()?.["updated_by"], "off");
  assert.equal(database.prepare("SELECT updated_at FROM settings WHERE key = 'seat_classes'").get()?.["updated_at"], NOW);
  database.close();
});

test("invalid lists, unknown roles, and non-officers are refused without a save", async () => {
  const { database, reply } = setup();

  assert.equal(await reply("gm", { role: "tank", classes: "" }), SEATS_INVALID);
  assert.equal(await reply("gm", { role: "tank", classes: "warrior,,druid" }), SEATS_INVALID);
  assert.equal(await reply("gm", { role: "tank", classes: "monk" }), SEATS_INVALID);
  assert.equal(await reply("gm", { role: "support", classes: "warrior" }), SEATS_INVALID);
  assert.equal(await reply("raider", { role: "tank", classes: "warrior" }), SEATS_FORBIDDEN);
  assert.equal(await reply("old", { role: "tank", classes: "warrior" }), SEATS_FORBIDDEN, "a departed officer is refused");
  assert.equal(await reply("stranger", { role: "tank", classes: "warrior" }), SEATS_FORBIDDEN);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM settings").get()?.["count"], 0);
  database.close();
});
