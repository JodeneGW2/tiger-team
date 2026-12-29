import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { eventInitialData } from "../../site/src/lib/events.ts";
import { eventPerformanceRuntime, type EventPerformanceSettings } from "./events-performance-runtime.ts";

const cookie = `tt_event_session=${"b".repeat(32)}`;

const marker = '<script type="application/json" data-events-bootstrap></script>';

async function pageFixture(settings: EventPerformanceSettings, html = `<!doctype html><h1>Guild runs</h1>${marker}`) {
  const directory = await mkdtemp(join(tmpdir(), "tiger-initial-events-"));
  await writeFile(join(directory, "events.html"), html);
  const fixture = await eventPerformanceRuntime({ ...settings, assetsDirectory: directory });

  return { ...fixture, async dispose() { await fixture.runtime.dispose(); await rm(directory, { recursive: true }); } };
}

function embedded(html: string) {
  const text = /<script type="application\/json" data-events-bootstrap>(.*?)<\/script>/su.exec(html)?.[1];

  assert.ok(text);

  return eventInitialData(text);
}

test("protected HTML reuses current access, escapes closing scripts and removes conditional validators", async () => {
  const title = '</script>\u2028\u2029<img src=x onerror="throw 1">';
  const fixture = await pageFixture({ rows: 6, privateEvery: 3, staleChannel: "0000000000000001", title });

  try {
    for (const path of ["/events", "/events.html", "/events/index.html", "/%65vents"]) {
      fixture.resetMetrics();

      const response = await fixture.runtime.dispatchFetch(`https://events.example${path}`, {
        headers: { Cookie: cookie, "If-None-Match": "*", "If-Modified-Since": "Wed, 31 Dec 2099 23:59:59 GMT", Range: "bytes=0-10" },
      });

      const html = await response.text();
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      assert.equal(response.headers.get("Vary"), "Cookie");
      assert.equal(response.headers.get("ETag"), null);
      assert.equal(response.headers.get("Last-Modified"), null);
      assert.equal(response.headers.get("Content-Length"), null);
      assert.equal(html.includes(title), false);
      const data = embedded(html);
      assert.equal(data?.events.length, 3);
      assert.ok(data?.events.every(event => event.attendees.length === 7));
      assert.ok(data?.events.every(event => event.title === title && event.channelId === "300000000000000001"));
      assert.equal(data?.session.canManage, false);
      assert.ok(data?.session.csrfToken);
      assert.equal(fixture.metrics().discordGets, 4);
    }

    fixture.resetMetrics();
    const head = await fixture.runtime.dispatchFetch("https://events.example/events", { method: "HEAD", headers: { Cookie: cookie } });
    assert.equal(head.headers.get("Content-Length"), null);
    assert.equal(await head.text(), "");
    assert.equal(fixture.metrics().discordGets, 2);
    fixture.hideChannel();
    const hidden = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
    assert.equal(embedded(await hidden.text())?.events.length, 0);
    fixture.revokeMembership();
    const removed = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
    assert.equal(removed.status, 403);
    assert.equal((await removed.text()).includes("Fixture run"), false);
  } finally { await fixture.dispose(); }
});

test("old HTML, HEAD and visitor requests do not load private initial data", async () => {
  const fixture = await pageFixture({ rows: 1 }, "<!doctype html><h1>Old app</h1>");

  try {
    const old = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
    assert.equal(old.status, 200);
    assert.equal(await old.text(), "<!doctype html><h1>Old app</h1>");
    assert.equal(fixture.metrics().discordGets, 2);
    fixture.resetMetrics();
    const head = await fixture.runtime.dispatchFetch("https://events.example/events", { method: "HEAD", headers: { Cookie: cookie } });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(fixture.metrics().discordGets, 2);
    fixture.resetMetrics();
    const visitor = await fixture.runtime.dispatchFetch("https://events.example/events", { redirect: "manual" });
    assert.equal(visitor.status, 200);
    assert.equal(visitor.headers.get("Cache-Control"), "private, no-store");
    const visitorHtml = await visitor.text();
    assert.match(visitorHtml, /href="\/events\/auth\/login"/u);
    assert.match(visitorHtml, /href="\/apply"/u);
    assert.doesNotMatch(visitorHtml, /Old app|data-events-bootstrap/u);
    assert.equal(fixture.metrics().discordGets, 0);
  } finally { await fixture.dispose(); }
});

test("initial run failures return one safe error while optional calendar failures preserve the schedule", async () => {
  for (const failedRead of [false, true]) {
    const fixture = await pageFixture({ rows: 2, google: "unavailable" });

    try {
      const headers = new Headers({ Cookie: cookie });

      if (failedRead) headers.set("X-Benchmark-Read-Failure", "0000000000000001");
      const response = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: [...headers.entries()] });

      const html = await response.text();
      assert.equal(response.status, 200);

      if (failedRead) {
        assert.match(html, /"status":503/u);
        assert.equal(html.includes("Fixture run"), false);
        assert.throws(() => embedded(html), /Events could not be loaded/u);
      } else {
        assert.equal(embedded(html)?.google, null);
        assert.equal(embedded(html)?.events.length, 2);
      }

      fixture.membershipUnavailable();
      const unavailable = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
      assert.equal(unavailable.status, 503);
      assert.equal((await unavailable.text()).includes("Fixture run"), false);
    } finally { await fixture.dispose(); }
  }
});

test("native direct HTTP exposes the static shell before delayed private data and counts completed work", async () => {
  const fixture = await pageFixture({ rows: 1, directHttp: true });

  try {
    const direct = await fixture.runtime.unsafeGetDirectURL("events-performance");
    const response = await fetch(new URL("/events", direct), { headers: { Cookie: cookie, "X-Benchmark-Object-Delay": "500" } });
    assert.ok(response.body);
    assert.equal(response.headers.get("X-Benchmark-Reads"), "0");
    const reader = response.body.getReader();
    let html = "";
    const decoder = new TextDecoder();

    while (!html.includes("Guild runs")) {
      const part = await reader.read();
      assert.equal(part.done, false);
      html += decoder.decode(part.value, { stream: true });
    }

    assert.equal(html.includes('"status":200'), false);

    while (true) {
      const part = await reader.read();

      if (part.done) break;
      html += decoder.decode(part.value, { stream: true });
    }

    assert.equal(embedded(html)?.events.length, 1);
    const stats = await fetch(new URL(`/__request_metrics?id=${response.headers.get("X-Benchmark-Request")}`, direct));
    assert.deepEqual(await stats.json(), { reads: 1, peak: 1 });
    assert.equal(fixture.metrics().discordGets, 4);
  } finally { await fixture.dispose(); }
});


test("encoded asset headers keep a valid body after initial data changes its length", async () => {
  const fixture = await pageFixture({ rows: 1, directHttp: true });

  try {
    const direct = await fixture.runtime.unsafeGetDirectURL("events-performance");

    const response = await fetch(new URL("/events", direct), { headers: {
      Cookie: cookie, "Accept-Encoding": "gzip", "X-Benchmark-Asset-Encoding": "gzip",
    } });

    assert.equal(response.headers.get("Content-Encoding"), "gzip");
    assert.equal(response.headers.get("Content-Length"), null);
    assert.equal(embedded(await response.text())?.events.length, 1);
  } finally { await fixture.dispose(); }
});

test("new page requests observe officer loss and logout before private initial data", async () => {
  const fixture = await pageFixture({ rows: 4, draftsEvery: 2, officer: true });

  try {
    const officer = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
    assert.equal(embedded(await officer.text())?.events.length, 2);
    fixture.loseOfficerRole();
    const member = await fixture.runtime.dispatchFetch("https://events.example/events", { headers: { Cookie: cookie } });
    const data = embedded(await member.text());
    assert.equal(data?.session.canManage, false);
    assert.equal(data?.events.length, 2);
    assert.ok(data);

    const logout = await fixture.runtime.dispatchFetch("https://events.example/events/auth/logout", { method: "POST", redirect: "manual", headers: {
      Cookie: cookie, Origin: "https://events.example", "X-CSRF-Token": data.session.csrfToken,
    } });

    assert.equal(logout.status, 303);
    fixture.resetMetrics();
    const loggedOut = await fixture.runtime.dispatchFetch("https://events.example/events", { redirect: "manual", headers: { Cookie: cookie } });
    assert.equal(loggedOut.status, 200);
    assert.equal(loggedOut.headers.get("Cache-Control"), "private, no-store");
    const loggedOutHtml = await loggedOut.text();
    assert.doesNotMatch(loggedOutHtml, /data-events-bootstrap|data-events-app/u);
    assert.match(loggedOutHtml, /href="\/events\/auth\/login"/u);
    assert.equal(fixture.metrics().discordGets, 0);
  } finally { await fixture.dispose(); }
});
