import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { MAX_PART } from "../src/capabilities/officer-dms.ts";
import type { CommandComponentInput } from "../src/command-context.ts";
import { officerDmTools, prepareOfficerDmComponent, type OfficerDmEnv } from "../src/officer-dms.ts";
import type { ChannelAudience } from "../src/agent-tool-registry.ts";
import { effectTools } from "./bound-tools.ts";
import { runPrepared, runPure, type WithDb } from "./run-effect.ts";

const GM = "900000000000000001";

const OFFICER = "900000000000000002";

const RAIDER = "900000000000000003";

const ELM = "900000000000000004";

const TWIN_A = "900000000000000005";

const TWIN_B = "900000000000000006";

const GONE = "900000000000000007";

const CLOSED = "900000000000000008";

const LOGI = "900000000000000009";

const STRANGER = "900000000000000010";

const GUILD = "200000000000000001";

const DM_CHANNEL = "300000000000000111";

const PUBLIC_ROOM = "300000000000000114";

const OFFICERS_ROOM = "300000000000000115";

const SECRET = "synthetic-officer-dm-form-secret-32";

const NOW = "2026-12-20T18:00:00.000Z";

const LATER = "2026-12-20T18:03:00.000Z";

const sentSchema = Schema.Struct({
  content: Schema.optional(Schema.String),
  embeds: Schema.optional(Schema.Array(Schema.Struct({ description: Schema.String }))),
  components: Schema.optional(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })) }))),
  recipient_id: Schema.optional(Schema.String),
  nonce: Schema.optional(Schema.String),
});

const decodeSent = Schema.decodeUnknownSync(sentSchema);

const decodeResult = Schema.decodeUnknownSync(looseStruct({ error: Schema.optional(Schema.String), outcome: Schema.optional(Schema.String), id: Schema.optional(Schema.Finite), message: Schema.optional(Schema.String) }));

const decodeReply = Schema.decodeUnknownSync(Schema.Struct({ data: looseStruct({ content: Schema.optional(Schema.String) }) }));

type Fault = (user: string) => Response;

const status = (code: number, body: Schema.Json = {}): Fault => () => new Response(JSON.stringify(body), { status: code, headers: { "Content-Type": "application/json" } });

const lost: Fault = () => {
  throw new TypeError("fetch failed");
};

function discord() {
  const previews: { readonly channel: string; readonly messageId: string; readonly body: typeof sentSchema.Type }[] = [];
  const edits: string[] = [];
  const dms: { readonly user: string; readonly content: string }[] = [];
  const channels = new Map<string, string>();
  const usernames = new Map<string, string>();
  const faults: (Fault | null)[] = [];
  const refused = new Set<string>([CLOSED]);
  const clock = { time: 0, tick: 0 };
  const searches = { count: 0 };
  let searchFails = false;
  let next = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";

    if (method === "GET" && path === `/guilds/${GUILD}/members/search`) {
      searches.count += 1;

      if (searchFails) return new Response("{}", { status: 500 });
      const query = (url.searchParams.get("query") ?? "").toLowerCase();
      const limit = Number(url.searchParams.get("limit"));

      return Response.json([...usernames].flatMap(([username, id]) => username.startsWith(query) ? [{ user: { id, username } }] : []).slice(0, limit));
    }

    const body = init?.body === undefined ? undefined : decodeSent(JSON.parse(String(init.body)));

    if (method === "POST" && path === "/users/@me/channels") {
      const user = body?.recipient_id ?? "";

      if (refused.has(user)) return new Response(JSON.stringify({ code: 50007 }), { status: 403, headers: { "Content-Type": "application/json" } });
      const id = `31000000000000${String(channels.size).padStart(4, "0")}`;
      channels.set(id, user);

      return Response.json({ id });
    }

    if (method === "POST" && /^\/channels\/\d+\/messages$/u.test(path)) {
      const channel = path.split("/")[2] ?? "";
      const user = channels.get(channel);

      if (user === undefined) {
        const previous = previews.find(item => body?.nonce !== undefined && item.body.nonce === body.nonce);
        const messageId = previous?.messageId ?? `32000000000000${String(++next).padStart(4, "0")}`;
        previews.push({ channel, messageId, body: body ?? {} });

        return Response.json({ id: messageId });
      }

      const fault = faults.shift();

      if (fault !== undefined && fault !== null) return fault(user);
      dms.push({ user, content: body?.content ?? "" });
      clock.time += clock.tick;

      return Response.json({ id: `33000000000000${String(dms.length).padStart(4, "0")}` });
    }

    if (method === "PATCH" && path.startsWith("/channels/")) {
      edits.push(body?.content ?? "");

      return Response.json({ id: "1" });
    }

    throw new Error(`Unexpected request ${method} ${path}`);
  };

  return { transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), previews, edits, dms, searches, usernames, faults, clock, failSearch() { searchFails = true; } };
}

function open(context: TestContext) {
  const { database, d1 } = openMigratedDatabase();
  context.after(() => { database.close(); });

  const members = [
    [GM, "Gmname", "gm", "[]", null], [OFFICER, "Officername", "officer", "[]", null], [RAIDER, "Raidername", "raider", "[]", null], [ELM, "Elm", "raider", "[]", null],
    [TWIN_A, "Élan", "raider", "[]", null], [TWIN_B, "élan", "raider", "[]", null], [GONE, "Gonename", "raider", "[]", "2026-12-01T00:00:00Z"],
    [CLOSED, "Closedname", "raider", "[]", null], [LOGI, "Loginame", "raider", "[]", null],
  ] as const;

  for (const [id, name, rank, duties, left] of members) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, rank, duties, "2026-01-01T00:00:00Z", left);
  }

  const character = database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, 'warrior', 'arms', 'melee', ?, ?)");
  character.run(RAIDER, "Rowan", "Fixture", 1, null);
  character.run(RAIDER, "Rowanalt", "Fixture", 0, null);
  character.run(GONE, "Departed", "Fixture", 1, null);
  character.run(ELM, "Retired", "Fixture", 1, "2026-11-01T00:00:00Z");
  database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(DM_CHANNEL, OFFICER, NOW);

  const fake = discord();
  fake.usernames.set("rowan_discord", RAIDER);

  const env: WithDb<OfficerDmEnv> = {
    DB: d1,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD,
    FORM_SECRET: SECRET,
  };

  let calls = 0;

  const ask = async (
    requester: string,
    args: Schema.Json,
    options: { readonly channelId?: string; readonly callId?: string; readonly requestId?: string; readonly audience?: ChannelAudience } = {},
  ) => {
    calls += 1;

    const [found] = effectTools(env, officerDmTools(env, fake.transport, {
      requester, requestId: options.requestId ?? `70000000000000010${calls}`, channelId: options.channelId ?? DM_CHANNEL, now: NOW, audience: options.audience,
    }));

    assert.ok(found);

    return decodeResult(JSON.parse(await runPure(found.run(JSON.stringify(args), { id: options.callId ?? `call-${calls}` }))));
  };

  const press = async (actorId: string, label: "Post" | "Discard", over: { readonly channelId?: string; readonly messageId?: string | null; readonly now?: string } = {}) => {
    const preview = fake.previews.findLast(item => item.body.components !== undefined);
    const customId = preview?.body.components?.[0]?.components.find(button => button.label === label)?.custom_id;

    assert.ok(customId, label);
    const input: CommandComponentInput = { id: "1", type: 3, actorId, token: "t", channelId: over.channelId ?? preview.channel, customId, values: new Map(), selectedValues: [], messageId: "messageId" in over ? over.messageId ?? null : preview.messageId };
    const response = await runPrepared(env, prepareOfficerDmComponent(input, { env, transport: fake.transport, now: over.now ?? NOW, clock: () => fake.clock.time }));

    assert.ok(response);

    return decodeReply(await response.json()).data.content ?? "";
  };

  const drafts = () => database.prepare("SELECT COUNT(*) AS n FROM officer_dm_drafts").get()?.["n"];

  const state = () => String(database.prepare("SELECT status FROM officer_dm_drafts ORDER BY id DESC LIMIT 1").get()?.["status"]);

  const log = () => database.prepare("SELECT line FROM bot_log_events ORDER BY rowid").all().map(row => String(row["line"]));

  return { database, d1, fake, ask, press, drafts, state, log };
}

const STEPS = "Mac test steps:\n```\nbrew test\n```\nTell me what you see.";

test("send_dm_to_members is an officer write in the registry and the officer catalog only", () => {
  assert.partialDeepStrictEqual(AGENT_TOOLS.send_dm_to_members, { access: "write", who: "officer", where: "officers", private: false });
  assert.equal(agentToolDefinitions("member").some(item => item.function.name === "send_dm_to_members"), false);
  assert.equal(agentToolDefinitions("officer").some(item => item.function.name === "send_dm_to_members"), true);
});

test("an officer can find a main without typing accents", async context => {
  const t = open(context);
  t.database.prepare("UPDATE characters SET first_name = 'Sélène', last_name = 'Star' WHERE member_id = ? AND is_main = 1").run(RAIDER);
  const draft = await t.ask(OFFICER, { members: ["Selene Star"], messages: [STEPS] });

  assert.equal(draft.outcome, "preview");
  assert.ok(t.fake.previews[0]?.body.content?.includes(`<@${RAIDER}>`));
});

test("an officer drafts, nothing is sent until Post, and Post sends one DM per member", async context => {
  const t = open(context);
  const drafted = await t.ask(OFFICER, { members: [`<@${ELM}>`, "Rowan Fixture"], messages: [STEPS] });

  assert.equal(drafted.outcome, "preview");
  assert.equal(t.fake.dms.length, 0);
  assert.match(t.fake.previews[0]?.body.content ?? "", new RegExp(`<@${ELM}>, <@${RAIDER}>`, "u"));
  assert.equal(t.fake.previews[0]?.body.embeds?.[0]?.description, STEPS);

  const reply = await t.press(OFFICER, "Post");

  assert.deepEqual(t.fake.dms.map(item => item.user), [ELM, RAIDER]);
  assert.ok(t.fake.dms.every(item => item.content === STEPS));
  assert.equal(reply, `Sent to <@${ELM}>, <@${RAIDER}>.`);
  assert.match(t.fake.edits.at(-1) ?? "", /Draft DM\. Sent\./u);
  assert.match(t.log().join("\n"), /Officername had the bot DM members\. Sent: Elm, Raidername\. Failed: none\. Not sure: none\. Not sent: none\./u);
  assert.doesNotMatch(t.log().join("\n"), /brew test/u);
});

test("a second Post press reports the saved result, and a retried tool call after Post reports it before any lookup", async context => {
  const t = open(context);
  const same = { callId: "same-call", requestId: "700000000000000501" };
  await t.ask(OFFICER, { members: ["Elm"], messages: [STEPS] }, same);
  await t.press(OFFICER, "Post");
  assert.match(await t.press(GM, "Post"), /Only the officer who asked/u);
  assert.equal(await t.press(OFFICER, "Post"), `Sent to <@${ELM}>.`);
  const looked = t.fake.searches.count;
  const again = await t.ask(OFFICER, { members: ["Nobodyhere"], messages: [STEPS] }, same);

  assert.equal(again.outcome, "sent");
  assert.match(again.message ?? "", new RegExp(`Sent to <@${ELM}>\\.`, "u"));
  assert.equal(t.fake.searches.count, looked);
  assert.equal(t.fake.dms.length, 1);
  assert.equal(t.drafts(), 1);
});

test("a retried tool call before Post keeps one draft, and a retry after Discard reports it", async context => {
  const t = open(context);
  const same = { callId: "same-call", requestId: "700000000000000500" };
  const first = await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] }, same);
  const again = await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] }, same);

  assert.equal(first.id, again.id);
  assert.equal(t.fake.previews.length, 1);
  await t.press(OFFICER, "Discard");
  assert.equal((await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] }, same)).outcome, "discarded");
});

test("two identical calls at once make one preview message", async context => {
  const t = open(context);
  const same = { callId: "same-call", requestId: "700000000000000502" };

  const [first, second] = await Promise.all([
    t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] }, same),
    t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] }, same),
  ]);

  assert.equal(first.id, second.id);
  assert.equal(new Set(t.fake.previews.map(item => item.messageId)).size, 1);
  assert.equal(t.drafts(), 1);
});

test("three parts go out in order to each member", async context => {
  const t = open(context);
  const parts = ["one", "two", "three"].map(word => `${word} ${"x".repeat(MAX_PART - 10)}`);
  await t.ask(OFFICER, { members: ["Elm", "Closedname", "Rowan Fixture"], messages: parts });
  await t.press(OFFICER, "Post");

  assert.deepEqual(t.fake.dms.filter(item => item.user === ELM).map(item => item.content), parts);
  assert.deepEqual(t.fake.dms.filter(item => item.user === RAIDER).map(item => item.content), parts);
});

test("a closed DM is reported for that member and the others still get the text", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm", "Closedname"], messages: ["Hi"] });
  const reply = await t.press(OFFICER, "Post");

  assert.equal(reply, `Sent to <@${ELM}>.\nFailed for <@${CLOSED}>: their DMs are closed to the bot.`);
  assert.deepEqual(t.fake.dms.map(item => item.user), [ELM]);
  assert.match(t.log().join("\n"), /Sent: Elm\. Failed: Closedname\./u);
});

test("a lost reply is reported as not sure, and a confirmed refusal as failed", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm", "Rowan Fixture", "Loginame"], messages: ["Hi"] });
  t.fake.faults.push(lost, status(400));
  const reply = await t.press(OFFICER, "Post");

  assert.equal(reply, `Sent to <@${LOGI}>.\nFailed for <@${RAIDER}>: Discord refused it.\nNot sure for <@${ELM}>: may have arrived, check before you send again.`);
});

test("a server error in the middle of three parts is not sure and names the parts that went out", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm"], messages: ["one", "two", "three"] });
  t.fake.faults.push(null, status(502));
  const reply = await t.press(OFFICER, "Post");

  assert.equal(reply, `Not sure for <@${ELM}>: may have arrived, check before you send again (after 1 of 3 messages).`);
  assert.deepEqual(t.fake.dms.map(item => item.content), ["one"]);
});

test("a rate limit in the middle of a multipart send waits and then sends each part once, in order", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm"], messages: ["one", "two"] });
  t.fake.faults.push(status(429, { retry_after: 0.01 }));
  const reply = await t.press(OFFICER, "Post");

  assert.equal(reply, `Sent to <@${ELM}>.`);
  assert.deepEqual(t.fake.dms.map(item => item.content), ["one", "two"]);
});

test("a rate limit that outlasts the time budget fails that member and leaves the rest not sent", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm", "Rowan Fixture"], messages: ["Hi"] });
  t.fake.faults.push(status(429, { retry_after: 60 }));
  const reply = await t.press(OFFICER, "Post");

  assert.equal(reply, `Sent to <@${RAIDER}>.\nFailed for <@${ELM}>: Discord was rate limiting the bot.`);
});

test("the time budget stops the send and the rest are reported as not sent", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm", "Rowan Fixture", "Loginame"], messages: ["Hi"] });
  t.fake.clock.tick = 25_000;
  const reply = await t.press(OFFICER, "Post");

  assert.equal(reply, `Sent to <@${ELM}>.\nNot sent: <@${RAIDER}>, <@${LOGI}>.`);
  assert.deepEqual(t.fake.dms.map(item => item.user), [ELM]);
  assert.equal(t.state(), "sent");
  assert.match(t.log().join("\n"), /Sent: Elm\. Failed: none\. Not sure: none\. Not sent: Raidername, Loginame\./u);
});

test("the deadline is checked before each part, and the rest of the parts and members are not sent", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm", "Rowan Fixture"], messages: ["one", "two", "three"] });
  t.fake.clock.tick = 18_000;
  const reply = await t.press(OFFICER, "Post");

  assert.equal(reply, `Failed for <@${ELM}>: time ran out (after 1 of 3 messages).\nNot sent: <@${RAIDER}>.`);
  assert.deepEqual(t.fake.dms.map(item => item.content), ["one"]);
});

test("a send whose final write failed is reported from the saved results and never sent again", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm", "Rowan Fixture"], messages: ["Hi"] });
  t.database.exec("CREATE TRIGGER block_done BEFORE UPDATE OF status ON officer_dm_drafts WHEN NEW.status = 'sent' BEGIN SELECT RAISE(ABORT, 'blocked'); END");

  await assert.rejects(t.press(OFFICER, "Post"));
  assert.equal(t.fake.dms.length, 2);
  assert.equal(t.state(), "sending");
  assert.match(await t.press(OFFICER, "Post", { now: "2026-12-20T18:00:10.000Z" }), /already going out/u);

  t.database.exec("DROP TRIGGER block_done");
  const report = await t.press(OFFICER, "Post", { now: LATER });

  assert.equal(report, `Sent to <@${ELM}>, <@${RAIDER}>.`);
  assert.equal(t.state(), "sent");
  assert.equal(t.fake.dms.length, 2);
  assert.equal(await t.press(OFFICER, "Post", { now: LATER }), report);
  assert.match(t.log().join("\n"), /Sent: Elm, Raidername\./u);
});

test("a send that stopped in the middle of a member reports that member as not sure and the rest as not sent", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm", "Rowan Fixture"], messages: ["Hi"] });
  t.database.prepare("UPDATE officer_dm_drafts SET status = 'sending', decided_at = ?, results = ?").run(NOW, JSON.stringify([{ id: ELM, status: "unknown", reason: "may have arrived, check before you send again" }]));
  const report = await t.press(OFFICER, "Post", { now: LATER });

  assert.equal(report, `Not sure for <@${ELM}>: may have arrived, check before you send again.\nNot sent: <@${RAIDER}>.`);
  assert.equal(t.fake.dms.length, 0);
});

test("a member who left after the draft is reported and gets nothing", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm", "Rowan Fixture"], messages: ["Hi"] });
  t.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, ELM);
  const reply = await t.press(OFFICER, "Post");

  assert.match(reply, /Failed for <@\d+>: they left the guild\./u);
  assert.deepEqual(t.fake.dms.map(item => item.user), [RAIDER]);
});

test("a member is refused and nothing is drafted", async context => {
  const t = open(context);
  const refused = await t.ask(RAIDER, { members: ["Elm"], messages: ["Hi"] });

  assert.match(refused.error ?? "", /Only an officer/u);
  assert.equal(t.drafts(), 0);
  assert.equal(t.fake.previews.length, 0);
});

test("a member cannot press Post on an officer draft, and a demoted officer cannot either", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] });

  assert.match(await t.press(RAIDER, "Post"), /Only the officer who asked/u);
  t.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(OFFICER);
  assert.match(await t.press(OFFICER, "Post"), /Only the officer who asked/u);
  assert.equal(t.fake.dms.length, 0);
  assert.equal(t.state(), "draft");
});

test("a press from another channel or on another message does nothing", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] });

  assert.match(await t.press(OFFICER, "Post", { channelId: PUBLIC_ROOM }), /not on the preview/u);
  assert.match(await t.press(OFFICER, "Post", { messageId: "320000000000009999" }), /not on the preview/u);
  assert.match(await t.press(OFFICER, "Discard", { messageId: null }), /not on the preview/u);
  assert.equal(t.fake.dms.length, 0);
  assert.equal(t.state(), "draft");
});

test("a raid lead officer can draft", async context => {
  const t = open(context);
  t.database.prepare("UPDATE members SET duties = '[\"raid_lead\"]' WHERE id = ?").run(OFFICER);

  assert.equal((await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] })).outcome, "preview");
});

test("an unknown, unclear, partial, alt or departed name is refused and named, with nothing drafted", async context => {
  const t = open(context);

  assert.match((await t.ask(OFFICER, { members: ["Elm", "Nobodyhere"], messages: ["Hi"] })).error ?? "", /"Nobodyhere".*Nothing was drafted/u);
  assert.match((await t.ask(OFFICER, { members: ["Row"], messages: ["Hi"] })).error ?? "", /"Row"/u);
  assert.match((await t.ask(OFFICER, { members: ["Rowanalt Fixture"], messages: ["Hi"] })).error ?? "", /"Rowanalt Fixture"/u);
  assert.match((await t.ask(OFFICER, { members: ["Retired Fixture"], messages: ["Hi"] })).error ?? "", /"Retired Fixture"/u);
  assert.match((await t.ask(OFFICER, { members: ["Gonename"], messages: ["Hi"] })).error ?? "", /"Gonename"/u);
  assert.match((await t.ask(OFFICER, { members: ["Departed Fixture"], messages: ["Hi"] })).error ?? "", /"Departed Fixture"/u);
  assert.match((await t.ask(OFFICER, { members: [`<@${GONE}>`], messages: ["Hi"] })).error ?? "", /can't find/u);
  assert.equal(t.drafts(), 0);
  assert.equal(t.fake.previews.length, 0);
  assert.equal(t.fake.dms.length, 0);
});

test("two members whose names differ only by accented capitals are unclear", async context => {
  const t = open(context);

  for (const name of ["Elan", "Élan", "élan", "ÉLAN", "E\u0301lan"]) {
    assert.match((await t.ask(OFFICER, { members: [name], messages: ["Hi"] })).error ?? "", /matches more than one member/u);
  }

  assert.equal(t.drafts(), 0);
});

test("a name and a mention of one member give one recipient", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["elm", `<@!${ELM}>`, ELM], messages: ["Hi"] });
  await t.press(OFFICER, "Post");

  assert.equal(t.fake.dms.length, 1);
});

test("an exact Discord username finds an active member, in any case", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Rowan_Discord"], messages: ["Hi"] });
  await t.press(OFFICER, "Post");

  assert.deepEqual(t.fake.dms.map(item => item.user), [RAIDER]);
});

test("a username that only starts with the name, or belongs to a non-member, is refused", async context => {
  const t = open(context);
  t.fake.usernames.set("outsider", STRANGER);

  assert.match((await t.ask(OFFICER, { members: ["rowan_d"], messages: ["Hi"] })).error ?? "", /can't find/u);
  assert.match((await t.ask(OFFICER, { members: ["outsider"], messages: ["Hi"] })).error ?? "", /can't find/u);
  assert.equal(t.drafts(), 0);
});

test("a username that points to a different member than the display name is refused", async context => {
  const t = open(context);
  t.fake.usernames.set("elm", RAIDER);

  assert.match((await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] })).error ?? "", /"Elm" matches more than one member/u);
  assert.equal(t.drafts(), 0);
});

test("an exact username is found behind many prefix matches, and never loses to a display name", async context => {
  const t = open(context);

  for (let index = 0; index < 12; index += 1) t.fake.usernames.set(`rowan${index}`, STRANGER);
  t.fake.usernames.set("rowan", RAIDER);
  t.database.prepare("UPDATE members SET display_name = 'Rowan' WHERE id = ?").run(ELM);

  assert.match((await t.ask(OFFICER, { members: ["Rowan"], messages: ["Hi"] })).error ?? "", /"Rowan" matches more than one member/u);
  t.database.prepare("UPDATE members SET display_name = 'Elm' WHERE id = ?").run(ELM);
  await t.ask(OFFICER, { members: ["Rowan"], messages: ["Hi"] });
  await t.press(OFFICER, "Post");

  assert.deepEqual(t.fake.dms.map(item => item.user), [RAIDER]);
});

test("a full search page is refused and a mention still works", async context => {
  const t = open(context);

  for (let index = 0; index < 1_000; index += 1) t.fake.usernames.set(`crowd${String(index).padStart(4, "0")}`, STRANGER);

  assert.match((await t.ask(OFFICER, { members: ["crowd"], messages: ["Hi"] })).error ?? "", /Too many Discord names start with "crowd"\. Use a mention\./u);
  assert.equal(t.drafts(), 0);
  assert.equal((await t.ask(OFFICER, { members: [`<@${ELM}>`], messages: ["Hi"] })).outcome, "preview");
});

test("a failed username search refuses the draft instead of guessing", async context => {
  const t = open(context);
  t.fake.failSearch();

  assert.match((await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] })).error ?? "", /could not check Discord names/u);
  assert.equal(t.drafts(), 0);
});

test("the limits are 1 to 10 members and 1 to 3 messages of 1,800 characters", async context => {
  const t = open(context);
  const many = Array.from({ length: 11 }, () => "Elm");

  assert.match((await t.ask(OFFICER, { members: many, messages: ["Hi"] })).error ?? "", /Nothing was drafted/u);
  assert.match((await t.ask(OFFICER, { members: [], messages: ["Hi"] })).error ?? "", /Nothing was drafted/u);
  assert.match((await t.ask(OFFICER, { members: ["Elm"], messages: [] })).error ?? "", /Nothing was drafted/u);
  assert.match((await t.ask(OFFICER, { members: ["Elm"], messages: ["a", "b", "c", "d"] })).error ?? "", /Nothing was drafted/u);
  assert.match((await t.ask(OFFICER, { members: ["Elm"], messages: ["x".repeat(MAX_PART + 1)] })).error ?? "", /Nothing was drafted/u);
  assert.equal((await t.ask(OFFICER, { members: ["Elm"], messages: ["x".repeat(MAX_PART)] })).outcome, "preview");
});

test("a chat that is neither the officer's own DM nor an officers channel is refused before any name is looked up", async context => {
  const t = open(context);
  const refusal = /Ask me in a DM or in the officers channel for this\. Nothing was drafted\./u;

  for (const audience of [undefined, "public", "members"] as const) {
    const options = audience === undefined ? { channelId: PUBLIC_ROOM } : { channelId: PUBLIC_ROOM, audience };
    assert.match((await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] }, options)).error ?? "", refusal);
  }

  assert.match((await t.ask(GM, { members: ["Elm"], messages: ["Hi"] }, { channelId: DM_CHANNEL })).error ?? "", refusal);
  assert.equal(t.fake.searches.count, 0);
  assert.equal(t.drafts(), 0);
  assert.equal(t.fake.previews.length, 0);
  assert.equal((await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] })).outcome, "preview");
});

test("an officer drafts and sends a DM from the officers channel, and another officer cannot press its buttons", async context => {
  const t = open(context);
  const drafted = await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] }, { channelId: OFFICERS_ROOM, audience: "officers" });

  assert.equal(drafted.outcome, "preview");
  assert.equal(t.fake.previews.at(-1)?.channel, OFFICERS_ROOM);
  assert.match(await t.press(GM, "Post"), /Only the officer who asked/u);
  assert.match(await t.press(GM, "Discard"), /Only the officer who asked/u);
  assert.equal(t.state(), "draft");
  assert.equal(await t.press(OFFICER, "Post"), `Sent to <@${ELM}>.`);
  assert.equal(t.fake.dms.length, 1);
});

test("a stopped send can be read again from the officers channel", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] }, { channelId: OFFICERS_ROOM, audience: "officers" });
  t.database.prepare("UPDATE officer_dm_drafts SET status = 'sending', decided_at = ?, results = ?").run(NOW, JSON.stringify([{ id: ELM, status: "unknown", reason: "may have arrived, check before you send again" }]));

  assert.match(await t.press(OFFICER, "Post", { now: LATER }), new RegExp(`Not sure for <@${ELM}>`, "u"));
  assert.equal(t.fake.dms.length, 0);
  assert.equal(t.state(), "sent");
});

test("Discard closes the draft and sends nothing", async context => {
  const t = open(context);
  await t.ask(OFFICER, { members: ["Elm"], messages: ["Hi"] });

  assert.equal(await t.press(OFFICER, "Discard"), "Discarded.");
  assert.match(await t.press(OFFICER, "Post"), /closed already/u);
  assert.equal(t.fake.dms.length, 0);
});

test("retrying a saved draft with no preview recovers one usable preview and handles 403/404, lost POST replies, failed ID writes, and concurrent updates", async context => {
  const t = open(context);

  const req = "700000000000000901";
  t.database.prepare("INSERT INTO officer_dm_drafts (request_id, call_id, requester_id, recipients, parts, status, preview_channel_id, preview_message_id, created_at) VALUES (?, 'c-saved', ?, ?, ?, 'draft', ?, NULL, ?)")
    .run(req, OFFICER, JSON.stringify([ELM]), JSON.stringify(["Stored text"]), DM_CHANNEL, NOW);

  const recovered = await t.ask(OFFICER, { members: ["Rowan Fixture"], messages: ["Changed text"] }, { requestId: req, callId: "c-saved" });
  assert.equal(recovered.outcome, "preview");
  assert.equal(t.fake.previews.length, 1);
  assert.match(t.fake.previews[0]?.body.content ?? "", new RegExp(`<@${ELM}>`, "u"));
  assert.equal(t.fake.previews[0]?.body.embeds?.[0]?.description, "Stored text");
  assert.equal(t.fake.dms.length, 0);

  const savedMsgId = String(t.database.prepare("SELECT preview_message_id FROM officer_dm_drafts WHERE request_id = ? AND call_id = 'c-saved'").get(req)?.["preview_message_id"]);
  assert.equal(savedMsgId, t.fake.previews[0]?.messageId);

  const replay = await t.ask(OFFICER, { members: ["Elm"], messages: ["Stored text"] }, { requestId: req, callId: "c-saved" });
  assert.equal(replay.outcome, "preview");
  assert.equal(t.fake.previews.length, 1);

  assert.equal(await t.press(OFFICER, "Post"), `Sent to <@${ELM}>.`);
  assert.equal(t.fake.dms.length, 1);

  const sentReplay = await t.ask(OFFICER, { members: ["Elm"], messages: ["Stored text"] }, { requestId: req, callId: "c-saved" });
  assert.equal(sentReplay.outcome, "sent");

  const req403 = "700000000000000902";
  let previewBehavior: "ok" | "403" | "404" | "lost" = "403";
  let postCount = 0;
  const customPreviews: { readonly messageId: string; readonly nonce?: string | undefined }[] = [];

  const customTransport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";

    if (method === "POST" && path === `/channels/${DM_CHANNEL}/messages`) {
      postCount += 1;
      const body = decodeSent(JSON.parse(String(init?.body ?? "{}")));

      if (previewBehavior === "403") return new Response("{}", { status: 403 });

      if (previewBehavior === "404") return new Response("{}", { status: 404 });

      const existing = customPreviews.find(item => body.nonce !== undefined && item.nonce === body.nonce);
      const messageId = existing?.messageId ?? `39000000000000000${customPreviews.length + 1}`;

      if (existing === undefined) customPreviews.push({ messageId, nonce: body.nonce });

      if (previewBehavior === "lost") throw new TypeError("lost preview reply");

      return Response.json({ id: messageId });
    }

    return t.fake.transport(input, init);
  };

  const askCustom = async (requestId: string, callId: string) => {
    const baseEnv: WithDb<OfficerDmEnv> = {
      DB: t.d1,
      DISCORD_BOT_TOKEN: "token",
      DISCORD_GUILD_ID: GUILD,
      FORM_SECRET: SECRET,
    };

    const [tool] = effectTools(baseEnv, officerDmTools(baseEnv, withDiscordGlobalLimit(customTransport, createDiscordGlobalLimit()), {
      requester: OFFICER, requestId, channelId: DM_CHANNEL, now: NOW,
    }));

    assert.ok(tool);

    return decodeResult(JSON.parse(await runPure(tool.run(JSON.stringify({ members: [`<@${ELM}>`], messages: ["Check"] }), { id: callId }))));
  };

  const refused403 = await askCustom(req403, "c-403");
  assert.match(refused403.error ?? "", /preview/iu);
  assert.equal(t.database.prepare("SELECT preview_message_id FROM officer_dm_drafts WHERE request_id = ? AND call_id = 'c-403'").get(req403)?.["preview_message_id"], null);

  previewBehavior = "404";
  const refused404 = await askCustom(req403, "c-403");
  assert.match(refused404.error ?? "", /preview/iu);

  previewBehavior = "lost";
  const refusedLost = await askCustom(req403, "c-403");
  assert.match(refusedLost.error ?? "", /preview/iu);
  assert.equal(customPreviews.length, 1);

  previewBehavior = "ok";
  const recoveredLost = await askCustom(req403, "c-403");
  assert.equal(recoveredLost.outcome, "preview");
  assert.equal(customPreviews.length, 1);
  assert.ok(postCount >= 4);

  const reqFailWrite = "700000000000000903";
  t.database.exec(`CREATE TRIGGER fail_preview_id_once BEFORE UPDATE OF preview_message_id ON officer_dm_drafts
    WHEN NEW.request_id = '${reqFailWrite}'
    BEGIN SELECT RAISE(ABORT, 'synthetic write fail'); END`);
  const failedWrite = await askCustom(reqFailWrite, "c-write");
  assert.match(failedWrite.error ?? "", /preview/iu);
  t.database.exec("DROP TRIGGER fail_preview_id_once");

  const recoveredWrite = await askCustom(reqFailWrite, "c-write");
  assert.equal(recoveredWrite.outcome, "preview");

  const reqRace = "700000000000000904";
  t.database.prepare("INSERT INTO officer_dm_drafts (request_id, call_id, requester_id, recipients, parts, status, preview_channel_id, preview_message_id, created_at) VALUES (?, 'c-race', ?, ?, ?, 'draft', ?, NULL, ?)")
    .run(reqRace, OFFICER, JSON.stringify([ELM]), JSON.stringify(["Race"]), DM_CHANNEL, NOW);
  t.database.prepare("UPDATE officer_dm_drafts SET status = 'discarded', decided_by = ?, decided_at = ? WHERE request_id = ? AND call_id = 'c-race'").run(OFFICER, NOW, reqRace);
  const discardedReplay = await askCustom(reqRace, "c-race");
  assert.equal(discardedReplay.outcome, "discarded");

  const reqSending = "700000000000000905";
  t.database.prepare("INSERT INTO officer_dm_drafts (request_id, call_id, requester_id, recipients, parts, status, preview_channel_id, preview_message_id, created_at) VALUES (?, 'c-send', ?, ?, ?, 'sending', ?, '399', ?)")
    .run(reqSending, OFFICER, JSON.stringify([ELM]), JSON.stringify(["Sending"]), DM_CHANNEL, NOW);
  const sendingReplay = await askCustom(reqSending, "c-send");
  assert.equal(sendingReplay.outcome, "sending");
});

test("concurrent draft creation reports stored draft recipients and competing updates between POST and ID write reload without overwriting", async context => {
  const t = open(context);

  const reqConcurrent = "700000000000000910";
  let injectedRace = false;

  const raceDb = {
    prepare: (sql: string) => {
      if (!injectedRace && sql.includes("INSERT OR IGNORE INTO officer_dm_drafts")) {
        injectedRace = true;
        t.database.prepare("INSERT INTO officer_dm_drafts (request_id, call_id, requester_id, recipients, parts, status, preview_channel_id, preview_message_id, created_at) VALUES (?, 'c-concurrent', ?, ?, ?, 'draft', ?, NULL, ?)")
          .run(reqConcurrent, OFFICER, JSON.stringify([ELM]), JSON.stringify(["Winner text"]), DM_CHANNEL, NOW);
      }

      return t.d1.prepare(sql);
    },
  };

  const raceEnv: WithDb<OfficerDmEnv> = { DB: raceDb, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET };
  const [raceTool] = effectTools(raceEnv, officerDmTools(raceEnv, t.fake.transport, { requester: OFFICER, requestId: reqConcurrent, channelId: DM_CHANNEL, now: NOW }));
  assert.ok(raceTool);

  const concurrentReply = Schema.decodeUnknownSync(looseStruct({
    outcome: Schema.optional(Schema.String),
    members: Schema.optional(Schema.Array(Schema.String)),
  }))(JSON.parse(await runPure(raceTool.run(JSON.stringify({ members: ["Rowan Fixture"], messages: ["Loser text"] }), { id: "c-concurrent" }))));

  assert.equal(concurrentReply.outcome, "preview");
  assert.deepEqual(concurrentReply.members, [`<@${ELM}>`]);

  const reqMidflightDiscard = "700000000000000911";
  let midflightAction: "discard" | "save_other_id" = "discard";

  const midflightTransport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";

    if (method === "POST" && path === `/channels/${DM_CHANNEL}/messages`) {
      const response = await t.fake.transport(input, init);

      if (midflightAction === "discard") {
        t.database.prepare("UPDATE officer_dm_drafts SET status = 'discarded', decided_by = ?, decided_at = ? WHERE request_id = ?").run(OFFICER, NOW, reqMidflightDiscard);
      } else {
        t.database.prepare("UPDATE officer_dm_drafts SET preview_message_id = '399999999999999999' WHERE request_id = ?").run(reqMidflightDiscard);
      }

      return response;
    }

    return t.fake.transport(input, init);
  };

  const midEnv: WithDb<OfficerDmEnv> = { DB: t.d1, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET };

  const [midDiscardTool] = effectTools(midEnv, officerDmTools(midEnv, withDiscordGlobalLimit(midflightTransport, createDiscordGlobalLimit()), {
    requester: OFFICER, requestId: reqMidflightDiscard, channelId: DM_CHANNEL, now: NOW,
  }));

  assert.ok(midDiscardTool);

  const discardedBetween = decodeResult(JSON.parse(await runPure(midDiscardTool.run(JSON.stringify({ members: [`<@${ELM}>`], messages: ["Hi"] }), { id: "c-mid-1" }))));
  assert.equal(discardedBetween.outcome, "discarded");
  assert.equal(t.database.prepare("SELECT preview_message_id FROM officer_dm_drafts WHERE request_id = ? AND call_id = 'c-mid-1'").get(reqMidflightDiscard)?.["preview_message_id"], null);

  midflightAction = "save_other_id";

  const [midSaveTool] = effectTools(midEnv, officerDmTools(midEnv, withDiscordGlobalLimit(midflightTransport, createDiscordGlobalLimit()), {
    requester: OFFICER, requestId: reqMidflightDiscard, channelId: DM_CHANNEL, now: NOW,
  }));

  assert.ok(midSaveTool);

  const racedIdBetween = decodeResult(JSON.parse(await runPure(midSaveTool.run(JSON.stringify({ members: [`<@${ELM}>`], messages: ["Hi"] }), { id: "c-mid-2" }))));
  assert.equal(racedIdBetween.outcome, "preview");
  assert.equal(t.database.prepare("SELECT preview_message_id FROM officer_dm_drafts WHERE request_id = ? AND call_id = 'c-mid-2'").get(reqMidflightDiscard)?.["preview_message_id"], "399999999999999999");
});
