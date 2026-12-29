import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, Response as MiniflareResponse } from "miniflare";
import BotStack from "../alchemy.run.ts";
import { applicationDigest } from "../src/application-security.ts";
import { evaluateStackOffline, extractWorkerSnapshot } from "../../../tools/infra-contract/alchemy-extract.ts";

test("authenticated event pages use the canonical asset route without a redirect loop", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-events-assets-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "events.html"), "<!doctype html><title>Private guild events</title>");

  const bundled = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../src", import.meta.url)), contents: `
      import { handleRequest } from "./index.ts";
      export default { fetch: (request, env, ctx) => handleRequest(request, env, ctx) };
    ` },
    bundle: true, format: "esm", platform: "browser", target: "es2022", write: false,
    external: ["cloudflare:workers", "node:*"],
  });

  const script = bundled.outputFiles[0]?.text;
  assert.ok(script);
  const memberId = "400000000000000001";
  const session = "b".repeat(32);

  const runtime = new Miniflare({ workers: [{
    config: {
      name: "events-assets-test", compatibilityDate: "2026-09-01", compatibilityFlags: ["nodejs_compat"],
      manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: script } } },
      assets: { directory, hasUserWorker: true, htmlHandling: "auto-trailing-slash", runWorkerFirst: true },
      env: {
        ASSETS: { type: "assets" }, DB: { type: "d1", name: "events-assets-test" },
        FORM_SECRET: { type: "text", value: "synthetic-assets-test-signing-key" },
        DISCORD_BOT_TOKEN: { type: "text", value: "synthetic-token" },
        DISCORD_GUILD_ID: { type: "text", value: "200000000000000001" },
        DISCORD_APPLICATION_ID: { type: "text", value: "100000000000000001" },
        DISCORD_CLIENT_SECRET: { type: "text", value: "synthetic-client" },
        PUBLIC_SITE_ORIGIN: { type: "text", value: "https://events.example" },
      },
    },
    dev: { outboundService: { type: "fetcher", handler: async request => new URL(request.url).pathname.includes("/members/")
      ? MiniflareResponse.json({ user: { id: memberId, username: "Test member" }, roles: [] })
      : MiniflareResponse.json({ owner_id: "400000000000000002" }) } },
  }] });

  try {
    const database = await runtime.getD1Database("DB");
    await database.exec("CREATE TABLE event_sessions (token_hash TEXT PRIMARY KEY, member_id TEXT, expires_at TEXT); CREATE TABLE members (id TEXT PRIMARY KEY, rank TEXT, left_at TEXT)");
    await database.prepare("INSERT INTO event_sessions VALUES (?, ?, ?)").bind(await applicationDigest(session), memberId, new Date(Date.now() + 3_600_000).toISOString()).run();

    for (const path of ["/events", "/events.html", "/events/index.html", "/%65vents"]) {
      const visitor = await runtime.dispatchFetch(`https://events.example${path}`, { redirect: "manual" });
      assert.equal(visitor.status, 200, path);
      assert.equal(visitor.headers.get("Cache-Control"), "private, no-store", path);
      assert.equal(visitor.headers.get("Vary"), "Cookie", path);
      const visitorBody = await visitor.text();
      assert.doesNotMatch(visitorBody, /Private guild events/u, `${path} never serves private assets to visitors`);
      assert.match(visitorBody, /href="\/events\/auth\/login"/u, `${path} shows Discord sign-in link`);
      assert.match(visitorBody, /href="\/apply"/u, `${path} shows Apply link`);
      const member = await runtime.dispatchFetch(`https://events.example${path}`, { headers: { Cookie: `tt_event_session=${session}` }, redirect: "manual" });
      assert.equal(member.status, 200, path);
      assert.equal(member.headers.get("Cache-Control"), "private, no-store");
      assert.match(await member.text(), /Private guild events/u);
    }
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true });
  }
});

test("Activity assets use the canonical shell, narrow frame parents and a closed proxy allowlist", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tiger-activity-assets-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "activity.html"), '<!doctype html><title>Guild events</title><script type="application/json" data-activity-config></script>');
  await writeFile(join(directory, "events.html"), "<!doctype html><title>Website events</title>");
  await writeFile(join(directory, "_headers"), "/*\n  X-Frame-Options: DENY\n  Content-Security-Policy: default-src 'self'; frame-ancestors 'none'\n");

  const bundled = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../src", import.meta.url)), contents: `
      import { prepareActivityRequest } from "./events-activity.ts";
      import { botOperationLayer } from "./operation-layer.ts";
      import { enterStores } from "./stores/d1.ts";
      import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
      export default {
        async fetch(request, env) {
          const program = await prepareActivityRequest(request, env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()));
          const response = await enterStores(() => botOperationLayer(env), undefined, run => run(program));
          return response ?? env.ASSETS.fetch(request);
        },
      };
    ` },
    bundle: true, format: "esm", platform: "browser", target: "es2022", write: false,
    external: ["cloudflare:workers", "node:*"],
  });

  const script = bundled.outputFiles[0]?.text;
  assert.ok(script);

  const runtime = new Miniflare({ workers: [{ config: {
    name: "activity-assets-test", compatibilityDate: "2026-09-01", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: script } } },
    assets: { directory, hasUserWorker: true, htmlHandling: "auto-trailing-slash", runWorkerFirst: true },
    env: {
      ASSETS: { type: "assets" },
      DISCORD_APPLICATION_ID: { type: "text", value: "100000000000000001" },
      DISCORD_GUILD_ID: { type: "text", value: "200000000000000001" },
      PUBLIC_SITE_ORIGIN: { type: "text", value: "https://events.example" },
    },
  } }] });

  try {
    for (const path of ["/activity", "/activity/", "/activity.html"]) {
      const response = await runtime.dispatchFetch(`https://events.example${path}`, { redirect: "manual" });
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.has("Location"), false);
      assert.equal(response.headers.has("X-Frame-Options"), false);
      assert.equal(response.headers.has("ETag"), false);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(response.headers.get("Content-Security-Policy"), "default-src 'self'; frame-ancestors https://discord.com https://ptb.discord.com https://canary.discord.com");
      const html = await response.text();
      assert.match(html, /"applicationId":"100000000000000001"/u);
      assert.match(html, /"mode":"disabled"/u);
      assert.doesNotMatch(html, /sessionToken|csrfToken|events-bootstrap/u);
    }

    const website = await runtime.dispatchFetch("https://events.example/events");
    assert.equal(website.headers.get("X-Frame-Options"), "DENY");
    assert.match(website.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'none'/u);

    for (const path of ["/activity/apply", "/activity/events/auth/login", "/activity/favicon.svg/extra", "/activity/api/unknown"]) {
      assert.equal((await runtime.dispatchFetch(`https://events.example${path}`)).status, 404, path);
    }

    assert.equal((await runtime.dispatchFetch("https://events.example/activity", { method: "POST" })).status, 405);
    assert.equal((await runtime.dispatchFetch("https://events.example/activity", { method: "HEAD" })).status, 200);
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true });
  }
});

test("Bot runWorkerFirst bypasses the Worker for static assets with site security headers while keeping dynamic routes worker-first", async (t) => {
  const prodBot = extractWorkerSnapshot(await evaluateStackOffline(BotStack, { stage: "prod" }), "Bot", "bot");

  assert.ok(Array.isArray(prodBot.runWorkerFirst));

  const directory = await mkdtemp(join(tmpdir(), "tiger-static-bypass-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const siteHeaders = await readFile(fileURLToPath(new URL("../../site/public/_headers", import.meta.url)), "utf8");
  await writeFile(join(directory, "_headers"), siteHeaders);
  await writeFile(join(directory, "index.html"), "<!doctype html><title>Home</title>");
  await writeFile(join(directory, "events.html"), "<!doctype html><title>Events</title>");
  await writeFile(join(directory, "favicon.svg"), "<svg></svg>");
  await writeFile(join(directory, "robots.txt"), "User-agent: *\nAllow: /\n");

  for (const [folder, file, body] of [
    ["_astro", "app.hash.js", "console.log('ok');"],
    ["fonts", "font.woff2", "font-bytes"],
    ["images", "crest.webp", "webp-bytes"],
    ["styles", "site.hash.css", "body{}"],
  ] as const) {
    await mkdir(join(directory, folder), { recursive: true });
    await writeFile(join(directory, folder, file), body);
  }

  const workerScript = `
    let invocations = 0;
    export default {
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/__invocations") return Response.json({ invocations });
        invocations += 1;
        return new Response("worker:" + url.pathname, { headers: { "X-Handled-By": "worker" } });
      },
    };
  `;

  const runtime = new Miniflare({ workers: [{ config: {
    name: "static-bypass-test",
    compatibilityDate: "2026-09-01",
    compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: workerScript } } },
    assets: {
      directory,
      hasUserWorker: true,
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "404-page",
      runWorkerFirst: [...prodBot.runWorkerFirst],
    },
    env: { ASSETS: { type: "assets" } },
  } }] });

  try {
    const staticChecks = [
      ["/_astro/app.hash.js", "public, max-age=31536000, immutable"],
      ["/fonts/font.woff2", "public, max-age=604800, stale-while-revalidate=86400"],
      ["/images/crest.webp", "public, max-age=86400, stale-while-revalidate=604800"],
      ["/styles/site.hash.css", "public, max-age=31536000, immutable"],
      ["/favicon.svg", null],
      ["/robots.txt", null],
    ] as const;

    for (const [pathname, expectedCacheControl] of staticChecks) {
      const response = await runtime.dispatchFetch(`https://tigerteam.gg${pathname}`);

      assert.equal(response.status, 200, pathname);
      assert.equal(response.headers.get("X-Handled-By"), null, `${pathname} must bypass Worker`);
      assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff", pathname);
      assert.equal(response.headers.get("X-Frame-Options"), "DENY", pathname);
      assert.equal(response.headers.get("Referrer-Policy"), "same-origin", pathname);
      assert.match(response.headers.get("Content-Security-Policy") ?? "", /default-src 'self'/u, pathname);

      if (expectedCacheControl !== null) {
        assert.equal(response.headers.get("Cache-Control"), expectedCacheControl, pathname);
      }

      await response.text();
    }

    const beforeDynamic = await (await runtime.dispatchFetch("https://tigerteam.gg/__invocations")).json();
    assert.deepEqual(beforeDynamic, { invocations: 0 });

    const dynamicPaths = [
      "/",
      "/events",
      "/events.html",
      "/%65vents",
      "/events/report",
      "/events/api/reports/900000000000000045",
      "/activity",
      "/activity/favicon.svg/extra",
      "/public/roster.json",
      "/api/addon/latest",
      "/apply",
    ] as const;

    for (const pathname of dynamicPaths) {
      const response = await runtime.dispatchFetch(`https://tigerteam.gg${pathname}`);

      assert.equal(response.status, 200, pathname);
      assert.equal(response.headers.get("X-Handled-By"), "worker", `${pathname} must hit Worker first`);
      await response.text();
    }

    const afterDynamic = await (await runtime.dispatchFetch("https://tigerteam.gg/__invocations")).json();
    assert.deepEqual(afterDynamic, { invocations: dynamicPaths.length });
  } finally {
    await runtime.dispose();
  }
});
