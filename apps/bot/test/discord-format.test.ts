import assert from "node:assert/strict";
import { bullets, fitRows, section } from "../src/discord-format.ts";
import test from "node:test";
import { AGENT_RULES, agentSystem } from "../src/agent-prompt.ts";
import { replaceMarkdownTables, splitMessage } from "../src/bot-requests.ts";

test("the chat prompt asks for answer-first phone layout with no tables or column spacing", () => {
  assert.match(AGENT_RULES, /Put the answer first/u);
  assert.match(AGENT_RULES, /simple answer in one to three plain lines with no heading/u);
  assert.match(AGENT_RULES, /short bold headings, with a blank line between groups/u);
  assert.match(AGENT_RULES, /one item per bullet\. Bold the main name of a long entry/u);
  assert.match(AGENT_RULES, /Never write Markdown tables or space-aligned columns/u);
  assert.match(AGENT_RULES, /Nobody needs to ask for one/u);
  assert.match(AGENT_RULES, /requests for text only in plain text/u);
  assert.match(AGENT_RULES, /Keep names, numbers, links, code, macros, and mentions exactly/u);
  assert.ok(agentSystem("{}").includes(AGENT_RULES));
});

test("the layout rule keeps code blocks, mention safety, and the message limit", () => {
  assert.match(AGENT_RULES, /Put code and macros in code blocks, and put nothing else in one/u);
  assert.match(AGENT_RULES, /Never write @everyone, @here, a role mention/u);
  assert.match(AGENT_RULES, /under about 1,800 characters/u);
});

test("a reply laid out by the prompt passes the formatter and the splitter unchanged", () => {
  const reply = ["Yes, Sunday is on.", "", "**Raids**", "- **Sunday**: 8 to 10 pm · <@123>", "- **Wednesday**: 8 to 10 pm", "", "```", "/cast Frostbolt", "```"].join("\n");

  assert.equal(replaceMarkdownTables(reply), reply);
  assert.deepEqual(splitMessage(reply), [reply]);
});

test("splitMessage preserves Lua fences and indentation across posts", () => {
  const lines = Array.from({ length: 220 }, (_, index) => `  print(${index})`);
  const parts = splitMessage(["```lua", ...lines, "```"].join("\n"));

  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => part.length <= 1_900 && part.startsWith("```lua\n") && part.endsWith("\n```")));
  assert.deepEqual(parts.flatMap(part => part.split("\n").slice(1, -1)), lines);
});

test("splitMessage cuts a long grouped answer at a blank line between groups", () => {
  const group = (name: string) => [`**${name}**`, ...Array.from({ length: 12 }, (_, index) => `- **Item ${index}**: ${"x".repeat(60)}`)].join("\n");
  const parts = splitMessage([group("First"), group("Second"), group("Third")].join("\n\n"));

  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => part.length <= 1_900));
  assert.ok(parts.every(part => part.startsWith("**")));
  assert.equal(parts.join("\n\n"), [group("First"), group("Second"), group("Third")].join("\n\n"));
});

test("replaceMarkdownTables turns a pipe table into clean Discord bullets", () => {
  const input = [
    "For the 6 bots a week, crafting is cheaper:",
    "",
    "| | Total (6 bots) | Per bot |",
    "|---|---|---|",
    "| Craft (mats at lowest AH listing) | **28g 37s** | **4g 73s** |",
    "| Buy the finished bot | **38g 70s** | **6g 45s** |",
    "| Crafting saves | **10g 32s** | **1g 72s** |",
    "",
    "The mat costs are below.",
  ].join("\n");

  const expected = [
    "For the 6 bots a week, crafting is cheaper:",
    "",
    "- **Craft (mats at lowest AH listing)**: Total (6 bots) **28g 37s** · Per bot **4g 73s**",
    "- **Buy the finished bot**: Total (6 bots) **38g 70s** · Per bot **6g 45s**",
    "- **Crafting saves**: Total (6 bots) **10g 32s** · Per bot **1g 72s**",
    "",
    "The mat costs are below.",
  ].join("\n");

  assert.equal(replaceMarkdownTables(input), expected);
});

test("replaceMarkdownTables leaves fenced code blocks and plain pipe lines alone", () => {
  const input = [
    "Normal text with A | B inline.",
    "```",
    "| Item | Price |",
    "|---|---|",
    "| Flask | 10g |",
    "```",
  ].join("\n");

  assert.equal(replaceMarkdownTables(input), input);
});

const wideRows = [
  "#   Time   Boss health   First deaths",
  "22  4:31   30.7%         Kefka 0:04 melee (battle-rezzed 0:24), Malgamoth 1:29 Agony",
  "23  4:46   19.8%         Kefka 0:12 melee",
];

test("wide aligned rows use bold labels and dot separators", () => {
  const input = ["Last pulls", "```", ...wideRows, "```", "End of report"].join("\n");

  const expected = [
    "Last pulls",
    "\\# · Time · Boss health · First deaths",
    "**22** · 4:31 · 30.7% · Kefka 0:04 melee (battle-rezzed 0:24), Malgamoth 1:29 Agony",
    "**23** · 4:46 · 19.8% · Kefka 0:12 melee",
    "End of report",
  ].join("\n");

  assert.equal(replaceMarkdownTables(input), expected);
});

test("narrow aligned rows keep their code block", () => {
  const input = ["```", "#   Time   Boss health", "22  4:31   30.7%", "```"].join("\n");

  assert.equal(replaceMarkdownTables(input), input);
});

test("wide macro blocks keep their code fences", () => {
  for (const command of ["#showtooltip", "/cast Frostbolt"]) {
    const input = ["```", command, ...wideRows, "```"].join("\n");

    assert.equal(replaceMarkdownTables(input), input);
  }
});

test("wide blocks with a language tag keep their code fences", () => {
  const input = ["```text", ...wideRows, "```"].join("\n");

  assert.equal(replaceMarkdownTables(input), input);
});

test("wide blocks keep their code fences when a row has an empty cell or too few cells", () => {
  const gap = ["```", "#   Time   Boss health   First deaths", "22  4:31                 Kefka 0:04 melee (battle-rezzed 0:24), Malgamoth 1:29 Agony", "```"].join("\n");
  const lua = ["```", "local a      = 1  -- the first value that the addon reads when the raid frame opens", "local bb     = 2  -- short", "```"].join("\n");
  const log = ["```", "12/10/2026 20:31:04.1234  SPELL_DAMAGE,Player-1-0001,\"Kefka\",0x511,0x0,Creature-0-1,\"Horror\"", "```"].join("\n");

  for (const input of [gap, lua, log]) assert.equal(replaceMarkdownTables(input), input);
});

test("section is a bold title with one row on each line", () => {
  assert.equal(section("Next raid", ["Hyjal", "18 of 20 seats"]), "**Next raid**\nHyjal\n18 of 20 seats");
});

test("bullets puts a bullet before each row", () => {
  assert.deepEqual(bullets(["a", "b"]), ["• a", "• b"]);
  assert.deepEqual(bullets([]), []);
});

test("fitRows joins all rows when they fit, with the separator", () => {
  assert.equal(fitRows(["aa", "bb"], 5), "aa\nbb");
  assert.equal(fitRows(["aa", "bb"], 7, " · "), "aa · bb");
  assert.equal(fitRows([], 10), "");
});

test("fitRows keeps whole rows and counts the rows it leaves out", () => {
  const rows = ["one", "two", "three", "four", "five"];
  const text = fitRows(rows, 20);

  assert.equal(text, "one\ntwo\n+3 more");
  assert.ok(text.length <= 20);
});

test("fitRows never cuts a row, whatever the limit", () => {
  const rows = Array.from({ length: 30 }, (_, index) => `row ${index} ${"x".repeat(index)}`);

  for (let limit = 12; limit < 400; limit += 1) {
    const text = fitRows(rows, limit);
    const lines = text.split("\n");
    const more = /^\+(\d+) more$/u.exec(lines.at(-1) ?? "");
    const kept = more === null ? lines : lines.slice(0, -1);

    assert.ok(text.length <= limit, `limit ${limit}`);
    assert.deepEqual(kept, rows.slice(0, kept.length), `limit ${limit}: whole rows from the start`);
    assert.equal(kept.length + Number(more?.[1] ?? 0), rows.length, `limit ${limit}: the count is exact`);
  }
});

test("fitRows shows only the count when not even the first row fits", () => {
  assert.equal(fitRows(["x".repeat(50), "short"], 20), "+2 more");
});
