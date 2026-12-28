import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { processRaidCommandJob } from "../src/raid-commands.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { signCommandId } from "../src/command-context.ts";
import { audience, handleBountyCommand, prepareBountyComponent, needKey, planGroups, runBountyBoard, type BountyEnv } from "../src/bounty-board.ts";
import { createDiscordGlobalLimit, DiscordHttpError, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runPrepared } from "./run-effect.ts";

const SECRET = "test-form-secret-at-least-32-chars!";

const NOW = "2026-12-12T18:00:00.000Z";

const LFG = "820000000000000005";

const OFFICER = "300000000000000001";

const TRIAL_A = "300000000000000002";

const TRIAL_B = "300000000000000003";

const TRIAL_C = "300000000000000004";

const TRIAL_D = "300000000000000005";

const NEW_MEMBER = "300000000000000006";

const OLD_RAIDER = "300000000000000007";

const LEFT = "300000000000000008";

const TANK = "300000000000000009";

const TANK_TWO = "300000000000000010";

const HEALER = "300000000000000011";

const reply = Schema.Struct({ type: Schema.Finite, data: looseStruct({ content: Schema.optional(Schema.String), components: Schema.optional(Schema.Array(Schema.Unknown)), flags: Schema.optional(Schema.Finite) }) });

function setup(extra: Partial<BountyEnv> = {}) {
  const opened = openMigratedDatabase();
  const sent: string[] = [];
  const insert = opened.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)");

  insert.run(OFFICER, "Officer", "officer", "2026-01-01T00:00:00Z", null);
  insert.run(TRIAL_A, "Alpha", "trial", "2026-11-01T00:00:00Z", null);
  insert.run(TRIAL_B, "Bravo", "trial", "2026-12-10T00:00:00Z", null);
  insert.run(TRIAL_C, "Charlie", "trial", "2026-12-11T00:00:00Z", null);
  insert.run(TRIAL_D, "Delta", "trial", "2026-12-11T00:00:00Z", null);
  insert.run(NEW_MEMBER, "Echo", "member", "2026-12-05T00:00:00Z", null);
  insert.run(OLD_RAIDER, "Foxtrot", "raider", "2026-06-01T00:00:00Z", null);
  insert.run(LEFT, "Golf", "trial", "2026-12-08T00:00:00Z", "2026-12-09T00:00:00Z");
  insert.run(TANK, "Hotel", "raider", "2026-06-01T00:00:00Z", null);
  insert.run(TANK_TWO, "India", "raider", "2026-06-01T00:00:00Z", null);
  insert.run(HEALER, "Juliet", "raider", "2026-06-01T00:00:00Z", null);

  const character = opened.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Test', 'warrior', 'x', ?, 1)");

  character.run(TANK, "Tankone", "tank");
  character.run(TANK_TWO, "Tanktwo", "tank");
  character.run(HEALER, "Healone", "healer");

  const requests: { readonly url: string; readonly body: string }[] = [];

  const transport: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), body: String(init?.body ?? "") });

    return new Response("{}", { status: 200 });
  };

  const db: D1Database = opened.d1;
  const env = { DB: db, JOBS: { async send(input: { readonly id: string }) { sent.push(input.id); } }, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "t", FORM_SECRET: SECRET, DISCORD_LFG_CHANNEL_ID: LFG, ...extra };

  return { ...opened, env, sent, requests, transport };
}

type Setup = ReturnType<typeof setup>;

async function press(setupValue: Setup, actor: string, action: string, reference: string, type: 3 | 5 = 3, values: Record<string, string> = {}, now = NOW) {
  const customId = await signCommandId("bounty", action, reference, SECRET);
  const input = { id: "i", type, actorId: actor, token: "t", channelId: null, customId, values: new Map(Object.entries(values)), selectedValues: [], messageId: null };
  const response = await runPrepared(setupValue.env, prepareBountyComponent(input, { env: setupValue.env, now, transport: withDiscordGlobalLimit(setupValue.transport, createDiscordGlobalLimit()) }));

  return response === null ? null : Schema.decodeUnknownSync(reply)(await response.json());
}

async function save(setupValue: Setup, actor: string, goals: readonly string[], character = "Recruit") {
  return press(setupValue, actor, "save", "form", 5, { character, goal_one: goals[0] ?? "", goal_two: goals[1] ?? "" });
}

function jobIds(setupValue: Setup): string[] {
  return setupValue.database.prepare("SELECT id FROM jobs ORDER BY id").all().map(row => Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(row).id);
}

function jobPayload(setupValue: Setup, id: string): { readonly channel_id?: string; readonly recipient_id?: string; readonly message: { readonly content: string; readonly components?: readonly { readonly components: readonly { readonly label: string; readonly disabled?: boolean }[] }[]; readonly allowed_mentions: { readonly parse: readonly string[] } } } {
  const row = Schema.decodeUnknownSync(Schema.Struct({ payload: Schema.String }))(setupValue.database.prepare("SELECT payload FROM jobs WHERE id = ?").get(id));

  return JSON.parse(row.payload);
}

function runIds(setupValue: Setup): string[] {
  return setupValue.database.prepare("SELECT id FROM bounty_runs ORDER BY created_at, id").all().map(row => Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(row).id);
}

test("goals match by their words, and a route groups different words for one trip", () => {
  assert.equal(needKey("UBRS — Drakkisath's blood for Onyxia"), needKey("ubrs drakkisath s BLOOD for onyxia!"));
  assert.equal(needKey("The Hand of Justice"), needKey("hand of justice"));
  assert.notEqual(needKey("BRD — Hand of Justice from Emperor Thaurissan"), needKey("UBRS — Drakkisath's blood for Onyxia"));
  assert.equal(needKey("LBRS — Warlord's Command"), needKey("LBRS — Seal of Ascension gems"));
  assert.notEqual(needKey("LBRS — Warlord's Command"), needKey("UBRS — Seal of Ascension gems"));
});

test("two recruits make a run, a third joins it, a fourth waits for the next group", () => {
  const need = (member_id: string, key = "goal") => ({ member_id, need_key: key, label: "Goal", updated_at: member_id, character: member_id });

  assert.deepEqual(planGroups([need("a")], []).groups, []);
  assert.deepEqual(planGroups([need("a"), need("b")], []).groups.map(group => group.length), [2]);
  assert.deepEqual(planGroups([need("a"), need("b"), need("c"), need("d")], []).groups.map(group => group.length), [3]);
  assert.deepEqual(planGroups([need("a"), need("b"), need("c"), need("d"), need("e")], []).groups.map(group => group.length), [3, 2]);
  assert.deepEqual(planGroups([need("a"), need("b", "other")], []).groups, []);

  const joined = planGroups([need("c"), need("d")], [{ id: "run", need_key: "goal", label: "Goal", recruits: 2 }]);

  assert.deepEqual(joined.joins.map(join => join.need.member_id), ["c"]);
  assert.deepEqual(joined.groups, []);
});

test("the audience is active trials and active members who joined in the last 14 days", async () => {
  const { database, env } = setup();

  assert.deepEqual((await run(env.DB, audience(NOW))).map(person => person.id), [TRIAL_A, TRIAL_B, TRIAL_C, TRIAL_D, NEW_MEMBER]);
  database.close();
});

test("only an officer previews, and the signed confirm queues one DM for each member, once", async () => {
  const s = setup();
  const command = { id: "c", actorId: OFFICER, token: "t", channelId: null, name: "bounty", path: ["bounty"], values: new Map(), users: {} };
  const refused = Schema.decodeUnknownSync(reply)(await (await run(s.env, handleBountyCommand({ ...command, actorId: TRIAL_A }, { env: s.env, now: NOW })))?.json());

  assert.match(refused.data.content ?? "", /Only officers/u);
  assert.deepEqual(jobIds(s), []);

  const preview = Schema.decodeUnknownSync(reply)(await (await run(s.env, handleBountyCommand(command, { env: s.env, now: NOW })))?.json());

  assert.match(preview.data.content ?? "", /Audience: 5 · Already invited: 0\n[^]+\n\n\*\*To invite now: 5\*\*\n• /u);
  assert.deepEqual(jobIds(s), [], "the preview sends nothing");

  const button = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String, label: Schema.String })) })))(preview.data.components)[0]?.components[0];

  const confirm = async (actor: string, id: string) => {
    const response = await runPrepared(s.env, prepareBountyComponent({ id: "i", type: 3, actorId: actor, token: "t", channelId: null, customId: id, values: new Map(), selectedValues: [], messageId: null }, { env: s.env, now: NOW, transport: withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit()) }));

    return Schema.decodeUnknownSync(reply)(await response?.json()).data.content ?? "";
  };

  assert.match(await confirm(TRIAL_A, button?.custom_id ?? ""), /Only officers/u);
  assert.deepEqual(jobIds(s), []);
  assert.match(await confirm(OFFICER, button?.custom_id ?? ""), /Sending 5 invites/u);
  assert.deepEqual(jobIds(s), [TRIAL_A, TRIAL_B, TRIAL_C, TRIAL_D, NEW_MEMBER].map(id => `bounty-invite:${id}`));
  assert.match(await confirm(OFFICER, button?.custom_id ?? ""), /already has an invite/u);
  assert.equal(jobIds(s).length, 5);

  const message = jobPayload(s, `bounty-invite:${TRIAL_A}`);

  assert.equal(message.recipient_id, TRIAL_A);
  assert.match(message.message.content, /character name and goal in \*\*#lfg\*\*/u);
  assert.match(message.message.content, /up to two goals/u);
  assert.doesNotMatch(message.message.content, /officers|monthly survey|\u2014/iu);
  assert.match(message.message.content, /We're happy to help!/u);
  assert.equal(message.message.content.match(/^- /gmu)?.length, 3);
  s.database.close();
});

test("a changed audience makes the old confirm button refuse", async () => {
  const s = setup();
  const command = { id: "c", actorId: OFFICER, token: "t", channelId: null, name: "bounty", path: ["bounty"], values: new Map(), users: {} };
  const preview = Schema.decodeUnknownSync(reply)(await (await run(s.env, handleBountyCommand(command, { env: s.env, now: NOW })))?.json());
  const id = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String })) })))(preview.data.components)[0]?.components[0]?.custom_id ?? "";

  s.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, TRIAL_D);

  const response = await runPrepared(s.env, prepareBountyComponent({ id: "i", type: 3, actorId: OFFICER, token: "t", channelId: null, customId: id, values: new Map(), selectedValues: [], messageId: null }, { env: s.env, now: NOW, transport: withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit()) }));

  assert.match(Schema.decodeUnknownSync(reply)(await response?.json()).data.content ?? "", /audience changed/u);
  assert.deepEqual(jobIds(s), []);
  s.database.close();
});

test("an operator campaign sends only to listed members who are still eligible, once, and never on its own", async () => {
  const s = setup();

  await run(s.env, runBountyBoard(s.env, NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  assert.deepEqual(jobIds(s), [], "the migration and the tick send nothing without a campaign");

  s.database.prepare("INSERT INTO bounty_campaigns (id, recipients, created_by, created_at) VALUES ('pilot', ?, 'operator', ?)").run(JSON.stringify([TRIAL_A, TRIAL_B, LEFT, OLD_RAIDER]), NOW);
  await run(s.env, runBountyBoard(s.env, NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  assert.deepEqual(jobIds(s), [`bounty-invite:${TRIAL_A}`, `bounty-invite:${TRIAL_B}`]);
  s.database.prepare("INSERT INTO bounty_campaigns (id, recipients, created_by, created_at) VALUES ('typo', ?, 'operator', ?)").run(JSON.stringify([TRIAL_C, "not-an-id"]), NOW);
  await run(s.env, runBountyBoard(s.env, NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  assert.equal(jobIds(s).length, 2, "a list with a bad id sends nothing");
  assert.deepEqual({ ...s.database.prepare("SELECT state, sent FROM bounty_campaigns WHERE id = 'typo'").get() }, { state: "done", sent: 0 }, "and it closes");

  s.database.prepare("INSERT INTO bounty_campaigns (id, recipients, created_by, created_at) VALUES ('second', ?, 'operator', ?)").run(JSON.stringify([TRIAL_A, TRIAL_B, TRIAL_C, LEFT, OLD_RAIDER]), NOW);
  await run(s.env, runBountyBoard(s.env, NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  await run(s.env, runBountyBoard(s.env, NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  assert.deepEqual(jobIds(s), [TRIAL_A, TRIAL_B, TRIAL_C].map(id => `bounty-invite:${id}`));
  assert.deepEqual({ ...s.database.prepare("SELECT state, sent FROM bounty_campaigns WHERE id = 'second'").get() }, { state: "done", sent: 1 }, "only the new member counts");
  s.database.close();
});

test("the form opens private, saves goals, shows what is shared, and rejects an empty form", async () => {
  const s = setup();

  assert.equal((await press(s, TRIAL_A, "open", "form"))?.type, 9);
  assert.match((await save(s, TRIAL_A, ["", ""]))?.data.content ?? "", /at least one goal/u);

  const saved = await save(s, TRIAL_A, ["UBRS — Drakkisath's blood for Onyxia", "ubrs drakkisath s blood for onyxia"]);

  assert.equal(saved?.data.flags, 64);
  assert.match(saved?.data.content ?? "", /waiting for another recruit/u);
  assert.match(saved?.data.content ?? "", /character name and goal/u);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Finite }))(s.database.prepare("SELECT COUNT(*) AS n FROM bounty_needs WHERE member_id = ?").get(TRIAL_A)).n, 1, "the same goal twice is one goal");
  assert.deepEqual(runIds(s), []);
  s.database.close();
});

test("a signed id that was changed, or a stranger, gets nothing", async () => {
  const s = setup();
  const customId = `${await signCommandId("bounty", "open", "form", SECRET)}x`;
  const response = await runPrepared(s.env, prepareBountyComponent({ id: "i", type: 3, actorId: TRIAL_A, token: "t", channelId: null, customId, values: new Map(), selectedValues: [], messageId: null }, { env: s.env, now: NOW, transport: withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit()) }));

  assert.equal(response, null);
  assert.match((await press(s, LEFT, "open", "form"))?.data.content ?? "", /current Tiger Team members/u);
  s.database.close();
});

test("two matching recruits post one run in #lfg without a ping, and each recruit gets a DM", async () => {
  const s = setup();

  await save(s, TRIAL_A, ["LBRS — Warlord's Command"], "Alphie");
  assert.deepEqual(runIds(s), []);
  await save(s, TRIAL_B, ["LBRS — Seal of Ascension gems"], "Bravo One");

  const [id = ""] = runIds(s);

  assert.equal(runIds(s).length, 1);
  const post = jobPayload(s, `bounty-run:${id}`);

  assert.equal(post.channel_id, LFG);
  assert.match(post.message.content, /^\*\*Bounty Board: LBRS: Omokk, Voone and Wyrmthalak\*\*/u);
  assert.match(post.message.content, /\*\*Recruits\*\*\n• Alphie \(LBRS — Warlord's Command\)\n• Bravo One \(LBRS — Seal of Ascension gems\)/u);
  assert.match(post.message.content, /Tank: open\nHealer: open/u);
  assert.deepEqual(post.message.allowed_mentions.parse, []);
  assert.deepEqual(post.message.components?.[0]?.components.map(button => button.label), ["Claim tank", "Claim healer", "Release my claim", "Mark done"]);

  const dm = jobPayload(s, `bounty-dm:${id}:${TRIAL_A}:created`);

  assert.equal(dm.recipient_id, TRIAL_A);
  assert.match(dm.message.content, /If you cannot see #lfg/u);

  await run(s.env, runBountyBoard(s.env, NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  assert.equal(runIds(s).length, 1, "a repeat tick makes no second run");
  assert.deepEqual(jobIds(s).filter(job => job.startsWith("bounty-run:")), [`bounty-run:${id}`]);
  s.database.close();
});

test("a third recruit joins the run, the fourth waits, and the post is edited in place with no ping", async () => {
  const s = setup();

  await save(s, TRIAL_A, ["same goal"]);
  await save(s, TRIAL_B, ["same goal"]);
  const [id = ""] = runIds(s);

  s.database.prepare("UPDATE jobs SET result_ref = ? WHERE id = ?").run(`${LFG}:910000000000000001`, `bounty-run:${id}`);
  await save(s, TRIAL_C, ["Same Goal!"]);
  await save(s, TRIAL_D, ["same goal"]);

  assert.equal(runIds(s).length, 1);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Finite }))(s.database.prepare("SELECT COUNT(*) AS n FROM bounty_run_members WHERE role = 'recruit' AND ended_at IS NULL").get()).n, 3);
  assert.match(jobPayload(s, `bounty-dm:${id}:${TRIAL_C}:joined`).message.content, /You are in a Bounty Board run/u);

  const patches = s.requests.filter(request => request.url.endsWith("/messages/910000000000000001"));

  assert.ok(patches.length >= 1, "the live post is edited");
  assert.doesNotMatch(patches.at(-1)?.body ?? "", /@here/u);
  assert.match(patches.at(-1)?.body ?? "", /• Recruit \(same goal\)\\n• Recruit \(same goal\)\\n• Recruit \(Same Goal!\)/u);

  await save(s, TRIAL_A, ["a different goal"]);
  await save(s, TRIAL_D, ["same goal"]);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Finite }))(s.database.prepare("SELECT COUNT(*) AS n FROM bounty_run_members WHERE run_id = ? AND role = 'recruit' AND ended_at IS NULL").get(id)).n, 3, "the freed place goes to the waiting fourth");
  s.database.close();
});

test("a Discord departure frees a volunteer spot and calls off a run with one recruit left", async t => {
  const s = setup();

  t.after(() => s.database.close());
  await save(s, TRIAL_A, ["goal"]);
  await save(s, TRIAL_B, ["goal"]);
  const [id = ""] = runIds(s);

  s.database.prepare("UPDATE jobs SET result_ref = ? WHERE id = ?").run(`${LFG}:910000000000000001`, `bounty-run:${id}`);
  await press(s, TANK, "tank", id);
  const archive = s.database.prepare("UPDATE members SET left_at = ? WHERE id = ?");

  archive.run(NOW, TANK);
  await run(s.env, runBountyBoard(s.env, NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  assert.match(s.requests.at(-1)?.body ?? "", /Tank: open/u);
  assert.match((await press(s, TANK_TWO, "tank", id))?.data.content ?? "", /You have the tank spot/u);

  archive.run(NOW, TRIAL_A);
  await run(s.env, runBountyBoard(s.env, NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  assert.match(s.requests.at(-1)?.body ?? "", /Run called off/u);
  assert.equal(s.database.prepare("SELECT COUNT(*) AS n FROM bounty_run_members WHERE ended_at IS NULL").get()?.["n"], 0);
  await save(s, TRIAL_C, ["goal"]);
  assert.equal(s.database.prepare("SELECT COUNT(*) AS n FROM bounty_run_members WHERE ended_at IS NULL AND member_id = ?").get(TRIAL_B)?.["n"], 1);
});

test("real tanks and healers claim, a second tank is refused, and a ready run tells its recruits once", async () => {
  const s = setup();

  await save(s, TRIAL_A, ["goal"]);
  await save(s, TRIAL_B, ["goal"]);
  const [id = ""] = runIds(s);

  assert.match((await press(s, OLD_RAIDER, "tank", id))?.data.content ?? "", /Only members with a tank character/u);
  assert.match((await press(s, TRIAL_A, "tank", id))?.data.content ?? "", /Only members with a tank character/u);
  assert.match((await press(s, TANK, "tank", id))?.data.content ?? "", /You have the tank spot/u);
  assert.match((await press(s, TANK, "tank", id))?.data.content ?? "", /already have the tank spot/u);
  assert.match((await press(s, TANK_TWO, "tank", id))?.data.content ?? "", /spot is taken/u);
  assert.match((await press(s, HEALER, "tank", id))?.data.content ?? "", /Only members with a tank/u);
  assert.deepEqual(jobIds(s).filter(job => job.endsWith(":ready")), []);

  assert.match((await press(s, HEALER, "healer", id))?.data.content ?? "", /You have the healer spot/u);
  assert.deepEqual(jobIds(s).filter(job => job.endsWith(":ready")), [TRIAL_A, TRIAL_B].map(member => `bounty-dm:${id}:${member}:ready`));
  assert.match(jobPayload(s, `bounty-dm:${id}:${TRIAL_A}:ready`).message.content, /Tank: <@300000000000000009> \(Hotel\)\nHealer: <@300000000000000011> \(Juliet\)/u);

  assert.match((await press(s, HEALER, "release", id))?.data.content ?? "", /Released/u);
  assert.match((await press(s, HEALER, "release", id))?.data.content ?? "", /no claim/u);
  assert.match((await press(s, TANK_TWO, "healer", id))?.data.content ?? "", /Only members with a healer/u);
  assert.match((await press(s, HEALER, "healer", id))?.data.content ?? "", /You have the healer spot/u);
  s.database.close();
});

test("done closes the run, clears the recruits' goals, and the post shows the end state", async () => {
  const s = setup();

  await save(s, TRIAL_A, ["goal"], "Alphie");
  await save(s, TRIAL_B, ["goal"], "Bravo One");
  const [id = ""] = runIds(s);

  s.database.prepare("UPDATE jobs SET result_ref = ? WHERE id = ?").run(`${LFG}:910000000000000002`, `bounty-run:${id}`);
  await press(s, TANK, "tank", id);
  assert.match((await press(s, TRIAL_A, "done", id))?.data.content ?? "", /Only the tank, the healer or an officer/u);
  assert.match((await press(s, TANK, "done", id))?.data.content ?? "", /Marked done/u);
  assert.match((await press(s, TANK, "done", id))?.data.content ?? "", /closed/u);
  assert.match((await press(s, HEALER, "healer", id))?.data.content ?? "", /closed/u);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Finite }))(s.database.prepare("SELECT COUNT(*) AS n FROM bounty_needs").get()).n, 0);

  const last = s.requests.filter(request => request.url.endsWith("/messages/910000000000000002")).at(-1);

  assert.match(last?.body ?? "", /Done\.\\n\\n\*\*Recruits\*\*\\n• Alphie\\n• Bravo One/u);
  assert.match(last?.body ?? "", /"components":\[\]/u);
  s.database.close();
});

test("clearing a goal takes a recruit out of the run, and a run with one recruit left is called off and its recruit waits again", async () => {
  const s = setup();

  await save(s, TRIAL_A, ["goal"]);
  await save(s, TRIAL_B, ["goal"]);
  const [id = ""] = runIds(s);

  assert.match((await press(s, TRIAL_A, "clear", "me"))?.data.content ?? "", /Cleared/u);
  assert.equal(Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }))(s.database.prepare("SELECT state FROM bounty_runs WHERE id = ?").get(id)).state, "cancelled");
  assert.match((await press(s, TRIAL_B, "status", "me"))?.data.content ?? "", /waiting for another recruit/u);

  await save(s, TRIAL_C, ["goal"]);
  assert.equal(runIds(s).length, 2, "the waiting recruit and the new one make a new run");
  s.database.close();
});

test("without a #lfg channel the goals wait and nothing posts", async () => {
  const s = setup({ DISCORD_LFG_CHANNEL_ID: undefined });

  await save(s, TRIAL_A, ["goal"]);
  await save(s, TRIAL_B, ["goal"]);
  assert.deepEqual(runIds(s), []);
  assert.deepEqual(jobIds(s), []);
  s.database.close();
});

test("a recruit can swap two goals and then keep only the second", async () => {
  const s = setup();

  await save(s, TRIAL_A, ["BRD HoJ", "Strath key"]);
  assert.match((await save(s, TRIAL_A, ["Key to the City", "Hand of Justice"]))?.data.content ?? "", /Saved/u);
  assert.match((await save(s, TRIAL_A, ["Hand of Justice"]))?.data.content ?? "", /Saved/u);
  assert.deepEqual(s.database.prepare("SELECT label FROM bounty_needs ORDER BY slot").all().map(row => row.label), ["Hand of Justice"]);
  s.database.close();
});

test("Forever goals match by item or quest across common spellings", () => {
  assert.equal(needKey("BRD HoJ"), needKey("Hand of Justice from Emperor Thaurissan"));
  assert.equal(needKey("Strath key"), needKey("Key to the City"));
  assert.equal(needKey("Blood of General Drakkisath"), needKey("UBRS Drakkisath’s blood"));
  assert.equal(needKey("Truestrike Shoulders"), needKey("UBRS true strike shoulders"));
  assert.equal(needKey("Dal’Rend’s Sacred Charge"), needKey("UBRS Dalrends Sacred Charge"));
  assert.equal(needKey("Warlords Command"), needKey("Seal of Ascension gems"));
});

async function deliver(s: Setup, id: string, recent: readonly unknown[] = []) {
  const job = await run(s.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id })));

  assert.ok(job);
  await run(s.env, processRaidCommandJob(job, s.env, withDiscordGlobalLimit(async (url, init) => {
    s.requests.push({ url: String(url), body: String(init?.body ?? "") });

    return Response.json(init?.method === "GET" ? recent : { id: "910000000000000009" });
  }, createDiscordGlobalLimit()), () => new Date(NOW)));
}

test("an invite that waits while the member leaves the server is never sent", async () => {
  const s = setup();

  s.database.prepare("INSERT INTO bounty_campaigns (id, recipients, created_by, created_at) VALUES ('pilot', ?, 'operator', ?)").run(JSON.stringify([TRIAL_A, TRIAL_B]), NOW);
  await run(s.env, runBountyBoard(s.env, NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  s.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, TRIAL_A);
  s.requests.length = 0;
  await deliver(s, `bounty-invite:${TRIAL_A}`);
  await deliver(s, `bounty-invite:${TRIAL_B}`);

  assert.deepEqual(s.requests.filter(request => request.url.endsWith("/messages")).map(request => request.url), ["https://discord.com/api/v10/channels/910000000000000009/messages"], "only the member who is still here gets the DM");
  assert.equal(s.database.prepare("SELECT state FROM jobs WHERE id = ?").get(`bounty-invite:${TRIAL_A}`)?.["state"], "done");
  assert.equal(s.database.prepare("SELECT COUNT(*) AS n FROM bounty_invites WHERE member_id = ?").get(TRIAL_A)?.["n"], 1, "the invite stays on record");
  s.database.close();
});

test("a goal cleared before delivery reaches neither Discord nor another recruit", async () => {
  const s = setup();

  await save(s, TRIAL_A, ["goal"], "Alpha");
  await save(s, TRIAL_B, ["goal"], "Bravo");
  const [id] = runIds(s);

  await press(s, TRIAL_A, "clear", "me");
  await deliver(s, `bounty-run:${id}`);
  await deliver(s, `bounty-dm:${id}:${TRIAL_B}:created`);
  assert.ok(s.requests.every(request => request.body === "" && request.url.includes("messages?limit=")));
  s.database.close();
});

test("a missing run post recovers, backs off after failure and delivers the current roster once", async () => {
  const s = setup();

  await save(s, TRIAL_A, ["goal"], "Alpha");
  await save(s, TRIAL_B, ["goal"], "Bravo");
  const [id] = runIds(s);
  const key = `bounty-run:${id}`;

  s.database.prepare("DELETE FROM jobs WHERE id = ?").run(key);
  await run(s.env, runBountyBoard(s.env, NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  assert.ok(jobIds(s).includes(key));
  s.database.prepare("UPDATE jobs SET state = 'failed', finished_at = ? WHERE id = ?").run(NOW, key);
  await save(s, TRIAL_C, ["goal"], "Charlie");
  await press(s, TRIAL_A, "clear", "me");
  assert.equal(s.database.prepare("SELECT state FROM jobs WHERE id = ?").get(key)?.state, "failed");
  await run(s.env, runBountyBoard(s.env, "2026-12-12T18:16:00Z", withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  await deliver(s, key);
  await deliver(s, key);
  const posts = s.requests.filter(request => request.url.endsWith("/messages"));

  assert.equal(posts.length, 1);
  assert.match(posts[0]?.body ?? "", /Bravo.*Charlie/u);
  assert.doesNotMatch(posts[0]?.body ?? "", /Alpha/u);
  s.database.close();
});

test("a stale plan cannot add a fourth recruit or join a closed run", async () => {
  const s = setup();

  for (const actor of [TRIAL_A, TRIAL_B, TRIAL_C, TRIAL_D]) await save(s, actor, ["goal"]);
  const [id = ""] = runIds(s);
  const join = s.database.prepare("INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at) VALUES (?, ?, 'recruit', 'goal', ?)");

  assert.throws(() => join.run(id, TRIAL_D, NOW), /Recruit spot is unavailable/u);
  s.database.prepare("UPDATE bounty_runs SET state = 'cancelled' WHERE id = ?").run(id);
  assert.throws(() => join.run(id, TRIAL_D, NOW), /Run is closed/u);
  s.database.close();
});

test("a lost Discord response followed by cancellation recovers and clears the existing card", async () => {
  const s = setup();

  await save(s, TRIAL_A, ["goal"], "Alpha");
  await save(s, TRIAL_B, ["goal"], "Bravo");
  const [id] = runIds(s);
  const key = `bounty-run:${id}`;
  const job = await run(s.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: key })));
  const recent: unknown[] = [];

  assert.ok(job);
  await assert.rejects(run(s.env, processRaidCommandJob(job, s.env, withDiscordGlobalLimit(async (_url, init) => {
    if (init?.method === "GET") return Response.json([]);
    recent.push({ id: "910000000000000001", author: { id: s.env.DISCORD_APPLICATION_ID }, ...JSON.parse(String(init?.body)) });
    throw new Error("lost Discord response");
  }, createDiscordGlobalLimit()), () => new Date(NOW))), /lost Discord response/u);
  assert.ok(recent.length > 0);
  await press(s, TRIAL_A, "clear", "me");
  await deliver(s, key, recent);
  assert.equal(s.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts").get()?.["n"], 0, "bounty recovery clears the attempt row");
  await run(s.env, runBountyBoard(s.env, NOW, withDiscordGlobalLimit(s.transport, createDiscordGlobalLimit())));
  const writes = s.requests.filter(request => request.body !== "");

  assert.equal(writes.length, 1);
  assert.match(writes[0]?.url ?? "", /messages\/910000000000000001$/u);
  assert.match(writes[0]?.body ?? "", /Run called off/u);
  assert.doesNotMatch(writes[0]?.body ?? "", /Alpha|Bravo|Claim tank/u);
  s.database.close();
});

test("a cancelled bounty run with no prior send makes zero Discord calls, and a lost reply recovers past 25 later messages", async t => {
  const clean = setup();
  t.after(() => clean.database.close());

  await save(clean, TRIAL_A, ["goal"], "Alpha");
  await save(clean, TRIAL_B, ["goal"], "Bravo");
  const [cleanId] = runIds(clean);

  await press(clean, TRIAL_A, "clear", "me");
  await deliver(clean, `bounty-run:${cleanId}`);
  assert.equal(clean.requests.length, 0, "no Discord call when no attempt row exists");

  const s = setup();
  t.after(() => s.database.close());

  await save(s, TRIAL_A, ["goal"], "Alpha");
  await save(s, TRIAL_B, ["goal"], "Bravo");
  const [id] = runIds(s);
  const key = `bounty-run:${id}`;
  const job = await run(s.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: key })));

  assert.ok(job);
  const channelMessages: { readonly id: string; readonly channel_id: string; readonly author: { readonly id: string }; readonly content: string }[] = [];

  await assert.rejects(run(s.env, processRaidCommandJob(job, s.env, withDiscordGlobalLimit(async (_url, init) => {
    if (init?.method === "GET") return Response.json([]);
    const parsed = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String) }))(JSON.parse(String(init?.body)));
    channelMessages.push({ id: "910000000000000001", channel_id: LFG, author: { id: s.env.DISCORD_APPLICATION_ID }, content: parsed.content ?? "" });
    throw new Error("lost Discord response");
  }, createDiscordGlobalLimit()), () => new Date(NOW))), /lost Discord response/u);

  const originalContent = channelMessages[0]?.content ?? "";
  channelMessages.push({ id: "910000000000000002", channel_id: LFG, author: { id: TRIAL_A }, content: originalContent });

  for (let index = 0; index < 30; index += 1) {
    channelMessages.push({ id: String(910_000_000_000_000_010n + BigInt(index)), channel_id: LFG, author: { id: TRIAL_B }, content: `noise ${index}` });
  }

  await press(s, TRIAL_A, "clear", "me");
  const refusedJob = await run(s.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: key })));

  assert.ok(refusedJob);
  await assert.rejects(
    () => run(s.env, processRaidCommandJob(refusedJob, s.env, withDiscordGlobalLimit(async () => Response.json({ message: "Missing Access", code: 50001 }, { status: 403 }), createDiscordGlobalLimit()), () => new Date(NOW))),
    error => error instanceof DiscordHttpError && error.status === 403,
  );
  assert.equal(s.database.prepare("SELECT state FROM jobs WHERE id = ?").get(key)?.["state"], "created");
  assert.equal(s.database.prepare("SELECT result_ref FROM jobs WHERE id = ?").get(key)?.["result_ref"], null);
  assert.equal(s.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts").get()?.["n"], 1);

  const retryJob = await run(s.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-command" }, { id: key })));

  assert.ok(retryJob);
  const recoveryReads: string[] = [];

  await run(s.env, processRaidCommandJob(retryJob, s.env, withDiscordGlobalLimit(async (url, init) => {
    const parsedUrl = new URL(String(url));

    if ((init?.method ?? "GET") === "GET") {
      recoveryReads.push(parsedUrl.search);
      const after = BigInt(parsedUrl.searchParams.get("after") ?? "0");
      const limit = Number(parsedUrl.searchParams.get("limit") ?? "100");

      return Response.json(channelMessages.filter(item => BigInt(item.id) > after).slice(0, limit).reverse());
    }

    throw new Error("recovery must not POST");
  }, createDiscordGlobalLimit()), () => new Date(NOW)));

  assert.equal(recoveryReads.length, 1);
  assert.match(recoveryReads[0] ?? "", /limit=100&after=0/u);
  assert.equal(s.database.prepare("SELECT result_ref FROM jobs WHERE id = ?").get(key)?.["result_ref"], `${LFG}:910000000000000001`);
  assert.equal(s.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts").get()?.["n"], 0);
});

test("each bounty DM names the run and says what changed at delivery", async () => {
  const s = setup();

  await save(s, TRIAL_A, ["goal"]);
  await save(s, TRIAL_B, ["goal"]);
  const [id = ""] = runIds(s);

  await deliver(s, `bounty-dm:${id}:${TRIAL_A}:created`);
  assert.match(s.requests.at(-1)?.body ?? "", /A Bounty Board run is up for \*\*goal\*\*\./u);

  await save(s, TRIAL_C, ["goal"]);
  await deliver(s, `bounty-dm:${id}:${TRIAL_C}:joined`);
  assert.match(s.requests.at(-1)?.body ?? "", /You are in a Bounty Board run for \*\*goal\*\*\./u);

  await press(s, TANK, "tank", id);
  await press(s, HEALER, "healer", id);
  await deliver(s, `bounty-dm:${id}:${TRIAL_A}:ready`);
  assert.match(s.requests.at(-1)?.body ?? "", /Your \*\*goal\*\* run has a tank and a healer\. Pick a time with them\./u);
  s.database.close();
});

async function pressBeforeBatch(s: Setup, actor: string, action: string, reference: string, beforeBatch: () => Promise<void>, now = NOW) {
  let triggered = false;

  const intercepted: D1Database = {
    prepare: query => s.d1.prepare(query),
    async batch(statements) {
      if (!triggered) {
        triggered = true;
        await beforeBatch();
      }

      return s.d1.batch(statements);
    },
  };

  const result = await press({ ...s, env: { ...s.env, DB: intercepted } }, actor, action, reference, 3, {}, now);

  assert.equal(triggered, true, "the intercepted batch ran");

  return result;
}

test("a stale finish after a call-off or earlier finish leaves the closed run and waiting goals intact", async t => {
  const cancelled = setup();

  t.after(() => cancelled.database.close());
  await save(cancelled, TRIAL_A, ["goal"]);
  await save(cancelled, TRIAL_B, ["goal"]);
  const [cancelledId = ""] = runIds(cancelled);

  await press(cancelled, TANK, "tank", cancelledId);
  let revisionAfterCancel = 0;

  const staleCancelReply = await pressBeforeBatch(cancelled, TANK, "done", cancelledId, async () => {
    await press(cancelled, TRIAL_A, "clear", "me");
    revisionAfterCancel = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.Finite }))(cancelled.database.prepare("SELECT revision FROM bounty_runs WHERE id = ?").get(cancelledId)).revision;
  });

  assert.deepEqual(
    {
      ...cancelled.database.prepare("SELECT state, revision FROM bounty_runs WHERE id = ?").get(cancelledId),
      waitingGoals: Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Finite }))(cancelled.database.prepare("SELECT COUNT(*) AS n FROM bounty_needs WHERE member_id = ? AND need_key = 'goal'").get(TRIAL_B)).n,
      reply: staleCancelReply?.data.content ?? "",
    },
    { state: "cancelled", revision: revisionAfterCancel, waitingGoals: 1, reply: "This run is closed." },
    "the waiting recruit keeps their goal and the stale finish reports closed",
  );

  const finished = setup();

  t.after(() => finished.database.close());
  await save(finished, TRIAL_A, ["goal"]);
  await save(finished, TRIAL_B, ["goal"]);
  const [finishedId = ""] = runIds(finished);

  await press(finished, TANK, "tank", finishedId);
  await press(finished, HEALER, "healer", finishedId);
  let revisionAfterDone = 0;

  const staleDoneReply = await pressBeforeBatch(finished, HEALER, "done", finishedId, async () => {
    assert.match((await press(finished, TANK, "done", finishedId))?.data.content ?? "", /Marked done/u);
    revisionAfterDone = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.Finite }))(finished.database.prepare("SELECT revision FROM bounty_runs WHERE id = ?").get(finishedId)).revision;
    await save(finished, TRIAL_B, ["goal"]);
  });

  assert.match(staleDoneReply?.data.content ?? "", /closed/u);
  assert.deepEqual(
    { ...finished.database.prepare("SELECT state, revision FROM bounty_runs WHERE id = ?").get(finishedId) },
    { state: "done", revision: revisionAfterDone },
  );
  assert.equal(
    Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Finite }))(finished.database.prepare("SELECT COUNT(*) AS n FROM bounty_needs WHERE member_id = ? AND need_key = 'goal'").get(TRIAL_B)).n,
    1,
    "a stale finish cannot delete a goal added after the run finished",
  );
});

test("a claim after a concurrent close does not bump revision or report success", async t => {
  const s = setup();

  t.after(() => s.database.close());
  await save(s, TRIAL_A, ["goal"]);
  await save(s, TRIAL_B, ["goal"]);
  const [id = ""] = runIds(s);

  let revisionAfterCancel = 0;

  const claimReply = await pressBeforeBatch(s, TANK, "tank", id, async () => {
    await press(s, TRIAL_A, "clear", "me");
    revisionAfterCancel = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.Finite }))(s.database.prepare("SELECT revision FROM bounty_runs WHERE id = ?").get(id)).revision;
  });

  assert.deepEqual(
    {
      ...s.database.prepare("SELECT state, revision FROM bounty_runs WHERE id = ?").get(id),
      tankRows: Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Finite }))(s.database.prepare("SELECT COUNT(*) AS n FROM bounty_run_members WHERE run_id = ? AND member_id = ?").get(id, TANK)).n,
      reply: claimReply?.data.content ?? "",
    },
    { state: "cancelled", revision: revisionAfterCancel, tankRows: 0, reply: "This run is closed." },
    "a claim on a closed run leaves revision unchanged and replies closed",
  );
});

test("a claim batch database error before any write reports a save failure instead of taken", async t => {
  const s = setup();

  t.after(() => s.database.close());
  await save(s, TRIAL_A, ["goal"]);
  await save(s, TRIAL_B, ["goal"]);
  const [id = ""] = runIds(s);
  const revisionBefore = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.Finite }))(s.database.prepare("SELECT revision FROM bounty_runs WHERE id = ?").get(id)).revision;

  const failedReply = await pressBeforeBatch(s, TANK, "tank", id, async () => {
    throw new Error("D1 unavailable");
  });

  const content = failedReply?.data.content ?? "";

  assert.doesNotMatch(content, /taken/iu, "a storage error must not claim the spot is taken");
  assert.match(content, /could not save/iu, "a storage error tells the member the claim could not be saved");
  assert.match(content, /try again/iu, "a storage error asks the member to try again");
  assert.deepEqual(
    {
      ...s.database.prepare("SELECT state, revision FROM bounty_runs WHERE id = ?").get(id),
      tankRows: Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Finite }))(s.database.prepare("SELECT COUNT(*) AS n FROM bounty_run_members WHERE run_id = ? AND role = 'tank'").get(id)).n,
    },
    { state: "open", revision: revisionBefore, tankRows: 0 },
  );

  const takenReply = await pressBeforeBatch(s, TANK_TWO, "tank", id, async () => {
    assert.match((await press(s, TANK, "tank", id))?.data.content ?? "", /You have the tank spot/u);
  });

  assert.equal(takenReply?.data.content, "The tank spot is taken.", "a real conflict still reports the spot as taken");
});

test("a stale drop after a close or concurrent drop does not bump run revision", async t => {
  const later = "2026-12-12T18:01:00.000Z";
  const closed = setup();

  t.after(() => closed.database.close());
  await save(closed, TRIAL_A, ["goal"]);
  await save(closed, TRIAL_B, ["goal"]);
  await save(closed, TRIAL_C, ["goal"]);
  const [closedId = ""] = runIds(closed);

  await press(closed, TANK, "tank", closedId);
  let snapshotAfterDone = { state: "", revision: 0, updated_at: "" };

  await pressBeforeBatch(closed, TRIAL_A, "clear", "me", async () => {
    assert.match((await press(closed, TANK, "done", closedId))?.data.content ?? "", /Marked done/u);
    snapshotAfterDone = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String, revision: Schema.Finite, updated_at: Schema.String }))(closed.database.prepare("SELECT state, revision, updated_at FROM bounty_runs WHERE id = ?").get(closedId));
  }, later);

  assert.deepEqual(
    { ...closed.database.prepare("SELECT state, revision, updated_at FROM bounty_runs WHERE id = ?").get(closedId) },
    snapshotAfterDone,
    "a stale drop leaves a closed run's revision and updated_at unchanged",
  );

  const concurrent = setup();

  t.after(() => concurrent.database.close());
  await save(concurrent, TRIAL_A, ["goal"]);
  await save(concurrent, TRIAL_B, ["goal"]);
  await save(concurrent, TRIAL_C, ["goal"]);
  const [openId = ""] = runIds(concurrent);
  const revisionBefore = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.Finite }))(concurrent.database.prepare("SELECT revision FROM bounty_runs WHERE id = ?").get(openId)).revision;
  let snapshotAfterDrop = { state: "", revision: 0, updated_at: "" };

  await pressBeforeBatch(concurrent, TRIAL_A, "clear", "me", async () => {
    await press(concurrent, TRIAL_A, "clear", "me");
    snapshotAfterDrop = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String, revision: Schema.Finite, updated_at: Schema.String }))(concurrent.database.prepare("SELECT state, revision, updated_at FROM bounty_runs WHERE id = ?").get(openId));
  }, later);

  assert.equal(snapshotAfterDrop.revision, revisionBefore + 1, "the first drop bumps revision once");
  assert.deepEqual(
    { ...concurrent.database.prepare("SELECT state, revision, updated_at FROM bounty_runs WHERE id = ?").get(openId) },
    snapshotAfterDrop,
    "a second stale drop that ends no row leaves revision and updated_at unchanged",
  );
});
