import assert from "node:assert/strict";
import { test } from "node:test";
import { eventCard, newRunAlert, quietCard } from "../src/events-card.ts";
import { dungeonOptions, decodeEventInput, type GuildEvent, type EventAttendee } from "../src/events-domain.ts";

const env = { FORM_SECRET: "synthetic-dungeon-card-signing-key", PUBLIC_SITE_ORIGIN: "https://tiger.test" };

function dungeon(): GuildEvent {
  const startsAt = new Date(Date.now() + 3_600_000).toISOString();

  return { ...decodeEventInput({ title: "Dungeon run", description: "Bring potions.", kind: "dungeon", startsAt,
    endsAt: new Date(Date.now() + 7_200_000).toISOString(), timeZone: "America/Chicago", channelId: "300000000000000001",
    status: "published", capacity: 5, options: dungeonOptions, reminderMinutes: [30] }),
  id: "abcdef0123456789", creatorId: "400000000000000001", createdAt: startsAt, updatedAt: startsAt, version: 1, attendees: [] };
}

test("dungeon Discord cards show missing roles and explicit waiting-list actions", async () => {
  const event = dungeon();

  const attendees = [
    { memberId: "tank", displayName: "Tank name", optionId: "tank", joinedAt: event.startsAt, sequence: 1, status: "confirmed" as const },
    { memberId: "waiting", displayName: "Waiting tank", optionId: "tank", joinedAt: event.startsAt, sequence: 2, status: "waiting" as const },
  ];

  const card = await eventCard({ ...event, attendees }, env);
  const fields = card.embeds?.[0]?.fields;

  assert.deepEqual(fields?.map(field => field.name), ["🛡 Tank (1/1)", "⏳ Tank waiting (1)", "➕ Healer (0/1)", "⚔ DPS (0/3)"]);
  assert.equal(fields?.[0]?.value, "`1` Tank name");
  assert.equal(fields?.[1]?.value, "`2` Waiting tank", "the waiting list shows each name, not only a count");
  assert.equal(fields?.[2]?.value, "Open place");
  assert.equal(fields?.[3]?.value, "Open place\nOpen place\nOpen place");
  assert.deepEqual(card.components?.[0]?.components.map(button => button.label), ["Join waiting list as Tank", "Join as Healer", "Join as DPS", "Withdraw"]);
  assert.ok(card.components?.[0]?.components.every(button => button.custom_id !== undefined && !button.disabled));
  assert.deepEqual(card.allowed_mentions, { parse: [] });
});

test("dungeon Discord rosters bound long names, neutralize markup and fit embed limits", async () => {
  const event = dungeon();
  const name = "<@everyone>\n[link](https://example.test) `code` **bold** " + "x".repeat(1000);

  const attendees: EventAttendee[] = ["tank", "healer", "dps", "dps", "dps"].map((optionId, sequence) => ({ memberId: String(sequence), displayName: name, optionId,
    status: "confirmed" as const, joinedAt: event.startsAt, sequence }));

  for (let sequence = 5; sequence < 500; sequence++) attendees.push({ memberId: String(sequence), displayName: name, optionId: "dps", status: "waiting", joinedAt: event.startsAt, sequence });
  const card = await eventCard({ ...event, description: "n".repeat(2000), attendees }, env);
  const embed = card.embeds?.[0];
  assert.ok(embed);
  const values = embed.fields?.map(field => field.value) ?? [];

  assert.ok(values.every(value => value.length <= 1024));
  assert.ok(values.every(value => !value.includes("<@")));
  assert.ok(values[0]?.includes("\\[link\\]\\(ht…"), "a long name ends with an ellipsis after 20 characters");
  assert.ok(embed.fields?.some(field => field.name === "⏳ DPS waiting (495)"));
  assert.ok(values.some(value => /And \d+ more/u.test(value)), "a long waiting list counts the names that do not fit");
  assert.ok((embed.description?.length ?? 0) <= 4096);
  assert.ok((embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0) < 6000);
  assert.deepEqual(card.allowed_mentions, { parse: [] });
});

test("general Discord cards retain custom options without dungeon role fields", async () => {
  const event = { ...dungeon(), kind: "general" as const, capacity: null, options: [{ id: "yes", label: "Attend", capacity: null, emoji: null, requiredRoleIds: [], reminders: true }] };
  const card = await eventCard(event, env);

  assert.deepEqual(card.embeds?.[0]?.fields, []);
  assert.deepEqual(card.components?.[0]?.components.map(button => button.label), ["Attend", "Withdraw"]);
});

test("battleground cards show one player list and switch the action when full", async () => {
  const event: GuildEvent = { ...dungeon(), kind: "battleground", capacity: 1,
    options: [{ id: "player", label: "Player", capacity: null, emoji: null, requiredRoleIds: [], reminders: true }] };

  const open = await eventCard(event, env);
  assert.deepEqual(open.embeds?.[0]?.fields, [{ name: "Players (0/1)", value: "No signups", inline: false }]);
  assert.deepEqual(open.components?.[0]?.components.map(button => button.label), ["Join group", "Withdraw"]);
  const full = await eventCard({ ...event, attendees: [{ memberId: "player", displayName: "Player name", optionId: "player", status: "confirmed", sequence: 1, joinedAt: event.startsAt }] }, env);
  assert.deepEqual(full.embeds?.[0]?.fields, [{ name: "Players (1/1)", value: "`1` Player name", inline: false }]);
  assert.deepEqual(full.components?.[0]?.components.map(button => button.label), ["Join waiting list", "Withdraw"]);
});

test("a new run pings @here once; edits, cancelled runs and guild events do not ping", async () => {
  const card = await eventCard(dungeon(), env);

  assert.equal(card.content, "@here");
  assert.deepEqual(card.allowed_mentions, { parse: [] });
  assert.deepEqual(newRunAlert(card).allowed_mentions, { parse: ["everyone"] });

  const cancelled = await eventCard({ ...dungeon(), status: "cancelled" }, env);

  assert.equal(cancelled.content, "");
  assert.deepEqual(newRunAlert(cancelled).allowed_mentions, { parse: [] });

  const general = await eventCard({ ...dungeon(), kind: "general" }, env);

  assert.equal(general.content, "");
  assert.deepEqual(newRunAlert(general).allowed_mentions, { parse: [] });
});

test("the card of a moved raid shows no @here text and pings nobody, on its first post and on each edit", async () => {
  const card = quietCard(await eventCard(dungeon(), env));

  assert.equal(card.content, "");
  assert.deepEqual(card.allowed_mentions, { parse: [] });
  assert.ok(card.embeds?.[0]?.title !== undefined);
});

const DRUID = "<:tt_druid:111111111111111111>";

const PALADIN = "<:tt_paladin:222222222222222222>";

function raid(attendees: readonly EventAttendee[], description = ""): GuildEvent {
  const event = dungeon();

  return { ...event, kind: "raid", description, capacity: 40, options: [
    { id: "tank", label: "Tank", capacity: 4, emoji: null, requiredRoleIds: [], reminders: true },
    { id: "healer", label: "Healer", capacity: 8, emoji: null, requiredRoleIds: [], reminders: true },
    { id: "dps", label: "DPS", capacity: 28, emoji: null, requiredRoleIds: [], reminders: true }], attendees };
}

function signup(memberId: string, displayName: string, optionId: string, sequence: number): EventAttendee {
  return { memberId, displayName, optionId, status: "confirmed", joinedAt: new Date().toISOString(), sequence };
}

test("a roster line shows the class emoji, the signup number in a code box and the name, in signup order", async () => {
  const attendees = [signup("b", "ThePythonMaximumNameThatIsLong", "tank", 5), signup("a", "bEEglDirf", "tank", 4), signup("c", "Jim", "healer", 1)];

  const card = await eventCard(raid(attendees), env, new Map([["a", DRUID], ["b", PALADIN]]));
  const fields = card.embeds?.[0]?.fields;

  assert.equal(fields?.[0]?.name, "🛡 Tank (2/4)");
  assert.equal(fields?.[0]?.value, `${DRUID} \`4\` bEEglDirf\n${PALADIN} \`5\` ThePythonMaximumName…\n2 open places`);
  assert.equal(fields?.[1]?.value, "`1` Jim\n7 open places", "a member with no icon shows only the number and the name");
});

test("a card with no class emoji still lists every name", async () => {
  const card = await eventCard(raid([signup("a", "Solo", "dps", 1)]), env);

  assert.equal(card.embeds?.[0]?.fields?.[2]?.value, "`1` Solo\n27 open places");
});

test("a role that passes 1024 characters goes on in a next field, with every name", async () => {
  const names = Array.from({ length: 28 }, (_, index) => signup(`m${index}`, `Raider number ${String(index).padStart(2, "0")} xx`, "dps", index + 1));
  const icons = new Map(names.map(item => [item.memberId, DRUID]));
  const card = await eventCard(raid(names), env, icons);
  const fields = card.embeds?.[0]?.fields ?? [];
  const dps = fields.filter((_, index) => index >= 2);

  assert.ok(dps.length >= 2, "the DPS names need more than one field");
  assert.equal(dps[0]?.name, "⚔ DPS (28/28)");
  assert.ok(dps.slice(1).every(field => field.name === "\u200b"));
  assert.ok(fields.every(field => field.value.length <= 1024));
  assert.equal(dps.map(field => field.value).join("\n").split("\n").filter(line => line.startsWith(DRUID)).length, 28);
  assert.ok(!dps.some(field => field.value.includes("more")));
});

test("a card over the embed limit shows fewer names per role and counts the rest", async () => {
  const names = Array.from({ length: 28 }, (_, index) => signup(`m${index}`, `Raider number ${String(index).padStart(2, "0")} xx`, "dps", index + 1));
  const embed = (await eventCard(raid(names, "n".repeat(4600)), env, new Map(names.map(item => [item.memberId, DRUID])))).embeds?.[0];

  assert.ok(embed);
  assert.match(embed.fields?.[2]?.value ?? "", /And 18 more/u);
  assert.ok((embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0) < 6000);
});

test("DPS shows as Melee and Ranged by the seat of the character, with the role total after the last group", async () => {
  const event = dungeon();
  const dps = (memberId: string, sequence: number) => ({ memberId, displayName: memberId, optionId: "dps", joinedAt: event.startsAt, sequence, status: "confirmed" as const });
  const seats = new Map<string, "melee" | "ranged">([["Rogue", "melee"], ["Mage", "ranged"]]);

  const card = await eventCard({ ...event, attendees: [dps("Rogue", 1), dps("Mage", 2), dps("Unknown", 3)] }, env, new Map([["Mage", "<:tt_mage:111111111111111111>"]]), seats);
  const fields = card.embeds?.[0]?.fields;

  assert.deepEqual(fields?.map(field => field.name), ["🛡 Tank (0/1)", "➕ Healer (0/1)", "⚔ Melee (1)", "🏹 Ranged (1)", "DPS (1)"]);
  assert.equal(fields?.[2]?.value, "`1` Rogue");
  assert.equal(fields?.[3]?.value, "<:tt_mage:111111111111111111> `2` Mage");
  assert.equal(fields?.[4]?.value, "`3` Unknown\nDPS: 3/3");

  const plain = await eventCard({ ...event, attendees: [dps("Unknown", 1)] }, env);

  assert.deepEqual(plain.embeds?.[0]?.fields?.map(field => field.name), ["🛡 Tank (0/1)", "➕ Healer (0/1)", "⚔ DPS (1/3)"]);
});

test("only an officer assigns official seats and optional raids still accept signups", async () => {
  const official = await eventCard({ ...raid([]), optional: false, cardPosted: true }, env);
  const optional = await eventCard({ ...raid([]), optional: true }, env);

  assert.deepEqual(official.components?.[0]?.components.map(button => button.label), ["Away for this raid"]);
  assert.equal(optional.components?.[0]?.components.length, 3);
  assert.deepEqual(optional.components?.[1]?.components.map(button => [button.label, button.disabled]), [["Withdraw", false]]);
  assert.ok(optional.embeds?.[0]?.description?.includes("[Manage signup](https://tiger.test/events?event=abcdef0123456789)"));

  const closed = await eventCard({ ...raid([]), optional: true, startsAt: new Date(0).toISOString() }, env);
  assert.ok(closed.components?.every(row => row.components.every(button => button.disabled)));
  assert.ok(!closed.embeds?.[0]?.description?.includes("Manage signup"));
});

test("raid cards name the organizer without a signup or a ping, including weekly raids", async () => {
  for (const optional of [false, true]) {
    const event = { ...raid([]), optional, seriesId: "weekly", cardPosted: true };
    const card = await eventCard(event, env);

    assert.ok(card.embeds?.[0]?.description?.includes(`Organized by <@${event.creatorId}>`));
    assert.deepEqual(card.allowed_mentions, { parse: [] });
    const legacy = await eventCard({ ...event, organizerName: null }, env);

    assert.ok(legacy.embeds?.[0]?.description?.includes("Organizer unknown"));
    assert.ok(!legacy.embeds?.[0]?.description?.includes(event.creatorId));
  }
});

const awayOf = (card: Awaited<ReturnType<typeof eventCard>>) => card.embeds?.[0]?.fields?.find(field => field.name.startsWith("Away"));

test("an official raid card lists who is away by game name, after the roles, and keeps its totals", async () => {
  const attendees = [signup("a", "Seated Tank", "tank", 1)];
  const plain = await eventCard({ ...raid(attendees), optional: false, cardPosted: true }, env);
  const card = await eventCard({ ...raid(attendees), optional: false, cardPosted: true }, env, new Map(), new Map(), ["Zed Alt", "Ann <@1> [x](y)"]);
  const fields = card.embeds?.[0]?.fields ?? [];

  assert.equal(fields.at(-1)?.name, "Away (2)", "the section follows the roles");
  assert.equal(fields.at(-1)?.value, "Zed Alt\nAnn  @1  \\[x\\]\\(y\\)", "game names only: no number, icon, reason, time or mention");
  assert.deepEqual(fields.slice(0, -1), plain.embeds?.[0]?.fields, "the roles are the same with and without the section");
  assert.equal(card.embeds?.[0]?.description, plain.embeds?.[0]?.description, "the attending and waiting totals do not change");
  assert.deepEqual(card.allowed_mentions, { parse: [] });
  assert.deepEqual(card.components, plain.components, "the controls do not change");
  assert.equal(awayOf(await eventCard({ ...raid([]), optional: false, cardPosted: true }, env, new Map(), new Map(), [])), undefined, "nobody away shows no section");
});

test("only an official raid that counts shows the Away section: Withdraw on an optional, member-run or other run is not Away", async () => {
  const names = ["Zed Alt"];

  for (const event of [{ ...raid([]), optional: true }, { ...raid([]), optional: false, unofficial: true }, dungeon(), { ...dungeon(), kind: "general" as const }]) {
    assert.equal(awayOf(await eventCard(event, env, new Map(), new Map(), names)), undefined, `${event.kind} ${event.optional ?? ""}`);
  }
});

test("a long Away list shows fewer names and counts the rest, inside the card limits", async () => {
  const away = Array.from({ length: 60 }, (_, index) => `Raider number ${String(index).padStart(2, "0")} xx`);
  const full = await eventCard({ ...raid([]), optional: false, cardPosted: true }, env, new Map(), new Map(), away.slice(0, 5));

  assert.equal(awayOf(full)?.value.split("\n").length, 5);

  const embed = (await eventCard({ ...raid([], "n".repeat(4600)), optional: false, cardPosted: true }, env, new Map(), new Map(), away)).embeds?.[0];

  assert.ok(embed);
  assert.equal(embed.fields?.at(-1)?.name, "Away (60)");
  assert.match(embed.fields?.at(-1)?.value ?? "", /And \d+ more/u);
  assert.ok((embed.fields ?? []).every(field => field.value.length <= 1024));
  assert.ok((embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0) < 6000);
});
