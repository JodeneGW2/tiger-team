import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { AddonJson } from "../src/stores/addon-wire.ts";
import { CONTEXT_LABELS, parseDiagnosticsBody, recordDiagnostics, SHIPPED_FILES } from "../src/domain/addon-diagnostics.ts";
import { openFixture, UPLOAD } from "./core/addon-fixture.ts";
import { pruneBotHistory } from "../src/bot-history.ts";
import { prepareAddonRequest } from "../src/addon-api.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runPreparedAddon } from "./run-effect.ts";

const PATH = "/api/addon/diagnostics";

const LATER = "2026-09-19T08:00:00.000Z";

const REPORT = { version: "0.14.9", code: "addon_action_failed" as const, context: "CHAT_MSG_SYSTEM@ClientAdapter.lua:1084" };

async function fixture() {
  const f = await openFixture();
  const env = { DB: f.d1, JOBS: { async send() {} } };
  const installer = await f.memberInstall("m1");
  const officerToken = await f.deviceToken("officer", UPLOAD, "Officer PC");

  function sendText(text: string, key: string | null = installer.update_key, now = UPLOAD, address = "203.0.113.7") {
    const headers = new Headers({ "content-type": "application/json", "CF-Connecting-IP": address });

    if (key !== null) headers.set("authorization", `Bearer ${key}`);

    return runPreparedAddon(env, prepareAddonRequest(new Request(`https://tigerteam.gg${PATH}`, { method: "POST", body: text, headers }), env, now, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  }

  const send = (body: AddonJson, key: string | null = installer.update_key, now = UPLOAD) => sendText(JSON.stringify(body), key, now);
  const rows = () => f.database.prepare("SELECT * FROM addon_diagnostics ORDER BY version, code, context").all().map(row => ({ ...row }));

  return { f, env, installer, officerToken, send, sendText, rows };
}

test("a member key and an officer token both keep a report, and the row holds nothing about who sent it", async t => {
  const { f, send, officerToken, rows } = await fixture();

  t.after(() => f.database.close());
  const member = await send({ reports: [REPORT] });

  assert.equal(member?.status, 200);
  assert.deepEqual(await member?.json(), { ok: true });
  const officer = await send({ reports: [{ version: "0.14.9", code: "addon_action_failed", context: "slash" }] }, officerToken);

  assert.equal(officer?.status, 200);
  assert.deepEqual(rows(), [
    { version: "0.14.9", code: "addon_action_failed", context: "CHAT_MSG_SYSTEM@ClientAdapter.lua:1084", first_seen: UPLOAD, last_seen: UPLOAD, state: "pending" },
    { version: "0.14.9", code: "addon_action_failed", context: "slash", first_seen: UPLOAD, last_seen: UPLOAD, state: "pending" },
  ]);
});

test("a repeat only moves last_seen, also inside one body, and a resolved report stays resolved", async t => {
  const { f, send, rows } = await fixture();

  t.after(() => f.database.close());
  assert.equal((await send({ reports: [REPORT, REPORT, { ...REPORT, context: "OnUpdate" }] }))?.status, 200);
  assert.equal(rows().length, 2);
  f.database.prepare("UPDATE addon_diagnostics SET state = 'resolved' WHERE context = 'OnUpdate'").run();
  const again = await send({ reports: [REPORT, { ...REPORT, context: "OnUpdate" }, { ...REPORT, version: "0.15.0", context: "OnUpdate" }] }, undefined, LATER);

  assert.deepEqual(await again?.json(), { ok: true });
  assert.deepEqual(rows().map(row => [row.version, row.context, row.first_seen, row.last_seen, row.state]), [
    ["0.14.9", "CHAT_MSG_SYSTEM@ClientAdapter.lua:1084", UPLOAD, LATER, "pending"],
    ["0.14.9", "OnUpdate", UPLOAD, LATER, "resolved"],
    ["0.15.0", "OnUpdate", LATER, LATER, "pending"],
  ]);
});

test("only the exact body shape is kept: no extra key, no free text, no unknown event or file", async t => {
  const { f, send, sendText, rows } = await fixture();

  t.after(() => f.database.close());

  const refused: readonly AddonJson[] = [
    {}, { reports: [] }, { reports: Array.from({ length: 9 }, () => REPORT) }, { reports: [REPORT], extra: 1 }, { reports: [{ ...REPORT, extra: "x" }] },
    { reports: [{ version: "0.14.9", code: "addon_action_failed" }] }, { reports: [{ ...REPORT, code: "init_failed" }] },
    { reports: [{ ...REPORT, version: "0.14" }] }, { reports: [{ ...REPORT, version: "v0.14.9" }] }, { reports: [{ ...REPORT, version: 1 }] },
    { reports: [{ ...REPORT, context: "Alder Stone whispered me" }] }, { reports: [{ ...REPORT, context: "NOT_A_REAL_EVENT" }] },
    { reports: [{ ...REPORT, context: "CHAT_MSG_SYSTEM@Evil.lua:5" }] }, { reports: [{ ...REPORT, context: "CHAT_MSG_SYSTEM@../Main.lua:5" }] },
    { reports: [{ ...REPORT, context: "CHAT_MSG_SYSTEM@Main.lua:0" }] }, { reports: [{ ...REPORT, context: "CHAT_MSG_SYSTEM@Main.lua:100000" }] },
    { reports: [{ ...REPORT, context: "CHAT_MSG_SYSTEM@Main.lua" }] }, { reports: [{ ...REPORT, context: "@Main.lua:5" }] },
    { reports: [{ ...REPORT, context: "slash@Main.lua:5@Main.lua:6" }] }, { reports: [{ ...REPORT, context: "slash " }] },
    [REPORT], "text", null,
  ];

  for (const body of refused) assert.equal(parseDiagnosticsBody(body), null, JSON.stringify(body));

  for (const body of [{ reports: [REPORT], extra: 1 }, { reports: [{ ...REPORT, context: "Alder Stone whispered me" }] }, []]) assert.equal((await send(body))?.status, 400);
  assert.equal((await sendText("{not json"))?.status, 400);
  assert.deepEqual(rows(), []);
  assert.equal((await send({ reports: [{ ...REPORT, context: "action@Main.lua:2164" }, { ...REPORT, context: "minimap" }, { ...REPORT, context: "OnUpdate@UI.lua:99999" }] }))?.status, 200);
  assert.equal(rows().length, 3);
});

test("a missing, unknown or revoked credential is 401, and a big body is 413", async t => {
  const { f, send, sendText, officerToken, rows } = await fixture();

  t.after(() => f.database.close());
  const body = { reports: [REPORT] };

  for (const key of [null, "0".repeat(64), "not-a-key"]) assert.equal((await send(body, key))?.status, 401);
  await f.data.revokeDevices("officer", UPLOAD);
  assert.equal((await send(body, officerToken))?.status, 401);
  assert.equal((await sendText(JSON.stringify({ reports: [{ ...REPORT, context: "a".repeat(3_000) }] })))?.status, 413);
  assert.deepEqual(rows(), []);
});

test("the route has no read, and a GET is refused", async t => {
  const { f, env, installer } = await fixture();

  t.after(() => f.database.close());
  const response = await runPreparedAddon(env, prepareAddonRequest(new Request(`https://tigerteam.gg${PATH}`, { headers: { authorization: `Bearer ${installer.update_key}` } }), env, UPLOAD, undefined, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(response?.status, 405);
  assert.equal(response?.headers.get("Allow"), "POST");
});

test("a member is limited to 5 requests in a window", async t => {
  const { f, send } = await fixture();

  t.after(() => f.database.close());

  for (let i = 0; i < 5; i += 1) assert.equal((await send({ reports: [REPORT] }))?.status, 200);
  const limited = await send({ reports: [REPORT] });

  assert.equal(limited?.status, 429);
  assert.match(limited?.headers.get("Retry-After") ?? "", /^\d+$/u);
});

test("a new report is dropped at the row cap, and a known one still updates", async t => {
  const { f, rows } = await fixture();

  t.after(() => f.database.close());
  f.database.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
    INSERT INTO addon_diagnostics (version, code, context, first_seen, last_seen) SELECT '0.1.' || i, 'addon_action_failed', 'slash', '${UPLOAD}', '${UPLOAD}' FROM n`);

  await run(f.d1, recordDiagnostics({ reports: [{ ...REPORT, version: "9.9.9" }, { ...REPORT, version: "0.1.7", context: "slash" }], uploader: undefined }, LATER));
  assert.equal(rows().length, 5000);
  assert.equal(rows().find(row => row.version === "0.1.7")?.last_seen, LATER);
});

test("the allowed files and events are the ones that the addon ships", () => {
  const addon = new URL("../../../addon/TigerQuartermaster/", import.meta.url);
  const toc = readFileSync(new URL("TigerQuartermaster.toc", addon), "utf8").split(/\r?\n/u).map(line => line.trim());
  const shipped = toc.filter(line => line.endsWith(".lua") && !line.startsWith("Libs\\"));
  const adapter = readFileSync(new URL("ClientAdapter.lua", addon), "utf8");
  const watched = [...(/local WATCHED_EVENTS = \{([^}]*)\}/u.exec(adapter)?.[1] ?? "").matchAll(/"([A-Z_]+)"/gu)].map(match => match[1]);

  const uploader = readFileSync(new URL("../../../tools/qm-uploader/internal/diagnostics/diagnostics.go", import.meta.url), "utf8");
  const labels = /var labels = strings\.Fields\(`([^`]+)`\)/u.exec(uploader)?.[1]?.split(/\s+/u);
  const files = /var files = strings\.Fields\(`([^`]+)`\)/u.exec(uploader)?.[1]?.split(/\s+/u);

  for (const label of CONTEXT_LABELS) {
    const report = { ...REPORT, context: `${label}@ClientAdapter.lua:2274` };

    assert.deepEqual(parseDiagnosticsBody({ reports: [report] })?.reports, [report]);
  }

  assert.deepEqual(labels?.sort(), [...CONTEXT_LABELS].sort());
  assert.deepEqual(files?.sort(), [...SHIPPED_FILES].sort());
  assert.ok(shipped.length > 20 && watched.length > 20);
  assert.deepEqual([...SHIPPED_FILES].sort(), shipped.sort());
  assert.deepEqual([...CONTEXT_LABELS].sort(), [...watched, "action", "slash", "minimap", "OnUpdate", "raid_tools_tick", "raid_tools_event", "ui_callback", "ui_setup", "startup"].sort());
});

test("departed members, former officers and forgotten keys cannot submit diagnostics", async t => {
  const { f, send, installer, officerToken, rows } = await fixture();

  t.after(() => f.database.close());
  f.database.prepare("UPDATE members SET left_at = ? WHERE id IN ('m1', 'officer')").run(UPLOAD);
  assert.equal((await send({ reports: [REPORT] }, officerToken))?.status, 403);
  assert.equal((await send({ reports: [REPORT] }))?.status, 401);
  f.database.prepare("UPDATE members SET left_at = NULL WHERE id = 'm1'").run();
  assert.equal(await f.data.forgetUpdateKey(installer.update_key), true);
  assert.equal((await send({ reports: [REPORT] }))?.status, 401);
  assert.deepEqual(rows(), []);
});

test("the address limit also bounds unauthenticated diagnostic requests", async t => {
  const { f, send, rows } = await fixture();

  t.after(() => f.database.close());

  for (let i = 0; i < 120; i += 1) assert.equal((await send({}, null))?.status, 401);
  assert.equal((await send({}, null))?.status, 429);
  assert.deepEqual(rows(), []);
});

test("history cleanup uses the last report time for diagnostic retention", async t => {
  const { f, send, rows } = await fixture();

  t.after(() => f.database.close());
  await send({ reports: [REPORT, { ...REPORT, context: "action" }] });
  f.database.exec("UPDATE addon_diagnostics SET state = 'sent', last_seen = '2020-01-01T00:00:00.000Z' WHERE context = 'action'");
  await run(f.d1, pruneBotHistory(UPLOAD));
  assert.deepEqual(rows().map(row => row.context), [REPORT.context]);
});
