import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { adminTools } from "../src/agent-admin.ts";
import { AdminHttpError } from "../src/discord-admin-http.ts";
import { botOperationLayer } from "../src/operation-layer.ts";
import { AuditOutboxStore } from "../src/stores/audit-outbox-store.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { CHANNEL, fixture, NOW, OFFICER, REQUEST } from "./discord-admin-fixture.ts";
import { runLayer } from "./run-effect.ts";

const MARKER = "SECRET_ADMIN_AUDIT_MARKER_773";

const SNOWFLAKE = "987654321098765434";

const TOKEN = "tok_live_secret_admin_662";

function captureWarnings() {
  const warnings: string[] = [];
  const original = console.warn;

  console.warn = (...args: readonly unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };

  return {
    warnings,
    restore: () => {
      console.warn = original;
    },
  };
}

async function runAdminChangeWithFailingAuditLog(
  t: { readonly after: (fn: () => void) => void },
  failure: D1Failed,
) {
  const f = fixture();
  t.after(f.close);
  f.database.prepare("INSERT OR IGNORE INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Officer', ?, 'Rename', ?, ?, 'gated', 'answer')")
    .run(REQUEST, OFFICER, CHANNEL, NOW, NOW.slice(0, 10));

  const tools = adminTools({
    env: f.env,
    transport: withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()),
    requestId: REQUEST,
    requester: OFFICER,
    channelId: CHANNEL,
    now: NOW,
  });

  const channelUpdate = tools.find(tool => tool.definition.function.name === "channel_update");
  assert.ok(channelUpdate);

  const baseLayer = botOperationLayer(f.env);

  const failingLayer = Layer.provideMerge(
    Layer.effect(AuditOutboxStore, Effect.map(AuditOutboxStore, store => ({
      ...store,
      pendingFor: () => Effect.fail(failure),
    }))),
    baseLayer,
  );

  const captured = captureWarnings();
  t.after(captured.restore);

  const rawReply = await runLayer(
    failingLayer,
    channelUpdate.run(JSON.stringify({ channelId: "820000000000000001", name: "raid-renamed" }), { id: "rename-audit-fail" }).pipe(
      Effect.mapError(cause => cause instanceof D1Failed ? cause : new D1Failed({ operation: "test.channel_update", cause })),
    ),
  );

  return { reply: JSON.parse(rawReply), warnings: captured.warnings };
}

test("admin change succeeds and logs blocked failure code without leaking markers on generic audit error", async t => {
  const failure = new D1Failed({
    operation: "audit-outbox.pendingFor",
    cause: new Error(`audit read failed ${MARKER} id=${SNOWFLAKE} token=${TOKEN}`),
  });

  const { reply, warnings } = await runAdminChangeWithFailingAuditLog(t, failure);

  assert.equal(reply.ok, true);
  assert.deepEqual(warnings, [
    JSON.stringify({
      event: "agent_admin_log_failed",
      operation: "audit-outbox.pendingFor",
      failure: "blocked",
    }),
  ]);

  const joined = warnings.join("\n");

  for (const secret of [MARKER, SNOWFLAKE, TOKEN]) {
    assert.ok(!joined.includes(secret), `warning leaked ${secret}`);
  }
});

test("admin change succeeds and logs no_permission failure code when audit log hits AdminHttpError 403", async t => {
  const failure = new D1Failed({
    operation: "audit-outbox.pendingFor",
    cause: new AdminHttpError(403),
  });

  const { reply, warnings } = await runAdminChangeWithFailingAuditLog(t, failure);

  assert.equal(reply.ok, true);
  assert.deepEqual(warnings, [
    JSON.stringify({
      event: "agent_admin_log_failed",
      operation: "audit-outbox.pendingFor",
      failure: "no_permission",
    }),
  ]);
});
