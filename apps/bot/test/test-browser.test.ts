import assert from "node:assert/strict";
import { test } from "node:test";
import { testBrowser, type SiteHandler } from "./test-browser.ts";

const ORIGIN = "https://tiger.test";

const FORM = `<form method="post" action="/save"><input type="hidden" name="_csrf" value="a&amp;b"><input type="hidden" name="kind" value="one"><button>Save</button></form>`;

function page(html: string, headers: Record<string, string> = {}): Response {
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", ...headers } });
}

function site(options: { readonly header?: string; readonly meta?: string; readonly cookies?: readonly string[] } = {}): SiteHandler {
  return async (request) => {
    const path = new URL(request.url).pathname;

    if (path === "/page") {
      const meta = options.meta === undefined ? "" : `<meta name="referrer" content="${options.meta}">`;

      return page(`<html><head>${meta}</head><body>${FORM}</body></html>`, options.header === undefined ? {} : { "Referrer-Policy": options.header });
    }

    if (path.endsWith("/cookies")) {
      const headers = new Headers();

      for (const cookie of options.cookies ?? []) headers.append("Set-Cookie", cookie);

      return new Response(null, { status: 204, headers });
    }

    return new Response(null, { status: 204 });
  };
}

test("a form post sends Origin: null when the page policy is no-referrer, and the real origin otherwise", async () => {
  for (const [header, origin, referer] of [["no-referrer", "null", null], ["same-origin", ORIGIN, `${ORIGIN}/page`], [undefined, ORIGIN, `${ORIGIN}/page`]] as const) {
    const browser = testBrowser(site(header === undefined ? {} : { header }), ORIGIN);

    await browser.navigate("/page");
    await browser.submitForm("/save", {});
    assert.equal(browser.sent.at(-1)?.headers.get("Origin"), origin, `policy ${header}`);
    assert.equal(browser.sent.at(-1)?.headers.get("Referer"), referer, `policy ${header}`);
  }
});

test("the meta referrer tag wins over the header, and a script fetch sends the real origin under no-referrer", async () => {
  const metaWins = testBrowser(site({ header: "same-origin", meta: "no-referrer" }), ORIGIN);

  await metaWins.navigate("/page");
  await metaWins.submitForm("/save", {});
  assert.equal(metaWins.sent.at(-1)?.headers.get("Origin"), "null");

  const headerLoses = testBrowser(site({ header: "no-referrer", meta: "same-origin" }), ORIGIN);

  await headerLoses.navigate("/page");
  await headerLoses.submitForm("/save", {});
  assert.equal(headerLoses.sent.at(-1)?.headers.get("Origin"), ORIGIN);

  const script = testBrowser(site({ header: "no-referrer" }), ORIGIN);

  await script.navigate("/page");
  await script.fetchFromPage("/save", { method: "POST", body: "{}" });
  assert.equal(script.sent.at(-1)?.headers.get("Origin"), ORIGIN);
  assert.equal(script.sent.at(-1)?.headers.get("Referer"), null);
});

test("a form post carries the hidden fields of the page form, and the test can replace or remove them", async () => {
  const browser = testBrowser(site(), ORIGIN);

  assert.throws(() => browser.submitForm("/save", {}), /needs a page/u);
  await browser.navigate("/page");
  await browser.submitForm("/save", {});
  assert.equal(await browser.sent.at(-1)?.text(), "_csrf=a%26b&kind=one");
  assert.equal(browser.sent.at(-1)?.headers.get("Content-Type"), "application/x-www-form-urlencoded");
  await browser.submitForm("/save", { _csrf: "forged", extra: "1" });
  assert.equal(await browser.sent.at(-1)?.text(), "_csrf=forged&kind=one&extra=1");
  await browser.submitForm("/save", { _csrf: null });
  assert.equal(await browser.sent.at(-1)?.text(), "kind=one");
  await browser.submitForm("/other", { x: "1" });
  assert.equal(await browser.sent.at(-1)?.text(), "x=1", "a page with no such form gives a hand-made post");
});

test("a cookie goes only to the paths that its Path matches, and a cookie with no Path gets the default path", async () => {
  const browser = testBrowser(site({ cookies: ["a=1; Path=/events; Secure", "b=2; Path=/addon", "c=3; Path=/", "d=4"] }), ORIGIN);

  await browser.navigate("/area/cookies");
  assert.equal(browser.cookieHeader("/events/auth/callback"), "a=1; c=3");
  assert.equal(browser.cookieHeader("/eventsx"), "c=3", "the match stops at a slash");
  assert.equal(browser.cookieHeader("/addon"), "b=2; c=3");
  assert.equal(browser.cookieHeader("/area/page"), "d=4; c=3", "d has no Path: the default path of /area/cookies is /area");
  await browser.navigate("/addon");
  assert.equal(browser.sent.at(-1)?.headers.get("Cookie"), "b=2; c=3");
});

test("Max-Age of 0 or less deletes a cookie, and a Secure cookie is not sent over http", async () => {
  const browser = testBrowser(site({ cookies: ["a=1; Path=/; Secure", "b=2; Path=/"] }), ORIGIN);

  await browser.navigate("/cookies");
  assert.equal(browser.cookieHeader("/"), "a=1; b=2");

  const gone = testBrowser(site({ cookies: ["a=; Path=/; Max-Age=0", "b=; Path=/; Max-Age=-1"] }), ORIGIN);

  gone.storeCookie("a=1; Path=/");
  gone.storeCookie("b=2; Path=/");
  await gone.navigate("/cookies");
  assert.equal(gone.cookieHeader("/"), "");

  const plain = testBrowser(site({ cookies: ["a=1; Path=/; Secure", "b=2; Path=/"] }), "http://tiger.test");

  await plain.navigate("/cookies");
  assert.equal(plain.cookieHeader("/"), "b=2");
});

test("a navigation from another site sends Lax and None cookies but not Strict ones", async () => {
  const browser = testBrowser(site({ cookies: ["lax=1; Path=/; SameSite=Lax", "none=2; Path=/; SameSite=None; Secure", "strict=3; Path=/; SameSite=Strict", "plain=4; Path=/"] }), ORIGIN);

  await browser.navigate("/cookies");
  await browser.navigate("/events", { from: "cross-site" });
  assert.equal(browser.sent.at(-1)?.headers.get("Cookie"), "lax=1; none=2; plain=4", "a cookie with no SameSite counts as Lax");
  await browser.navigate("/events");
  assert.equal(browser.sent.at(-1)?.headers.get("Cookie"), "lax=1; none=2; strict=3; plain=4");
});

test("follow takes the next GET from a redirect, and it refuses a response that is not a redirect", async () => {
  const handler: SiteHandler = async (request) => {
    const path = new URL(request.url).pathname;

    return path === "/start" ? new Response(null, { status: 303, headers: { Location: "/end", "Set-Cookie": "k=1; Path=/" } }) : new Response("done", { status: 200 });
  };

  const browser = testBrowser(handler, ORIGIN);
  const landed = await browser.follow(await browser.navigate("/start"));

  assert.equal(await landed?.text(), "done");
  assert.equal(browser.sent.at(-1)?.headers.get("Cookie"), "k=1");
  assert.throws(() => browser.follow(landed), /not a redirect/u);
});

test("a cookie with SameSite=None and no Secure is refused, and HttpOnly is kept", async () => {
  const browser = testBrowser(site({ cookies: ["loose=1; Path=/; SameSite=None", "good=1; Path=/; Secure; SameSite=None", "session=1; Path=/; HttpOnly; Secure; SameSite=Lax"] }), ORIGIN);

  await browser.navigate("/cookies");
  assert.equal(browser.cookie("loose", "/"), null);
  assert.equal(browser.cookie("good", "/")?.httpOnly, false);
  assert.equal(browser.cookie("session", "/")?.httpOnly, true);
});

test("a form post uses only a POST form with the same full action", async () => {
  const forms = `<form method="get" action="/save"><input type="hidden" name="_csrf" value="get-token"></form>`
    + `<form method="post" action="https://other.test/save"><input type="hidden" name="_csrf" value="other-token"></form>`
    + `<form method="post" action="/save?step=2"><input type="hidden" name="_csrf" value="query-token"></form>`;

  const browser = testBrowser(async request => (new URL(request.url).pathname === "/page" ? page(forms) : new Response(null, { status: 204 })), ORIGIN);

  await browser.navigate("/page");
  assert.equal(browser.form("/save"), null, "a GET form, another origin and another query do not count");
  assert.equal(browser.form("/save?step=2")?.get("_csrf"), "query-token");
});

test("a 307 or 308 after a POST repeats the POST with its body, a 303 becomes a GET", async () => {
  for (const [status, method, body] of [[303, "GET", ""], [307, "POST", "kind=one"], [308, "POST", "kind=one"]] as const) {
    const browser = testBrowser(async request => {
      const path = new URL(request.url).pathname;

      if (path === "/page") return page(FORM);

      if (path === "/save") return new Response(null, { status, headers: { Location: "/done" } });

      return new Response(null, { status: 204 });
    }, ORIGIN);

    await browser.navigate("/page");
    await browser.follow(await browser.submitForm("/save", { _csrf: null }));
    const done = browser.sent.at(-1);

    assert.equal(done?.method, method, `${status}`);
    assert.equal(done === undefined ? "" : await done.clone().text(), body, `${status}`);
  }
});
