import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { ProfessionStore } from "../src/stores/profession-store.ts";
import { processRaidCommandJob, queueProfessionPreview, runRaidCommandMaintenance } from "../src/raid-commands.ts";
import { signCommandId, type CommandComponentInput, type CommandInput } from "../src/command-context.ts";
import { commandComponentSchema, normalizeCommandComponent } from "../src/command-dispatch.ts";
import { PLAN_BUTTON } from "../src/profession-reminder.ts";
import { handleProfessionsCommand, prepareProfessionsComponent, type ProfessionsEnv } from "../src/professions.ts";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, type WithDb, runPrepared } from "./run-effect.ts";

const decodeCommandComponent = Schema.decodeUnknownSync(commandComponentSchema);

const decodeCommandComponentOption = Schema.decodeUnknownOption(commandComponentSchema);

const NOW = "2026-10-27T16:00:00.000Z";

const FORM_SECRET = "test-form-secret-at-least-32-chars!";

const OFFICER = "400000000000000002";

const RAIDER = "400000000000000003";

const OTHER = "400000000000000004";

const CHANNEL = "300000000000000003";

const reply = Schema.Struct({ type: Schema.Finite, data: Schema.optional(Schema.Struct({ content: Schema.optional(Schema.String), flags: Schema.optional(Schema.Finite), custom_id: Schema.optional(Schema.String), title: Schema.optional(Schema.String), embeds: Schema.optional(Schema.Array(Schema.Struct({ description: Schema.String }))), components: Schema.optional(Schema.Array(Schema.Unknown)) })) });

interface Fixture {
  readonly database: DatabaseSync;
  readonly env: WithDb<ProfessionsEnv & { readonly DISCORD_APPLICATION_ID: string; readonly DISCORD_GUILD_ID: string }>;
  readonly sent: string[];
}

function fixture(): Fixture {
  const { database, d1 } = openMigratedDatabase();
  const sent: string[] = [];

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?), (?, 'Raider', 'raider', '[]', ?), (?, 'Other', 'raider', '[]', ?)").run(OFFICER, NOW, RAIDER, NOW, OTHER, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Raider', 'Main', 'warrior', 'protection', 'tank', 1), (2, ?, 'Other', 'Main', 'mage', 'frost', 'ranged', 1)").run(RAIDER, OTHER);

  return { database, env: { DB: d1, JOBS: { async send(input) { sent.push(input.id); } }, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "token", FORM_SECRET }, sent };
}

function command(path: readonly [string, ...string[]], actorId: string, values: Readonly<Record<string, string>> = {}): CommandInput {
  return { id: "700000000000000001", actorId, token: "t", channelId: null, name: path[0], path, values: new Map(Object.entries(values)), users: {} };
}

const copyEmbeds = (embeds: readonly { readonly description: string }[] | undefined) => (embeds ?? []).map(embed => ({ ...embed }));

function component(type: 3 | 5, actorId: string, customId: string, extra: Partial<Pick<CommandComponentInput, "selected" | "selectedValues" | "message">> = {}): CommandComponentInput {
  return { id: "700000000000000002", type, actorId, token: "t", channelId: null, customId, values: new Map(), selectedValues: extra.selectedValues ?? [], selected: extra.selected ?? new Map(), messageId: extra.message?.id ?? null, message: extra.message };
}

const answers = (primary: readonly string[], secondary: readonly string[], status = "tentative", flexible = "yes"): ReadonlyMap<string, readonly string[]> =>
  new Map([["primary", primary], ["secondary", secondary], ["status", [status]], ["flexible", [flexible]]]);

async function parsed(response: Response | null): Promise<typeof reply.Type> {
  assert.ok(response, "a response");

  return Schema.decodeUnknownSync(reply)(await response.json());
}

test("the modal parser reads labelled selects and text inputs, keeps action rows, and refuses repeated ids", () => {
  const envelope = (components: readonly unknown[]) => decodeCommandComponent({
    id: "500000000000000003", type: 5, application_id: "100000000000000001", token: "t", member: { user: { id: RAIDER } },
    data: { custom_id: "tiger-team:command:professions:save:1_0:x", components },
  });

  const mixed = normalizeCommandComponent(envelope([
    { type: 18, component: { type: 3, custom_id: "primary", values: ["alchemy", "herbalism"] } },
    { type: 18, component: { type: 4, custom_id: "note", value: "hello" } },
    { type: 1, components: [{ type: 4, custom_id: "from", value: "2026-10-01" }] },
  ]));

  assert.deepEqual([...mixed?.selected ?? []], [["primary", ["alchemy", "herbalism"]]]);
  assert.deepEqual([...mixed?.values ?? []], [["note", "hello"], ["from", "2026-10-01"]]);
  assert.deepEqual(mixed?.selectedValues, []);
  assert.equal(normalizeCommandComponent(envelope([
    { type: 18, component: { type: 3, custom_id: "primary", values: ["alchemy"] } },
    { type: 18, component: { type: 3, custom_id: "primary", values: ["mining"] } },
  ])), null, "a repeated select id is ambiguous");
  assert.equal(normalizeCommandComponent(envelope([
    { type: 18, component: { type: 4, custom_id: "primary", value: "x" } },
    { type: 18, component: { type: 3, custom_id: "primary", values: ["mining"] } },
  ])), null, "a text field and a select cannot share an id");
  assert.equal(Option.isSome(decodeCommandComponentOption({
    id: "500000000000000003", type: 5, application_id: "100000000000000001", token: "t", member: { user: { id: RAIDER } },
    data: { custom_id: "tiger-team:command:professions:save:1_0:x", components: [{ type: 18, component: { type: 2, custom_id: "x" } }] },
  })), false, "only text inputs and string selects live in a modal");
});

test("a member with one character gets the form at once, with the saved plan preselected", async () => {
  const f = fixture();
  const first = await parsed(await run(f.env, handleProfessionsCommand(command(["professions"], RAIDER), { env: f.env, now: NOW })));

  assert.equal(first.type, 9);
  assert.equal(first.data?.title, "Professions: Raider Main");
  assert.match(first.data?.custom_id ?? "", /^tiger-team:command:professions:save:1_0:/u);
  const labels = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ type: Schema.Literal(18), label: Schema.String.check(Schema.isMaxLength(45)), description: Schema.String.check(Schema.isMaxLength(100)), component: Schema.Struct({ type: Schema.Literal(3), custom_id: Schema.String, min_values: Schema.Finite, max_values: Schema.Finite, required: Schema.Boolean, options: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String, default: Schema.optional(Schema.Boolean) })).check(Schema.isMaxLength(25)) }) })))(first.data?.components);

  assert.deepEqual(labels.map(label => [label.component.custom_id, label.component.min_values, label.component.max_values, label.component.required]), [["primary", 1, 2, true], ["secondary", 0, 3, false], ["status", 1, 1, true], ["flexible", 1, 1, true]]);
  assert.equal(labels[0]?.component.options.length, 10, "nine primaries and Undecided");
  assert.equal(labels.every(label => label.component.options.every(option => option.default !== true)), true, "nothing is preselected before the first save");

  const saved = await parsed(await runPrepared(f.env, prepareProfessionsComponent(component(5, RAIDER, first.data?.custom_id ?? "", { selected: answers(["tailoring", "undecided"], ["cooking", "fishing"], "confirmed", "no") }), { env: f.env, now: NOW })));

  assert.match(saved.data?.content ?? "", /^Saved\. \*\*Raider Main:\*\* Tailoring \+ Undecided \(confirmed\)\. Secondary: Cooking, Fishing\. Keeping this plan\./u);
  const again = await parsed(await run(f.env, handleProfessionsCommand(command(["professions"], RAIDER), { env: f.env, now: NOW })));

  assert.match(again.data?.custom_id ?? "", /:save:1_1:/u, "the form carries the saved revision");
  const preselected = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ component: Schema.Struct({ custom_id: Schema.String, options: Schema.Array(Schema.Struct({ value: Schema.String, default: Schema.optional(Schema.Boolean) })) }) })))(again.data?.components);
  const chosen = preselected.map(label => [label.component.custom_id, label.component.options.filter(option => option.default === true).map(option => option.value)]);

  assert.deepEqual(chosen, [["primary", ["tailoring", "undecided"]], ["secondary", ["cooking", "fishing"]], ["status", ["confirmed"]], ["flexible", ["no"]]]);
  const edited = await parsed(await runPrepared(f.env, prepareProfessionsComponent(component(5, RAIDER, again.data?.custom_id ?? "", { selected: answers(["alchemy"], []) }), { env: f.env, now: NOW })));

  assert.match(edited.data?.content ?? "", /^Updated\. \*\*Raider Main:\*\* Alchemy \(tentative\)\. Secondary: none\. Would switch/u);
  assert.equal(requireRow(f.database, "SELECT revision FROM profession_plans WHERE character_id = 1", [], Schema.Struct({ revision: Schema.Finite })).revision, 2);
  f.database.close();
});

test("a member with several characters picks one; a forged or foreign pick is refused", async () => {
  const f = fixture();
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (3, ?, 'Raider', 'Alt', 'mage', 'fire', 'ranged', 0)").run(RAIDER);
  const pick = await parsed(await run(f.env, handleProfessionsCommand(command(["professions"], RAIDER), { env: f.env, now: NOW })));

  assert.equal(pick.type, 4);
  assert.equal(pick.data?.flags, 64);
  const row = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ type: Schema.Literal(3), custom_id: Schema.String, options: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String, description: Schema.String })) })) })))(pick.data?.components);
  const menu = row[0]?.components[0];

  assert.deepEqual(menu?.options.map(option => [option.label, option.value, option.description]), [["Raider Main · Protection Warrior · Main", "1", "No plan yet"], ["Raider Alt · Fire Mage", "3", "No plan yet"]]);
  const opened = await parsed(await runPrepared(f.env, prepareProfessionsComponent(component(3, RAIDER, menu?.custom_id ?? "", { selectedValues: ["3"] }), { env: f.env, now: NOW })));

  assert.equal(opened.type, 9);
  assert.match(opened.data?.custom_id ?? "", /:save:3_0:/u);
  const foreign = await parsed(await runPrepared(f.env, prepareProfessionsComponent(component(3, OTHER, menu?.custom_id ?? "", { selectedValues: ["3"] }), { env: f.env, now: NOW })));

  assert.equal(foreign.type, 4);
  assert.match(foreign.data?.content ?? "", /isn't on your list/u);
  const malformed = await parsed(await runPrepared(f.env, prepareProfessionsComponent(component(3, RAIDER, menu?.custom_id ?? "", { selectedValues: ["3; DROP"] }), { env: f.env, now: NOW })));

  assert.match(malformed.data?.content ?? "", /isn't on your list/u);
  f.database.close();
});

test("the reminder button opens the same flow, and a member with no character is sent to /me character set", async () => {
  const f = fixture();
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000000009', 'New', 'trial', '[]', ?)").run(NOW);
  const open = await signCommandId("professions", "open", "plans", FORM_SECRET);
  const form = await parsed(await runPrepared(f.env, prepareProfessionsComponent(component(3, RAIDER, open), { env: f.env, now: NOW })));

  assert.equal(form.type, 9);
  const none = await parsed(await runPrepared(f.env, prepareProfessionsComponent(component(3, "400000000000000009", open), { env: f.env, now: NOW })));

  assert.match(none.data?.content ?? "", /\/me character set/u);
  const stranger = await parsed(await runPrepared(f.env, prepareProfessionsComponent(component(3, "400000000000000010", open), { env: f.env, now: NOW })));

  assert.match(stranger.data?.content ?? "", /No characters yet/u);
  f.database.close();
});

test("forged ids, foreign saves, archived characters, bad answers, and stale forms save nothing", async () => {
  const f = fixture();
  const ctx = { env: f.env, now: NOW };
  const save = await signCommandId("professions", "save", "1_0", FORM_SECRET);

  assert.equal(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, RAIDER, `${save.slice(0, -1)}${save.endsWith("A") ? "B" : "A"}`, { selected: answers(["alchemy"], []) }), ctx)), null, "a bad signature is not ours");
  assert.equal(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, RAIDER, await signCommandId("survey", "open", "2026_10", FORM_SECRET)), ctx)), null, "another scope is not ours");
  const foreign = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, OTHER, save, { selected: answers(["alchemy"], []) }), ctx)));

  assert.match(foreign.data?.content ?? "", /Can't find that character/u);
  const odd = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, RAIDER, await signCommandId("professions", "save", "abc", FORM_SECRET), { selected: answers(["alchemy"], []) }), ctx)));

  assert.match(odd.data?.content ?? "", /doesn't match a plan/u);
  const three = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, RAIDER, save, { selected: answers(["alchemy", "mining", "skinning"], []) }), ctx)));

  assert.match(three.data?.content ?? "", /one or two primary/u);
  const unknown = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, RAIDER, save, { selected: answers(["jewelcrafting"], []) }), ctx)));

  assert.match(unknown.data?.content ?? "", /one or two primary/u);
  const repeated = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, RAIDER, save, { selected: answers(["alchemy"], ["cooking", "cooking"]) }), ctx)));

  assert.match(repeated.data?.content ?? "", /secondary skills from the list/u);
  const empty = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, RAIDER, save), ctx)));

  assert.match(empty.data?.content ?? "", /one or two primary/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 0, "nothing was saved");

  assert.equal(await run(f.env.DB, Effect.flatMap(ProfessionStore, store => store.save({ member_id: RAIDER }, { characterId: 1, revision: 0, choices: { primary: ["mining"], secondary: [], status: "confirmed", flexible: false }, now: NOW }))), "created");
  const stale = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, RAIDER, save, { selected: answers(["alchemy"], []) }), ctx)));

  assert.match(stale.data?.content ?? "", /changed after you opened the form/u);
  assert.deepEqual((await run(f.env.DB, Effect.flatMap(ProfessionStore, store => store.view({ member_id: RAIDER }, 1))))?.plan?.primary, ["mining"]);
  f.database.prepare("UPDATE characters SET archived_at = ? WHERE id = 1").run(NOW);
  const archived = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, RAIDER, await signCommandId("professions", "save", "1_1", FORM_SECRET), { selected: answers(["alchemy"], []) }), ctx)));

  assert.match(archived.data?.content ?? "", /Can't find that character/u);
  f.database.close();
});

test("the report is for officers, and counts mains, undecided, and switchers", async () => {
  const f = fixture();
  const ctx = { env: f.env, now: NOW };

  await run(f.env.DB, Effect.flatMap(ProfessionStore, store => store.save({ member_id: RAIDER }, { characterId: 1, revision: 0, choices: { primary: ["alchemy", "undecided"], secondary: ["cooking"], status: "tentative", flexible: true }, now: NOW })));
  const refused = await parsed(await run(ctx.env, handleProfessionsCommand(command(["professions", "report"], RAIDER), ctx)));

  assert.match(refused.data?.content ?? "", /Only officers/u);
  const report = await parsed(await run(ctx.env, handleProfessionsCommand(command(["professions", "report"], OFFICER), ctx)));
  const text = report.data?.content ?? "";

  assert.equal(report.data?.flags, 64);
  assert.match(text, /1 character with a plan · 1 main\n1 undecided · 1 willing to switch\n1 raid-rank main without a plan/u);
  assert.match(text, /• Alchemy: 1 \/ 1/u);
  assert.match(text, /• Cooking: 1 \/ 1/u);
  assert.match(text, /\n\n\*\*Short of 2 mains\*\*\n• Alchemy \(1\)\n• Blacksmithing \(0\)\n• Herbalism \(0\)\n• Leatherworking \(0\)\n• Tailoring \(0\)\n• Cooking \(1\)\n\n\*\*Primary/u);
  assert.equal(text.includes("Raider"), false, "no names");
  f.database.close();
});

test("the reminder is previewed by an officer and posted only on the confirm button", async () => {
  const f = fixture();
  const ctx = { env: f.env, now: NOW };
  const refused = await parsed(await run(ctx.env, handleProfessionsCommand(command(["professions", "announce"], RAIDER, { channel: CHANNEL }), ctx)));

  assert.match(refused.data?.content ?? "", /Only officers/u);
  const preview = await parsed(await run(ctx.env, handleProfessionsCommand(command(["professions", "announce"], OFFICER, { channel: CHANNEL, text: "Please record your character plans before Friday." }), ctx)));

  assert.equal(preview.data?.flags, 64);
  assert.match(preview.data?.content ?? "", /Preview for <#300000000000000003>/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 0, "a preview posts nothing");
  const button = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String, label: Schema.String })) })))(preview.data?.components)[0]?.components[0];

  assert.match(button?.custom_id ?? "", /^tiger-team:command:professions:post:300000000000000003:/u);
  const foreign = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(component(3, RAIDER, button?.custom_id ?? "", { message: { id: "800000000000000001", embeds: copyEmbeds(preview.data?.embeds) } }), ctx)));

  assert.match(foreign.data?.content ?? "", /Only officers/u);
  assert.equal(await runPrepared(ctx.env, prepareProfessionsComponent(component(3, OFFICER, button?.custom_id ?? "", { message: { id: "800000000000000001", embeds: [{ description: "Changed text" }] } }), ctx)), null, "the signature covers the reminder text");
  const posted = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(component(3, OFFICER, button?.custom_id ?? "", { message: { id: "800000000000000001", embeds: copyEmbeds(preview.data?.embeds) } }), ctx)));

  assert.match(posted.data?.content ?? "", /Posting your profession reminder in <#300000000000000003>/u);
  assert.deepEqual(f.sent, ["professions-announce:800000000000000001"]);
  const job = requireRow(f.database, "SELECT kind, payload FROM jobs WHERE id = 'professions-announce:800000000000000001'", [], Schema.Struct({ kind: Schema.String, payload: Schema.String }));
  const payload = Schema.decodeUnknownSync(Schema.Struct({ channel_id: Schema.String, message: Schema.Struct({ content: Schema.String, components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String, custom_id: Schema.String })) })) }) }))(JSON.parse(job.payload));

  assert.equal(payload.message.content, "Please record your character plans before Friday.");
  assert.equal(job.kind, "raid_command_post");
  assert.equal(payload.channel_id, CHANNEL);
  assert.equal(payload.message.components[0]?.components[0]?.label, PLAN_BUTTON);
  assert.match(payload.message.components[0]?.components[0]?.custom_id ?? "", /^tiger-team:command:professions:open:plans:/u);
  const repeat = { ...component(3, OFFICER, button?.custom_id ?? "", { message: { id: "800000000000000001", embeds: copyEmbeds(preview.data?.embeds) } }), id: "700000000000000003" };

  await runPrepared(ctx.env, prepareProfessionsComponent(repeat, ctx));
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 1);
  assert.deepEqual(f.sent, ["professions-announce:800000000000000001"]);
  f.database.close();
});


test("a rejected batch gives a private check-plan reply and writes no partial plan", async () => {
  const f = fixture();
  f.database.exec("CREATE TRIGGER refuse_entry BEFORE INSERT ON profession_plan_entries BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  const save = await signCommandId("professions", "save", "1_0", FORM_SECRET);
  const response = await parsed(await runPrepared(f.env, prepareProfessionsComponent(component(5, RAIDER, save, { selected: answers(["alchemy"], []) }), { env: f.env, now: NOW })));

  assert.equal(response.data?.flags, 64);
  assert.match(response.data?.content ?? "", /Check your plan before trying again/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 0);
  f.database.close();
});

test("a member who left cannot open or save plans and a former officer cannot read reports", async () => {
  const f = fixture();
  f.database.prepare("UPDATE members SET left_at = ? WHERE id IN (?, ?)").run(NOW, RAIDER, OFFICER);
  const ctx = { env: f.env, now: NOW };
  const opened = await parsed(await run(ctx.env, handleProfessionsCommand(command(["professions"], RAIDER), ctx)));

  assert.match(opened.data?.content ?? "", /No characters/u);
  const save = await signCommandId("professions", "save", "1_0", FORM_SECRET);
  const refused = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(component(5, RAIDER, save, { selected: answers(["alchemy"], []) }), ctx)));

  assert.match(refused.data?.content ?? "", /Can't find that character/u);
  const report = await parsed(await run(ctx.env, handleProfessionsCommand(command(["professions", "report"], OFFICER), ctx)));

  assert.match(report.data?.content ?? "", /Only officers/u);
  f.database.close();
});


test("concurrent clicks share one reminder job and separate previews can post the same text", async () => {
  const f = fixture();
  const ctx = { env: f.env, now: NOW };
  const preview = await parsed(await run(ctx.env, handleProfessionsCommand(command(["professions", "announce"], OFFICER, { channel: CHANNEL, text: "Record your plans." }), ctx)));
  const button = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String })) })))(preview.data?.components)[0]?.components[0];
  const first = component(3, OFFICER, button?.custom_id ?? "", { message: { id: "800000000000000001", embeds: copyEmbeds(preview.data?.embeds) } });
  const second = { ...first, id: "700000000000000003" };

  await Promise.all([runPrepared(ctx.env, prepareProfessionsComponent(first, ctx)), runPrepared(ctx.env, prepareProfessionsComponent(second, ctx))]);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 1);
  assert.equal(new Set(f.sent).size, 1, "all queue messages refer to one durable post job");

  const nextPreview = await parsed(await run(ctx.env, handleProfessionsCommand({ ...command(["professions", "announce"], OFFICER, { channel: CHANNEL, text: "Record your plans." }), id: "700000000000000004" }, ctx)));
  const nextButton = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String })) })))(nextPreview.data?.components)[0]?.components[0];
  const nextClick = { ...component(3, OFFICER, nextButton?.custom_id ?? "", { message: { id: "800000000000000002", embeds: copyEmbeds(nextPreview.data?.embeds) } }), id: "700000000000000005" };

  await runPrepared(ctx.env, prepareProfessionsComponent(nextClick, ctx));
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 2);
  assert.deepEqual([...new Set(f.sent)], ["professions-announce:800000000000000001", "professions-announce:800000000000000002"]);

  const missingId = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent({ ...nextClick, messageId: null }, ctx)));

  assert.match(missingId.data?.content ?? "", /preview is invalid/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 2);
  const invalidId = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent({ ...nextClick, messageId: "invalid" }, ctx)));

  assert.match(invalidId.data?.content ?? "", /preview is invalid/u);
  f.database.close();
});

test("empty or omitted optional secondary answers save safely; omitted required answers do not", async () => {
  const f = fixture();
  const ctx = { env: f.env, now: NOW };
  const save = await signCommandId("professions", "save", "1_0", FORM_SECRET);

  const envelope = (fields: readonly { readonly type: 18; readonly component: { readonly type: 3; readonly custom_id: string; readonly values: readonly string[] } }[]) => decodeCommandComponent({
    id: "500000000000000003", type: 5, application_id: "100000000000000001", token: "t", member: { user: { id: RAIDER } },
    data: { custom_id: save, components: fields },
  });

  const fields = [
    { type: 18, component: { type: 3, custom_id: "primary", values: ["alchemy"] } },
    { type: 18, component: { type: 3, custom_id: "status", values: ["tentative"] } },
    { type: 18, component: { type: 3, custom_id: "flexible", values: ["yes"] } },
  ] as const;

  const empty = normalizeCommandComponent(envelope([...fields, { type: 18, component: { type: 3, custom_id: "secondary", values: [] } }]));

  assert.deepEqual(empty?.selected?.get("secondary"), []);
  const omitted = normalizeCommandComponent(envelope(fields));

  assert.ok(omitted);
  const saved = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(omitted, ctx)));

  assert.match(saved.data?.content ?? "", /Saved\./u);
  assert.deepEqual((await run(f.env.DB, Effect.flatMap(ProfessionStore, store => store.view({ member_id: RAIDER }, 1))))?.plan?.secondary, []);

  for (const required of ["primary", "status", "flexible"]) {
    const input = normalizeCommandComponent(envelope(fields.filter(field => field.component.custom_id !== required)));

    assert.ok(input);
    const refused = await parsed(await runPrepared(ctx.env, prepareProfessionsComponent(input, ctx)));

    assert.equal((refused.data?.content ?? "").includes("Saved."), false);
    assert.equal(f.database.prepare("SELECT revision FROM profession_plans WHERE character_id = 1").get()?.["revision"], 1);
  }

  f.database.close();
});


test("an officer queues a working preview only to their own DM without a public fallback", async () => {
  const f = fixture();
  const ctx = { env: f.env, now: NOW };
  const refused = await parsed(await run(ctx.env, handleProfessionsCommand(command(["professions", "preview"], RAIDER), ctx)));

  assert.match(refused.data?.content ?? "", /Only officers/u);
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 0);
  const input = command(["professions", "preview"], OFFICER, { text: "Set your class, spec, and professions." });
  const response = await parsed(await run(ctx.env, handleProfessionsCommand(input, ctx)));

  assert.match(response.data?.content ?? "", /DM preview is queued/u);
  assert.match(response.data?.content ?? "", /Delivery is not yet confirmed/u);
  await run(ctx.env, handleProfessionsCommand(input, ctx));
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 1);
  assert.deepEqual(f.sent, ["professions-preview:700000000000000001"]);
  const job = requireRow(f.database, "SELECT payload FROM jobs WHERE id = 'professions-preview:700000000000000001'", [], Schema.Struct({ payload: Schema.String }));
  const payload = Schema.decodeUnknownSync(Schema.Struct({ recipient_id: Schema.String, text: Schema.String }), strictFields)(JSON.parse(job.payload));

  assert.equal(payload.recipient_id, OFFICER);
  assert.equal(payload.text, "Set your class, spec, and professions.");
  assert.equal(f.database.prepare("SELECT COUNT(*) AS n FROM profession_plans").get()?.["n"], 0);
  f.database.close();
});


test("a refused DM preview ends without posting in a guild channel", async () => {
  const f = fixture();
  await run(f.env, handleProfessionsCommand(command(["professions", "preview"], OFFICER), { env: f.env, now: NOW }));
  const job = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: OFFICER }, { id: "professions-preview:700000000000000001" })));

  assert.ok(job);
  const calls: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    calls.push(String(input));
    assert.ok(String(input).endsWith("/users/@me/channels"), "only a DM channel can be opened");
    assert.deepEqual(JSON.parse(String(init?.body)), { recipient_id: OFFICER });

    return Response.json({ message: "Cannot send messages to this user", code: 50007 }, { status: 403 });
  };

  assert.equal(await run(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW))), true);
  assert.equal(calls.length, 1);
  const ended = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: OFFICER }, { id: job.id })));

  assert.equal(ended?.state, "done");
  assert.equal(ended?.result_ref, null, "no delivery is claimed");
  f.database.close();
});


test("the Worker signs an operator preview, sends only a DM, and reuses its durable post", async () => {
  const f = fixture();
  f.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (3, ?, 'Officer', 'Main', 'mage', 'frost', 'ranged', 1)").run(OFFICER);
  f.database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, created_at, updated_at) VALUES (?, ?, 'profession_preview_dm', ?, 'created', ?, ?)").run("operator-preview-1", "operator-preview-1", JSON.stringify({ recipient_id: OFFICER, text: "Check your class, spec, and professions." }), NOW, NOW);
  const job = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: OFFICER }, { id: "operator-preview-1" })));

  assert.ok(job);
  const posted: string[] = [];
  const recipients: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.endsWith("/users/@me/channels")) {
      const request = Schema.decodeUnknownSync(Schema.Struct({ recipient_id: Schema.String }))(JSON.parse(String(init?.body)));

      recipients.push(request.recipient_id);

      return Response.json({ id: "800000000000000001" });
    }

    if (init?.method !== "POST") return Response.json([]);
    assert.ok(url.includes("/channels/800000000000000001/messages"), "post goes only to the DM");
    posted.push(String(init.body));

    return Response.json({ id: "900000000000000001", channel_id: "800000000000000001" });
  };

  await Promise.all([
    run(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW))),
    run(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW))),
  ]);
  await run(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW)));
  assert.deepEqual(recipients, [OFFICER]);
  assert.equal(posted.length, 1);
  const message = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String, components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String, label: Schema.String })) })) }))(JSON.parse(posted[0] ?? "{}"));

  assert.match(message.content, /real profession form/u);
  assert.match(message.content, /Submitting saves only your own character plan/u);
  const button = message.components[0]?.components[0];

  assert.equal(button?.label, PLAN_BUTTON);
  const opened = await parsed(await runPrepared(f.env, prepareProfessionsComponent(component(3, OFFICER, button?.custom_id ?? ""), { env: f.env, now: NOW })));

  assert.equal(opened.type, 9, "the signature created in the Worker opens the real form");
  assert.match(opened.data?.custom_id ?? "", /:save:3_0:/u);
  const finished = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: OFFICER }, { id: job.id })));

  assert.equal(finished?.result_ref, "800000000000000001:900000000000000001");
  assert.equal(finished?.state, "done");
  f.database.close();
});

test("operator previews reject forged payloads and recipients who are not active officers", async () => {
  for (const payload of [
    { recipient_id: RAIDER, text: "Hello" },
    { recipient_id: "400000000000000099", text: "Hello" },
    { recipient_id: OFFICER, text: "Hello", channel_id: CHANNEL },
    { recipient_id: OFFICER, text: "Hello", fallback_channel_id: CHANNEL },
    { recipient_id: "bad-id", text: "Hello" },
    { recipient_id: OFFICER, text: " " },
  ]) {
    const f = fixture();
    const created = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.create({ member_id: OFFICER }, { id: "invalid-preview", job_key: "invalid-preview", kind: "profession_preview_dm", payload: JSON.stringify(payload), now: NOW })));
    const transport: typeof fetch = async () => { assert.fail("a rejected preview must not contact Discord"); };

    assert.equal(await run(f.env, processRaidCommandJob(created.job, f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW))), true);
    assert.equal((await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: OFFICER }, { id: created.job.id }))))?.state, "failed");
    f.database.close();
  }

  const f = fixture();
  await run(f.env, queueProfessionPreview(f.env, "left-officer", OFFICER, "Hello", NOW));
  f.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, OFFICER);
  const job = await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: OFFICER }, { id: "professions-preview:left-officer" })));

  assert.ok(job);
  const transport: typeof fetch = async () => { assert.fail("a former officer must not receive the preview"); };

  await run(f.env, processRaidCommandJob(job, f.env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW)));
  assert.equal((await run(f.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: OFFICER }, { id: job.id }))))?.state, "failed");
  f.database.close();
});

test("maintenance recovers an operator preview that was not enqueued", async () => {
  const f = fixture();
  await run(f.env.DB, Effect.flatMap(JobsStore, store => store.create({ member_id: OFFICER }, { id: "recover-preview", job_key: "recover-preview", kind: "profession_preview_dm", payload: JSON.stringify({ recipient_id: OFFICER, text: "Hello" }), now: NOW })));

  await run(f.env, runRaidCommandMaintenance(f.env, "2026-10-27T16:05:00.000Z"));
  assert.deepEqual(f.sent, ["recover-preview"]);
  f.database.close();
});
