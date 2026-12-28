import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { personalTopics } from "../corpus/privacy.ts";
import { historicalInput, type HistoricalInput, type Turn } from "../corpus/schema.ts";
import { FIXTURE_PREFIX, GUILD_ID, MEMBERS, fixtureId } from "../corpus/world.ts";

const dump = process.argv[2];

if (dump === undefined) throw new Error("Usage: node scripts/corpus-export.ts <dump-directory> [output-file]");

const OUTPUT = process.argv[3] ?? fileURLToPath(new URL("../corpus/historical-inputs.json", import.meta.url));

const nullableText = Schema.NullOr(Schema.String);

const rowSchema = Schema.Struct({
  message_id: Schema.String,
  requester_id: Schema.String,
  requester_tag: Schema.String,
  channel_id: Schema.String,
  request_text: Schema.String,
  created_at: Schema.String,
  reply_id: nullableText,
  reason: nullableText,
  revision_of: nullableText,
  reference_id: nullableText,
  conversation_text: nullableText,
});

type Row = typeof rowSchema.Type;

const adminSchema = Schema.Struct({ message_id: Schema.String, result: nullableText });

const memberSchema = Schema.Struct({ id: Schema.String, display_name: Schema.String, rank: Schema.String });

const decodeRowResults = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ results: Schema.Array(rowSchema) })));

const decodeAdminResults = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ results: Schema.Array(adminSchema) })));

const decodeMemberResults = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ results: Schema.Array(memberSchema) })));

const decodeStringMap = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

const decodeStringList = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const decodeHistoricalInput = Schema.decodeUnknownSync(historicalInput, strictFields);

function readResults<T>(name: string, decode: (value: Schema.Json) => readonly { readonly results: readonly T[] }[]): T[] {
  return decode(JSON.parse(readFileSync(join(dump ?? "", name), "utf8"))).flatMap(item => item.results);
}

function readOptional<T>(name: string, decode: (value: Schema.Json) => T, fallback: T): T {
  try {
    return decode(JSON.parse(readFileSync(join(dump ?? "", name), "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return fallback;
    throw error;
  }
}

const rows = readResults("bot_requests.json", decodeRowResults).toSorted((a, b) => a.created_at.localeCompare(b.created_at));

const admins = new Map(readResults("admin_requests.json", decodeAdminResults).map(item => [item.message_id, item.result]));

const members = readResults("members.json", decodeMemberResults);

const aliases = readOptional("aliases.json", decodeStringMap, {});

const withheld = new Set(readOptional("withheld.json", decodeStringList, []));

const channelKey = new Map(Object.entries(readOptional("channels.json", decodeStringMap, {})));

const ids = new Map(rows.map((row, index) => [row.message_id, `h${String(index + 1).padStart(3, "0")}`]));

const byReply = new Map(rows.flatMap(row => row.reply_id === null ? [] : [[row.reply_id, row] as const]));

const byMessage = new Map(rows.map(row => [row.message_id, row]));

const fold = (text: string) => text.normalize("NFKC");

const rankOrder = ["gm", "officer", "raider"];

const roster = members.toSorted((a, b) => rankOrder.indexOf(a.rank) - rankOrder.indexOf(b.rank) || a.id.localeCompare(b.id));

const rosterKeys = MEMBERS.filter(item => item.rank !== "guest");

const guestKeys = MEMBERS.filter(item => item.rank === "guest");

if (roster.length > rosterKeys.length) throw new Error("The fixture guild has fewer roster members than the dump");

const userKey = new Map<string, string>();

roster.forEach((member, index) => userKey.set(member.id, rosterKeys[index]?.key ?? ""));

let guestIndex = 0;

function keyFor(userId: string): string {
  const known = userKey.get(userId);

  if (known !== undefined) return known;
  const guest = guestKeys[guestIndex];

  if (guest === undefined) throw new Error(`The fixture guild needs more than ${guestKeys.length} guests`);
  guestIndex += 1;
  userKey.set(userId, guest.key);

  return guest.key;
}

for (const row of rows) keyFor(row.requester_id);

const fixtureMember = (key: string) => MEMBERS.find(item => item.key === key);

const memberByName = new Map(members.map(item => [fold(item.display_name).toLowerCase(), item]));

const COMMON = new Set(["common", "guest", "member", "pending"]);

const names = new Map<string, string>();

function addName(real: string, fixture: string): void {
  const key = fold(real).trim().toLowerCase();

  if (key.length >= 3) names.set(key, fixture);
}

for (const member of members) {
  const fixture = fixtureMember(keyFor(member.id));
  const cleaned = fold(member.display_name).replace(/\s+-\s+pending$/iu, "").trim();
  const parts = cleaned.split(/\s+/u);

  if (fixture === undefined) continue;
  const [first = "", ...rest] = fixture.name.split(" ");
  addName(cleaned, fixture.name);

  const head = parts[0] ?? "";
  const tail = parts.length > 1 ? parts[parts.length - 1] ?? "" : "";

  if (!COMMON.has(head.toLowerCase())) addName(head, first);

  if (tail !== "" && !COMMON.has(tail.toLowerCase())) addName(tail, rest.join(" ") || first);
}

for (const [alias, memberName] of Object.entries(aliases)) {
  const member = memberByName.get(fold(memberName).toLowerCase());
  const fixture = member === undefined ? undefined : fixtureMember(keyFor(member.id));

  if (fixture === undefined) throw new Error("An alias names a member that the dump does not hold");
  addName(alias, alias.includes(" ") ? fixture.name : fixture.name.split(" ")[0] ?? fixture.name);
}

for (const row of rows) {
  const fixture = fixtureMember(keyFor(row.requester_id));

  if (fixture !== undefined) addName(row.requester_tag, fixture.name.split(" ")[0] ?? fixture.name);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const nameRules = [...names.entries()].toSorted((a, b) => b[0].length - a[0].length)
  .map(([real, fixture]) => ({ pattern: new RegExp(`(?<![\\p{L}\\p{N}_])${escape(real)}(?![\\p{L}\\p{N}_])`, "giu"), fixture }));

const CHANNEL_POOL = ["general", "barrens", "music", "events", "announcements", "welcome", "raid", "prep", "review"];

function channelFor(channelId: string): string {
  const known = channelKey.get(channelId);

  if (known !== undefined) return known;
  const key = CHANNEL_POOL[channelKey.size % CHANNEL_POOL.length] ?? "general";
  channelKey.set(channelId, key);

  return key;
}

function clean(text: string): string {
  let out = fold(text);

  out = out.replace(/https:\/\/discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/gu, (_all, _guild: string, channel: string) => `https://discord.com/channels/${GUILD_ID}/${fixtureId(`channel.${channelFor(channel)}`)}/${FIXTURE_PREFIX}40000000000000001`);
  out = out.replace(/<@[!&]?(\d+)>/gu, (_all, id: string) => `<@${fixtureId(`member.${keyFor(id)}`)}>`);
  out = out.replace(/<#(\d+)>/gu, (_all, id: string) => `<#${fixtureId(`channel.${channelFor(id)}`)}>`);

  for (const rule of nameRules) out = out.replace(rule.pattern, rule.fixture);

  return out.replace(/[\w.+-]+@[\w-]+\.[\w.]+/gu, "[email]");
}

const SHARED_WITHHELD = (length: number) => `[pasted text of about ${Math.round(length / 100) * 100} characters, withheld as personal writing]`;

function contextText(text: string): string {
  const cleaned = clean(text).trim();

  if (cleaned.length <= 1_500) return cleaned;

  return `${cleaned.slice(0, 1_500).replace(/\s+\S*$/u, "")} [cut]`;
}

const REFUSAL = "discord_admin_reason:";

function botText(row: Row): string {
  if (row.conversation_text !== null) return row.conversation_text;

  if (row.reason?.startsWith(REFUSAL) === true) return row.reason.slice(REFUSAL.length);

  return admins.get(row.message_id) ?? "";
}

const COMPOSITE = /^([\s\S]*?)\nBot question: ([\s\S]*?)\nRequester answer: ([\s\S]*)$/u;

function turnsOf(row: Row, depth = 0): Turn[] {
  if (depth > 12) throw new Error("A thread is too deep");
  const channel = `channel.${channelFor(row.channel_id)}`;
  const who = `member.${keyFor(row.requester_id)}`;
  const base = { from: "member" as const, who, channel, attachments: [], unrecordedReply: false };
  const composite = COMPOSITE.exec(row.request_text);

  if (composite !== null && row.revision_of !== null) {
    const parent = byMessage.get(row.revision_of);

    if (parent === undefined) throw new Error("A clarification has no parent row");
    const before = turnsOf(parent, depth + 1);
    const question: Turn = { from: "bot", channel, text: contextText(composite[2] ?? ""), mention: false, attachments: [], unrecordedReply: false };
    const answer: Turn = { ...base, text: clean(composite[3] ?? ""), mention: false, replyTo: before.length };

    return [...before, question, answer];
  }

  const text = withheld.has(row.message_id) ? SHARED_WITHHELD(row.request_text.length) : clean(row.request_text);
  const reference = row.reference_id === null ? null : byReply.get(row.reference_id) ?? null;

  if (reference !== null) {
    const before = turnsOf(reference, depth + 1);
    const reply: Turn = { from: "bot", channel, text: contextText(botText(reference)), mention: false, attachments: [], unrecordedReply: false };

    return [...before, reply, { ...base, text, mention: false, replyTo: before.length }];
  }

  return [{ ...base, text, mention: true, unrecordedReply: row.reference_id !== null }];
}

const inputs: HistoricalInput[] = rows.map(row => decodeHistoricalInput({ id: ids.get(row.message_id), observed: row.created_at.slice(0, 10), turns: turnsOf(row) }));

const text = fold(JSON.stringify(inputs, null, 2));

const leaks: string[] = [];

for (const match of text.matchAll(/\d{17,20}/gu)) if (!match[0].startsWith(FIXTURE_PREFIX)) leaks.push("an ID outside the fixture range");

for (const [real] of names) if (new RegExp(`(?<![\\p{L}\\p{N}_])${escape(real)}(?![\\p{L}\\p{N}_])`, "iu").test(text)) leaks.push("a real name or tag");

for (const row of rows) if (text.includes(row.message_id) || text.includes(row.requester_id) || text.includes(row.channel_id)) leaks.push("a raw ID");

if (leaks.length > 0) throw new Error(`The output still holds personal data: ${[...new Set(leaks)].join(", ")}`);

const personal = inputs.flatMap(input => {
  const topics = [...new Set(input.turns.flatMap(turn => personalTopics(turn.text)))];

  return topics.length === 0 ? [] : [`${input.id} (${topics.join(", ")})`];
});

if (personal.length > 0) throw new Error(`The output holds personal writing: ${personal.join("; ")}. Withhold the row in withheld.json.`);

mkdirSync(dirname(OUTPUT), { recursive: true });

const output = JSON.stringify(inputs, (key, value: Schema.Json) => {
  if (key === "mention" && value === true) return undefined;

  if (key === "attachments" && Array.isArray(value) && value.length === 0) return undefined;

  if (key === "unrecordedReply" && value === false) return undefined;

  return value;
}, 2);

writeFileSync(OUTPUT, `${output}\n`);

console.log(`Wrote ${inputs.length} sanitized inputs; ${guestIndex} guest identities, ${channelKey.size} channels, ${names.size} names replaced.`);
