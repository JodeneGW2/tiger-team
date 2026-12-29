import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { setTimeout as delay } from "node:timers/promises";
import { connectGateway, type GatewaySocket, type GatewaySession, type Mention } from "@tiger/core/discord-gateway";
import { runGatewayLoop, type GatewayInfo } from "../src/main.ts";

const decodeIntents = Schema.decodeUnknownSync(Schema.Struct({ intents: Schema.Finite }));

const decodeSeq = Schema.decodeUnknownSync(Schema.Struct({ seq: Schema.Finite }));

const decodeIdentifyProperties = Schema.decodeUnknownSync(Schema.Struct({ properties: Schema.Struct({ browser: Schema.String, device: Schema.String }) }));

const decodeSentPacket = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  op: Schema.Finite,
  d: Schema.optional(Schema.Json),
})));

class Socket implements GatewaySocket {
  onmessage: GatewaySocket["onmessage"] = null;
  onclose: GatewaySocket["onclose"] = null;
  onerror: GatewaySocket["onerror"] = null;
  sent: ReturnType<typeof decodeSentPacket>[] = [];

  send(data: string): void { this.sent.push(decodeSentPacket(data)); }
  close(): void { this.onclose?.({ code: 4000 }); }
  receive(data: string): void { this.onmessage?.({ data }); }
}

function session(): GatewaySession {
  return { sequence: null, sessionId: null, resumeUrl: null, botId: null, botRoleIds: new Map() };
}

const ready = JSON.stringify({ op: 0, t: "READY", s: 1, d: { session_id: "test-session", resume_gateway_url: "wss://gateway-us-east1-b.discord.gg", user: { id: "100000000000000001" } } });

interface MessageExtra {
  readonly message_reference?: { readonly message_id: string; readonly channel_id?: string };
  readonly referenced_message?: { readonly author: { readonly id: string }; readonly content?: string };
}

function messagePayload(id: string, mentions = ["100000000000000001"], extra: MessageExtra = {}) {
  return { id, guild_id: "200000000000000001", channel_id: "300000000000000001", author: { id: "400000000000000001", username: "Builder" }, content: "Change the page", mentions: mentions.map(mentionId => ({ id: mentionId })), ...extra };
}

function message(id: string, mentions = ["100000000000000001"], options: { readonly s?: number; readonly extra?: MessageExtra } = {}): string {
  return JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: options.s ?? 2, d: messagePayload(id, mentions, options.extra) });
}

test("Gateway identifies with the four intents (guilds, guild messages, DMs, message content) and forwards only bot mentions", async () => {
  const socket = new Socket();
  const state = session();
  const stop = new AbortController();
  const mentions: Mention[] = [];
  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => socket, mention: async value => { mentions.push(value); } });
  socket.receive(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  socket.receive(ready);
  socket.receive(message("500000000000000001", []));
  socket.receive(message("500000000000000002"));
  await delay(5);
  const identify = socket.sent.find(packet => packet.op === 2);
  assert.equal(decodeIntents(identify?.d).intents, 1 | 512 | 4096 | 32768);
  assert.equal(mentions.length, 1);
  assert.equal(mentions[0]?.id, "500000000000000002");
  assert.equal(state.sequence, 2);
  stop.abort();
  await pending;
});

function readyGateway() {
  const socket = new Socket();
  const stop = new AbortController();
  const mentions: Mention[] = [];
  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: session(), signal: stop.signal, connect: () => socket, mention: async value => { mentions.push(value); } });
  socket.receive(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  socket.receive(ready);

  return { socket, stop, mentions, pending };
}

test("Gateway drops other guild chat, and never sends a bot or webhook message", async () => {
  const { socket, stop, mentions, pending } = readyGateway();
  socket.receive(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 1, d: { id: "500000000000000001", guild_id: "200000000000000001", channel_id: "300000000000000001", author: { id: "400000000000000001", username: "Builder" }, content: "", mentions: [{ id: "400000000000000009" }], attachments: [{ url: "https://cdn.discordapp.com/fixture-only.png" }] } }));
  socket.receive(message("500000000000000002"));
  socket.receive(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 3, d: { id: "500000000000000003", guild_id: "200000000000000001", channel_id: "300000000000000001", author: { id: "400000000000000002", username: "Bot", bot: true }, content: "beep", mentions: [] } }));
  socket.receive(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 4, d: { id: "500000000000000004", channel_id: "300000000000000001", author: { id: "400000000000000001", username: "Builder" }, content: "a DM", mentions: [] } }));
  await delay(5);
  assert.deepEqual(mentions.map(item => item.id), ["500000000000000002", "500000000000000004"], "a mention, and the DM, which needs no mention");
  assert.equal(mentions[1]?.guild_id, undefined, "the DM has no guild");
  assert.deepEqual(mentions[1]?.mentions, []);
  stop.abort();
  await pending;
});

test("Gateway forwards the server nickname and display name, and nothing else of the member", async () => {
  const { socket, stop, mentions, pending } = readyGateway();
  const author = { id: "400000000000000001", username: "Builder", global_name: "Builder Global", avatar: "private-hash" };
  const member = { nick: "Builder Nick", roles: ["600000000000000001"], joined_at: "2026-01-01T00:00:00.000Z", premium_since: null };
  const d = { id: "500000000000000003", guild_id: "200000000000000001", channel_id: "300000000000000001", author, member, content: "Change the page", mentions: [{ id: "100000000000000001" }] };
  socket.receive(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 2, d }));
  socket.receive(message("500000000000000004"));
  await delay(5);
  assert.deepEqual(mentions[0]?.member, { nick: "Builder Nick" });
  assert.deepEqual(mentions[0]?.author, { id: "400000000000000001", username: "Builder", global_name: "Builder Global" });
  assert.equal(Object.hasOwn(mentions[1] ?? {}, "member"), false, "a message without a member field forwards none");
  assert.doesNotMatch(JSON.stringify(mentions), /roles|joined_at|private-hash/u);
  stop.abort();
  await pending;
});

test("Gateway resumes with the last sequence, and invalid session forces identify", async () => {
  const state = session();
  state.sequence = 42;
  state.sessionId = "session";
  state.resumeUrl = "wss://gateway-us-east1-b.discord.gg";
  const socket = new Socket();
  const stop = new AbortController();
  let url = "";

  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal,
    connect: value => { url = value;

 return socket; }, mention: async () => {},
  });

  socket.receive(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  await delay(5);
  assert.match(url, /gateway-us-east1-b/u);
  const resume = socket.sent.find(packet => packet.op === 6);
  assert.equal(decodeSeq(resume?.d).seq, 42);
  socket.receive(JSON.stringify({ op: 9, d: false }));
  assert.equal(await pending, 4000);
  assert.equal(state.sessionId, null);
  assert.equal(state.sequence, null);
});

test("a missing heartbeat ACK reconnects, and a server heartbeat gets an immediate answer", async () => {
  const socket = new Socket();
  const stop = new AbortController();
  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: session(), signal: stop.signal, connect: () => socket, mention: async () => {} });
  socket.receive(JSON.stringify({ op: 1, d: null }));
  assert.equal(socket.sent[0]?.op, 1);
  socket.receive(JSON.stringify({ op: 10, d: { heartbeat_interval: 10 } }));
  assert.equal(await pending, 4000);
  assert.ok(socket.sent.some(packet => packet.op === 1));
});

test("failed spooling does not advance the sequence; malformed frames reconnect", async () => {
  const socket = new Socket();
  const state = session();
  const stop = new AbortController();
  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => socket, mention: async () => { throw new Error("Disk full"); } });
  socket.receive(ready);
  await delay(5);
  socket.receive(message("500000000000000001"));
  assert.equal(await pending, 4000);
  assert.equal(state.sequence, 1);
  const broken = new Socket();
  const malformed = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: session(), signal: stop.signal, connect: () => broken, mention: async () => {} });
  broken.receive("not json");
  assert.equal(await malformed, 4000);
});

test("Gateway forwards bot replies with the ping off and removes the referenced body", async () => {
  const socket = new Socket();
  const state = session();
  const stop = new AbortController();
  const mentions: Mention[] = [];
  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => socket, mention: async value => { mentions.push(value); } });
  socket.receive(ready);
  socket.receive(message("500000000000000003", [], { extra: {
    message_reference: { message_id: "700000000000000001" },
    referenced_message: { author: { id: "100000000000000001" }, content: "Do not forward this body" },
  } }));
  await delay(5);
  assert.equal(mentions.length, 1);
  assert.deepEqual(mentions[0]?.message_reference, { message_id: "700000000000000001" });
  assert.deepEqual(mentions[0]?.mentions, []);
  assert.doesNotMatch(JSON.stringify(mentions), /Do not forward|referenced_message/u);
  stop.abort();
  await pending;
});

type ReplyExtra = Partial<{ flags: number }>;

test("Gateway sends a guild reply to the bot with no ping, also a silent one, and drops a reply to someone else", async () => {
  const { socket, stop, mentions, pending } = readyGateway();

  const reply = (id: string, to: string, extra: ReplyExtra = {}) => JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 2, d: {
    id, guild_id: "200000000000000001", channel_id: "300000000000000001", author: { id: "400000000000000001", username: "Builder" }, content: "and then?", mentions: [],
    message_reference: { message_id: "500000000000000010", channel_id: "300000000000000001" }, referenced_message: { author: { id: to } }, ...extra,
  } });

  socket.receive(reply("500000000000000011", "100000000000000001"));
  socket.receive(reply("500000000000000012", "100000000000000001", { flags: 4_096 }));
  socket.receive(reply("500000000000000013", "400000000000000002"));
  await delay(5);
  assert.deepEqual(mentions.map(item => item.id), ["500000000000000011", "500000000000000012"]);
  assert.equal(mentions[0]?.message_reference?.message_id, "500000000000000010");
  stop.abort();
  await pending;
});

interface DmExtra {
  readonly author?: { readonly id: string; readonly username: string; readonly bot?: boolean };
  readonly webhook_id?: string;
  readonly message_reference?: { readonly message_id: string; readonly channel_id: string };
  readonly referenced_message?: { readonly author: { readonly id: string } };
}

test("Gateway forwards a DM from a person through the spool, and never a DM from a bot or a webhook", async () => {
  const { socket, stop, mentions, pending } = readyGateway();
  const dm = (id: string, extra: DmExtra = {}) => JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 5, d: { id, channel_id: "600000000000000001", author: { id: "400000000000000001", username: "Builder", global_name: "Builder" }, content: "when is raid", mentions: [], ...extra } });
  socket.receive(dm("500000000000000011"));
  socket.receive(dm("500000000000000012", { author: { id: "400000000000000002", username: "Bot", bot: true } }));
  socket.receive(dm("500000000000000013", { webhook_id: "700000000000000001" }));
  socket.receive(dm("500000000000000014", { message_reference: { message_id: "500000000000000010", channel_id: "600000000000000001" }, referenced_message: { author: { id: "100000000000000001" } } }));
  await delay(5);
  assert.deepEqual(mentions.map(item => item.id), ["500000000000000011", "500000000000000014"]);
  assert.equal(mentions[0]?.content, "when is raid");
  assert.equal(mentions[1]?.message_reference?.message_id, "500000000000000010");
  assert.equal("referenced_message" in (mentions[1] ?? {}), false, "the body of the referenced message does not leave the relay");
  stop.abort();
  await pending;
});

test("Gateway accepts only its verified managed role and normalizes one durable dispatch", async () => {
  const socket = new Socket();
  const stop = new AbortController();
  const mentions: Mention[] = [];
  const state = session();
  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => socket, mention: async value => { mentions.push(value); } });
  const bot = "100000000000000001";
  const own = "600000000000000001";
  const other = "600000000000000002";
  const untagged = "600000000000000003";
  const unmanaged = "600000000000000004";

  socket.receive(ready);
  socket.receive(JSON.stringify({ op: 0, t: "GUILD_CREATE", s: 2, d: { id: "200000000000000001", roles: [
    { id: own, managed: true, tags: { bot_id: bot } },
    { id: other, name: "Tiger Team", managed: true, tags: { bot_id: "100000000000000002" } },
    { id: untagged, name: "Tiger Team", managed: true },
    { id: unmanaged, managed: false, tags: { bot_id: bot } },
  ] } }));
  const base = { guild_id: "200000000000000001", channel_id: "300000000000000001", author: { id: "400000000000000001", username: "Builder" }, content: `Question <@&${own}> and <@&${other}>`, mentions: [] };

  const cases = [
    { mention_roles: [own] },
    { mention_roles: [other] },
    { mention_roles: [untagged] },
    { mention_roles: [unmanaged] },
    {},
    { mention_roles: [] },
    { mention_roles: [own], guild_id: "200000000000000002" },
    { mention_roles: [own], author: { ...base.author, bot: true } },
    { mention_roles: [own], webhook_id: "700000000000000001" },
    { mention_roles: [own], mentions: [{ id: bot }, { id: base.author.id }] },
  ];

  try {
    for (const [index, extra] of cases.entries()) {
      socket.receive(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: index + 3, d: { ...base, id: String(500000000000000001n + BigInt(index)), ...extra } }));
    }

    await delay(10);
    assert.deepEqual(mentions.map(value => value.id), ["500000000000000001", "500000000000000010"]);
    assert.deepEqual(mentions[0], { ...base, id: "500000000000000001", content: `Question <@${bot}> and <@&${other}>`, mentions: [{ id: bot }] });
    assert.deepEqual(mentions[1]?.mentions, [{ id: bot }], "a user and role mention produce one bot mention");
    assert.equal(state.sequence, 12, "all events complete without a reconnect");
  } finally { stop.abort(); await pending; }
});

test("Gateway refreshes managed role metadata and keeps it across resume", async () => {
  const state = session();
  const bot = "100000000000000001";
  const guild = "200000000000000001";
  const role = { id: "600000000000000001", managed: true, tags: { bot_id: bot } };
  const socket = new Socket();
  const stop = new AbortController();
  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => socket, mention: async () => {} });
  let sequence = 1;

  async function event(t: string, d: Schema.Json): Promise<void> {
    socket.receive(JSON.stringify({ op: 0, t, s: ++sequence, d }));
    await delay(5);
    assert.equal(state.sequence, sequence);
  }

  try {
    socket.receive(ready);
    await event("GUILD_CREATE", { id: guild, roles: [role] });
    assert.equal(state.botRoleIds.get(guild), role.id);
    await event("GUILD_ROLE_UPDATE", { guild_id: guild, role: { ...role, tags: {} } });
    assert.equal(state.botRoleIds.has(guild), false);
    await event("GUILD_ROLE_CREATE", { guild_id: guild, role });
    await event("GUILD_ROLE_DELETE", { guild_id: guild, role_id: "600000000000000099" });
    assert.equal(state.botRoleIds.get(guild), role.id);
    await event("GUILD_ROLE_DELETE", { guild_id: guild, role_id: role.id });
    assert.equal(state.botRoleIds.has(guild), false);
    await event("GUILD_ROLE_CREATE", { guild_id: guild, role });
    await event("GUILD_DELETE", { id: guild, unavailable: true });
    assert.equal(state.botRoleIds.has(guild), false);
    await event("GUILD_CREATE", { id: guild, unavailable: true });
    assert.equal(state.botRoleIds.has(guild), false);
    await event("GUILD_CREATE", { id: guild, roles: [role] });
  } finally { stop.abort(); await pending; }

  const resumed = new Socket();
  const resumeStop = new AbortController();
  const mentions: Mention[] = [];
  const resumePending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: resumeStop.signal, connect: () => resumed, mention: async value => { mentions.push(value); } });

  try {
    resumed.receive(JSON.stringify({ op: 0, t: "RESUMED", s: ++sequence, d: {} }));
    const d = { id: "500000000000000001", guild_id: guild, channel_id: "300000000000000001", author: { id: "400000000000000001", username: "Builder" }, content: `<@&${role.id}>`, mentions: [], mention_roles: [role.id] };
    resumed.receive(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: ++sequence, d }));
    resumed.receive(ready);
    resumed.receive(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: ++sequence, d: { ...d, id: "500000000000000002" } }));
    await delay(10);
    assert.deepEqual(mentions.map(value => value.id), [d.id], "resume keeps metadata; a fresh READY clears it until guild metadata arrives");
  } finally { resumeStop.abort(); await resumePending; }
});

test("Gateway names its session, reports each heartbeat answer, and saves the session only after the mention is stored", async () => {
  const socket = new Socket();
  const state = session();
  const stop = new AbortController();
  const order: string[] = [];
  let acks = 0;

  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => socket, client: "tiger-team-cloud",
    onAck: () => { acks += 1; },
    checkpoint: saved => { order.push(`checkpoint:${saved.sequence}`); },
    mention: async value => { await delay(5); order.push(`mention:${value.id}`); },
  });

  socket.receive(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  socket.receive(ready);
  socket.receive(message("500000000000000002"));
  socket.receive(JSON.stringify({ op: 11 }));
  await delay(30);
  const identify = decodeIdentifyProperties(socket.sent.find(packet => packet.op === 2)?.d);
  assert.deepEqual(identify.properties, { browser: "tiger-team-cloud", device: "tiger-team-cloud" });
  assert.equal(acks, 1);
  assert.deepEqual(order, ["checkpoint:1", "mention:500000000000000002", "checkpoint:2"], "the sequence 2 is saved after the mention");
  stop.abort();
  await pending;
});

test("Gateway keeps the session resumable on a stop: it closes with 4000, never 1000 or 1001", async () => {
  const socket = new Socket();
  const closes: (number | undefined)[] = [];

  socket.close = (code?: number) => {
    closes.push(code);
    socket.onclose?.({ code: code ?? 1005 });
  };

  const stop = new AbortController();
  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: session(), signal: stop.signal, connect: () => socket, mention: async () => {} });
  socket.receive(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  stop.abort();
  await pending;
  assert.deepEqual(closes, [4000]);
});

test("Gateway tells the owner when an invalid session clears the session", async () => {
  const socket = new Socket();
  const state = session();
  state.sessionId = "old";
  state.sequence = 9;
  const saved: (number | null)[] = [];
  const stop = new AbortController();
  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => socket, mention: async () => {}, checkpoint: value => { saved.push(value.sequence); } });
  socket.receive(JSON.stringify({ op: 9, d: false }));
  await pending;
  assert.deepEqual(saved, [null]);
  assert.equal(state.sessionId, null);
});

test("Gateway stops queued packets after a failed mention, so a later sequence never replaces the lost one", async () => {
  const socket = new Socket();
  const state = session();
  const stop = new AbortController();
  const stored: string[] = [];

  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => socket,
    mention: async value => {
      await delay(5);

      if (value.id === "500000000000000002") throw new Error("The spool is full.");
      stored.push(value.id);
    },
  });

  socket.receive(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  socket.receive(ready);
  socket.receive(message("500000000000000002", undefined, { s: 2 }));
  socket.receive(message("500000000000000003", undefined, { s: 3 }));
  assert.equal(await pending, 4000);
  await delay(30);
  assert.deepEqual(stored, [], "the queued mention was not stored out of order");
  assert.equal(state.sequence, 1, "the sequence stays before the lost mention, so Discord sends both again");
  stop.abort();
});

test("Gateway lets a slow spool write of an old session finish without moving the cursor of a new READY session", async () => {
  const state = session();
  const stop = new AbortController();
  let release: () => void = () => {};

  const slow = new Promise<void>(resolve => { release = resolve; });
  const saved: string[] = [];
  const checkpoint = (value: GatewaySession) => { saved.push(`${value.sessionId}:${value.sequence}`); };

  const first = new Socket();
  const firstPending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => first, checkpoint, mention: () => slow });
  first.receive(ready);
  first.receive(message("500000000000000001", undefined, { s: 500 }));
  await delay(5);
  first.onclose?.({ code: 4009 });
  assert.equal(await firstPending, 4009);

  const second = new Socket();
  const secondPending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => second, checkpoint, mention: async () => {} });

  try {
    second.receive(JSON.stringify({ op: 0, t: "READY", s: 1, d: { session_id: "next-session", resume_gateway_url: "wss://gateway-us-east1-b.discord.gg", user: { id: "100000000000000001" } } }));
    await delay(5);
    release();
    await delay(5);
    assert.deepEqual([state.sessionId, state.sequence], ["next-session", 1]);
    assert.equal(saved.at(-1), "next-session:1");
  } finally { stop.abort(); await secondPending; }
});

test("Gateway lets a slow spool write of a resumable-closed socket finish without rewinding a resumed cursor", async () => {
  const state = session();
  const stop = new AbortController();
  let release: () => void = () => {};

  const slow = new Promise<void>(resolve => { release = resolve; });
  const saved: string[] = [];
  const checkpoint = (value: GatewaySession) => { saved.push(`${value.sessionId}:${value.sequence}`); };

  const first = new Socket();
  const firstPending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => first, checkpoint, mention: () => slow });
  first.receive(ready);
  first.receive(message("500000000000000001", undefined, { s: 500 }));
  await delay(5);
  first.onclose?.({ code: 1006 });
  assert.equal(await firstPending, 1006);

  const second = new Socket();
  const secondPending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: state, signal: stop.signal, connect: () => second, checkpoint, mention: async () => {} });

  try {
    second.receive(message("500000000000000002", undefined, { s: 502 }));
    await delay(5);
    release();
    await delay(5);
    assert.deepEqual([state.sessionId, state.sequence], ["test-session", 502]);
    assert.equal(saved.at(-1), "test-session:502");
  } finally { stop.abort(); await secondPending; }
});

test("Gateway ignores delayed close and heartbeat ACK from a finished socket", async () => {
  const state = session();
  const stop = new AbortController();
  let ackTime = 0;

  const first = new Socket();

  const firstPending = connectGateway({
    token: "synthetic-token",
    gatewayUrl: "wss://gateway.discord.gg",
    session: state,
    signal: stop.signal,
    connect: () => first,
    onAck: () => { ackTime = 100; },
    mention: async () => {},
  });

  first.receive(ready);
  await delay(5);
  first.onerror?.();
  assert.equal(await firstPending, 4000);

  const second = new Socket();

  const secondPending = connectGateway({
    token: "synthetic-token",
    gatewayUrl: "wss://gateway.discord.gg",
    session: state,
    signal: stop.signal,
    connect: () => second,
    onAck: () => { ackTime = 200; },
    mention: async () => {},
  });

  try {
    second.receive(JSON.stringify({
      op: 0,
      t: "READY",
      s: 7,
      d: { session_id: "socket-b-session", resume_gateway_url: "wss://gateway-us-east1-c.discord.gg", user: { id: "100000000000000001" } },
    }));
    second.receive(JSON.stringify({ op: 11 }));
    await delay(5);
    assert.equal(ackTime, 200);

    first.onclose?.({ code: 4009 });
    first.receive(JSON.stringify({ op: 11 }));
    await delay(5);

    assert.equal(state.sessionId, "socket-b-session");
    assert.equal(state.sequence, 7);
    assert.equal(state.resumeUrl, "wss://gateway-us-east1-c.discord.gg");
    assert.equal(ackTime, 200);
  } finally { stop.abort(); await secondPending; }
});

test("Gateway loop waits for identify reset after allowance hits 0 while allowing valid RESUME immediately", async () => {
  const state = session();
  const stop = new AbortController();
  const sockets: Socket[] = [];
  const sleeps: number[] = [];

  const discoveries: GatewayInfo[] = [
    { url: "wss://gateway.discord.gg", session_start_limit: { remaining: 0, reset_after: 45_000 } },
    { url: "wss://gateway.discord.gg", session_start_limit: { remaining: 2, reset_after: 60_000 } },
  ];

  let discoverCalls = 0;

  const loop = runGatewayLoop({
    token: "synthetic-token",
    gateway: { url: "wss://gateway.discord.gg", session_start_limit: { remaining: 1, reset_after: 45_000 } },
    session: state,
    signal: stop.signal,
    discover: async () => {
      discoverCalls += 1;
      const next = discoveries.shift();
      assert.ok(next !== undefined);

      return next;
    },
    connect: () => {
      const socket = new Socket();
      sockets.push(socket);

      void delay(5).then(async () => {
        socket.receive(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));

        if (sockets.length === 1) {
          socket.receive(ready);
          await delay(5);
          socket.onclose?.({ code: 1006 });
        } else if (sockets.length === 2) {
          socket.receive(JSON.stringify({ op: 0, t: "RESUMED", s: 2, d: {} }));
          await delay(5);
          socket.receive(JSON.stringify({ op: 9, d: false }));
        } else if (sockets.length === 3) {
          socket.receive(ready);
          await delay(5);
          stop.abort();
        }
      });

      return socket;
    },
    mention: async () => {},
    onAck: () => {},
    sleep: async ms => { sleeps.push(ms); },
    warn: () => {},
    now: () => 1_000,
    random: () => 0,
  });

  await loop;

  assert.equal(sockets.length, 3);
  assert.ok(sockets[0]?.sent.some(packet => packet.op === 2), "first connect sends IDENTIFY");
  assert.ok(sockets[1]?.sent.some(packet => packet.op === 6), "second connect sends RESUME without waiting for reset");
  assert.ok(sockets[2]?.sent.some(packet => packet.op === 2), "third connect sends IDENTIFY after reset");
  assert.equal(discoverCalls, 2, "discovery refreshes when allowance is exhausted and after reset wait");
  assert.deepEqual(sleeps, [10_000, 20_000, 45_000], "resume skips reset wait while invalidated session waits for reset_after");
});

const REPORT_CHANNEL = "300000000000000009";

interface PostFields {
  readonly type?: number;
  readonly mentions?: { readonly id: string }[];
  readonly author?: { readonly id: string; readonly username: string; readonly bot?: boolean };
  readonly webhook_id?: string;
  readonly channel_id?: string;
  readonly guild_id?: string | undefined;
}

function post(id: string, d: PostFields = {}): string {
  return JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 2, d: { id, guild_id: "200000000000000001", channel_id: REPORT_CHANNEL, author: { id: "400000000000000001", username: "Builder" }, content: "The loot window is empty", mentions: [], mention_roles: ["600000000000000001"], attachments: [{ url: "https://cdn.discordapp.com/fixture-only.png" }], ...d } });
}

test("Gateway forwards a member post of the report channel without a mention, and nothing else of that kind", async () => {
  const socket = new Socket();
  const stop = new AbortController();
  const mentions: Mention[] = [];
  const pending = connectGateway({ token: "synthetic-token", gatewayUrl: "wss://gateway.discord.gg", session: session(), signal: stop.signal, connect: () => socket, reportChannelId: REPORT_CHANNEL, mention: async value => { mentions.push(value); } });
  socket.receive(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  socket.receive(ready);
  socket.receive(post("500000000000000001"));
  socket.receive(post("500000000000000002", { type: 19, mentions: [{ id: "400000000000000009" }] }));
  socket.receive(post("500000000000000003", { type: 7 }));
  socket.receive(post("500000000000000004", { author: { id: "400000000000000002", username: "Bot", bot: true } }));
  socket.receive(post("500000000000000005", { webhook_id: "700000000000000001" }));
  socket.receive(post("500000000000000006", { channel_id: "300000000000000001" }));
  socket.receive(post("500000000000000007", { guild_id: undefined }));
  await delay(5);
  assert.deepEqual(mentions.map(item => item.id), ["500000000000000001", "500000000000000002", "500000000000000007"], "two member posts of the channel, and a DM, which needs no mention");
  assert.equal(mentions[0]?.has_attachments, true);
  assert.equal(mentions[0]?.type, undefined);
  assert.equal(mentions[1]?.type, 19);
  assert.deepEqual(mentions[1]?.mentions, [], "only the bot can stay in the mentions");
  assert.equal(JSON.stringify(mentions).includes("fixture-only"), false, "no attachment link leaves the relay");
  assert.equal(JSON.stringify(mentions).includes("600000000000000001"), false, "no role data leaves the relay");
  stop.abort();
  await pending;
});

test("Gateway without a report channel drops the same posts, and a mention in the report channel still goes on", async () => {
  const { socket, stop, mentions, pending } = readyGateway();
  socket.receive(post("500000000000000001"));
  socket.receive(post("500000000000000002", { mentions: [{ id: "100000000000000001" }] }));
  await delay(5);
  assert.deepEqual(mentions.map(item => item.id), ["500000000000000002"]);
  stop.abort();
  await pending;
});

test("the standalone relay loads the shared modules with its pinned Effect version", t => {
  const root = mkdtempSync(join(tmpdir(), "relay-stage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("sh", [fileURLToPath(new URL("../stage.sh", import.meta.url)), join(root, "release")]);
});

test("the relay can stage a hoisted Effect and rejects a missing entry point import", t => {
  const root = mkdtempSync(join(tmpdir(), "relay-workspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "checkout");
  const source = fileURLToPath(new URL("../../../", import.meta.url));

  for (const path of ["package.json", "apps/relay/package.json", "apps/relay/src", "apps/relay/stage.sh", "packages/core/package.json", "packages/core/src/bounded-stream.ts", "packages/core/src/crypto.ts", "packages/core/src/discord-gateway.ts", "packages/core/src/discord-id.ts", "packages/core/src/relay-ingress.ts", "packages/core/src/request-hooks.ts", "packages/core/src/schema.ts"]) {
    cpSync(join(source, path), join(workspace, path), { recursive: true });
  }

  cpSync(dirname(fileURLToPath(import.meta.resolve("effect/package.json"))), join(workspace, "node_modules/effect"), { recursive: true });
  const stage = (name: string) => execFileSync("sh", [join(workspace, "apps/relay/stage.sh"), join(root, name)], { stdio: "pipe" });

  stage("valid");
  appendFileSync(join(workspace, "apps/relay/src/main.ts"), '\nimport "./missing-relay-module.ts";\n');
  assert.throws(() => stage("incomplete"), /missing-relay-module/u);
});
