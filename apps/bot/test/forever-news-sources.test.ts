import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTENT_LIMIT, ICY_FOREVER_URL, parseForeverChangesNews, parseIcyForeverNews, parsePatchbotFeed } from "../src/patchbot-feed.ts";
import { runPatchbot } from "../src/patchbot-jobs.ts";
import { changesEntry, changesPage, feed, feedItem, icyList, icyPost, patchbotFixture } from "./patchbot-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run } from "./run-effect.ts";

const WITH_CONTENT = (body: string) => feedItem(1).replace("</item>", `<content:encoded><![CDATA[${body}]]></content:encoded></item>`);

test("Wowhead keeps the full article text of content:encoded as plain text", () => {
  const [item] = parsePatchbotFeed(feed(WITH_CONTENT("Lead.<p>The <b>Tier 1</b> set &amp; loot.<br>Second line.<p>Done.")));

  assert.equal(item?.content, "Lead. The Tier 1 set & loot. Second line. Done.");
  assert.equal(item?.summary, "News & updates.", "the short summary is unchanged");
});

test("an item without content:encoded has empty text, and a long text is cut at the limit", () => {
  assert.equal(parsePatchbotFeed(feed(feedItem(1)))[0]?.content, "");
  assert.equal(parsePatchbotFeed(feed(WITH_CONTENT(`<p>${"word ".repeat(5_000)}</p>`)))[0]?.content.length, CONTENT_LIMIT);
});

test("Icy Veins asks for the content field and keeps its plain text", () => {
  assert.match(ICY_FOREVER_URL, /_fields=[^&]*\bcontent\b/u);
  const post = { ...icyPost(1), content: { rendered: "<h2>Raids</h2><p>Karazhan-level &amp; no addons.</p>" } };
  const [item] = parseIcyForeverNews(icyList(post));

  assert.equal(item?.content, "Raids Karazhan-level & no addons.");
  assert.equal(parseIcyForeverNews(icyList(icyPost(2)))[0]?.content, "", "a post without content still parses");
});

test("ForeverChanges keeps the whole entry text, not only the first 300 characters", () => {
  const long = "A long note. ".repeat(60);
  const [item] = parseForeverChangesNews(changesPage(changesEntry("hotfix-2026-10-04", "2026-10-04", "Hotfix", long)));

  assert.equal(item?.summary.length, 300);
  assert.ok((item?.content.length ?? 0) > 700, "the full text is kept");
  assert.ok(item?.content.startsWith("A long note."));
});

test("ForeverChanges keeps the class changes in the folds of an entry, one line each", () => {
  const folds = 'Try these changes in the talent tree: <a href="/talents/druid">Druid</a>.</p><p>A hotfix to the client.</p>'
    + '<div class="bt-notes pn-notes"><div><div class="pn-folds"><details class="bt-note-class pn-fold" data-class="druid"><summary><img src="/icon/druid.jpg" alt=""/><span>Druid</span></summary>'
    + '<h4 class="pn-spec">Restoration</h4><ul class="pn-lines"><li class="is-wording"><svg role="img" aria-label="Changes"><title>Changes</title><path d="M6 2Z"></path></svg>'
    + '<span class="pn-line"><a href="/talents/druid#t=swiftmend">Swiftmend</a>: <!-- -->Its tooltip no longer says it consumes the effect.</span></li></ul></details></div></div></div>';

  const page = changesPage(
    `<li id="hotfix-2026-11-09"><div class="bt-build-id"><h2><time dateTime="2026-11-09">November 9, 2026</time></h2><span class="pn-version">Hotfix</span></div><div class="bt-build-body"><p>${folds}</div></li>`,
    changesEntry("hotfix-2026-11-08", "2026-11-08", "Hotfix", "Dungeon experience."),
  );

  const [first, second] = parseForeverChangesNews(page);

  assert.equal(first?.summary, "Try these changes in the talent tree: Druid .", "the short summary is still the first paragraph");
  assert.equal(first?.content, "Try these changes in the talent tree: Druid.\nA hotfix to the client.\nDruid\nRestoration\nChanges Swiftmend: Its tooltip no longer says it consumes the effect.");
  assert.ok(second?.content.startsWith("Dungeon experience."), "the next entry does not run into the one before it");
  assert.ok(!(first?.content.includes("Dungeon") ?? true));
});

test("the poll saves the article text with the item", async t => {
  const at = patchbotFixture();
  t.after(() => at.close());
  await at.setFeed(feed(WITH_CONTENT("Full <b>text</b> of the story.")));
  await run(at.env, runPatchbot(at.env, "2026-10-03T22:00:00.000Z", withDiscordGlobalLimit(at.transport, createDiscordGlobalLimit())));

  assert.equal(at.database.prepare("SELECT content FROM patchbot_items WHERE id = '1'").get()?.["content"], "Full text of the story.");
});
