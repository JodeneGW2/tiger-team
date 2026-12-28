import { beforeFirstBatch } from "./addon-fixture.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  characterAdd,
  characterMain,
  characterRemove,
  characterSpecSet,
} from "../../src/domain/member-commands.ts";
import type {
  CharacterAddInput,
  CharacterAddLeasedInput,
  CharacterAddLeasedResult,
  CharacterAddRunLease,
  CharacterMutationResult,
  CharacterSpecInput,
  CharacterSpecLeasedInput,
  CharacterSpecLeasedResult,
  CharacterSpecResult,
  CharacterSpecRunLease,
} from "../../src/stores/member-command-store.ts";
import { characterVersion } from "../../src/stores/member-policy.ts";
import type { Actor } from "../../src/stores/jobs-store.ts";
import { run } from "../run-effect.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

function createMemberCommandsData(db: D1Database) {
  function add(actor: Actor, input: CharacterAddLeasedInput): Promise<CharacterAddLeasedResult>;
  function add(actor: Actor, input: CharacterAddInput): Promise<CharacterMutationResult>;
  function add(actor: Actor, input: CharacterAddInput & { readonly runLease?: CharacterAddRunLease | undefined }) {
    return run(db, input.runLease === undefined ? characterAdd(actor, input) : characterAdd(actor, { ...input, runLease: input.runLease }));
  }

  function specSet(actor: Actor, input: CharacterSpecLeasedInput): Promise<CharacterSpecLeasedResult>;
  function specSet(actor: Actor, input: CharacterSpecInput): Promise<CharacterSpecResult>;
  function specSet(actor: Actor, input: CharacterSpecInput & { readonly runLease?: CharacterSpecRunLease | undefined }) {
    return run(db, input.runLease === undefined ? characterSpecSet(actor, input) : characterSpecSet(actor, { ...input, runLease: input.runLease }));
  }

  return {
    characterAdd: add,
    characterSpecSet: specSet,
    characterMain: (...args: Parameters<typeof characterMain>) => run(db, characterMain(...args)),
    characterRemove: (...args: Parameters<typeof characterRemove>) => run(db, characterRemove(...args)),
  };
}

const OWNER = { member_id: "owner" };

const NOW = "2026-10-29T12:00:00.000Z";

function fixture() {
  const { database, d1 } = openMigratedDatabase();
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('owner', 'Owner', 'raider', '2026-09-01'), ('other', 'Other', 'raider', '2026-09-01')").run();
  const insert = database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run("owner", "Ownerone", "Main", "warrior", "fury", "melee", 1, null);
  insert.run("owner", "Ownertwo", "Alt", "druid", "restoration", "healer", 0, null);
  insert.run("owner", "Ownerold", "Gone", "mage", "frost", "ranged", 0, "2026-09-02");
  insert.run("other", "Otherone", "Main", "priest", "holy", "healer", 1, null);
  const id = (first: string) => Number(database.prepare("SELECT id FROM characters WHERE first_name = ?").get(first)?.["id"]);
  const row = (first: string) => ({ ...database.prepare("SELECT class, spec, role, is_main, archived_at FROM characters WHERE first_name = ?").get(first) });
  const lines = () => database.prepare("SELECT key, line FROM bot_log_events ORDER BY key").all().map(item => ({ ...item }));
  const receipts = () => Number(database.prepare("SELECT COUNT(*) AS n FROM character_spec_calls").get()?.["n"]);

  const version = async (characterId: number) => {
    const stored = database.prepare("SELECT id, first_name, last_name, class, spec, role, is_main FROM characters WHERE id = ?").get(characterId);

    return characterVersion({ id: Number(stored?.["id"]), firstName: String(stored?.["first_name"]), lastName: String(stored?.["last_name"]), className: String(stored?.["class"]), spec: String(stored?.["spec"]), role: String(stored?.["role"]), isMain: stored?.["is_main"] === 1 });
  };

  let counter = 0;

  const set = async (characterId: number, fields: { spec: string; role?: string }, options: { callId?: string; actor?: { member_id: string }; version?: string; data?: ReturnType<typeof createMemberCommandsData> } = {}): Promise<CharacterSpecResult> => {
    const callId = options.callId ?? `call-${++counter}`;

    return (options.data ?? createMemberCommandsData(d1)).characterSpecSet(options.actor ?? OWNER, {
      characterId, ...fields, expectedVersion: options.version ?? await version(characterId), now: NOW,
      call: { requestId: "run-1", callId, arguments: JSON.stringify({ characterId, ...fields }) },
    });
  };

  return { database, d1, data: createMemberCommandsData(d1), id, row, lines, receipts, version, set };
}

test("a member sets the spec of an own character and the role follows it", async () => {
  const { database, id, row, set } = fixture();
  const result = await set(id("Ownerone"), { spec: "Protection" });

  assert.equal(result.outcome, "updated");
  assert.deepEqual(result.previous, { spec: "fury", role: "melee" });
  assert.deepEqual({ spec: result.character?.spec, role: result.character?.role, className: result.character?.className, isMain: result.character?.isMain }, { spec: "protection", role: "tank", className: "warrior", isMain: true });
  assert.deepEqual(row("Ownerone"), { class: "warrior", spec: "protection", role: "tank", is_main: 1, archived_at: null });
  database.close();
});

test("a spec save replaces a legacy dps role and replays its original receipt", async t => {
  const { database, id, row, receipts, set } = fixture();
  t.after(() => database.close());
  const character = id("Ownerone");
  database.prepare("UPDATE characters SET role = 'dps' WHERE id = ?").run(character);
  assert.equal((await set(character, { spec: "fury", role: "dps" })).outcome, "invalid_role");
  const save = () => set(character, { spec: "fury" }, { callId: "repair" });
  const result = await save();

  assert.equal(result.outcome, "updated");
  assert.deepEqual(result.previous, { spec: "fury", role: "dps" });
  assert.equal(row("Ownerone")["role"], "melee");
  assert.deepEqual(await save(), result);
  assert.equal(receipts(), 1);
});

test("a spec of another class is refused and nothing changes", async () => {
  const { database, id, row, receipts, set } = fixture();
  const before = row("Ownerone");

  assert.equal((await set(id("Ownerone"), { spec: "holy" })).outcome, "invalid_spec");
  assert.equal((await set(id("Ownerone"), { spec: "" })).outcome, "invalid_spec");
  assert.deepEqual(row("Ownerone"), before);
  assert.equal(receipts(), 0);
  database.close();
});

test("a feral druid needs an explicit tank or melee role; other specs refuse a conflicting role", async () => {
  const { database, id, row, set } = fixture();
  const alt = id("Ownertwo");

  assert.equal((await set(alt, { spec: "feral" })).outcome, "needs_role");
  assert.equal((await set(alt, { spec: "feral", role: "healer" })).outcome, "invalid_role");
  assert.equal((await set(alt, { spec: "feral", role: "ranged" })).outcome, "invalid_role");
  assert.equal((await set(alt, { spec: "feral", role: "dps" })).outcome, "invalid_role");
  assert.equal((await set(alt, { spec: "balance", role: "melee" })).outcome, "invalid_role");
  assert.deepEqual(row("Ownertwo"), { class: "druid", spec: "restoration", role: "healer", is_main: 0, archived_at: null });
  assert.equal((await set(alt, { spec: "feral", role: "tank" })).outcome, "updated");
  assert.deepEqual(row("Ownertwo"), { class: "druid", spec: "feral", role: "tank", is_main: 0, archived_at: null });
  assert.equal((await set(alt, { spec: "feral", role: "melee" })).outcome, "updated", "a role-only change of a feral druid");
  assert.equal(row("Ownertwo")?.["role"], "melee");
  assert.equal((await set(alt, { spec: "balance", role: "ranged" })).outcome, "updated");
  assert.equal(row("Ownertwo")?.["role"], "ranged", "a spec with one role gets it, and the matching role is accepted");
  database.close();
});

test("a character of another member, an archived one and an unknown id are not found", async () => {
  const { database, id, row, receipts, set } = fixture();
  const before = [row("Otherone"), row("Ownerold")];

  for (const characterId of [id("Otherone"), id("Ownerold"), 999_999]) {
    assert.equal((await set(characterId, { spec: "arms" }, { version: "0000000000" })).outcome, "unknown_character");
  }

  assert.deepEqual([row("Otherone"), row("Ownerold")], before, "no change, and the archived character stays archived");
  assert.equal(receipts(), 0);
  database.close();
});

test("only an active member can change a character", async () => {
  const { database, id, row, version: read, set } = fixture();
  assert.equal((await set(id("Ownerone"), { spec: "arms" }, { actor: { member_id: "stranger" } })).outcome, "not_member");
  const version = await read(id("Ownerone"));
  database.prepare("UPDATE members SET left_at = '2026-10-01' WHERE id = 'owner'").run();
  assert.equal((await set(id("Ownerone"), { spec: "arms" }, { version })).outcome, "not_member");
  assert.equal(row("Ownerone")?.["spec"], "fury");
  database.close();
});

test("a character that changed after the read is stale, and the same values from another call are unchanged", async () => {
  const { database, id, row, version, set } = fixture();
  const main = id("Ownerone");
  const read = await version(main);

  assert.equal((await set(main, { spec: "arms" }, { version: read })).outcome, "updated");
  assert.equal((await set(main, { spec: "arms" }, { version: read })).outcome, "unchanged", "another call that wants the same values");
  assert.equal((await set(main, { spec: "protection" }, { version: read })).outcome, "stale", "the read is older than the stored spec");
  assert.equal(row("Ownerone")?.["spec"], "arms");
  database.close();
});

test("a change of the class after the read is stale even when the spec and role read the same", async () => {
  const { database, id, row, version, set } = fixture();
  const main = id("Ownerone");
  database.prepare("UPDATE characters SET spec = 'protection', role = 'tank' WHERE id = ?").run(main);
  const read = await version(main);
  database.prepare("UPDATE characters SET class = 'paladin' WHERE id = ?").run(main);

  assert.equal((await set(main, { spec: "retribution" }, { version: read })).outcome, "stale");
  assert.deepEqual(row("Ownerone"), { class: "paladin", spec: "protection", role: "tank", is_main: 1, archived_at: null });
  database.close();
});

test("a rename between the read and the write changes no row, and leaves no receipt", async () => {
  const { database, id, row, receipts, version, d1 } = fixture();
  const main = id("Ownerone");
  const read = await version(main);
  const named = () => ({ ...database.prepare("SELECT first_name, last_name, spec FROM characters WHERE id = ?").get(main) });
  let renamed = false;

  const racing = beforeFirstBatch(d1, async () => {
    renamed = true;
    await d1.prepare("UPDATE characters SET first_name = 'Renamed', last_name = 'Hero' WHERE id = ?").bind(main).run();
  });

  const result = await createMemberCommandsData(racing).characterSpecSet(OWNER, { characterId: main, spec: "arms", expectedVersion: read, now: NOW, call: { requestId: "run-1", callId: "rename", arguments: "{}" } });

  assert.equal(renamed, true);
  assert.equal(result.outcome, "stale");
  assert.deepEqual({ first: result.character?.firstName, last: result.character?.lastName, spec: result.character?.spec }, { first: "Renamed", last: "Hero", spec: "fury" });
  assert.deepEqual(named(), { first_name: "Renamed", last_name: "Hero", spec: "fury" }, "no change");
  assert.equal(receipts(), 0, "no receipt");
  assert.equal(row("Renamed")?.["spec"], "fury");
  database.close();
});

test("a rename after the read makes the read stale", async () => {
  const { database, id, version, set } = fixture();
  const main = id("Ownerone");
  const read = await version(main);
  database.prepare("UPDATE characters SET first_name = 'Renamed' WHERE id = ?").run(main);

  assert.equal((await set(main, { spec: "arms" }, { version: read })).outcome, "stale");
  assert.equal(database.prepare("SELECT spec FROM characters WHERE id = ?").get(main)?.["spec"], "fury");
  database.close();
});

test("a change between the check and the write changes no row", async () => {
  const { database, id, row, receipts, version, d1 } = fixture();
  const main = id("Ownerone");
  const read = await version(main);
  let raced = false;

  const racing = beforeFirstBatch(d1, async () => {
    raced = true;
    await d1.prepare("UPDATE characters SET spec = 'arms' WHERE id = ?").bind(main).run();
  });

  const result = await createMemberCommandsData(racing).characterSpecSet(OWNER, { characterId: main, spec: "protection", expectedVersion: read, now: NOW, call: { requestId: "run-1", callId: "race", arguments: "{}" } });

  assert.equal(raced, true);
  assert.equal(result.outcome, "stale");
  assert.equal(result.character?.spec, "arms");
  assert.equal(row("Ownerone")?.["spec"], "arms");
  assert.equal(receipts(), 0, "a lost write leaves no receipt");
  database.close();
});

test("a change of the main spec retires old Discord role choices; a change of an alt keeps them", async () => {
  const { database, id, set } = fixture();
  database.prepare("INSERT INTO member_discord_role_overrides (member_id, role_id, mode, set_by, set_at) VALUES ('owner', '123', 'give', 'other', '2026-10-01')").run();
  const count = () => Number(database.prepare("SELECT COUNT(*) AS n FROM member_discord_role_overrides").get()?.["n"]);

  assert.equal((await set(id("Ownertwo"), { spec: "balance" })).outcome, "updated");
  assert.equal(count(), 1, "an alt write keeps the choices");
  assert.equal((await set(id("Ownerone"), { spec: "arms" })).outcome, "updated");
  assert.equal(count(), 0, "a main write uses the same transaction rule as the command");
  database.close();
});

test("a character with no class yet gets no spec", async () => {
  const { database, set } = fixture();
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES ('other', 'Blank', 'Main', '', '', 'melee', 0)").run();
  const blank = Number(database.prepare("SELECT id FROM characters WHERE first_name = 'Blank'").get()?.["id"]);

  assert.equal((await set(blank, { spec: "arms" }, { actor: { member_id: "other" } })).outcome, "invalid_class");
  database.close();
});

test("a spec stored with capital letters is read as the same spec and updated from its stored text", async () => {
  const { database, id, row, set } = fixture();
  database.prepare("UPDATE characters SET class = 'Warrior', spec = 'Fury' WHERE first_name = 'Ownerone'").run();
  const main = id("Ownerone");

  assert.equal((await set(main, { spec: "FURY" })).outcome, "unchanged");
  assert.equal((await set(main, { spec: "arms" })).outcome, "updated");
  assert.deepEqual(row("Ownerone"), { class: "Warrior", spec: "arms", role: "melee", is_main: 1, archived_at: null });
  database.close();
});

test("a saved call returns its own result after the character changed back (Fury, Arms, Fury, replay)", async () => {
  const { database, id, row, receipts, version, set } = fixture();
  const main = id("Ownerone");
  const first = await set(main, { spec: "arms" }, { callId: "call-a" });
  assert.equal(first.outcome, "updated");
  assert.equal((await set(main, { spec: "fury" }, { callId: "call-b" })).outcome, "updated");
  assert.equal(row("Ownerone")?.["spec"], "fury");

  const replay = await set(main, { spec: "arms" }, { callId: "call-a", version: await version(main) });

  assert.deepEqual(replay, first, "the saved result, not a new change");
  assert.equal(row("Ownerone")?.["spec"], "fury", "the character is not changed again");
  assert.equal(receipts(), 2);
  database.close();
});

test("the same call ID with other arguments or another caller changes nothing and uses no receipt", async () => {
  const { database, id, row, receipts, set } = fixture();
  const main = id("Ownerone");
  const first = await set(main, { spec: "arms" }, { callId: "call-a" });
  assert.equal(first.outcome, "updated");

  assert.equal((await set(main, { spec: "protection" }, { callId: "call-a" })).outcome, "call_mismatch", "other arguments");
  assert.equal((await set(id("Otherone"), { spec: "discipline" }, { callId: "call-a", actor: { member_id: "other" } })).outcome, "call_mismatch", "another caller");
  assert.equal((await set(main, { spec: "arms" }, { callId: "call-a" })).outcome, "updated", "the exact same call is replayed");
  assert.equal(row("Ownerone")?.["spec"], "arms");
  assert.equal(row("Otherone")?.["spec"], "holy");
  assert.equal(receipts(), 1);
  database.close();
});

test("the result of a save is the committed snapshot, not a read after the commit", async () => {
  const { database, id, row, version, d1 } = fixture();
  const main = id("Ownerone");
  const read = await version(main);

  const racing: D1Database = {
    prepare: query => d1.prepare(query),
    batch: async statements => {
      const results = await d1.batch?.(statements) ?? [];
      await d1.prepare("UPDATE characters SET spec = 'protection', role = 'tank' WHERE id = ?").bind(main).run();

      return results;
    },
  };

  const result = await createMemberCommandsData(racing).characterSpecSet(OWNER, {
    characterId: main, spec: "arms", expectedVersion: read, now: NOW,
    call: { requestId: "run-1", callId: "snapshot", arguments: "{}" },
  });

  assert.equal(result.outcome, "updated");
  assert.deepEqual({ spec: result.character?.spec, role: result.character?.role }, { spec: "arms", role: "melee" });
  assert.deepEqual(result.previous, { spec: "fury", role: "melee" });
  assert.equal(row("Ownerone")?.["spec"], "protection", "the later state is separate");
  database.close();
});

test("a lost reply after the commit returns the saved result", async () => {
  const { database, id, row, receipts, version, set, d1 } = fixture();
  const main = id("Ownerone");
  const read = await version(main);

  const lossy: D1Database = {
    prepare: query => d1.prepare(query),
    batch: async statements => {
      await d1.batch?.(statements);
      throw new Error("The reply was lost.");
    },
  };

  const first = await set(main, { spec: "arms" }, { callId: "lost", version: read, data: createMemberCommandsData(lossy) });
  assert.equal(first.outcome, "updated", "the receipt shows that the change was committed");
  assert.equal(row("Ownerone")?.["spec"], "arms");
  const again = await set(main, { spec: "arms" }, { callId: "lost", version: read });

  assert.deepEqual(again, first);
  assert.equal(receipts(), 1);
  database.close();
});

test("the change and its receipt are one transaction", async () => {
  const { database, id, row, receipts, set } = fixture();
  const main = id("Ownerone");
  database.exec("CREATE TRIGGER fail_change BEFORE UPDATE ON characters BEGIN SELECT RAISE(ABORT, 'change unavailable'); END");

  await assert.rejects(set(main, { spec: "arms" }, { callId: "atomic" }), /change unavailable/u);
  assert.equal(row("Ownerone")?.["spec"], "fury", "no change");
  assert.equal(receipts(), 0, "and no receipt");

  database.exec("DROP TRIGGER fail_change");
  assert.equal((await set(main, { spec: "arms" }, { callId: "atomic" })).outcome, "updated", "the same call applies once the write works");
  assert.equal(row("Ownerone")?.["spec"], "arms");
  assert.equal(receipts(), 1);
  database.close();
});

test("a call with the same ID that saves first wins, and the second call returns its result", async () => {
  const { database, id, row, receipts, version, d1 } = fixture();
  const main = id("Ownerone");
  const read = await version(main);
  const call = { requestId: "run-1", callId: "twin", arguments: "{}" };
  const input = { characterId: main, spec: "arms", expectedVersion: read, now: NOW, call };
  const winner = createMemberCommandsData(d1);
  const firsts: CharacterSpecResult[] = [];

  const racing = beforeFirstBatch(d1, async () => {
    firsts.push(await winner.characterSpecSet(OWNER, input));
  });

  const second = await createMemberCommandsData(racing).characterSpecSet(OWNER, input);

  assert.equal(firsts[0]?.outcome, "updated");
  assert.deepEqual(second, firsts[0]);
  assert.equal(row("Ownerone")?.["spec"], "arms");
  assert.equal(receipts(), 1);
  database.close();
});

test("must fail: the main's spec and role lock 30 minutes before the raid start, when its records freeze", async () => {
  const { database, data } = fixture();

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-10-29T11:00:00.000Z', '2026-10-29T13:00:00.000Z', 'Test', 10, 'planned')").run();
  const change = (now: string) => data.characterAdd(OWNER, { firstName: "Ownerone", lastName: "Main", className: "warrior", spec: "arms", role: "melee", now });

  assert.equal((await change("2026-10-29T10:29:59.000Z")).outcome, "updated", "more than 30 minutes before the start");
  assert.equal((await data.characterAdd(OWNER, { firstName: "Ownerone", lastName: "Main", className: "warrior", spec: "fury", role: "melee", now: "2026-10-29T10:30:00.000Z" })).outcome, "locked", "from the freeze, before the start");
  database.close();
});

test("rule 22: an optional run does not lock the main's spec and role, also with a collecting settlement", async () => {
  const { database, data } = fixture();

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional) VALUES (1, '2026-10-29T11:00:00.000Z', '2026-10-29T13:00:00.000Z', 'Test', 10, 'planned', 1)").run();
  database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at) VALUES (1, 'collecting', '2026-10-29T13:00:00.000Z', '2026-10-29T13:00:00.000Z')").run();
  assert.equal((await data.characterAdd(OWNER, { firstName: "Ownerone", lastName: "Main", className: "warrior", spec: "arms", role: "melee", now: "2026-10-29T12:00:00.000Z" })).outcome, "updated", "during the optional run");
  assert.equal((await data.characterAdd(OWNER, { firstName: "Ownerone", lastName: "Main", className: "warrior", spec: "fury", role: "melee", now: "2026-10-29T20:00:00.000Z" })).outcome, "updated", "while its settlement still collects");
  database.close();
});

test("the main's spec and role lock from the raid start until its loot is settled; an alt, a cancelled raid and the time after the settlement do not lock", async () => {
  const { database, data, id, row, receipts, set } = fixture();
  const raid = database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (?, ?, ?, 'Test', 10, ?)");

  raid.run(1, "2026-10-29T11:00:00.000Z", "2026-10-29T13:00:00.000Z", "planned");
  const main = row("Ownerone");

  assert.equal((await set(id("Ownerone"), { spec: "arms" })).outcome, "locked", "a chat spec change of the main");
  assert.equal((await data.characterAdd(OWNER, { firstName: "Ownerone", lastName: "Main", className: "warrior", spec: "protection", role: "tank", now: NOW })).outcome, "locked", "/me character set on the main");
  assert.equal((await data.characterMain(OWNER, { firstName: "Ownertwo", lastName: "Alt", now: NOW })).outcome, "locked", "a new main");
  assert.equal((await data.characterRemove(OWNER, { firstName: "Ownerone", lastName: "Main", now: NOW })).outcome, "locked", "removing the main");
  assert.deepEqual(row("Ownerone"), main, "nothing changed");
  assert.equal(receipts(), 0);

  assert.equal((await data.characterAdd(OWNER, { firstName: "Ownerone", lastName: "Main", className: "warrior", spec: "fury", role: "melee", now: NOW })).outcome, "updated", "the same values are no change");
  assert.equal((await set(id("Ownertwo"), { spec: "balance" })).outcome, "updated", "an alt is not locked");

  assert.equal((await data.characterAdd(OWNER, { firstName: "Ownerone", lastName: "Main", className: "warrior", spec: "arms", role: "melee", now: "2026-10-29T13:00:00.000Z" })).outcome, "locked", "after the end, before the settlement deadline");
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-10-28T11:00:00.000Z', '2026-10-28T13:00:00.000Z', 'Old', 10, 'done')").run();
  database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at) VALUES (2, 'collecting', '2026-10-28T13:00:00.000Z', '2026-10-28T13:00:00.000Z')").run();
  assert.equal((await data.characterAdd(OWNER, { firstName: "Ownerone", lastName: "Main", className: "warrior", spec: "arms", role: "melee", now: "2026-10-29T20:00:00.000Z" })).outcome, "locked", "an older raid whose settlement still collects");
  database.prepare("UPDATE addon_raid_settlements SET state = 'settled', settled_at = '2026-10-29T20:00:00.000Z' WHERE raid_id = 2").run();

  assert.equal((await data.characterAdd(OWNER, { firstName: "Ownerone", lastName: "Main", className: "warrior", spec: "arms", role: "melee", now: "2026-10-29T20:00:00.000Z" })).outcome, "updated");

  database.prepare("UPDATE raids SET status = 'cancelled'").run();
  assert.equal((await set(id("Ownerone"), { spec: "protection" })).outcome, "updated", "a cancelled raid locks nothing");
  database.close();
});

test("leased characterSpecSet guards all writes on running state, lease owner, and SQL execution time", async t => {
  const { database, d1, id, row, lines, receipts, version } = fixture();
  t.after(() => database.close());

  let clockMs = Date.parse(NOW);

  database.function("unixepoch", (time, modifier) => {
    assert.equal(time, "now");
    assert.equal(modifier, "subsec");

    return clockMs / 1_000;
  });

  const main = id("Ownerone");
  const leaseUntil = "2026-10-29T12:02:00.000Z";
  database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES ('run-1', 'runner', 'c:owner', 'running', 'worker-a', ?, ?)")
    .run(leaseUntil, NOW);
  database.prepare("INSERT INTO member_discord_role_overrides (member_id, role_id, mode, set_by, set_at) VALUES ('owner', '123', 'give', 'other', '2026-10-01')").run();
  const overrides = () => Number(database.prepare("SELECT COUNT(*) AS n FROM member_discord_role_overrides").get()?.["n"]);
  const read = await version(main);
  const data = createMemberCommandsData(d1);

  for (const [callId, owner, at, clock] of [
    ["blank-owner", "   ", NOW, NOW],
    ["bad-at", "worker-a", "not-a-date", NOW],
    ["wrong-owner", "worker-b", NOW, NOW],
    ["clock-expired", "worker-a", NOW, leaseUntil],
    ["at-expired", "worker-a", leaseUntil, NOW],
  ] as const) {
    clockMs = Date.parse(clock);

    const result = await data.characterSpecSet(OWNER, {
      characterId: main, spec: "arms", expectedVersion: read, now: NOW,
      call: { requestId: "run-1", callId, arguments: "{}" },
      runLease: { owner, at },
    });

    assert.equal(result.outcome, "lease_lost", callId);
  }

  assert.equal(row("Ownerone")?.["spec"], "fury");
  assert.equal(receipts(), 0);
  assert.equal(overrides(), 1);

  assert.equal((await data.characterSpecSet(OWNER, {
    characterId: main, spec: "arms", expectedVersion: read, now: NOW,
    call: { requestId: "run-1", callId: "leased-ok", arguments: "{}" },
    runLease: { owner: "worker-a", at: NOW },
  })).outcome, "updated");
  assert.equal(row("Ownerone")?.["spec"], "arms");
  assert.equal(receipts(), 1);
  assert.equal(overrides(), 0);
  assert.deepEqual(lines(), [], "a spec save writes no bot log line");
});
