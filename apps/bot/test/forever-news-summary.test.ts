import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { newsDayClosingOn } from "../src/forever-news-rules.ts";
import {
  allowedRoles, buildSummaryPrompt, dayLabel, GROUPS, mapClassMentions, parseModelSummary, PART_LIMIT, renderFallback, renderSummary,
  textAllowances, timeLabel, type ModelSummary, type NewsItem, type RenderOptions,
} from "../src/forever-news-summary.ts";
import { cannedSummary, CLASS_ROLES, dayItems, NEWS_ROLE, numberOf } from "./forever-news-fixture.ts";

const DAY = newsDayClosingOn("2026-11-06");

const THREAD = "920000000000000001";

const OPTIONS: RenderOptions = { day: DAY, newsRoleId: NEWS_ROLE, classRoles: CLASS_ROLES, threadId: THREAD };

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodePrompt = Schema.decodeUnknownSync(Schema.Struct({
  news_day: Schema.String, today: Schema.String, calendar: Schema.Array(Schema.String),
  items: Schema.Array(Schema.Struct({ item: Schema.Finite, source: Schema.String, published: Schema.String, title: Schema.String, text: Schema.String })),
}));

function bigSummary(items: readonly NewsItem[], entries: number): ModelSummary {
  const raid = (index: number) => ({ text: `Raid detail number ${index}: ${"the boss drops loot for every raid size and every class. ".repeat(3)}`, points: [], source: 1 + (index % items.length) });

  return { overview: "A lot happened.", also: "", groups: [{ group: "Raids and dungeons", entries: Array.from({ length: entries }, (_, index) => raid(index)) }] };
}

test("weekdays and times are computed in code", () => {
  assert.equal(dayLabel("2026-11-06"), "Fri Nov 6");
  assert.equal(dayLabel("2026-11-10"), "Tue Nov 10");
  assert.equal(timeLabel("2026-11-06T02:36:06.000Z"), "Thu Nov 5, 8:36 pm CT");
  assert.equal(timeLabel("2026-11-06T21:16:07.000Z"), "Fri Nov 6, 3:16 pm CT");
});

test("the prompt carries the day, a calendar, every item with its full text and the class placeholders", () => {
  const items = dayItems();
  const messages = buildSummaryPrompt(items, "2026-11-06", ["Hunter", "Shaman"]);
  const prompt = decodePrompt(JSON.parse(decodeString(messages[1]?.content)));

  assert.equal(messages[0]?.role, "system");
  assert.match(String(messages[0]?.content), /@Hunter, @Shaman/u);
  assert.match(String(messages[0]?.content), /EU/u);
  assert.match(String(messages[0]?.content), /Never cut important news/u);
  assert.equal(prompt.news_day, "Fri Nov 6");
  assert.ok(prompt.calendar.includes("2026-11-10 = Tue Nov 10"));
  assert.equal(prompt.items.length, 24);
  assert.deepEqual(prompt.items.map(item => item.item), Array.from({ length: 24 }, (_, index) => index + 1));
  assert.equal(prompt.items[0]?.published, "Thu Nov 5, 8:36 pm CT");

  const crix = prompt.items[numberOf(items, "Crix Interview") - 1];

  assert.ok(crix !== undefined && crix.text.includes("The Tier 1 Set is split across all 3 r"), "the interview text is in the prompt");
  assert.ok(prompt.items.every(item => item.text.length > 0));
  assert.ok(prompt.items.reduce((sum, item) => sum + item.text.length, 0) <= 48_000 + 24, "the text stays inside the budget");
});

test("the text budget keeps a short item whole and gives long items an equal share", () => {
  assert.deepEqual(textAllowances([100, 200, 300], 10_000), [100, 200, 300]);
  assert.deepEqual(textAllowances([100, 9_000, 9_000], 6_000), [100, 2_950, 2_950]);
  assert.deepEqual(textAllowances([5_000, 5_000], 1_000), [800, 800]);
});

test("the model's document is checked: JSON text works, a wrong item number or an empty answer does not", () => {
  const items = dayItems();
  const good = cannedSummary(items);

  assert.deepEqual(parseModelSummary(JSON.parse(JSON.stringify(good)), items.length)?.groups.length, 5);
  assert.equal(parseModelSummary(JSON.stringify(good), items.length)?.overview, good.overview);
  assert.equal(parseModelSummary(JSON.parse(JSON.stringify({ ...good, groups: [{ group: "Raids and dungeons", entries: [{ text: "x", points: [], source: 99 }] }] })), items.length), null);
  assert.equal(parseModelSummary(JSON.parse(JSON.stringify({ ...good, groups: [] })), items.length), null);
  assert.equal(parseModelSummary("not json", items.length), null);
  assert.equal(parseModelSummary(null, items.length), null);
});

test("a refused answer reports why, with field paths and no model text", () => {
  const items = dayItems();
  const reasons: string[] = [];
  const report = (reason: string) => { reasons.push(reason); };

  parseModelSummary(null, items.length, report);
  parseModelSummary("not json", items.length, report);
  parseModelSummary({ overview: "", groups: [], also: "" }, items.length, report);
  parseModelSummary({ overview: "x", groups: [{ group: "Classes", entries: [{ text: "secret words", points: [], source: 99 }] }], also: "" }, items.length, report);
  assert.deepEqual(reasons, ["no_answer", "not_json", "overview:too_small", "no_entries"]);
});

test("a long summary is kept, not refused or cut, and a long entry continues in the next message", () => {
  const items = dayItems();
  const long = "word ".repeat(150).trim();
  const points = Array.from({ length: 12 }, (_, index) => `Point ${index + 1}: ${"detail ".repeat(30).trim()}`);

  const kept = parseModelSummary({
    overview: "A big day.",
    groups: [
      { group: "Memes", entries: [{ text: long, points: [...points, ""], source: 1 }, { text: "gone", points: [], source: 99 }, { text: "", points: [], source: 1 }] },
    ],
    also: "",
  }, items.length);

  assert.ok(kept !== null);
  assert.equal(kept.groups[0]?.group, "Community and other", "an unknown group goes to Community and other");
  assert.equal(kept.groups[0]?.entries.length, 1, "an entry with a missing item or no text is dropped");
  assert.equal(kept.groups[0]?.entries[0]?.text, long, "long text is kept whole");
  assert.deepEqual(kept.groups[0]?.entries[0]?.points, points, "every point is kept, and only empty ones are dropped");

  const parts = renderSummary(kept, items, OPTIONS);
  const text = parts.map(part => part.content).join("\n");

  assert.ok(parts.length >= 2);
  assert.ok(parts.every(part => part.content.length <= PART_LIMIT));
  assert.ok(points.every(point => text.includes(point)), "no point is lost");
  assert.ok(text.includes(long));
});

test("only text that cannot fit in one message is shortened", () => {
  const items = dayItems();
  const huge = "word ".repeat(1_000).trim();
  const kept = parseModelSummary({ overview: huge, groups: [{ group: "Classes", entries: [{ text: huge, points: [huge], source: 1 }] }], also: huge }, items.length);

  assert.ok(kept !== null);
  assert.ok(kept.overview.length <= 300 && kept.overview.endsWith("…"));
  assert.ok((kept.groups[0]?.entries[0]?.text.length ?? 0) <= 1_200);
  assert.ok(renderSummary(kept, items, OPTIONS).every(part => part.content.length <= PART_LIMIT));
});

test("a point of 1,100 characters fits in one message, so it is kept exactly", () => {
  const items = dayItems();
  const point = `${"x".repeat(1_099)}.`;
  const text = `${"y".repeat(1_100)}.`;
  const kept = parseModelSummary({ overview: "o".repeat(300), groups: [{ group: "Economy and professions", entries: [{ text, points: [point], source: 1 }] }], also: point }, items.length);

  assert.ok(kept !== null);
  assert.equal(kept.groups[0]?.entries[0]?.points[0], point);
  assert.equal(kept.groups[0]?.entries[0]?.text, text);
  assert.equal(kept.also, point);
  const parts = renderSummary(kept, items, OPTIONS);
  const all = parts.map(part => part.content).join("\n");

  assert.ok(parts.every(part => part.content.length <= PART_LIMIT), parts.map(part => part.content.length).join(","));
  assert.ok(all.includes(point) && all.includes(text));
});

test("a one-message summary has no number; the role and the heading come first; groups keep their order; the thread closes it", () => {
  const items = dayItems();
  const parts = renderSummary(cannedSummary(items), items, OPTIONS);

  assert.equal(parts.length, 1);
  const text = parts[0]?.content ?? "";
  const lines = text.split("\n");

  assert.equal(lines[0], `<@&${NEWS_ROLE}>`);
  assert.equal(lines[1], "## Forever news · Fri Nov 6");
  assert.match(lines[2] ?? "", /^Class tuning has a date/u);
  assert.deepEqual(GROUPS.map(group => text.indexOf(`**${group}**`)).filter(index => index >= 0), GROUPS.map(group => text.indexOf(`**${group}**`)).toSorted((a, b) => a - b));
  assert.match(text, /\[Icy Veins\]\(<https:\/\/www\.icy-veins\.com\/wow-forever\/news\/[a-z0-9-]+\/>\)|\[Wowhead\]\(<https:\/\/www\.wowhead\.com\/news=\d+\//u);
  assert.ok(text.includes("\n  - The Tier 1 set is split across all 3 raids."), "the raid interview has its points");
  assert.ok(text.includes("\nAlso: Discord Orbs quest"));
  assert.ok(text.endsWith(`Everything from today: <#${THREAD}>`));
  assert.ok(text.length <= PART_LIMIT);
  assert.equal(parts[0]?.button, true);
  assert.doesNotMatch(text, /\(1\/1\)/u);
});

test("without a news role there is no mention and no button; without a thread there is no closing line", () => {
  const items = dayItems();
  const parts = renderSummary(cannedSummary(items), items, { ...OPTIONS, newsRoleId: null, threadId: null });
  const text = parts[0]?.content ?? "";

  assert.ok(text.startsWith("## Forever news · Fri Nov 6"));
  assert.doesNotMatch(text, new RegExp(NEWS_ROLE, "u"));
  assert.doesNotMatch(text, /Everything from today/u);
  assert.equal(parts[0]?.button, false);
});

test("a class is mentioned once in the whole summary, and only a class with a role can be mentioned", () => {
  const items = dayItems();
  const text = renderSummary(cannedSummary(items), items, OPTIONS).map(part => part.content).join("\n");

  for (const code of ["hunter", "warlock", "shaman"] as const) assert.equal(text.split(`<@&${CLASS_ROLES[code]}>`).length - 1, 1, `${code} once`);
  assert.match(text, /- <@&910000000000000003> <@&910000000000000008> <@&910000000000000006> Tuning hotfixes/u);
  assert.match(text, /- Hunter pet changes land/u, "a second mention of a class is plain text");
  assert.doesNotMatch(text, /@Hunter|@Warlock|@Shaman/u);
});

test("the mapping removes every ping that the model made up", () => {
  const mentioned = new Set<string>();
  const mapped = mapClassMentions("@Hunter @everyone @here @Banana <@&123456789012345678> <@111111111111111111> <#222222222222222222> see https://evil.test/x", CLASS_ROLES, mentioned);

  assert.equal(mapped, "<@&910000000000000003> Banana see");
  assert.deepEqual([...mentioned], ["hunter"]);
  assert.equal(mapClassMentions("@hunter again", CLASS_ROLES, mentioned), "Hunter again");
  assert.equal(mapClassMentions("@Mage with no role set", {}, new Set()), "Mage with no role set");
});

test("allowed mentions are exactly the known roles that a message names", () => {
  const known = new Set([NEWS_ROLE, CLASS_ROLES.hunter]);

  assert.deepEqual(allowedRoles(`<@&${NEWS_ROLE}>\n<@&${CLASS_ROLES.hunter}> <@&999999999999999999> <@&${NEWS_ROLE}>`, known), [NEWS_ROLE, CLASS_ROLES.hunter]);
  assert.deepEqual(allowedRoles("no pings here", known), []);
});

test("a long summary continues in more messages: parts are numbered, only part 1 pings the role, and no entry is cut", () => {
  const items = dayItems();
  const summary = bigSummary(items, 30);
  const parts = renderSummary(summary, items, OPTIONS);

  assert.ok(parts.length >= 3, `needs several messages, got ${parts.length}`);

  for (const [index, part] of parts.entries()) {
    assert.ok(part.content.length <= PART_LIMIT, `part ${index + 1} has ${part.content.length} characters`);
    assert.ok(part.content.split("\n")[index === 0 ? 1 : 0]?.startsWith(`## Forever news · Fri Nov 6 (${index + 1}/${parts.length})`), `part ${index + 1} heading`);
    assert.equal(part.content.includes(`<@&${NEWS_ROLE}>`), index === 0, "the role is in part 1 only");
    assert.equal(part.button, index === 0);
    assert.equal(part.content.includes("Everything from today"), index === parts.length - 1);
  }

  const entries = parts.flatMap(part => part.content.split("\n").filter(line => line.startsWith("- ")));

  assert.equal(entries.length, 30, "no entry is lost");
  assert.ok(entries.every(line => /\[(?:Wowhead|Icy Veins|ForeverChanges)\]\(<https:\/\/[^>]+>\)$/u.test(line)), "every entry ends whole, with its link");
  assert.deepEqual(entries.map(line => /number (\d+):/u.exec(line)?.[1]), Array.from({ length: 30 }, (_, index) => String(index)), "the order is kept");
  assert.match(parts[1]?.content ?? "", /\*\*Raids and dungeons\*\* \(more\)/u, "a group that is split repeats its heading");
});

test("groups move whole into the next message and are split only inside a very long group", () => {
  const items = dayItems();
  const filler = "x".repeat(380);

  const summary: ModelSummary = { overview: "Busy.", also: "", groups: GROUPS.map((group, index) => ({
    group,
    entries: Array.from({ length: 2 }, (_, entry) => ({ text: `${group} entry ${entry} ${filler}`, points: [], source: 1 + index })),
  })) };

  const parts = renderSummary(summary, items, OPTIONS);

  assert.ok(parts.length >= 2);

  for (const part of parts) for (const group of GROUPS) {
    if (part.content.includes(`**${group}**`)) assert.equal(part.content.split(`${group} entry `).length - 1, 2, `${group} is whole in its message`);
  }
});

test("the fallback is a headline list by source with links, under the same heading", () => {
  const items = dayItems();
  const parts = renderFallback(items, OPTIONS);
  const text = parts.map(part => part.content).join("\n");

  assert.ok(parts[0]?.content.startsWith(`<@&${NEWS_ROLE}>\n## Forever news · Fri Nov 6`));
  assert.ok(text.indexOf("**Wowhead**") < text.indexOf("**Icy Veins**") && text.indexOf("**Icy Veins**") < text.indexOf("**ForeverChanges**"));
  assert.equal(text.split("\n").filter(line => line.startsWith("- [")).length, 24, "every item is listed");
  assert.ok(text.includes("(<https://www.wowhead.com/news=383778/"));
  assert.doesNotMatch(text, /<@&9100/u, "the fallback mentions no class");
  assert.ok(parts.every(part => part.content.length <= PART_LIMIT));
  assert.ok(text.endsWith(`Everything from today: <#${THREAD}>`));
});

test("the fallback numbers its messages when the list is long, and escapes brackets in a title", () => {
  const many: NewsItem[] = Array.from({ length: 60 }, (_, index) => ({ id: String(100 + index), title: `Headline [${index}] ${"word ".repeat(12)}`, summary: "", content: "", url: `https://www.wowhead.com/news=${100 + index}/x`, published_at: "2026-11-06T12:00:00Z" }));
  const parts = renderFallback(many, OPTIONS);

  assert.ok(parts.length >= 2);
  assert.ok(parts.every((part, index) => part.content.includes(`(${index + 1}/${parts.length})`) && part.content.length <= PART_LIMIT));
  assert.equal(parts.filter(part => part.content.includes(`<@&${NEWS_ROLE}>`)).length, 1);
  assert.ok(parts.join("").includes("Headline \\[0\\]") || parts[0]?.content.includes("Headline \\[0\\]"));
});

test("a nested mention is cleaned until nothing is left, and a headline title cannot ping either", () => {
  assert.equal(mapClassMentions("a <@<@1111111111111111111>&2222222222222222222> b", CLASS_ROLES, new Set()), "a b");
  assert.equal(mapClassMentions("<@&<@&111111111111111111>222222222222222222>", CLASS_ROLES, new Set()), "");

  const [first] = dayItems();

  assert.ok(first);
  const hostile: NewsItem = { ...first, title: `Big news <@&${NEWS_ROLE}> <@<@111111111111111111>&${NEWS_ROLE}> @everyone` };
  const text = renderFallback([hostile], OPTIONS).map(part => part.content).join("\n");
  const headline = text.split("\n").find(line => line.startsWith("- ["));

  assert.equal(headline?.includes("<@"), false);
  assert.equal(headline?.includes("@everyone"), false);
  assert.match(headline ?? "", /Big news/u);
});
