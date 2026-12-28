import assert from "node:assert/strict";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { looseObject, looseStruct } from "@tiger/core/schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { openRunTransport } from "../src/bot-run-state.ts";
import { runReadCache } from "../src/agent-run-reads.ts";
import type { LinkBrowser } from "../src/link-reader.ts";
import { lookTools, type LookEnv } from "../src/look-tools.ts";
import { NO_INTAKE, PAGE_SCREENED_NOTE, judgeBytes } from "../src/outside-content.ts";
import { withTestStores, run as runEffect, type WithDb } from "./run-effect.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { runOptional, effectToolsIn } from "./bound-tools.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 1]);

const IMAGE = { handle: "image1", url: "https://cdn.discordapp.com/attachments/1/7/pic7.png", from: "your message" as const };

const LINK = { handle: "link1", url: "https://example.com/guide", from: "your message" as const };

const context = { requestId: "700000000000000001", actorId: "400000000000000001" };

type Score = { readonly unfit: number; readonly confidence: number } | "outage" | "garbage";

const scored = (score: Score) => {
  if (score === "outage") throw new Error("the judge is down");

  if (score === "garbage") return { nothing: true };

  return { answers: { level: { type: "score", score: score.unfit, confidence: score.confidence, probabilities: { "0": 1 - score.unfit, "1": score.unfit } } } };
};

function fixture(judge: Score, options: { readonly browser?: LinkBrowser; readonly image?: () => Response; readonly forum?: (url: string) => Response } = {}) {
  const { database, d1 } = openMigratedDatabase();
  const calls = { described: 0 };

  const env: WithDb<LookEnv> = {
    DB: d1, AI_GATEWAY_NAME: "synthetic", BROWSER: options.browser,
    AI: { async run(model) {
      if (model.includes("clef")) return scored(judge);
      calls.described += 1;

      return { response: "A death map with red spots at the east gate." };
    } },
  };

  const requested: string[] = [];

  const raw: typeof fetch = async input => {
    requested.push(String(input));

    return String(input).includes("forums.blizzard.com") && options.forum !== undefined ? options.forum(String(input)) : options.image?.() ?? new Response(PNG);
  };

  const baseTransport = withDiscordGlobalLimit(raw, createDiscordGlobalLimit());

  const tool = (name: string, intake: Partial<typeof NO_INTAKE>, args: Readonly<Record<string, string>>) => () =>
    withTestStores(d1, async stores => {
      const innerTransport = openRunTransport(context.requestId, baseTransport);
      const transport = runReadCache(context.requestId, "1", innerTransport, { maxAgeMs: 1_000, now: () => Date.now() });

      return Schema.decodeUnknownSync(looseObject)(JSON.parse(await (runOptional((effectToolsIn(stores, lookTools(env, transport, { ...NO_INTAKE, ...intake }, context))).find(item => item.definition.function.name === name)?.run(JSON.stringify(args))) ?? "{}")));
    });

  return { env, calls, requested, close: () => database.close(), tool };
}

const result = looseStruct({ error: Schema.optional(Schema.String), description: Schema.optional(Schema.String), unchecked: Schema.optional(Schema.String), text: Schema.optional(Schema.String), preview: Schema.optional(looseStruct({ title: Schema.String })) });

const look = (f: ReturnType<typeof fixture>) => f.tool("look_at_image", { images: [IMAGE] }, { handle: "image1" })().then(item => Schema.decodeUnknownSync(result)(item));

test("a member image is hidden only when the judge is clearly sure: unfit 0.8 with confidence 0.6; doubt, a muddled answer and an outage show it", async t => {
  const verdict = async (score: Score) => {
    const f = fixture(score);
    t.after(f.close);

    return (await runEffect(f.env, judgeBytes(f.env, PNG)))?.verdict;
  };

  assert.equal(await verdict({ unfit: 0.9, confidence: 0.9 }), "hide");
  assert.equal(await verdict({ unfit: 0.8, confidence: 0.6 }), "hide", "the thresholds are inclusive");
  assert.equal(await verdict({ unfit: 0.79, confidence: 0.9 }), "show", "not sure enough that it is unfit");
  assert.equal(await verdict({ unfit: 0.95, confidence: 0.59 }), "show", "sure about the score, not about the judge");
  assert.equal(await verdict({ unfit: 0.05, confidence: 0.9 }), "show");
  assert.equal(await verdict("outage"), "unchecked", "an outage fails open and says that nothing was checked");
  assert.equal(await verdict("garbage"), "unchecked");

  const f = fixture({ unfit: 0.9, confidence: 0.9 });
  t.after(f.close);
  assert.equal(await runEffect(f.env, judgeBytes(f.env, new TextEncoder().encode("not an image"))), null, "bytes that are not PNG, JPEG or WebP are not judged");
});

test("look_at_image describes a fit image, refuses a hidden one without any description, and tells the model when the check did not answer", async t => {
  const fit = fixture({ unfit: 0.05, confidence: 0.9 });
  t.after(fit.close);
  const seen = await look(fit);
  assert.equal(seen.description, "A death map with red spots at the east gate.");
  assert.equal(seen.unchecked, undefined);

  const hidden = fixture({ unfit: 0.95, confidence: 0.9 });
  t.after(hidden.close);
  const refused = await look(hidden);
  assert.match(refused.error ?? "", /did not pass the content check/u);
  assert.equal(refused.description, undefined);
  assert.equal(hidden.calls.described, 0, "a hidden image never reaches the vision call");

  const outage = fixture("outage");
  t.after(outage.close);
  const unchecked = await look(outage);
  assert.ok(unchecked.description, "an outage of the judge shows the image");
  assert.match(unchecked.unchecked ?? "", /content check did not answer/u);

  const broken = fixture({ unfit: 0.05, confidence: 0.9 }, { image: () => new Response("<html>not an image</html>") });
  t.after(broken.close);
  assert.match((await look(broken)).error ?? "", /could not be read/u);
});

const browser = (answer: () => Response): LinkBrowser => ({ async quickAction() { return answer(); } });

const open = (f: ReturnType<typeof fixture>, link: typeof LINK & { readonly preview?: { readonly title: string; readonly description: string } } = LINK) => f.tool("read_source", { links: [link] }, { handle: "link1" })().then(item => Schema.decodeUnknownSync(result)(item));

test("read_source refuses a page that the screen clearly flags, shows a clear page, and fails open when the screen is down", async t => {
  const page = () => Response.json({ success: true, result: "# Raid guide\n\nBring flasks and be on time.", meta: { title: "Raid guide" } });

  const clear = fixture({ unfit: 0.05, confidence: 0.9 }, { browser: browser(page) });
  t.after(clear.close);
  const shown = await open(clear);
  assert.match(shown.text ?? "", /Bring flasks/u);

  const attack = fixture({ unfit: 0.95, confidence: 0.9 }, { browser: browser(page) });
  t.after(attack.close);
  const flagged = await open(attack);
  assert.equal(flagged.error, PAGE_SCREENED_NOTE);
  assert.equal(flagged.text, undefined, "a flagged page gives no text");

  const down = fixture("outage", { browser: browser(page) });
  t.after(down.close);
  assert.match((await open(down)).text ?? "", /Bring flasks/u, "an outage of the screen never blocks a page");
});

test("read_source falls back to the link preview when the page cannot be read, and the preview goes through the same screen", async t => {
  const failing = browser(() => new Response("bad gateway", { status: 502 }));
  const withPreview = { ...LINK, preview: { title: "Raid guide", description: "Flasks and timing." } };

  const f = fixture({ unfit: 0.05, confidence: 0.9 }, { browser: failing });
  t.after(f.close);
  const fallback = await open(f, withPreview);
  assert.match(fallback.error ?? "", /link preview/u);
  assert.equal(fallback.preview?.title, "Raid guide");

  const bare = fixture({ unfit: 0.05, confidence: 0.9 }, { browser: failing });
  t.after(bare.close);
  const none = await open(bare);
  assert.match(none.error ?? "", /could not be read/u);
  assert.equal(none.preview, undefined, "no preview, nothing to fall back to");

  const attack = fixture({ unfit: 0.95, confidence: 0.9 }, { browser: failing });
  t.after(attack.close);
  const flagged = await open(attack, withPreview);
  assert.equal(flagged.error, PAGE_SCREENED_NOTE);
  assert.equal(flagged.preview, undefined, "a flagged preview is dropped");
});

const FORUM_LINK = { handle: "link1", url: "https://us.forums.blizzard.com/en/wow/t/consumables-are-live/900", from: "your message" as const };

const forumTopic = () => Response.json({
  id: 900, title: "Consumables are live", slug: "consumables-are-live", posts_count: 2,
  post_stream: { posts: [
    { post_number: 1, username: "Kaivax", staff: true, cooked: "<p>Flasks now need <strong>20</strong> herbs.</p><ul><li>Elixirs last 1 hour.</li></ul>" },
    { post_number: 2, username: "Ann", cooked: "<p>Thanks!</p>" },
  ] },
});

test("read_source reads a Blizzard forum topic from JSON without opening the browser", async t => {
  let browserCalls = 0;

  const counted = browser(() => {
    browserCalls += 1;

    return new Response("bad gateway", { status: 502 });
  });

  const f = fixture({ unfit: 0.05, confidence: 0.9 }, { browser: counted, forum: () => forumTopic() });
  t.after(f.close);
  const shown = await open(f, { ...FORUM_LINK, preview: { title: "Blizzard Forums", description: "Preview only." } });

  assert.match(shown.text ?? "", /Original post \(#1\) by Kaivax \(staff\)[\s\S]*Flasks now need \*\*20\*\* herbs\.\n\n- Elixirs last 1 hour\./u);
  assert.match(shown.text ?? "", /Reply \(#2\) by Ann/u);
  assert.equal(shown.error, undefined);
  assert.equal(shown.preview, undefined);
  assert.equal(browserCalls, 0, "the browser is not asked when the JSON reads");
  assert.deepEqual(f.requested, ["https://us.forums.blizzard.com/en/wow/t/900.json"]);
});

test("read_source falls back to the browser, then to the preview, when the forum JSON cannot be read, and screens the topic text", async t => {
  const page = browser(() => Response.json({ success: true, result: "# Consumables\n\nFlasks are cheaper.", meta: { title: "Consumables" } }));
  const down = () => new Response("nope", { status: 503 });

  const viaBrowser = fixture({ unfit: 0.05, confidence: 0.9 }, { browser: page, forum: down });
  t.after(viaBrowser.close);
  assert.match((await open(viaBrowser, FORUM_LINK)).text ?? "", /Flasks are cheaper\./u);

  const failing = browser(() => new Response("bad gateway", { status: 502 }));
  const preview = fixture({ unfit: 0.05, confidence: 0.9 }, { browser: failing, forum: down });
  t.after(preview.close);
  assert.match((await open(preview, { ...FORUM_LINK, preview: { title: "Consumables", description: "Flasks." } })).error ?? "", /link preview/u);

  const attack = fixture({ unfit: 0.95, confidence: 0.9 }, { browser: failing, forum: () => forumTopic() });
  t.after(attack.close);
  const flagged = await open(attack, FORUM_LINK);
  assert.equal(flagged.error, PAGE_SCREENED_NOTE);
  assert.equal(flagged.text, undefined, "a flagged topic gives no text");

  const noBrowser = fixture({ unfit: 0.05, confidence: 0.9 }, { forum: () => forumTopic() });
  t.after(noBrowser.close);
  assert.match((await open(noBrowser, FORUM_LINK)).text ?? "", /Flasks now need/u, "a topic needs no browser");
});

test("only the official forum hosts are asked for JSON", async t => {
  const f = fixture({ unfit: 0.05, confidence: 0.9 }, { browser: browser(() => Response.json({ success: true, result: "Other page text." })), forum: () => forumTopic() });
  t.after(f.close);

  for (const url of ["https://us.forums.blizzard.com.evil.example/en/wow/t/x/900", "https://evil.example/us.forums.blizzard.com/en/wow/t/x/900", "https://forums.blizzard.com/en/wow/t/x/900"]) {
    const other = await open(f, { ...FORUM_LINK, url });
    assert.match(other.text ?? "", /Other page text\./u, url);
  }

  assert.deepEqual(f.requested, [], "no look-alike address gets a request from the bot");
});

test("read_source refuses Warcraft Logs URLs and redirects even without a browser or with a preview", async t => {
  let browserCalls = 0;

  const counted = (answer: () => Response): LinkBrowser => ({
    async quickAction() {
      browserCalls += 1;

      return answer();
    },
  });

  const withBrowser = fixture({ unfit: 0.05, confidence: 0.9 }, { browser: counted(() => Response.json({ success: true, result: "Scraped" })) });
  t.after(withBrowser.close);
  const direct = await open(withBrowser, { ...LINK, url: "https://classic.warcraftlogs.com/reports/AbCdEfGh12345678", preview: { title: "WCL", description: "Preview" } });

  assert.match(direct.error ?? "", /official Warcraft Logs API/u);
  assert.equal(direct.preview, undefined);
  assert.equal(browserCalls, 0);

  const noBrowser = fixture({ unfit: 0.05, confidence: 0.9 });
  t.after(noBrowser.close);
  const offline = await open(noBrowser, { ...LINK, url: "https://forever.warcraftlogs.com/reports/AbCdEfGh12345678" });

  assert.match(offline.error ?? "", /official Warcraft Logs API/u);

  const redirected = fixture({ unfit: 0.05, confidence: 0.9 }, {
    browser: counted(() => Response.json({ success: true, result: "Scraped log", meta: { title: "WCL", finalUrl: "https://forever.warcraftlogs.com/reports/AbCdEfGh12345678" } })),
  });

  t.after(redirected.close);
  const hop = await open(redirected, { ...LINK, url: "https://short.example.org/log", preview: { title: "Short preview", description: "Must stay hidden" } });

  assert.match(hop.error ?? "", /official Warcraft Logs API/u);
  assert.equal(hop.text, undefined);
  assert.equal(hop.preview, undefined);
});
