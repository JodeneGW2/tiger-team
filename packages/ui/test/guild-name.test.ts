import assert from "node:assert/strict";
import { test } from "node:test";
import { markGuildName, renderDocument } from "../src/page.ts";

const MARKED = '<span class="guild">Tiger Team</span>';

test("the guild name in running text and headings is marked", () => {
  assert.equal(markGuildName("<p>We are Tiger Team, a guild.</p>"), `<p>We are ${MARKED}, a guild.</p>`);
  assert.equal(markGuildName("<h1>Apply to Tiger Team</h1>"), `<h1>Apply to ${MARKED}</h1>`);
});

test("titles, links, buttons, form fields, attributes, scripts, and styles are not changed", () => {
  const html = [
    "<title>Tiger Team</title>",
    '<a class="apply" href="/apply">Apply to <b>Tiger Team</b></a>',
    "<button>Join Tiger Team</button>",
    "<textarea>Tiger Team</textarea>",
    '<img alt="Tiger Team">',
    '<script>const html = "<a>"; const name = "Tiger Team";</script>',
    "<style>/* Tiger Team */</style>",
    "<!-- Tiger Team -->",
  ].join("");

  assert.equal(markGuildName(html), html);
});

test("marking resumes after a skipped element closes", () => {
  assert.equal(
    markGuildName('<p><a href="/">Tiger Team</a> and Tiger Team</p>'),
    `<p><a href="/">Tiger Team</a> and ${MARKED}</p>`,
  );
});

test("Worker pages mark the body but not the document title", () => {
  const page = renderDocument("Tiger Team", "<p>Tiger Team raids on Wednesday.</p>");

  assert.match(page, /<title>Tiger Team<\/title>/u);
  assert.ok(page.includes(`<p>${MARKED} raids on Wednesday.</p>`));
});
