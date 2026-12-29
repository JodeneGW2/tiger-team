import { answers } from "./application-fixture.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import { applicationCopy, FALLBACK_FOLLOWUP, POSTING_VERSION, questionNumber, questions, type ApplicationAi } from "@tiger/core/application";

const HISTORY = questionNumber("history");

const FOLLOWUP = questionNumber("followup");

import { getApplication, getDraft, saveDraft } from "../src/domain/application.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import * as Effect from "effect/Effect";
import { prepareApplicationRequest, type ApplicationEnv } from "../src/application.ts";
import { readApplicationForm } from "../src/application-security.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { botOperationLayer } from "../src/operation-layer.ts";
import { run, withDeferredTestLayer, type WithDb, runWithStores } from "./run-effect.ts";
import type { PublicCache } from "../src/request-context.ts";
import { testBrowser } from "./test-browser.ts";

const ORIGIN = "https://tiger.example.test";

const MEMBER_ID = "100000000000000011";

interface FixtureOptions {
  readonly queueFails?: boolean;
  readonly joinCheckFails?: boolean;
  readonly aiRun?: ApplicationAi["run"];
  readonly discordTransport?: typeof fetch;
}

type TestBindings = { -readonly [Key in keyof ApplicationEnv]: ApplicationEnv[Key] };

function fixture(t: TestContext, options: FixtureOptions = {}) {
  const { database, d1 } = openMigratedDatabase();
  const pending: Promise<void>[] = [];
  const cached = new Map<string, Response>();
  let time = Date.parse("2026-09-14T18:00:00.000Z");
  let identityCalls = 0;
  const joinChecks: number[] = [];
  const funnelPoints: { readonly blobs: readonly string[]; readonly doubles: readonly number[]; readonly indexes: readonly string[] }[] = [];

  const env: WithDb<TestBindings> = {
    DB: d1,
    FORM_SECRET: "non-hex production-style secret!!",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_GUILD_ID: "100000000000000002",
    DISCORD_INVITE_URL: "https://discord.gg/synthetic-invite",
    PUBLIC_SITE_ORIGIN: ORIGIN,
    AI_GATEWAY_NAME: "test-gateway",
    FUNNEL: { writeDataPoint(point) { funnelPoints.push(point); } },
    JOBS: {
      async send() {
        if (options.queueFails) throw new Error("Synthetic queue outage");
      },
    },
  };

  if (options.aiRun) {
    env.AI = { run: options.aiRun };
    env.AI_APPLICATION_MODEL = "@cf/test/text";
  }

  const cache: PublicCache = {
    async match(request) { return cached.get(request.url)?.clone(); },
    async put(request, response) { cached.set(request.url, response.clone()); },
  };

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (options.discordTransport && (url === "https://discord.com/api/v10/oauth2/token" || url === "https://discord.com/api/v10/users/@me")) {
      return options.discordTransport(input, init);
    }

    if (url === "https://discord.com/api/v10/oauth2/token") {
      return Response.json({ access_token: "synthetic-access-token", token_type: "Bearer" });
    }

    assert.equal(url, "https://discord.com/api/v10/users/@me");
    identityCalls += 1;

    return Response.json({ id: MEMBER_ID, username: "synthetic-applicant", global_name: "Synthetic Applicant" });
  };

  const data = {
    getApplication: (...args: Parameters<typeof getApplication>) => run(d1, getApplication(...args)),
    getDraft: (...args: Parameters<typeof getDraft>) => run(d1, getDraft(...args)),
    saveDraft: (...args: Parameters<typeof saveDraft>) => run(d1, saveDraft(...args)),
  };

  t.after(async () => {
    await Promise.all(pending);
    database.close();
  });

  function client(): Browser {
    const browser = testBrowser(async request => withDeferredTestLayer(
      () => botOperationLayer(env),
      { waitUntil(task) { pending.push(task); } },
      async (active, scopedContext) => runWithStores(active, await prepareApplicationRequest(
        request,
        env,
        scopedContext,
        cache,
        transport,
        () => new Date(time),
        application => Effect.suspend(() => {
          joinChecks.push(application.id);

          return options.joinCheckFails
            ? Effect.fail(new D1Failed({ operation: "application.joinCheck", cause: new Error("Synthetic join check failure") }))
            : Effect.void;
        }),
      )),
    ), ORIGIN);

    async function answer(response: Promise<Response | null>): Promise<Response> {
      const result = await response;
      assert.ok(result);

      return result;
    }

    return {
      cookie() { return browser.cookieHeader("/apply"); },
      token() {
        const token = browser.cookieValue("tt_draft", "/apply");
        assert.ok(token);

        return token;
      },
      request(path: string, init: RequestInit = {}) {
        if (init.method !== "POST") return answer(browser.navigate(path, { headers: init.headers }));

        return answer(browser.submitBody(path, String(init.body), { headers: init.headers }));
      },
      comeBackFromDiscord(path: string) { return answer(browser.navigate(path, { from: "cross-site" })); },
    };
  }

  async function completeDraft(browser: Browser, values = answers()) {
    await browser.request("/apply");
    const token = browser.token();
    const actor = { member_id: token };
    const draft = await data.getDraft(actor, { token, now: new Date(time).toISOString() });
    assert.ok(draft);

    const saved = await data.saveDraft(actor, {
      draft: { ...draft, answers: values, followup: FALLBACK_FOLLOWUP, followup_source: "fallback", history_rev: 1, posting_version: POSTING_VERSION },
      expectedRevision: draft.revision,
      now: new Date(time).toISOString(),
    });

    assert.ok(saved);
  }

  return {
    client, completeDraft, data, database,
    advance(milliseconds: number) { time += milliseconds; },
    async settle() { await Promise.all(pending); },
    identityCalls() { return identityCalls; },
    funnel() { return funnelPoints; },
    joinChecks() { return joinChecks; },
  };
}

interface Browser {
  cookie(): string;
  token(): string;
  request(path: string, init?: RequestInit): Promise<Response>;
  comeBackFromDiscord(path: string): Promise<Response>;
}

async function form(response: Response): Promise<URLSearchParams> {
  assert.equal(response.status, 200);
  const html = await response.text();
  const fields = new URLSearchParams();

  for (const tag of html.matchAll(/<input\b[^>]*>/gu)) {
    const name = /\bname="([^"]*)"/u.exec(tag[0])?.[1];
    const value = /\bvalue="([^"]*)"/u.exec(tag[0])?.[1];

    if ((name === "_csrf" || name === "_revision") && value !== undefined) fields.set(name, value);
  }

  assert.ok(fields.get("_csrf"));
  assert.ok(fields.get("_revision"));

  return fields;
}

async function post(browser: Browser, path: string, values: Record<string, string>): Promise<Response> {
  const fields = await form(await browser.request(path));

  for (const [key, value] of Object.entries(values)) fields.set(key, value);

  return browser.request(path, { method: "POST", body: fields });
}

async function fill(browser: Browser, through: number): Promise<void> {
  await browser.request("/apply");
  const values = answers();

  for (const question of questions.slice(0, through)) {
    const answer = values[question.key];
    assert.ok(answer);
    const response = await post(browser, `/apply/q/${question.number}`, { answer, action: "continue" });
    assert.equal(response.status, 303);
  }
}

async function authorize(browser: Browser): Promise<string> {
  const response = await post(browser, "/apply/review", { confirm: "yes", loot_policy: "yes", addon: "yes", consent: "yes", action: "continue" });
  assert.equal(response.status, 303);
  assert.match(response.headers.get("Set-Cookie") ?? "", /tt_draft=[^;]+;.*Max-Age=86400/u);
  const location = response.headers.get("Location");
  assert.ok(location);
  const authorization = new URL(location);
  assert.equal(authorization.origin, "https://discord.com");
  assert.equal(authorization.searchParams.get("scope"), "identify");
  const state = authorization.searchParams.get("state");
  assert.ok(state);

  return state;
}

const decodeOauthDiagnostic = Schema.decodeUnknownSync(Schema.Struct({
  event: Schema.Literal("application_oauth"),
  step: Schema.Literals(["state_check", "code_exchange", "users_me"]),
  outcome: Schema.Literals(["success", "failure"]),
  reason: Schema.String,
  status: Schema.NullOr(Schema.Int),
  discord_error_code: Schema.Union([Schema.String, Schema.Int, Schema.Null]),
  token_type: Schema.optional(Schema.Literals(["Bearer", "bearer", "other", "missing"])),
}));

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodePositiveInt = Schema.decodeUnknownSync(positiveInt);

function captureDiagnostics(t: TestContext): string[] {
  const entries: string[] = [];
  const originalInfo = console.info;

  console.info = (...args: Parameters<typeof console.info>) => {
    assert.equal(args.length, 1);
    entries.push(decodeString(args[0]));
  };

  t.after(() => {
    console.info = originalInfo;
  });

  return entries;
}

function parseDiagnostics(entries: readonly string[]) {
  return entries.map(entry => {
    const { step, outcome, reason, status, discord_error_code } = decodeOauthDiagnostic(JSON.parse(entry));

    return [step, outcome, reason, status, discord_error_code];
  });
}

function assertNoSensitiveValues(entries: readonly string[], values: readonly string[]): void {
  const output = entries.join("\n");

  for (const value of values) {
    assert.equal(output.includes(value), false);
  }
}

test("a non-hex form secret creates a signed draft", async (t) => {
  const response = await fixture(t).client().request("/apply");

  assert.equal(response.status, 303);
  assert.equal(response.headers.get("Location"), "/apply/q/1");
  assert.match(response.headers.get("Set-Cookie") ?? "", /^tt_draft=[a-f0-9]{32};/u);
  assert.match(response.headers.get("Content-Security-Policy") ?? "", /form-action 'self' https:\/\/discord\.com/u);
});

test("a rejected draft cookie stops without creating a redirect loop", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  assert.equal((await browser.request("/apply")).status, 303);

  const response = await browser.request("/apply/q/1", { headers: { Cookie: "" } });
  assert.equal(response.status, 400);
  assert.match(response.headers.get("Content-Type") ?? "", /^text\/html/u);
  assert.ok((await response.text()).includes(applicationCopy["error.cookies"]));
  assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM application_drafts").get()?.["count"], 1);
});

test("forged and stale forms cannot overwrite a newer draft", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await browser.request("/apply");
  const fields = await form(await browser.request("/apply/q/1"));
  fields.set("answer", "tank");
  const crossOrigin = await browser.request("/apply/q/1", { method: "POST", body: fields, headers: { Origin: "https://other.example.test" } });
  assert.equal(crossOrigin.status, 403);
  const forged = new URLSearchParams(fields);
  forged.set("_csrf", "00".repeat(32));
  assert.equal((await browser.request("/apply/q/1", { method: "POST", body: forged })).status, 403);
  assert.equal((await browser.request("/apply/q/2")).headers.get("Location"), "/apply/q/1");
  assert.equal((await browser.request("/apply/q/1", { method: "POST", body: fields })).status, 303);
  fields.set("answer", "reserve");
  const stale = await browser.request("/apply/q/1", { method: "POST", body: fields });
  assert.equal(stale.headers.get("Location"), "/apply/q/1?retry=1");
  const draft = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(draft?.answers.position, "tank");
});

test("Back preserves unfinished text safely and a history edit invalidates its follow-up", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await fill(browser, HISTORY - 1);
  const unfinished = "unfinished </textarea><script>window.exposed=true</script>";
  const back = await post(browser, `/apply/q/${HISTORY}`, { answer: unfinished, action: "back" });
  assert.equal(back.headers.get("Location"), `/apply/q/${HISTORY - 1}`);
  const page = await (await browser.request(`/apply/q/${HISTORY}`)).text();
  assert.ok(page.includes("&lt;/textarea&gt;&lt;script&gt;window.exposed=true&lt;/script&gt;"));
  assert.equal(page.includes("<script>window.exposed=true</script>"), false);
  await fill(browser, questions.length);
  const review = await browser.request("/apply/review");
  assert.equal(review.status, 200);
  assert.ok((await review.text()).includes("After Discord sign-in, come back to this page to send your application."));
  const changed = await post(browser, `/apply/q/${HISTORY}`, { answer: `${"raid ".repeat(79)}changed`, action: "continue" });
  assert.equal(changed.headers.get("Location"), `/apply/q/${FOLLOWUP}?history=changed`);
  assert.equal((await browser.request("/apply/review")).headers.get("Location"), `/apply/q/${FOLLOWUP}`);
});

test("age stops the draft and Reserve remains an explicit reversible choice", async (t) => {
  const setup = fixture(t);
  const underage = setup.client();
  const age = questionNumber("age");
  const schedule = questionNumber("schedule");
  await fill(underage, age - 1);
  const stopped = await post(underage, `/apply/q/${age}`, { answer: "16", action: "continue" });
  assert.equal(stopped.status, 200);
  assert.equal(underage.cookie(), "");
  assert.equal((await underage.request("/apply/review")).headers.get("Location"), "/apply/q/1");

  const browser = setup.client();
  await fill(browser, schedule - 1);
  const incompatible = await post(browser, `/apply/q/${schedule}`, { answer: "wednesday", action: "continue" });
  assert.equal(incompatible.status, 422);
  assert.equal((await browser.request(`/apply/q/${schedule + 1}`)).headers.get("Location"), `/apply/q/${schedule}`);
  const reserve = await post(browser, `/apply/q/${schedule}`, { answer: "wednesday", action: "reserve" });
  assert.equal(reserve.headers.get("Location"), `/apply/q/${schedule}`);
  assert.equal((await browser.request(`/apply/q/${schedule + 1}`)).status, 200);
  await post(browser, "/apply/q/1", { answer: "tank", action: "continue" });
  assert.equal((await browser.request("/apply/review")).headers.get("Location"), `/apply/q/${schedule}`);
});

test("Review requires all four checks and submission keeps the reviewed agreement times", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await setup.completeDraft(browser);

  const noConfirmation = await post(browser, "/apply/review", { loot_policy: "yes", addon: "yes", consent: "yes", action: "continue" });
  assert.equal(noConfirmation.status, 422);
  assert.equal(noConfirmation.headers.get("Location"), null);
  assert.ok((await noConfirmation.text()).includes(applicationCopy["error.confirm"]));

  const noLootAgreement = await post(browser, "/apply/review", { confirm: "yes", addon: "yes", consent: "yes", action: "continue" });
  assert.equal(noLootAgreement.status, 422);
  assert.equal(noLootAgreement.headers.get("Location"), null);
  assert.ok((await noLootAgreement.text()).includes(applicationCopy["error.lootAgreement"]));

  const noAddonAgreement = await post(browser, "/apply/review", { confirm: "yes", loot_policy: "yes", consent: "yes", action: "continue" });
  assert.equal(noAddonAgreement.status, 422);
  assert.equal(noAddonAgreement.headers.get("Location"), null);
  assert.ok((await noAddonAgreement.text()).replace(/<span class="guild">(.*?)<\/span>/gu, "$1").includes(applicationCopy["error.addonAgreement"]));

  const noConsent = await post(browser, "/apply/review", { confirm: "yes", loot_policy: "yes", addon: "yes", action: "continue" });
  assert.equal(noConsent.status, 422);
  assert.equal(noConsent.headers.get("Location"), null);
  assert.ok((await noConsent.text()).includes(applicationCopy["error.consent"]));
  assert.equal(setup.database.prepare("SELECT COUNT(*) AS count FROM application_oauth_states").get()?.["count"], 0);

  const draftAgreements = setup.database.prepare(
    "SELECT consent_at, loot_policy_agreed_at, loot_policy_version, addon_agreed_at FROM application_drafts",
  ).get();

  assert.equal(draftAgreements?.["consent_at"], null);
  assert.equal(draftAgreements?.["loot_policy_agreed_at"], null);
  assert.equal(draftAgreements?.["loot_policy_version"], null);
  assert.equal(draftAgreements?.["addon_agreed_at"], null);

  const state = await authorize(browser);
  setup.advance(60_000);
  const submitted = await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(state)}&code=synthetic-code`);
  assert.equal(submitted.headers.get("Location"), "/apply/sent");
  const stored = setup.database.prepare("SELECT consent_at, loot_policy_agreed_at, loot_policy_version, addon_agreed_at, created_at, discord_user_id FROM applications").get();
  assert.equal(stored?.["consent_at"], "2026-09-14T18:00:00.000Z");
  assert.equal(stored?.["loot_policy_agreed_at"], "2026-09-14T18:00:00.000Z");
  assert.equal(stored?.["loot_policy_version"], "0.5");
  assert.equal(stored?.["addon_agreed_at"], "2026-09-14T18:00:00.000Z");
  assert.equal(stored?.["created_at"], "2026-09-14T18:01:00.000Z");
  assert.equal(stored?.["discord_user_id"], MEMBER_ID);
});

test("OAuth state is draft-bound and one-use; queue failure does not lose the application", async (t) => {
  const setup = fixture(t, { queueFails: true });
  const browser = setup.client();
  await setup.completeDraft(browser);
  const state = await authorize(browser);
  const other = setup.client();
  await setup.completeDraft(other);
  const callback = `/apply/callback?state=${encodeURIComponent(state)}&code=synthetic-code`;
  assert.equal((await other.comeBackFromDiscord(callback)).headers.get("Location"), "/apply/review?discord=failed");
  assert.equal(setup.identityCalls(), 0);
  const cancelled = await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(state)}&error=access_denied`);
  assert.equal(cancelled.headers.get("Location"), "/apply/review?discord=cancelled");
  assert.equal((await browser.comeBackFromDiscord(callback)).headers.get("Location"), "/apply/review?discord=failed");
  assert.equal(setup.identityCalls(), 0);

  const next = await authorize(browser);
  const submitted = await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(next)}&code=synthetic-code`);
  assert.equal(submitted.headers.get("Location"), "/apply/sent");
  await setup.settle();
  assert.equal(setup.identityCalls(), 1);
  const outbox = setup.database.prepare("SELECT kind, state FROM jobs").all();
  assert.deepEqual(outbox.map((row) => ({ ...row })), [{ kind: "apply_created", state: "created" }]);
  const receiptCookie = browser.cookie();
  const receipt = await browser.request("/apply/sent");
  assert.equal(receipt.status, 200);
  assert.equal(receipt.headers.get("Cache-Control"), "no-store");
  const receiptBody = await receipt.text();
  assert.ok(receiptBody.includes("Watch Discord for your private application thread."));
  assert.ok(!receiptBody.includes("/apply status"));
  assert.equal(receipt.headers.get("Refresh"), "20", "the page checks again until the thread link is ready");
  assert.equal((await browser.request("/apply/sent", { headers: { Cookie: receiptCookie } })).headers.get("Location"), "/");
  assert.equal((await other.request("/apply/sent")).headers.get("Location"), "/");

  assert.match(browser.cookie(), /tt_status=\d+\./u);
  const later = await browser.request("/apply/sent");
  assert.equal(later.status, 200);
  assert.ok((await later.text()).includes("Watch Discord for your private application thread."));
  assert.equal((await browser.request("/apply/sent", { headers: { Cookie: "tt_status=1.forged" } })).headers.get("Location"), "/");

  const saved = /\/apply\/status\?t=([^"<\s]+)/u.exec(receiptBody)?.[1];
  assert.ok(saved, "the receipt shows the saved status link");
  const elsewhere = await other.request(`/apply/status?t=${saved}`);
  assert.equal(elsewhere.status, 200);
  assert.ok((await elsewhere.text()).includes("<p class=\"help\">Where your "));
  assert.equal((await other.request("/apply/status?t=1.forged")).headers.get("Location"), "/");
});

test("OAuth state failures are reported without exchanging untrusted input", async (t) => {
  const diagnostics = captureDiagnostics(t);
  let transportCalls = 0;

  const setup = fixture(t, {
    discordTransport: async () => {
      transportCalls += 1;

      return Response.json({});
    },
  });

  const browser = setup.client();
  const sensitiveCode = "authorization-code-secret";

  const missingDraft = await browser.comeBackFromDiscord(`/apply/callback?state=state-secret&code=${encodeURIComponent(sensitiveCode)}`);
  assert.equal(missingDraft.headers.get("Location"), "/apply?expired=1");

  await setup.completeDraft(browser);
  const state = await authorize(browser);
  const invalidState = `${state.slice(0, -1)}${state.endsWith("0") ? "1" : "0"}`;
  const invalid = await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(invalidState)}&code=${encodeURIComponent(sensitiveCode)}`);
  assert.equal(invalid.headers.get("Location"), "/apply/review?discord=failed");
  assert.equal(transportCalls, 0);

  const consumedState = await authorize(browser);
  const cancelled = await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(consumedState)}&error=access_denied`);
  assert.equal(cancelled.headers.get("Location"), "/apply/review?discord=cancelled");
  const replay = await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(consumedState)}&error=access_denied`);
  assert.equal(replay.headers.get("Location"), "/apply/review?discord=failed");
  assert.equal(transportCalls, 0);

  assert.deepEqual(parseDiagnostics(diagnostics), [
    ["state_check", "failure", "missing_callback_draft", null, null],
    ["state_check", "failure", "invalid_state_signature", null, null],
    ["state_check", "success", "validated_state", null, null],
    ["state_check", "failure", "missing_or_expired_state", null, null],
  ]);
  assertNoSensitiveValues(diagnostics, [sensitiveCode, "state-secret", state, consumedState]);
});

test("missing authorization code is diagnosed before transport", async (t) => {
  const diagnostics = captureDiagnostics(t);
  let transportCalls = 0;

  const setup = fixture(t, {
    discordTransport: async () => {
      transportCalls += 1;

      return Response.json({});
    },
  });

  const browser = setup.client();
  await setup.completeDraft(browser);
  const state = await authorize(browser);
  const response = await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(state)}`);

  assert.equal(response.headers.get("Location"), "/apply/review?discord=failed");
  assert.equal(transportCalls, 0);
  assert.deepEqual(parseDiagnostics(diagnostics), [
    ["state_check", "success", "validated_state", null, null],
    ["code_exchange", "failure", "missing_or_invalid_code", null, null],
  ]);
  assertNoSensitiveValues(diagnostics, [state]);
});

test("token HTTP diagnostics keep safe error metadata and status", async (t) => {
  const diagnostics = captureDiagnostics(t);
  const sensitiveCode = "authorization-code-secret";
  const sensitiveDescription = "oauth-description-secret";
  const sensitiveMessage = "oauth-message-secret";

  const setup = fixture(t, {
    discordTransport: async (input) => {
      assert.equal(String(input), "https://discord.com/api/v10/oauth2/token");

      return Response.json(
        { error: "invalid_grant", error_description: sensitiveDescription, message: sensitiveMessage },
        { status: 401 },
      );
    },
  });

  const browser = setup.client();
  await setup.completeDraft(browser);
  const state = await authorize(browser);
  const response = await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(sensitiveCode)}`);

  assert.equal(response.headers.get("Location"), "/apply/review?discord=failed");
  assert.deepEqual(parseDiagnostics(diagnostics), [
    ["state_check", "success", "validated_state", null, null],
    ["code_exchange", "failure", "token_http_failure", 401, "invalid_grant"],
  ]);
  assertNoSensitiveValues(diagnostics, [sensitiveCode, sensitiveDescription, sensitiveMessage]);
});

test("users lookup HTTP diagnostics keep safe error metadata and status", async (t) => {
  const diagnostics = captureDiagnostics(t);
  const sensitiveCode = "authorization-code-secret";
  const sensitiveMessage = "users-message-secret";

  const setup = fixture(t, {
    discordTransport: async (input) => {
      const url = String(input);

      if (url === "https://discord.com/api/v10/oauth2/token") {
        return Response.json({ access_token: "access-token-secret", token_type: "Bearer" });
      }

      assert.equal(url, "https://discord.com/api/v10/users/@me");

      return Response.json({ code: 20013, message: sensitiveMessage }, { status: 403 });
    },
  });

  const browser = setup.client();
  await setup.completeDraft(browser);
  const state = await authorize(browser);
  const response = await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(sensitiveCode)}`);

  assert.equal(response.headers.get("Location"), "/apply/review?discord=failed");
  assert.deepEqual(parseDiagnostics(diagnostics), [
    ["state_check", "success", "validated_state", null, null],
    ["code_exchange", "success", "success", 200, null],
    ["users_me", "failure", "users_me_http_failure", 403, 20013],
  ]);
  assertNoSensitiveValues(diagnostics, [sensitiveCode, sensitiveMessage, "access-token-secret"]);
});

test("OAuth diagnostics report successful state and identity stages", async (t) => {
  const diagnostics = captureDiagnostics(t);
  const setup = fixture(t);
  const browser = setup.client();
  await setup.completeDraft(browser);
  const state = await authorize(browser);
  const response = await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(state)}&code=authorization-code-secret`);

  assert.equal(response.headers.get("Location"), "/apply/sent");
  assert.deepEqual(parseDiagnostics(diagnostics), [
    ["state_check", "success", "validated_state", null, null],
    ["code_exchange", "success", "success", 200, null],
    ["users_me", "success", "success", 200, null],
  ]);
  assertNoSensitiveValues(diagnostics, ["authorization-code-secret", "synthetic-access-token", MEMBER_ID]);
});

test("a second verified submission does not replace an open application", async (t) => {
  const setup = fixture(t);
  const first = setup.client();
  await setup.completeDraft(first);
  const firstState = await authorize(first);
  await first.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(firstState)}&code=first-code`);
  const second = setup.client();
  const newerAnswers = { ...answers(), posting: "different ".repeat(40).trim() };
  await setup.completeDraft(second, newerAnswers);
  const secondState = await authorize(second);
  const duplicate = await second.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(secondState)}&code=second-code`);
  assert.equal(duplicate.headers.get("Location"), "/apply/sent?dup=1");
  const rows = setup.database.prepare("SELECT id FROM applications").all();
  assert.equal(rows.length, 1);
  const id = decodePositiveInt(rows[0]?.["id"]);
  const application = await setup.data.getApplication({ member_id: MEMBER_ID }, { id });
  assert.equal(application?.answers.posting, answers().posting);
});

test("Save renews the draft without OAuth while an unsaved draft expires", async (t) => {
  const setup = fixture(t);
  const saved = setup.client();
  const expired = setup.client();
  await setup.completeDraft(saved);
  await setup.completeDraft(expired);
  setup.advance(75 * 60_000);
  const response = await post(saved, "/apply/review?save=1", {});
  assert.equal(response.headers.get("Location"), "/apply/review");
  setup.advance(15 * 60_000);
  assert.equal((await saved.request("/apply/review")).status, 200);
  assert.equal((await expired.request("/apply/review")).headers.get("Location"), "/apply/q/1?expired=1");
  assert.equal(setup.identityCalls(), 0);
});

test("form parsing rejects duplicate fields and accepts a full Unicode history answer", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await browser.request("/apply");
  const fields = await form(await browser.request("/apply/q/1"));
  fields.append("answer", "tank");
  fields.append("answer", "reserve");
  assert.equal((await browser.request("/apply/q/1", { method: "POST", body: fields })).status, 400);
  assert.equal((await browser.request("/apply/q/2")).headers.get("Location"), "/apply/q/1");
  await fill(browser, HISTORY - 1);
  const history = questions[HISTORY - 1];
  assert.ok(history);
  const answer = `${"\u{1f600}".repeat(history.maxChars - 1)}a`;
  assert.equal((await post(browser, `/apply/q/${HISTORY}`, { answer, action: "continue" })).headers.get("Location"), `/apply/q/${FOLLOWUP}`);
});

test("one history revision makes one model call and a late question cannot replace an answered fallback", async (t) => {
  let release: ((output: { readonly response: string }) => void) | undefined;
  let started: (() => void) | undefined;
  const paused = new Promise<{ readonly response: string }>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;

  const setup = fixture(t, {
    aiRun: async () => {
      calls += 1;

      if (calls > 1) return { response: "" };
      assert.ok(started);
      started();

      return paused;
    },
  });

  const browser = setup.client();
  await fill(browser, HISTORY - 1);
  const fields = await form(await browser.request(`/apply/q/${HISTORY}`));
  const history = answers().history;
  assert.ok(history);
  fields.set("answer", history);
  fields.set("action", "continue");
  const generating = browser.request(`/apply/q/${HISTORY}`, { method: "POST", body: fields });
  await entered;

  try {
    const duplicate = await browser.request(`/apply/q/${HISTORY}`, { method: "POST", body: fields });
    assert.equal(duplicate.headers.get("Location"), `/apply/q/${HISTORY}?retry=1`);
    assert.equal(calls, 1);
    const answer = answers().followup;
    assert.ok(answer);
    assert.equal((await post(browser, `/apply/q/${FOLLOWUP}`, { answer, action: "continue" })).headers.get("Location"), `/apply/q/${FOLLOWUP + 1}`);
  } finally {
    assert.ok(release);
    release({ response: "What did you observe after changing your raid assignment, and how did you judge the result?" });
    await generating;
  }

  const draft = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(draft?.followup, FALLBACK_FOLLOWUP);
  assert.equal(draft?.answers.followup, answers().followup);
  await post(browser, `/apply/q/${HISTORY}`, { answer: history, action: "continue" });
  assert.equal(calls, 1);
});

test("recovery requires a fresh same-origin form", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await browser.request("/apply");
  const fields = await form(await browser.request("/apply/q/1?expired=1"));
  const payload = new URLSearchParams(fields);
  payload.set("recovery_key", "a".repeat(64));
  payload.set("recovery_answers", JSON.stringify({ position: "tank" }));

  const crossOrigin = await browser.request("/apply/recover", {
    method: "POST",
    body: payload,
    headers: { Origin: "https://other.example.test" },
  });

  assert.equal(crossOrigin.status, 403);

  const forged = new URLSearchParams(payload);
  forged.set("_csrf", "0".repeat(64));
  assert.equal((await browser.request("/apply/recover", { method: "POST", body: forged })).status, 403);

  const stale = new URLSearchParams(payload);
  stale.set("_revision", "999");
  assert.equal((await browser.request("/apply/recover", { method: "POST", body: stale })).status, 403);

  let draft = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(draft?.revision, 0);
  assert.deepEqual(draft?.answers, {});

  const recovered = await browser.request("/apply/recover", { method: "POST", body: payload });
  assert.equal(recovered.status, 303);
  assert.equal(recovered.headers.get("Location"), "/apply/q/2?recovered=1");
  draft = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(draft?.revision, 1);
  assert.equal(draft?.answers.position, "tank");
});

test("recovery accepts full Unicode answers and bounds streamed bodies", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await browser.request("/apply");
  const payload = await form(await browser.request("/apply/q/1"));
  const history = "\u{1F600}".repeat(1_600);
  const loot = "\u{1F600}".repeat(1_300);
  payload.set("recovery_key", "a".repeat(64));
  payload.set("recovery_answers", JSON.stringify({ position: "tank", history, loot }));

  const oversized = await browser.request("/apply/recover", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "x=".padEnd(192_001, "a"),
  });

  assert.equal(oversized.status, 413);

  const recovered = await browser.request("/apply/recover", { method: "POST", body: payload });
  assert.equal(recovered.status, 303);
  const draft = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(draft?.answers.history, history);
  assert.equal(draft?.answers.loot, loot);
});

test("recovery rejects invalid payload and does not overwrite existing answers", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await browser.request("/apply");
  const initial = await form(await browser.request("/apply/q/1?expired=1"));
  const invalid = new URLSearchParams(initial);
  invalid.set("recovery_key", "a".repeat(64));
  invalid.set("recovery_answers", "{not-json");

  const invalidResponse = await browser.request("/apply/recover", { method: "POST", body: invalid });
  assert.equal(invalidResponse.status, 303);
  assert.match(invalidResponse.headers.get("Location") ?? "", /recovery=invalid/u);
  let draft = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(draft?.revision, 0);
  assert.deepEqual(draft?.answers, {});

  const invalidAnswer = new URLSearchParams(initial);
  invalidAnswer.set("recovery_key", "a".repeat(64));
  invalidAnswer.set("recovery_answers", JSON.stringify({ position: "not-a-position" }));
  const invalidAnswerResponse = await browser.request("/apply/recover", { method: "POST", body: invalidAnswer });
  assert.equal(invalidAnswerResponse.status, 303);
  assert.match(invalidAnswerResponse.headers.get("Location") ?? "", /recovery=invalid/u);
  draft = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(draft?.revision, 0);
  assert.deepEqual(draft?.answers, {});

  assert.equal((await post(browser, "/apply/q/1", { answer: "tank", action: "continue" })).headers.get("Location"), "/apply/q/2");
  draft = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(draft?.answers.position, "tank");
  assert.ok(draft);

  const overExisting = await form(await browser.request("/apply/q/2"));
  overExisting.set("recovery_key", "a".repeat(64));
  overExisting.set("recovery_answers", JSON.stringify({ position: "healer" }));
  const rejected = await browser.request("/apply/recover", { method: "POST", body: overExisting });
  assert.equal(rejected.status, 303);
  assert.equal((rejected.headers.get("Location") ?? "").includes("recovered=1"), false);
  const unchanged = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(unchanged?.revision, draft.revision);
  assert.equal(unchanged?.answers.position, "tank");
});

 

test("expiry recovery keeps prior answers but requires a fresh follow-up", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await fill(browser, HISTORY - 1);
  const history = answers().history;
  const oldFollowup = answers().followup;
  assert.ok(history);
  assert.ok(oldFollowup);
  assert.equal((await post(browser, `/apply/q/${HISTORY}`, { answer: history, action: "continue" })).headers.get("Location"), `/apply/q/${FOLLOWUP}`);
  assert.equal((await post(browser, `/apply/q/${FOLLOWUP}`, { answer: oldFollowup, action: "continue" })).headers.get("Location"), `/apply/q/${FOLLOWUP + 1}`);

  const old = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.ok(old);
  assert.equal(old.answers.followup, oldFollowup);

  const importedAnswers = old.answers;

  setup.advance(91 * 60_000);
  const expired = await browser.request("/apply");
  assert.equal(expired.status, 303);
  assert.equal(expired.headers.get("Location"), "/apply/q/1?expired=1");
  const fresh = await form(await browser.request("/apply/q/1?expired=1"));
  fresh.set("recovery_key", "a".repeat(64));
  fresh.set("recovery_answers", JSON.stringify(importedAnswers));
  const recovered = await browser.request("/apply/recover", { method: "POST", body: fresh });
  assert.equal(recovered.status, 303);
  assert.equal(recovered.headers.get("Location"), `/apply/q/${FOLLOWUP}?recovered=1`);

  const draft = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T19:31:00.000Z" });
  assert.ok(draft);
  assert.equal(draft.revision, 1);
  assert.equal(draft.answers.position, old.answers.position);
  assert.equal(draft.answers.age, old.answers.age);
  assert.equal(draft.answers.history, old.answers.history);
  assert.equal(draft.answers.followup, undefined);

  const freshFollowup = await post(browser, `/apply/q/${FOLLOWUP}`, { answer: "fresh follow-up", action: "continue" });
  assert.equal(freshFollowup.headers.get("Location"), `/apply/q/${FOLLOWUP + 1}`);
  const afterFollowup = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T19:31:00.000Z" });
  assert.equal(afterFollowup?.answers.followup, "fresh follow-up");
});

test("question Save stores unfinished text, renews expiry, and entry resumes it", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  const availability = questionNumber("availability");
  await fill(browser, availability - 1);
  setup.advance(75 * 60_000);
  const before = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T19:15:00.000Z" });
  assert.ok(before);

  const unfinished = "";
  const saved = await post(browser, `/apply/q/${availability}?save=1`, { answer: unfinished });
  assert.equal(saved.headers.get("Location"), `/apply/q/${availability}?saved=1`);
  const afterSave = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T19:15:00.000Z" });
  assert.ok(afterSave);
  assert.equal(afterSave.answers.availability, unfinished);
  assert.equal(afterSave.revision, before.revision + 1);
  assert.ok(afterSave.expires_at > before.expires_at);

  setup.advance(20 * 60_000);
  const entry = await browser.request("/apply");
  assert.equal(entry.status, 303);
  assert.equal(entry.headers.get("Location"), `/apply/q/${availability}`);
  assert.equal((await browser.request(`/apply/q/${availability}`)).status, 200);
  const resumed = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T19:35:00.000Z" });
  assert.equal(resumed?.answers.availability, unfinished);
});

test("a posting link preselects question 1 and saves nothing until Continue", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  const entry = await browser.request("/apply?role=healer");
  assert.equal(entry.status, 303);
  assert.equal(entry.headers.get("Location"), "/apply/q/1?role=healer");

  const page = await (await browser.request("/apply/q/1?role=healer")).text();
  assert.match(page, /value="healer"[^>]*required checked/u);
  assert.equal(page.match(/ checked/gu)?.length, 1);
  const stored = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(stored?.answers.position, undefined);

  const saved = await post(browser, "/apply/q/1", { answer: "healer", action: "continue" });
  assert.equal(saved.headers.get("Location"), "/apply/q/2");
  const confirmed = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(confirmed?.answers.position, "healer");
});

test("a posting link never replaces a saved posting or a later screen", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await fill(browser, 3);

  const resumed = await browser.request("/apply?role=tank");
  assert.equal(resumed.headers.get("Location"), "/apply/q/4");

  const page = await (await browser.request("/apply/q/1?role=tank")).text();
  assert.match(page, new RegExp(`value="${answers().position}"[^>]*required checked`, "u"));
  assert.doesNotMatch(page, /value="tank"[^>]*checked/u);
  const draft = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(draft?.answers.position, answers().position);
});

test("a posting link keeps its choice through an unanswered resume and an expired draft", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  assert.equal((await browser.request("/apply")).status, 303);
  const again = await browser.request("/apply?role=reserve");
  assert.equal(again.headers.get("Location"), "/apply/q/1?role=reserve");

  setup.advance(3 * 60 * 60_000);
  const expired = await browser.request("/apply/q/1?role=tank");
  assert.equal(expired.headers.get("Location"), "/apply/q/1?role=tank&expired=1");
});

test("a posting link with an unknown, repeated or differently written value starts normally", async (t) => {
  for (const value of ["", "Healer", "HEALER", "healer ", "role", "reserve,tank", "__proto__", "<script>", "tank&role=healer"]) {
    const setup = fixture(t);
    const browser = setup.client();
    const entry = await browser.request(`/apply?role=${encodeURIComponent(value)}`);
    assert.equal(entry.status, 303, value);
    assert.equal(entry.headers.get("Location"), "/apply/q/1", value);

    const page = await browser.request(`/apply/q/1?role=${encodeURIComponent(value)}`);
    assert.equal(page.status, 200, value);
    assert.doesNotMatch(await page.text(), / checked/u, value);
  }
});

test("entry routes a complete application to review", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await setup.completeDraft(browser);
  const entry = await browser.request("/apply");
  assert.equal(entry.status, 303);
  assert.equal(entry.headers.get("Location"), "/apply/review");
});

test("a role posting fills in the raid role, and Continue and Back step over its screen", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  const role = questionNumber("role");
  await fill(browser, role - 1);
  await post(browser, "/apply/q/1", { answer: "healer", action: "continue" });
  const forward = await post(browser, `/apply/q/${role - 1}`, { answer: "priest", action: "continue" });
  assert.equal(forward.headers.get("Location"), `/apply/q/${role + 1}`);
  const back = await post(browser, `/apply/q/${role + 1}`, { answer: "Test Raider", action: "back" });
  assert.equal(back.headers.get("Location"), `/apply/q/${role - 1}`);
  const draft = await setup.data.getDraft({ member_id: browser.token() }, { token: browser.token(), now: "2026-09-14T18:00:00.000Z" });
  assert.equal(draft?.answers.role, "healer");
});

test("the funnel records each step with a hashed draft and no answer text", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await fill(browser, questions.length);
  const draftToken = browser.token();
  const state = await authorize(browser);
  assert.equal((await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(state)}&code=synthetic-code`)).headers.get("Location"), "/apply/sent");
  await setup.settle();

  const points = setup.funnel();
  const steps = points.map(point => point.blobs[0]);
  assert.equal(steps[0], "start");
  assert.equal(steps.filter(step => step === "answer").length, questions.length);
  assert.deepEqual(steps.slice(-2), ["discord", "sent"]);
  assert.equal(new Set(points.map(point => point.blobs[2])).size, 1, "one draft, one hash");
  assert.equal(points[0]?.blobs[2]?.includes(draftToken), false, "the index is a hash, not the draft token");
  const values = Object.values(answers()).filter(answer => answer.length > 3);
  assert.equal(points.some(point => point.blobs.some(blob => values.includes(blob) && !questions.some(question => question.key === blob))), false, "no answer text is recorded");
});

test("the status page asks whether an unjoined applicant has joined, so their thread opens on the next refresh", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  await setup.completeDraft(browser);
  const state = await authorize(browser);
  await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(state)}&code=synthetic-code`);
  await setup.settle();
  assert.equal((await browser.request("/apply/sent")).status, 200);
  const status = /tt_status=([^;\s]+)/u.exec(browser.cookie())?.[1] ?? "";
  assert.ok(status, "the receipt leaves the signed status cookie");
  await setup.settle();
  assert.deepEqual(setup.joinChecks(), [], "an applicant who is already in the server needs no check");

  setup.database.prepare("UPDATE applications SET status = 'awaiting_join', thread_id = NULL").run();
  assert.equal((await browser.request(`/apply/status?t=${status}`)).status, 200);
  await setup.settle();
  assert.equal(setup.joinChecks().length, 1, "each refresh while they haven't joined checks once");

  setup.database.prepare("UPDATE applications SET thread_id = '700000000000000123'").run();
  await browser.request(`/apply/status?t=${status}`);
  await setup.settle();
  assert.equal(setup.joinChecks().length, 1, "once the thread exists there is nothing to check");
});

test("the source question saves an Other text and the review shows it", async (t) => {
  const setup = fixture(t);
  const browser = setup.client();
  const source = questionNumber("source");
  await fill(browser, source - 1);
  const page = await (await browser.request(`/apply/q/${source}`)).text();
  assert.match(page, /<input class="line other" type="text"[^>]*name="answer_other"/u);
  const empty = await post(browser, `/apply/q/${source}`, { answer: "other", answer_other: "", action: "continue" });
  assert.equal(empty.status, 422);
  const saved = await post(browser, `/apply/q/${source}`, { answer: "other", answer_other: "A raid leader's stream", action: "continue" });
  assert.equal(saved.headers.get("Location"), "/apply/review");
  assert.match(await (await browser.request("/apply/review")).text(), /Other: A raid leader&#39;s stream/u);
  assert.match(await (await browser.request(`/apply/q/${source}`)).text(), /value="other" required checked>.*value="A raid leader&#39;s stream"/su);
});

test("a failing deferred join check leaves the status response unchanged", async (t) => {
  const setup = fixture(t, { joinCheckFails: true });
  const browser = setup.client();
  await setup.completeDraft(browser);
  const state = await authorize(browser);
  await browser.comeBackFromDiscord(`/apply/callback?state=${encodeURIComponent(state)}&code=synthetic-code`);
  await setup.settle();
  assert.equal((await browser.request("/apply/sent")).status, 200);
  const status = /tt_status=([^;\s]+)/u.exec(browser.cookie())?.[1] ?? "";
  assert.ok(status);

  setup.database.prepare("UPDATE applications SET status = 'awaiting_join', thread_id = NULL").run();
  const response = await browser.request(`/apply/status?t=${status}`);
  assert.equal(response.status, 200);
  assert.ok(response.headers.get("Refresh"));
  await setup.settle();
  assert.equal(setup.joinChecks().length, 1);
});

test("readApplicationForm returns 400 immediately on invalid UTF-8 in a tee branch and preserves 400 on rejected cancel", async (t) => {
  const formRequest = (body: ReadableStream<Uint8Array>) => {
    const init = {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      duplex: "half",
    };

    return new Request(`${ORIGIN}/apply`, init);
  };

  const invalidSource = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([0xff]));
    },
  });

  const [branch1, branch2] = invalidSource.tee();

  t.after(async () => {
    await Promise.all([branch1.cancel().catch(() => undefined), branch2.cancel().catch(() => undefined)]);
  });

  const invalidOutcome = await Promise.race([
    readApplicationForm(formRequest(branch1)),
    new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 500)),
  ]);

  assert.deepEqual(invalidOutcome, { ok: false, status: 400 });

  const rejectingOversize = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(32_769).fill(97));
    },
    cancel() {
      return Promise.reject(new Error("Synthetic cancel rejection"));
    },
  });

  assert.deepEqual(await readApplicationForm(formRequest(rejectingOversize)), { ok: false, status: 400 });

  const normalOversize = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(32_769).fill(97));
      controller.close();
    },
  });

  assert.deepEqual(await readApplicationForm(formRequest(normalOversize)), { ok: false, status: 413 });
});
