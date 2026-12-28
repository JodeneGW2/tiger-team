import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { RosterNameStore } from "../src/stores/roster-name-store.ts";
import { foldName } from "@tiger/core/name-fold";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { managedRoles, runRoleReconciliation } from "../src/role-reconciliation.ts";
import { loadNicknameEvidence, stillVerified, verifiedMainName } from "../src/verified-nickname.ts";
import { run } from "./run-effect.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { CLASS_IDS, RAID_IDS, MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-12-13T12:00:00.000Z";

const runPass = (env: Parameters<typeof runRoleReconciliation>[0] & { readonly DB: D1Database }, now: string, transport: typeof fetch, clock = () => Date.parse(now)) =>
  run(env.DB, runRoleReconciliation(env, now, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), clock));

const NOW_SECONDS = Date.parse(NOW) / 1000;

const MEMBER = "400000000000000003";

const OTHER = "400000000000000004";

const OFFICER = "400000000000000009";

const decodeNickBody = Schema.decodeUnknownSync(Schema.Struct({ nick: Schema.String }));

const pass = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

function setup(t: TestContext, main = "Kael Stone") {
  const opened = openMigratedDatabase();
  const { database } = opened;
  t.after(() => database.close());
  const [first = "", last = ""] = main.split(" ");
  const env = { ...PROD_VARS, ...MEMBER_ROLE_SETTINGS, DB: opened.d1, DISCORD_BOT_TOKEN: "test-token", DISCORD_CREW_ROLE_IDS: undefined, JOBS: { async send() {} } };
  const config = managedRoles(env);
  assert.ok(config);

  database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Kaelz', 'trial', 1, '[]', ?)").run(MEMBER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Other', 'trial', 0, '[]', ?)").run(OTHER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, founding, duties, joined_at) VALUES (?, 'Boss', 'officer', 0, '[]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'Warrior', 'protection', 'tank', 1)").run(MEMBER, first, last);
  const held = new Set([config.ranks.get("trial") ?? "", config.ranks.get("founding") ?? "", CLASS_IDS.warrior ?? "", RAID_IDS.tank ?? ""]);
  const others = new Map([[OTHER, [config.ranks.get("trial") ?? ""]], [OFFICER, [config.ranks.get("officer") ?? ""]]]);

  const see = (name: string, className: string | null = "warrior", memberId = MEMBER) => {
    database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name, class) VALUES (?, ?, ?, ?)").run(memberId, foldName(name), name, className);
  };

  const scan = (names: readonly string[], options: { readonly ago?: number; readonly revoked?: boolean; readonly outcome?: string; readonly rank?: string } = {}) => {
    database.prepare("UPDATE members SET rank = ? WHERE id = ?").run(options.rank ?? "officer", OFFICER);
    database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, revoked_at) VALUES ('d1', ?, 'hash', 'install', ?, ?)").run(OFFICER, NOW, options.revoked === true ? NOW : null);
    const at = NOW_SECONDS - (options.ago ?? 60);
    const payload = JSON.stringify({ kind: "guild_roster", guild: "Tiger Team", count: names.length, names });
    database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('i:1', 'd1', 'i', 1, 'guild_roster', ?, ?, 1, ?)").run(at, payload, NOW);
    database.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id) VALUES (1, ?, 'i:1')").run(at);
    database.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES ('i:1', ?, ?)").run(options.outcome ?? "applied", NOW);
  };

  const lines = () => database.prepare("SELECT line FROM bot_log_events WHERE key LIKE 'nickname%' ORDER BY key").all().map(row => String(row["line"]));
  const memberRow = () => database.prepare("SELECT display_name FROM members WHERE id = ?").get(MEMBER)?.["display_name"];
  const tries = () => database.prepare("SELECT nickname, outcome FROM member_nickname_sets WHERE member_id = ?").all(MEMBER).map(row => ({ ...row }));

  return { ...opened, env, held, others, see, scan, lines, memberRow, tries };
}

interface Server {
  readonly others: ReadonlyMap<string, readonly string[]>;
  nick: string | null;
  patchStatus: number;
  readonly held: Set<string>;
  readonly onRequest?: (method: string, path: string) => void;
}

function standardServer(f: ReturnType<typeof setup>): Server {
  return { nick: "Kaelz", patchStatus: 200, held: f.held, others: f.others };
}

function discord(server: Server) {
  const calls: { readonly method: string; readonly path: string; readonly body: string | null }[] = [];

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    const body = init?.body === undefined || init.body === null ? null : String(init.body);
    calls.push({ method, path, body });
    server.onRequest?.(method, path);

    const who = path.split("/")[6] ?? "";

    if (method === "GET") return Response.json(who === MEMBER ? { roles: [...server.held], nick: server.nick, user: { username: "rowan" } } : { roles: server.others.get(who) ?? [], nick: null, user: { username: who } });

    if (method === "PATCH") {
      if (server.patchStatus === 429) return Response.json({ retry_after: 600 }, { status: 429 });

      if (server.patchStatus !== 200) return new Response(null, { status: server.patchStatus });
      server.nick = decodeNickBody(JSON.parse(body ?? "{}")).nick;

      return Response.json({ nick: server.nick });
    }

    const role = path.split("/").at(-1) ?? "";

    if (method === "PUT") server.held.add(role);

    if (method === "DELETE") server.held.delete(role);

    return new Response(null, { status: 204 });
  };

  return { transport, calls, patches: () => calls.filter(call => call.method === "PATCH") };
}

test("the member's own addon name sets the nickname once and reaches the display name", async t => {
  const f = setup(t);
  f.see("Kael Stone");
  const server: Server = standardServer(f);
  const fake = discord(server);

  await runPass(f.env, NOW, fake.transport);
  assert.deepEqual(fake.patches().map(call => ({ path: call.path.split("/").slice(-2).join("/"), body: call.body })), [{ path: `members/${MEMBER}`, body: JSON.stringify({ nick: "Kael Stone" }) }]);
  assert.equal(server.nick, "Kael Stone");
  assert.equal(f.memberRow(), "Kael Stone");
  assert.deepEqual(f.tries(), [{ nickname: "Kael Stone", outcome: "set" }]);
  assert.deepEqual(f.lines(), []);

  await runPass(f.env, pass(5), fake.transport);
  await runPass(f.env, pass(10), fake.transport);
  assert.equal(fake.patches().length, 1, "a nickname that is right is not written again");
});

test("a member with no nickname gets one, and a styled nickname becomes the game's text", async t => {
  const f = setup(t);
  f.see("Kael Stone");
  const bare: Server = { nick: null, patchStatus: 200, held: f.held, others: f.others };
  await runPass(f.env, NOW, discord(bare).transport);
  assert.equal(bare.nick, "Kael Stone");

  f.database.prepare("DELETE FROM member_nickname_sets").run();
  const styled: Server = { nick: "𝔎𝔞𝔢𝔩 𝔖𝔱𝔬𝔫𝔢", patchStatus: 200, held: f.held, others: f.others };
  await runPass(f.env, pass(5), discord(styled).transport);
  assert.equal(styled.nick, "Kael Stone");
});

test("a fresh roster scan of an officer sets the nickname when the member's addon has not reported the main", async t => {
  const f = setup(t);
  f.scan(["Kael Stone", "Oak", "Other Person"]);
  const server: Server = standardServer(f);
  const fake = discord(server);

  await runPass(f.env, NOW, fake.transport);
  assert.equal(server.nick, "Kael Stone");
  assert.equal(fake.patches().length, 1);
});

test("a scan that is old, not accepted, from a revoked device or from a member who is no officer verifies nothing", async t => {
  for (const options of [{ ago: 13 * 3600 }, { outcome: "stale" }, { revoked: true }, { rank: "raider" }]) {
    const f = setup(t);
    f.scan(["Kael Stone", "Oak"], options);
    const server: Server = standardServer(f);
    const fake = discord(server);

    await runPass(f.env, NOW, fake.transport);
    assert.equal(fake.patches().length, 0, JSON.stringify(options));
    assert.deepEqual(f.lines(), []);
  }
});

test("a roster scan that names the character twice, or only by its first name, verifies nothing", async t => {
  for (const names of [["Kael Stone", "Kael Stóne", "Oak"], ["Kael", "Oak"], ["kael stone"]]) {
    const f = setup(t);
    f.scan(names);
    const server: Server = standardServer(f);
    const fake = discord(server);

    await runPass(f.env, NOW, fake.transport);
    assert.equal(fake.patches().length, 0, names.join(", "));
  }
});

test("evidence that does not name the exact main, or does not agree, changes no nickname", async t => {
  const cases: readonly [string, (f: ReturnType<typeof setup>) => void][] = [
    ["a first name only", f => f.see("Kael")],
    ["another name", f => f.see("Kael Stoneheart")],
    ["a name with odd capitals", f => f.see("kael stone")],
    ["a class that is not the main's class", f => f.see("Kael Stone", "mage")],
    ["the addon of another member saw the name", f => { f.see("Kael Stone"); f.see("Kael Stone", "warrior", OTHER); }],
    ["another member has an active character with that name", f => { f.see("Kael Stone"); f.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Kael', 'Stone', 'Warrior', 'fury', 'melee', 0)").run(OTHER); }],
    ["a newer guild scan has a different surname", f => { f.see("Kael Stone"); f.scan(["Kael Brook"]); }],
    ["the scan differs only by case", f => { f.see("Kael Stone"); f.scan(["Kael stone"]); }],
    ["the scan writes the name another way", f => { f.see("Kael Stone"); f.scan(["Kael Stóne"]); }],
    ["the member has no main", f => { f.see("Kael Stone"); f.database.prepare("UPDATE characters SET is_main = 0").run(); }],
    ["the member left", f => { f.see("Kael Stone"); f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, MEMBER); }],
  ];

  for (const [label, arrange] of cases) {
    const f = setup(t);
    arrange(f);
    const server: Server = standardServer(f);
    const fake = discord(server);

    await runPass(f.env, NOW, fake.transport);
    assert.equal(fake.patches().length, 0, label);
    assert.equal(server.nick, "Kaelz", label);
  }
});

test("an unverified name changes no nickname and writes no line", async t => {
  const f = setup(t);
  const fake = discord(standardServer(f));

  await runPass(f.env, NOW, fake.transport);
  await runPass(f.env, pass(5), fake.transport);
  assert.equal(fake.patches().length, 0);
  assert.deepEqual(f.lines(), []);
  assert.equal(f.memberRow(), "Kaelz");
});

test("A Discord refusal delays the same name, and keeps the roles", async t => {
  const f = setup(t);
  f.see("Kael Stone");
  f.held.clear();
  const server: Server = { nick: "Kaelz", patchStatus: 403, held: f.held, others: f.others };
  const fake = discord(server);

  await runPass(f.env, NOW, fake.transport);
  await runPass(f.env, pass(5), fake.transport);
  await runPass(f.env, pass(10), fake.transport);
  assert.equal(fake.patches().length, 1, "no repeat after a refusal");
  assert.equal(f.held.size, 4, "the roles are fixed in the same pass");
  assert.deepEqual(f.tries(), [{ nickname: "Kael Stone", outcome: "refused" }]);
  assert.equal(f.memberRow(), "Kaelz", "the display name follows only a nickname that was set");
  assert.deepEqual(f.lines(), ["• Nickname not set: Discord refused Kael Stone for Kaelz."], "one line for the refusal");

  f.database.prepare("UPDATE characters SET first_name = 'Kaela'").run();
  f.see("Kaela Stone");
  server.patchStatus = 200;
  await runPass(f.env, pass(15), fake.transport);
  assert.equal(server.nick, "Kaela Stone", "a new verified name gets a new try");
});

test("a rate limit on the nickname keeps the role fixes and tries again after the pause", async t => {
  const f = setup(t);
  f.see("Kael Stone");
  f.held.clear();
  const server: Server = { nick: "Kaelz", patchStatus: 429, held: f.held, others: f.others };
  const fake = discord(server);
  let clock = Date.parse(NOW);

  await runPass(f.env, NOW, fake.transport, () => clock);
  assert.equal(f.held.size, 4, "the roles were fixed before the nickname");
  assert.equal(f.database.prepare("SELECT retry_at FROM member_reconciliation").get()?.["retry_at"], clock + 600_000);
  assert.deepEqual(f.tries(), [], "a rate limit is not a refusal");

  server.patchStatus = 200;
  clock += 300_000;
  await runPass(f.env, pass(5), fake.transport, () => clock);
  assert.equal(fake.patches().length, 1, "still paused");
  clock += 300_000;
  await runPass(f.env, pass(10), fake.transport, () => clock);
  assert.equal(server.nick, "Kael Stone");
  assert.equal(fake.patches().length, 2);
});

test("evidence that goes away before the write stops the change", async t => {
  const f = setup(t);
  f.see("Kael Stone");
  f.held.clear();
  const server: Server = { nick: "Kaelz", patchStatus: 200, held: f.held, others: f.others, onRequest: (method) => { if (method === "PUT") f.database.prepare("DELETE FROM addon_seen_characters").run(); } };
  const fake = discord(server);

  await runPass(f.env, NOW, fake.transport);
  assert.equal(fake.patches().length, 0);
  assert.equal(server.nick, "Kaelz");
  assert.deepEqual(f.tries(), []);
});

test("a main or display name that changes before the write stops the change", async t => {
  for (const change of ["UPDATE characters SET first_name = 'Kaelb'", "UPDATE members SET display_name = 'Renamed'"]) {
    const f = setup(t);
    f.see("Kael Stone");
    f.held.delete(CLASS_IDS.warrior ?? "");
    const server: Server = { nick: "Kaelz", patchStatus: 200, held: f.held, others: f.others, onRequest: (method) => { if (method === "PUT") f.database.prepare(change).run(); } };
    const fake = discord(server);

    await runPass(f.env, NOW, fake.transport);
    assert.equal(fake.patches().length, 0, change);
    assert.deepEqual(f.lines(), [], "a changed record cannot produce a stale mismatch");
  }
});

test("a member who changes the nickname back gets no immediate repeat", async t => {
  const f = setup(t);
  f.see("Kael Stone");
  const server: Server = standardServer(f);
  const fake = discord(server);

  await runPass(f.env, NOW, fake.transport);
  server.nick = "Kaelz";
  await runPass(f.env, pass(5), fake.transport);
  await runPass(f.env, pass(10), fake.transport);
  assert.equal(fake.patches().length, 1);
  assert.equal(server.nick, "Kaelz");
  assert.deepEqual(f.lines().filter(line => line.includes("mismatch")), []);
});

test("a later mismatch or restored permission lets the same verified name sync again", async t => {
  for (const status of [200, 403]) {
    const f = setup(t);
    f.see("Kael Stone");
    const server: Server = { nick: "Kaelz", patchStatus: status, held: f.held, others: f.others };
    const fake = discord(server);

    await runPass(f.env, NOW, fake.transport);
    server.nick = "Kaelz";
    server.patchStatus = 200;
    const delay = status === 200 ? 60 : 1440;
    await runPass(f.env, pass(delay - 5), fake.transport);
    assert.equal(fake.patches().length, 1);
    await runPass(f.env, pass(delay), fake.transport);
    assert.equal(server.nick, "Kael Stone");
    await runPass(f.env, pass(delay + 5), fake.transport);
    assert.equal(fake.patches().length, 2);
  }
});

test("a confirmed surname change reaches the same main, Discord and the roster display once", async t => {
  const f = setup(t, "Kael Vale");
  const main = () => f.database.prepare("SELECT id, last_name FROM characters WHERE member_id = ? AND is_main = 1").get(MEMBER);
  const id = main()?.["id"];
  f.see("Kael Stone", null);
  f.scan(["Kael Stone", "Other Person"]);
  const server: Server = { nick: "Kael Vale", patchStatus: 200, held: f.held, others: f.others };
  const fake = discord(server);

  for (const now of [NOW, pass(5)]) {
    await run(f.d1, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(now)));
    await runPass(f.env, now, fake.transport);
    assert.deepEqual({ ...main() }, { id, last_name: "Stone" });
    assert.equal(server.nick, "Kael Stone");
    assert.equal(f.memberRow(), server.nick);
    assert.equal(fake.patches().length, 1);
  }
});

test("a unique first name on a scan preserves independent full proof from the member", async t => {
  const f = setup(t);
  f.scan(["Kael", "Oak"]);
  f.see("Kael Stone");
  f.see("Kael Stone", "warrior", OTHER);
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OTHER);
  const server: Server = { nick: "Old", patchStatus: 200, held: f.held, others: f.others };
  await runPass(f.env, NOW, discord(server).transport);
  assert.equal(server.nick, "Kael Stone");
});

test("daily retries do not repeat the same Discord refusal in the log", async t => {
  const f = setup(t);
  f.see("Kael Stone");
  const fake = discord({ nick: "Old", patchStatus: 403, held: f.held, others: f.others });

  for (const minutes of [0, 1441, 2882]) await runPass(f.env, pass(minutes), fake.transport);
  assert.equal(fake.patches().length, 3);
  assert.equal(f.lines().filter(line => line.includes("Nickname not set")).length, 1);
});

test("conflicting same-first personal reports do not revert a nickname without a fresh unambiguous full scan", async t => {
  const cases: readonly [string, (f: ReturnType<typeof setup>) => void][] = [
    ["expired scan lists only the new surname", f => f.scan(["Birch Moss", "Oak"], { ago: 12 * 3600 + 1 })],
    ["expired scan lists the stored main", f => f.scan(["Birch Vale", "Oak"], { ago: 12 * 3600 + 1 })],
    ["no guild scan is on record", () => undefined],
    ["fresh scan lists only the new surname", f => f.scan(["Birch Moss", "Oak"])],
    ["fresh scan lists only the bare first name", f => f.scan(["Birch", "Oak"])],
    ["fresh scan lists the stored main ambiguously", f => f.scan(["Birch Vale", "Birch Vále", "Oak"])],
  ];

  for (const [label, arrange] of cases) {
    const f = setup(t, "Birch Vale");
    f.see("Birch Vale");
    f.see("Birch Moss");
    f.see("Birch Lake", null);
    arrange(f);
    const server: Server = { nick: "Birch Moss", patchStatus: 200, held: f.held, others: f.others };
    const fake = discord(server);

    await runPass(f.env, NOW, fake.transport);
    assert.equal(fake.patches().length, 0, label);
    assert.equal(server.nick, "Birch Moss", label);
    assert.deepEqual(f.tries(), [], label);
    assert.equal(f.memberRow(), "Kaelz", label);
    assert.deepEqual(f.lines(), [], label);
  }
});

test("a fresh unambiguous full scan still sets the nickname despite conflicting same-first personal reports", async t => {
  for (const [main, nick, scanned] of [
    ["Birch Vale", "Old", ["Birch Vale", "Oak"]],
    ["Birch Moss", "Birch Vale", ["Birch Moss", "Oak"]],
  ] as const) {
    const f = setup(t, main);
    f.see("Birch Vale");
    f.see("Birch Moss");
    f.see("Birch Lake", null);
    f.scan(scanned);
    const server: Server = { nick, patchStatus: 200, held: f.held, others: f.others };
    const fake = discord(server);

    await runPass(f.env, NOW, fake.transport);
    assert.equal(fake.patches().length, 1, main);
    assert.equal(server.nick, main, main);
    assert.equal(f.memberRow(), main, main);
  }
});

test("unrelated alts, bare first-name reports, and other members' same-first reports do not block an own report", async t => {
  const f = setup(t, "Birch Vale");
  f.see("Birch Vale");
  f.see("Birch", null);
  f.see("Ash Moss");
  f.see("Birch Oak", "mage", OTHER);
  const server: Server = { nick: "Old", patchStatus: 200, held: f.held, others: f.others };
  const fake = discord(server);

  await runPass(f.env, NOW, fake.transport);
  assert.equal(fake.patches().length, 1);
  assert.equal(server.nick, "Birch Vale");
});

test("a conflicting same-first personal report or scan loss before the write stops the nickname change", async t => {
  const conflicted = setup(t, "Birch Vale");
  conflicted.see("Birch Vale");
  conflicted.held.delete(CLASS_IDS.warrior ?? "");
  let added = false;

  const conflictServer: Server = {
    nick: "Birch Moss",
    patchStatus: 200,
    held: conflicted.held,
    others: conflicted.others,
    onRequest: (method) => {
      if (method === "PUT" && !added) {
        added = true;
        conflicted.see("Birch Moss");
      }
    },
  };

  const conflictFake = discord(conflictServer);
  await runPass(conflicted.env, NOW, conflictFake.transport);
  assert.equal(conflictFake.patches().length, 0, "recheck stops write after a conflicting personal report arrives");
  assert.equal(conflictServer.nick, "Birch Moss");
  assert.deepEqual(conflicted.tries(), []);

  const revoked = setup(t, "Birch Vale");
  revoked.see("Birch Vale");
  revoked.see("Birch Moss");
  revoked.see("Birch Lake", null);
  revoked.scan(["Birch Vale", "Oak"]);
  revoked.held.delete(CLASS_IDS.warrior ?? "");

  const revokedServer: Server = {
    nick: "Birch Moss",
    patchStatus: 200,
    held: revoked.held,
    others: revoked.others,
    onRequest: (method) => {
      if (method === "PUT") revoked.database.prepare("UPDATE addon_devices SET revoked_at = ? WHERE id = 'd1'").run(NOW);
    },
  };

  const revokedFake = discord(revokedServer);
  await runPass(revoked.env, NOW, revokedFake.transport);
  assert.equal(revokedFake.patches().length, 0, "recheck stops write when the fresh scan loses trust");
  assert.equal(revokedServer.nick, "Birch Moss");
  assert.deepEqual(revoked.tries(), []);
});

test("a scan that expires during a role update cannot authorize a nickname change", async t => {
  const boundary = setup(t, "Birch Vale");
  boundary.see("Birch Vale");
  boundary.see("Birch Moss");
  boundary.see("Birch Lake", null);
  boundary.scan(["Birch Vale", "Oak"], { ago: 12 * 3600 });
  boundary.held.delete(CLASS_IDS.warrior ?? "");
  let clock = Date.parse(NOW);

  const server: Server = {
    nick: "Birch Moss",
    patchStatus: 200,
    held: boundary.held,
    others: boundary.others,
    onRequest: method => {
      if (method === "PUT") clock += 1000;
    },
  };

  const fake = discord(server);
  await runPass(boundary.env, NOW, fake.transport, () => clock);
  assert.ok(clock > Date.parse(NOW));
  assert.equal(fake.patches().length, 0);
  assert.equal(server.nick, "Birch Moss");
  assert.deepEqual(boundary.tries(), []);
  const proof = await run(boundary.d1, loadNicknameEvidence(NOW));
  assert.equal(verifiedMainName(MEMBER, proof), "Birch Vale");
  assert.equal(await run(boundary.d1, stillVerified(MEMBER, "Birch Vale", proof, NOW)), true);
  assert.equal(await run(boundary.d1, stillVerified(MEMBER, "Birch Vale", proof, "2026-12-13T12:00:01.000Z")), false, "expired scan fails recheck");
});
