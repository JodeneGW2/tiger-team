import assert from "node:assert/strict";
import { test } from "node:test";
import { discordReadTools } from "../src/agent-discord.ts";
import { runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";
import { fixture, OFFICER, MEMBER, REQUEST, CHANNEL, NOW } from "./discord-admin-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const GM_REASON = "Ranks come from the guild roster, and only the GM can give or take the Officer rank.";

function savedChange(f: ReturnType<typeof fixture>, id = REQUEST, channel = CHANNEL) {
  f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Officer', ?, 'Change roles', ?, ?, 'gated', 'answer')").run(id, OFFICER, channel, NOW, NOW.slice(0, 10));
  f.database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, created_at, expires_at, state, result, completed_at) VALUES (?, ?, ?, ?, ?, ?, 'failed', 'Some steps did not finish. See the log.', ?)")
    .run(id, OFFICER, channel, JSON.stringify({ kind: "operations", steps: [] }), NOW, NOW, NOW);
}

function savedCall(f: ReturnType<typeof fixture>, result: string, options: { readonly request?: string; readonly call?: string; readonly first?: number; readonly steps?: number } = {}) {
  f.database.prepare("INSERT INTO agent_admin_calls (request_id, call_id, first_step, steps, result, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(options.request ?? REQUEST, options.call ?? "rank", options.first ?? 1, options.steps ?? 1, result, NOW);
}

function refusal(changeId = REQUEST, error = GM_REASON) {
  return JSON.stringify({ ok: false, changeId, applied: [], failedStep: "Set member rank", error });
}

async function history(f: ReturnType<typeof fixture>, requester = OFFICER, limit = 8) {
  const readOnly: typeof fetch = async (input, init) => {
    assert.equal(init?.method ?? "GET", "GET");

    return f.transport(input, init);
  };

  const tool = (effectTools(f.env, discordReadTools(f.env, withDiscordGlobalLimit(readOnly, createDiscordGlobalLimit()), requester))).find(tool => tool.definition.function.name === "recent_admin_changes");
  assert.ok(tool);

  return JSON.parse(await runPure(tool.run(JSON.stringify({ limit }))));
}

test("history explains the saved GM-only refusal and keeps an earlier success separate", async () => {
  const f = fixture();

  try {
    savedChange(f);
    savedCall(f, JSON.stringify({ ok: true, changeId: REQUEST, changes: [{ change: "Give member role" }] }), { call: "duty", first: 0 });
    savedCall(f, refusal());
    f.database.prepare("INSERT INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at) VALUES ('duty', ?, 0, 'change', 'applied', 'duty', '<@officer> | Give member role | Applied: Role choices saved.', ?)").run(REQUEST, NOW);
    f.database.prepare("INSERT INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at) VALUES ('rank', ?, 1, 'change', 'failed', 'rank', '<@officer> | Set member rank | Failed: A check stopped this step.', ?)").run(REQUEST, NOW);
    const before = f.database.prepare("SELECT total_changes() AS n").get()?.n;
    const result = await history(f);

    assert.deepEqual(result.changes[0].failures, [{ step: 2, code: "gm_only_officer_rank", reason: GM_REASON }]);
    assert.deepEqual(result.changes[0].steps, ["Give member role | Applied: Role choices saved.", "Set member rank | Failed: A check stopped this step."]);
    assert.equal(f.database.prepare("SELECT total_changes() AS n").get()?.n, before);
  } finally { f.close(); }
});

test("unknown and malformed receipts never expose raw errors or unrelated fields", async () => {
  const f = fixture();

  try {
    savedChange(f);
    savedCall(f, refusal(REQUEST, "internal-synthetic-payload"));
    savedCall(f, "{not-json", { call: "malformed", first: 2 });
    savedCall(f, JSON.stringify({ ok: false, changeId: REQUEST, applied: [], failedStep: "Set member rank", error: { payload: "private-synthetic-payload" }, arguments: "private-arguments", transcript: "private-transcript" }), { call: "wrong-shape", first: 3 });
    savedCall(f, JSON.stringify({ ok: 0, changeId: REQUEST, applied: [], failedStep: "Set member rank", error: GM_REASON }), { call: "numeric-zero", first: 4 });
    const result = await history(f);

    assert.deepEqual(result.changes[0].failures, [{ step: 2, code: "unavailable" }]);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-payload|private-arguments|private-transcript/u);
  } finally { f.close(); }
});

test("a receipt must belong to the returned request and its recorded step range", async () => {
  const f = fixture();

  try {
    const other = "500000000000000002";
    savedChange(f);
    savedChange(f, other);
    savedCall(f, refusal(other));
    savedCall(f, refusal(REQUEST), { call: "bad-range", first: 9, steps: 2 });
    const result = await history(f);

    assert.deepEqual(result.changes.map((change: { readonly failures: readonly string[] }) => change.failures), [[], []]);
  } finally { f.close(); }
});

test("history groups audit steps and failure receipts by request and orders them by step", async () => {
  const f = fixture();

  try {
    const other = "500000000000000002";
    savedChange(f, REQUEST);
    savedChange(f, other);
    const insertStep = f.database.prepare("INSERT INTO audit_outbox (id, request_id, step, kind, result, operation_id, line, created_at) VALUES (?, ?, ?, 'change', 'applied', ?, ?, ?)");
    insertStep.run("r-late", REQUEST, 2, "r-late", "<@officer> | Step two | Applied: Second.", NOW);
    insertStep.run("r-early", REQUEST, 0, "r-early", "<@officer> | Step zero | Applied: First.", NOW);
    insertStep.run("o-only", other, 0, "o-only", "<@officer> | Other step | Applied: Separate.", NOW);
    const withApplied = (changeId: string, applied: readonly string[], error = GM_REASON) => JSON.stringify({ ok: false, changeId, applied, failedStep: "Set member rank", error });
    savedCall(f, withApplied(REQUEST, ["a", "b"], "late-error"), { request: REQUEST, call: "r-7", first: 7, steps: 3 });
    savedCall(f, withApplied(REQUEST, ["a"]), { request: REQUEST, call: "r-1", first: 1, steps: 2 });
    savedCall(f, withApplied(REQUEST, ["a"]), { request: REQUEST, call: "r-bad-applied", first: 4, steps: 1 });
    savedCall(f, refusal(REQUEST), { request: REQUEST, call: "r-neg-first", first: -1, steps: 1 });
    savedCall(f, refusal(REQUEST), { request: REQUEST, call: "r-high-first", first: 10, steps: 1 });
    savedCall(f, refusal(other), { request: other, call: "o-0", first: 0, steps: 1 });
    const result = await history(f);
    const first = result.changes.find((change: { readonly changeId: string }) => change.changeId === REQUEST);
    const second = result.changes.find((change: { readonly changeId: string }) => change.changeId === other);

    assert.deepEqual(first?.steps, ["Step zero | Applied: First.", "Step two | Applied: Second."]);
    assert.deepEqual(first?.failures, [
      { step: 3, code: "gm_only_officer_rank", reason: GM_REASON },
      { step: 10, code: "unavailable" },
    ]);
    assert.deepEqual(second?.steps, ["Other step | Applied: Separate."]);
    assert.deepEqual(second?.failures, [{ step: 1, code: "gm_only_officer_rank", reason: GM_REASON }]);
  } finally { f.close(); }
});

test("new failure details require a readable guild channel or the caller's own DM", async () => {
  const f = fixture();

  try {
    const hidden = "830000000000000001";
    const dm = "830000000000000002";
    const hiddenRequest = "500000000000000002";
    const dmRequest = "500000000000000003";
    const ownDm = "830000000000000003";
    const ownDmRequest = "500000000000000004";
    const roles = await (await f.transport(`https://discord.com/api/v10/guilds/${f.env.DISCORD_GUILD_ID}/roles`)).json();
    f.state("admin_roles", roles.map((role: { readonly id: string; readonly permissions: string }) => ({ ...role, permissions: role.id === JSON.parse(f.env.DISCORD_RANK_ROLE_IDS ?? "{}").officer ? "66560" : role.permissions })));
    f.state("admin_channels", [
      { id: CHANNEL, name: "readable", type: 0, permission_overwrites: [] },
      { id: hidden, name: "hidden", type: 0, permission_overwrites: [{ id: OFFICER, type: 1, allow: "0", deny: "1024" }] },
    ]);
    savedChange(f);
    savedChange(f, hiddenRequest, hidden);
    savedChange(f, dmRequest, dm);
    savedChange(f, ownDmRequest, ownDm);
    savedCall(f, refusal());
    savedCall(f, refusal(hiddenRequest), { request: hiddenRequest });
    savedCall(f, refusal(dmRequest), { request: dmRequest });
    savedCall(f, refusal(ownDmRequest), { request: ownDmRequest });
    f.database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(dm, MEMBER, NOW);
    f.database.prepare("INSERT INTO dm_channels (channel_id, user_id, created_at) VALUES (?, ?, ?)").run(ownDm, OFFICER, NOW);
    const result = await history(f);

    assert.equal(result.changes.find((change: { readonly changeId: string }) => change.changeId === REQUEST)?.failures.length, 1);
    assert.equal(result.changes.find((change: { readonly changeId: string }) => change.changeId === hiddenRequest)?.failures, undefined);
    assert.equal(result.changes.find((change: { readonly changeId: string }) => change.changeId === dmRequest)?.failures, undefined);
    assert.deepEqual(result.changes.find((change: { readonly changeId: string }) => change.changeId === ownDmRequest)?.failures, [{ step: 2, code: "gm_only_officer_rank", reason: GM_REASON }]);
  } finally { f.close(); }
});

test("history bounds saved failure details and never treats uncertain or oversized data as a known refusal", async () => {
  const f = fixture();

  try {
    for (let index = 0; index < 21; index++) {
      const request = String(BigInt(REQUEST) + BigInt(index));
      savedChange(f, request);

      for (let step = 0; step < 10; step++) savedCall(f, refusal(request), { request, call: String(step), first: step });
    }

    const result = await history(f, OFFICER, 20);
    assert.equal(result.changes.length, 20);
    assert.equal(result.changes.flatMap((change: { readonly failures: readonly string[] }) => change.failures).length, 200);
    assert.ok(JSON.stringify(result).length < 55_000);
    f.database.prepare("DELETE FROM agent_admin_calls").run();
    const newest = String(BigInt(REQUEST) + 20n);
    savedCall(f, JSON.stringify({ ok: false, changeId: newest, applied: [], failedStep: "Set member rank", error: GM_REASON, uncertain: true }), { request: newest });
    savedCall(f, refusal(newest, "x".repeat(2000)), { request: newest, call: "oversized", first: 2 });
    const uncertain = await history(f, OFFICER, 20);
    const request = uncertain.changes.find((change: { readonly changeId: string }) => change.changeId === newest);

    assert.deepEqual(request?.failures, [{ step: 2, code: "unavailable" }]);
  } finally { f.close(); }
});

test("history still refuses a non-officer and a caller whose live officer role was removed", async () => {
  const f = fixture();

  try {
    savedChange(f);
    savedCall(f, refusal());
    assert.match((await history(f, MEMBER)).error, /current officer or the GM/u);
    f.state(`member_roles:${OFFICER}`, []);
    assert.match((await history(f)).error, /current officer or the GM/u);
  } finally { f.close(); }
});
