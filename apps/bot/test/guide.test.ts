import { commandPaths } from "./guide-fixture.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { COMMAND_DEFINITIONS } from "../src/commands.ts";
import { GUIDE_SECTIONS, GUIDE_TITLE, guideMessage, onboardingSteps } from "../src/guide.ts";
import { WELCOME_TITLE, welcomeMessage } from "../src/welcome.ts";
import { OFFICER_PIN_TITLE, officerPinMessage } from "../src/officer-pin.ts";
import { GUIDE_PLAN, syncChannel, WELCOME_PLAN } from "../scripts/post-guide.ts";

function mentioned(text: string): string[] {
  return [...text.matchAll(/`(\/[^`]+)`/gu)].map(match => {
    const words = (match[1] ?? "").split(" ");
    const firstOption = words.findIndex(word => word.includes(":"));

    return (firstOption === -1 ? words : words.slice(0, firstOption)).join(" ");
  });
}

function optionNames(text: string): string[] {
  return [...text.matchAll(/`\/[^`]+`/gu)].flatMap(match => [...match[0].matchAll(/ ([a-z]+):/gu)].map(option => option[1] ?? ""));
}

test("every command the guide and the next steps name exists in the command menu", () => {
  const paths = commandPaths();

  const texts = [
    ...GUIDE_SECTIONS.flatMap(section => section.lines),
    onboardingSteps({ character: "Nix Daemon", className: "warlock", role: "ranged" }),
  ];

  const names = texts.flatMap(mentioned);

  assert.ok(names.length > 8, "the guide names the commands");

  for (const name of names) assert.ok(paths.has(name), `${name} is not in the command menu`);

  const options = new Set([...JSON.stringify(COMMAND_DEFINITIONS).matchAll(/"name":"([a-z]+)"/gu)].map(match => match[1]));

  for (const option of texts.flatMap(optionNames)) assert.ok(options.has(option), `${option}: is not an option in the command menu`);
});

test("the guide fits Discord's embed limits", () => {
  const embed = guideMessage().embeds?.[0];

  assert.ok(embed);
  assert.ok((embed.fields ?? []).every(field => field.value.length <= 1024 && field.name.length <= 256));
  assert.ok(JSON.stringify(embed).length < 6000);
});

test("the next steps give the exact command to add the spec to the new main", () => {
  const steps = onboardingSteps({ character: "Nix Daemon", className: "warlock", role: "ranged" });

  assert.match(steps, /Main: \*\*Nix Daemon\*\* \(Warlock, Ranged DPS\)/u);
  assert.match(steps, /Add your spec: `\/me character set name:Nix Daemon class:Warlock spec:`/u);
  assert.match(onboardingSteps({ character: "Nix Daemon", className: "warlock", role: "ranged", spec: "affliction" }), /Main: \*\*Nix Daemon\*\* \(Affliction Warlock\), already set\n• Change class or spec: `\/me character set name:Nix Daemon class:Warlock spec:`/u);
  assert.match(onboardingSteps({ character: undefined, className: undefined, role: undefined }), /Add your main: `\/me character set`/u);
  assert.ok(steps.split("\n").every(line => line === "" || /^(?:\*\*|• |\d\. )/u.test(line)), "lists only");
});

interface FakeMessage {
  readonly old?: boolean;
  readonly id: string;
  pinned: boolean;
  readonly title: string;
  content?: string;
}

interface FakeChannel {
  readonly fetcher: typeof fetch;
  readonly messages: FakeMessage[];
  readonly calls: string[];
}

function fakeChannel(initial: readonly FakeMessage[]): FakeChannel {
  const messages = [...initial];
  const calls: string[] = [];
  let next = 100;

  const fetcher: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const path = String(input).replace("https://discord.com/api/v10/channels/100", "");
    const id = path.split("/").at(-1) ?? "";
    calls.push(`${method} ${path}`);

    const shown = (list: readonly FakeMessage[]) => list.toReversed().map(message => ({ id: message.id, pinned: message.pinned, content: message.content, author: { id: "1", bot: true }, embeds: [{ title: message.title }] }));

    if (method === "GET" && path === "/pins") return Response.json({ items: shown(messages.filter(message => message.pinned)).map(message => ({ message })) });

    if (method === "GET") return Response.json(shown(messages.filter(message => message.old !== true)));

    if (method === "POST") {
      const title = Schema.decodeUnknownSync(Schema.Struct({ embeds: Schema.Array(Schema.Struct({ title: Schema.String })) }))(JSON.parse(String(init?.body))).embeds[0]?.title ?? "";
      const message = { id: String((next += 1)), pinned: false, title };

      messages.push(message);

      return Response.json({ id: message.id, pinned: false });
    }

    if (method === "DELETE") {
      messages.splice(messages.findIndex(message => message.id === id), 1);

      return new Response(null, { status: 204 });
    }

    const found = messages.find(message => message.id === id);

    if (method === "PUT" && found !== undefined) found.pinned = true;

    if (method === "PATCH" && found !== undefined) found.content = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String) }))(JSON.parse(String(init?.body))).content ?? "";

    return method === "PATCH" ? Response.json({ id, pinned: found?.pinned ?? false }) : new Response(null, { status: 204 });
  };

  return { fetcher, messages, calls };
}

test("#welcome holds only the welcome; the member guide is pinned in #raid; a second run edits in place", async () => {
  const welcome = fakeChannel([
    { id: "5", pinned: true, title: "How to use the Tiger Team bot" },
    { id: "6", pinned: true, title: WELCOME_TITLE, content: "**The team**\nTanks: ▢ ▢" },
    { id: "7", pinned: false, title: GUIDE_TITLE },
  ]);

  assert.equal(await syncChannel(welcome.fetcher, "100", WELCOME_PLAN), "updated");
  assert.deepEqual(welcome.messages.map(message => [message.title, message.pinned]), [[WELCOME_TITLE, true]], "the guide leaves #welcome; the welcome is kept");
  assert.equal(welcome.messages[0]?.content, "**The team**\nTanks: ▢ ▢", "the seat board content stays with the welcome");
  assert.ok(welcome.calls.some(call => call === "PATCH /messages/6"), "the welcome keeps its id");
  assert.ok(!welcome.calls.some(call => call.startsWith("DELETE /messages/6")));

  const raid = fakeChannel([]);

  assert.equal(await syncChannel(raid.fetcher, "100", GUIDE_PLAN), "posted");
  assert.deepEqual(raid.messages.map(message => [message.title, message.pinned]), [[GUIDE_TITLE, true]]);

  raid.calls.length = 0;
  assert.equal(await syncChannel(raid.fetcher, "100", GUIDE_PLAN), "updated");
  assert.deepEqual(raid.calls.map(call => call.split(" ")[0]), ["GET", "GET", "PATCH"], "nothing is posted twice");
});

test("an old pinned guide beyond the last 50 messages is still replaced, not left as a second pin", async () => {
  const raid = fakeChannel([{ id: "5", pinned: true, old: true, title: "For members: using the Tiger Team bot" }]);

  assert.equal(await syncChannel(raid.fetcher, "100", GUIDE_PLAN), "posted");
  assert.deepEqual(raid.messages.map(message => [message.title, message.pinned]), [[GUIDE_TITLE, true]]);
});

test("the officers' pin fits Discord's limits and uses lists only", () => {
  const embed = officerPinMessage({ welcome: "1", botLog: "2", officers: "3" }).embeds?.[0];

  assert.equal(embed?.title, OFFICER_PIN_TITLE);
  assert.ok((embed?.fields ?? []).every(field => field.value.length <= 1024 && field.value.split("\n").every(line => /^(?:• |\d\. )/u.test(line))));
});

test("a missing welcome is left for the bot's maintenance: the script never posts it", async () => {
  const welcome = fakeChannel([{ id: "7", pinned: true, title: GUIDE_TITLE }]);

  assert.equal(await syncChannel(welcome.fetcher, "100", WELCOME_PLAN), "missing");
  assert.deepEqual(welcome.messages, []);
  assert.deepEqual(welcome.calls.filter(call => call.startsWith("POST")), []);
});

test("the welcome message sends people to the website and fits Discord's limits", () => {
  const message = welcomeMessage();
  const embed = message.embeds?.[0];
  const buttons = message.components?.[0]?.components ?? [];

  assert.ok(embed);
  assert.ok(JSON.stringify(embed).length < 6000);
  assert.ok((embed.fields ?? []).every(field => field.value.length <= 1024));
  assert.equal(buttons[0]?.label, "Apply");
  assert.ok(buttons.length <= 5 && buttons.every(button => button.style === 5 && button.url?.startsWith("https://tigerteam.gg")), "link buttons only, to the website");
  assert.match(JSON.stringify(embed), /tigerteam\.gg\/apply/u);
});
