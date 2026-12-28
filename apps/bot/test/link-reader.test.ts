import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { clean, fetchPublicImage, looksLikeImage, publicUrl, readLink, type LinkBrowser } from "../src/link-reader.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const decemberAdjustments = readFileSync(new URL("./fixtures/blizzard-december-10-raid-adjustments.md", import.meta.url), "utf8").trim();

type Options = Parameters<LinkBrowser["quickAction"]>[1];

function browser(answer: (options: Options) => Response | Promise<Response>) {
  const calls: { readonly action: string; readonly options: Options }[] = [];

  const binding: LinkBrowser = {
    async quickAction(action, options) {
      calls.push({ action, options });

      return answer(options);
    },
  };

  return { calls, binding };
}

const markdown = (result: string, meta: { title?: string; finalUrl?: string } = {}) => Response.json({ success: true, result, meta: { finalUrl: "https://news.example.org/p", ...meta } });

function body(pull: (controller: ReadableStreamDefaultController<Uint8Array>, count: number) => void) {
  const state = { cancelled: false, pulls: 0 };

  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) { state.pulls += 1; pull(controller, state.pulls); },
    cancel() { state.cancelled = true; },
  }), { headers: { "content-type": "application/json" } });

  return { state, response };
}

test("clean removes lone surrogates and keeps complete characters", () => {
  assert.equal(clean("a\ud800b\udc00🐯c", 20), "ab🐯c");
  assert.equal(clean("ab🐯", 3), "ab");
});

test("only a public https page address is accepted", () => {
  assert.equal(publicUrl("https://news.example.org/a?b=1#top")?.href, "https://news.example.org/a?b=1");
  assert.equal(publicUrl("http://news.example.org/"), null);
  assert.equal(publicUrl("ftp://news.example.org/"), null);

  for (const host of ["127.0.0.1", "10.0.0.5", "192.168.1.1", "[::1]", "[2001:db8::1]", "2130706433", "0x7f.1", "localhost", "localhost.", "printer.local", "db.internal", "nas.lan", "intranet", "router.home", "1.2.3.4.5"]) {
    assert.equal(publicUrl(`https://${host}/`), null, host);
  }

  assert.equal(publicUrl("https://news.example.org:8443/"), null);
  assert.equal(publicUrl("https://user:pass@news.example.org/"), null);
  assert.equal(publicUrl("not a url"), null);
  assert.equal(publicUrl(`https://news.example.org/${"a".repeat(2_100)}`), null);
});

test("a page goes to Kitesurf with a timeout and gives its title and markdown", async () => {
  const f = browser(() => markdown("# Loot rules\n\nRoll need only for your main.\x00\n\n\n\n\nSecond   paragraph.", { title: "Raid & Loot Guide", finalUrl: "https://news.example.org/guide" }));
  const result = await readLink(f.binding, "https://news.example.org/guide#part");
  assert.deepEqual(result, { kind: "page", page: { url: "https://news.example.org/guide", title: "Raid & Loot Guide", text: "# Loot rules\n\nRoll need only for your main. \n\nSecond paragraph." } });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]?.action, "markdown");
  const options = f.calls[0]?.options;

  assert.ok(options);
  const { rejectRequestPattern, ...navigation } = options;

  assert.deepEqual(navigation, { url: "https://news.example.org/guide", browser: "kitesurf", gotoOptions: { timeout: 10_000, waitUntil: "domcontentloaded" } });
  assert.ok(rejectRequestPattern, "Block Warcraft Logs before the browser follows a redirect");

  const blocked = (url: string) => rejectRequestPattern.some(pattern => new RegExp(pattern, "u").test(url));

  assert.ok(blocked("https://warcraftlogs.com/"));
  assert.ok(blocked("https://de.classic.warcraftlogs.com./reports/AbCdEfGh"));
  assert.ok(blocked("http://forever.warcraftlogs.com:80/zone/rankings/1"));
  assert.equal(blocked("https://notwarcraftlogs.com/guide"), false);
  assert.equal(blocked("https://news.example.org/warcraftlogs.com"), false);
});

test("the first read includes the complete Blizzard raid adjustments and the late boss details", async () => {
  for (const url of ["https://us.forums.blizzard.com/en/wow/t/2446356", "https://news.blizzard.com/en-us/article/24320506"]) {
    const f = browser(() => markdown(decemberAdjustments, { finalUrl: url }));
    const result = await readLink(f.binding, url);

    assert.ok(result.kind === "page");
    assert.equal(result.page.text.length, decemberAdjustments.length);
    assert.equal(result.page.text, decemberAdjustments);
  }
});

test("long markdown is bounded and keeps whole characters", async () => {
  const f = browser(() => markdown(`${"word ".repeat(5_000)}`));
  const result = await readLink(f.binding, "https://news.example.org/long");
  assert.equal(result.kind === "page" ? result.page.text.length : -1, 16_000);

  const emoji = browser(() => markdown(`a${"🐯".repeat(9_000)}`));
  const cut = await readLink(emoji.binding, "https://news.example.org/tigers");
  assert.ok(cut.kind === "page" && cut.page.text.length <= 16_000 && !/[\ud800-\udbff]$/u.test(cut.page.text));
});

test("success false, a bad status, a bad body, an empty page and a throw are failed reads", async () => {
  const cases = {
    "success false": () => Response.json({ success: false, errors: [{ code: 2012, message: "failed" }] }),
    "http error": () => Response.json({ success: false }, { status: 429 }),
    "not json": () => new Response("<html>", { status: 200 }),
    "wrong shape": () => Response.json({ success: true, result: 42 }),
    "empty page": () => markdown("  \n\n "),
    "bad final address": () => markdown("Text", { finalUrl: "not a url" }),
    "http final address": () => markdown("Text", { finalUrl: "http://news.example.org/p" }),
    "throw": (): Response => { throw new Error("Kitesurf could not open https://news.example.org/p"); },
  } satisfies Record<string, () => Response | Promise<Response>>;

  for (const [name, answer] of Object.entries(cases)) {
    const f = browser(answer);
    assert.deepEqual(await readLink(f.binding, "https://news.example.org/p"), { kind: "failed" }, name);
  }
});

test("a read that takes too long is a failed read", async () => {
  const f = browser(() => new Promise<Response>(() => undefined));
  const started = Date.now();
  assert.deepEqual(await readLink(f.binding, "https://news.example.org/slow", 50), { kind: "failed" });
  assert.ok(Date.now() - started < 2_000);
});

test("a stalled reply body times out and is cancelled", async () => {
  const stalled = body(() => undefined);
  const f = browser(() => stalled.response);
  const started = Date.now();
  assert.deepEqual(await readLink(f.binding, "https://news.example.org/stall", 100), { kind: "failed" });
  assert.ok(Date.now() - started < 2_000);
  assert.equal(stalled.state.cancelled, true);

  const slow = body((controller, count) => { if (count === 1) controller.enqueue(new TextEncoder().encode('{"success":true,')); });
  const g = browser(() => slow.response);
  assert.deepEqual(await readLink(g.binding, "https://news.example.org/slow", 100), { kind: "failed" });
  assert.equal(slow.state.cancelled, true);
});

test("a reply that comes after the deadline is cancelled", async () => {
  const late = body(() => undefined);
  const f = browser(() => new Promise<Response>(resolve => setTimeout(() => resolve(late.response), 150)));
  assert.deepEqual(await readLink(f.binding, "https://news.example.org/late", 50), { kind: "failed" });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(late.state.cancelled, true);
});

test("an oversized reply is cut off and cancelled", async () => {
  const endless = body(controller => controller.enqueue(new Uint8Array(128 * 1024).fill(0x61)));
  const f = browser(() => endless.response);
  assert.deepEqual(await readLink(f.binding, "https://news.example.org/huge"), { kind: "failed" });
  assert.equal(endless.state.cancelled, true);
  assert.ok(endless.state.pulls <= 8, `read ${endless.state.pulls} chunks`);
});

test("a missing final address, a missing meta and extra or odd fields never fail a read", async () => {
  for (const [name, reply] of [
    ["no final address", { success: true, result: "Text", meta: { title: "A page" } }],
    ["no meta", { success: true, result: "Text" }],
    ["empty meta", { success: true, result: "Text", meta: {} }],
    ["extra fields", { success: true, result: "Text", extra: 1, meta: { status: 200, headers: { a: "b" }, other: [1] } }],
    ["odd types", { success: true, result: "Text", meta: { title: 5, finalUrl: 7, redirectChain: "none" } }],
    ["empty redirect chain", { success: true, result: "Text", meta: { redirectChain: [] } }],
    ["odd hop", { success: true, result: "Text", meta: { redirectChain: [{ status: 301 }, { url: 3 }] } }],
  ] as const) {
    const f = browser(() => Response.json(reply));
    const result = await readLink(f.binding, "https://news.example.org/p");
    assert.equal(result.kind, "page", name);
    assert.equal(result.kind === "page" ? result.page.url : "", "https://news.example.org/p", name);
  }

  const ok = browser(() => markdown("Text", { finalUrl: "https://other.example.org/moved" }));
  assert.equal((await readLink(ok.binding, "https://news.example.org/p")).kind, "page");
});

test("a final address or a redirect hop that is named and not public is a failed read", async () => {
  for (const [name, meta] of [
    ["private final address", { finalUrl: "https://admin.internal/panel" }],
    ["ip final address", { finalUrl: "https://169.254.169.254/latest" }],
    ["http final address", { finalUrl: "http://news.example.org/p" }],
    ["private hop", { finalUrl: "https://news.example.org/p", redirectChain: [{ url: "https://news.example.org/a", status: 302, headers: { location: "https://box.local/" } }, { url: "https://box.local/", status: 302, headers: {} }] }],
    ["ip hop, no final address", { redirectChain: [{ url: "https://127.0.0.1/x", status: 301, headers: {} }] }],
  ] as const) {
    const f = browser(() => Response.json({ success: true, result: "Text", meta }));
    assert.deepEqual(await readLink(f.binding, "https://news.example.org/p"), { kind: "failed" }, name);
  }

  const good = browser(() => Response.json({ success: true, result: "Text", meta: { finalUrl: "https://c.example.org/", redirectChain: [{ url: "https://a.example.org/", status: 301, headers: {} }, { url: "https://b.example.org/", status: 302, headers: {} }] } }));
  assert.equal((await readLink(good.binding, "https://a.example.org/")).kind, "page");
});

test("a page that ends on a non-public address gives no text", async () => {
  const f = browser(() => markdown("Internal text", { finalUrl: "https://admin.internal/panel" }));
  assert.deepEqual(await readLink(f.binding, "https://news.example.org/redirect"), { kind: "failed" });
});

test("a refused address makes no call to Kitesurf", async () => {
  const f = browser(() => markdown("Hello"));

  for (const url of ["http://news.example.org/p", "https://127.0.0.1/", "https://[::1]/", "https://localhost/", "https://box.local/", "https://box.internal/", "https://box.lan/", "https://news.example.org:8443/", "https://user:pw@news.example.org/", "https://intranet/"]) {
    assert.deepEqual(await readLink(f.binding, url), { kind: "failed" }, url);
  }

  assert.equal(f.calls.length, 0);
});

test("image links are told apart by host and file name", () => {
  for (const url of ["https://cdn.discordapp.com/attachments/1/2/file", "https://media.discordapp.net/a", "https://i.imgur.com/x", "https://news.example.org/pic.PNG", "https://news.example.org/pic.jpeg?x=1", "https://news.example.org/a.webp", "https://news.example.org/a.gif"]) {
    assert.equal(looksLikeImage(new URL(url)), true, url);
  }

  for (const url of ["https://news.example.org/article", "https://news.example.org/png", "https://imgur.com/gallery/abc"]) assert.equal(looksLikeImage(new URL(url)), false, url);
});

test("an image is fetched with no redirect, no credential, a size cap and a timeout", async () => {
  const seen: { readonly url: string; readonly init: RequestInit | undefined }[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push({ url, init });

    if (url.endsWith("/ok.png")) return new Response(PNG, { headers: { "content-type": "image/png" } });

    if (url.endsWith("/redirect.png")) return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/x.png" } });

    if (url.endsWith("/declared.png")) return new Response(PNG, { headers: { "content-length": String(5 * 1024 * 1024) } });

    if (url.endsWith("/huge.png")) return new Response(new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); } }));

    return new Response("missing", { status: 404 });
  };

  assert.deepEqual(await fetchPublicImage(transport, "https://img.example.org/ok.png"), PNG);
  assert.equal(await fetchPublicImage(transport, "https://img.example.org/redirect.png"), null);
  assert.equal(await fetchPublicImage(transport, "https://img.example.org/declared.png"), null);
  assert.equal(await fetchPublicImage(transport, "https://img.example.org/huge.png"), null);
  assert.equal(await fetchPublicImage(transport, "https://img.example.org/missing.png"), null);
  const before = seen.length;
  assert.equal(await fetchPublicImage(transport, "http://img.example.org/ok.png"), null);
  assert.equal(await fetchPublicImage(transport, "https://127.0.0.1/ok.png"), null);
  assert.equal(seen.length, before, "a refused address makes no request");
  assert.ok(seen.every(request => request.init?.redirect === "manual" && request.init.signal instanceof AbortSignal));
  assert.ok(seen.every(request => new Headers(request.init?.headers).get("authorization") === null));

  const failing: typeof fetch = async () => { throw new TypeError("connect failed"); };

  assert.equal(await fetchPublicImage(failing, "https://img.example.org/ok.png"), null);
});

test("readLink and fetchPublicImage refuse Warcraft Logs hosts, subdomains, and redirects", async () => {
  const f = browser(() => markdown("Scraped log text"));

  const wclUrls = [
    "https://warcraftlogs.com/reports/AbCdEfGh12345678",
    "https://www.warcraftlogs.com/reports/AbCdEfGh12345678#fight=4",
    "https://forever.warcraftlogs.com/reports/AbCdEfGh12345678",
    "https://classic.warcraftlogs.com/reports/AbCdEfGh12345678",
    "https://fresh.warcraftlogs.com/zone/rankings/1000",
    "https://de.forever.warcraftlogs.com/reports/AbCdEfGh12345678",
    "https://FOREVER.WARCRAFTLOGS.COM./reports/AbCdEfGh12345678",
    "http://forever.warcraftlogs.com/reports/AbCdEfGh12345678",
    "https://assets.warcraftlogs.com/img/chart.png",
  ];

  for (const url of wclUrls) {
    assert.deepEqual(await readLink(f.binding, url), { kind: "warcraftlogs" }, url);
  }

  assert.equal(f.calls.length, 0, "direct Warcraft Logs addresses make no Kitesurf call");

  const redirects = [
    ["final url", { finalUrl: "https://forever.warcraftlogs.com/reports/AbCdEfGh12345678" }],
    ["http final url", { finalUrl: "http://classic.warcraftlogs.com/reports/AbCdEfGh12345678" }],
    ["subdomain hop", { finalUrl: "https://news.example.org/done", redirectChain: [{ url: "https://de.warcraftlogs.com/reports/AbCdEfGh12345678", status: 302, headers: {} }] }],
    ["location header hop", { finalUrl: "https://news.example.org/done", redirectChain: [{ url: "https://short.example.org/log", status: 302, headers: { Location: "https://fresh.warcraftlogs.com/reports/AbCdEfGh12345678" } }] }],
  ] as const;

  for (const [name, meta] of redirects) {
    const redirected = browser(() => Response.json({ success: true, result: "Scraped redirect text", meta }));

    assert.deepEqual(await readLink(redirected.binding, "https://short.example.org/log"), { kind: "warcraftlogs" }, name);
  }

  for (const allowed of ["https://notwarcraftlogs.com/guide", "https://warcraftlogs.com.example/guide"]) {
    const ok = browser(() => markdown("Guide text", { finalUrl: allowed }));

    assert.equal((await readLink(ok.binding, allowed)).kind, "page", allowed);
  }

  const fetched: string[] = [];

  const transport: typeof fetch = async input => {
    fetched.push(String(input));

    return new Response(PNG, { headers: { "content-type": "image/png" } });
  };

  for (const url of ["https://warcraftlogs.com/a.png", "https://assets.warcraftlogs.com/a.png", "https://de.forever.warcraftlogs.com/a.webp"]) {
    assert.equal(await fetchPublicImage(transport, url), null, url);
  }

  assert.equal(fetched.length, 0, "Warcraft Logs images make no fetch call");
  assert.deepEqual(await fetchPublicImage(transport, "https://notwarcraftlogs.com/a.png"), PNG);
});
