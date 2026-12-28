import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { PROD_VARS } from "../prod-vars.ts";
import { approveDiscordAdminPlan, prepareDiscordUndo, queueApply } from "../src/discord-admin.ts";
import { resolveDiscordAdmin } from "../src/discord-admin-plan.ts";
import { RequestCancelStore } from "../src/stores/request-cancel-store.ts";
import { faultyTransport, journalRows, outboxRows, botLogPosts } from "./discord-admin-faults.ts";
import { CHANNEL, fixture, MEMBER, NOW, OFFICER, REQUEST } from "./discord-admin-fixture.ts";
import { run } from "./run-effect.ts";

const CLOUDFLARE_STUB = "data:text/javascript,export class DurableObject{constructor(c,e){this.ctx=c;this.env=e;}}export class WorkflowEntrypoint{constructor(c,e){this.ctx=c;this.env=e;}}export const env={};";

const PREP_CHANNEL = "820000000000000002";

const BOT_LOG_CHANNEL = PROD_VARS.DISCORD_BOT_LOG_CHANNEL_ID;

interface ParityMeasurement {
  readonly outcome: string;
}

interface D7ParityReport {
  readonly p9_confirm_and_queue: ParityMeasurement;
  readonly p9_apply_discord_and_owner: ParityMeasurement;
  readonly p9_deliver_audit_log: ParityMeasurement;
  readonly p10_create_lost_reply: ParityMeasurement;
  readonly p10_takeover_adopt: ParityMeasurement;
  readonly p10_refused_change: ParityMeasurement;
  readonly p11_undo_prepare: ParityMeasurement;
  readonly p11_undo_apply: ParityMeasurement;
  readonly p11_cancel_before_confirm: ParityMeasurement;
}

async function measureD7Parity(): Promise<D7ParityReport> {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "cloudflare:workers") {
        return { url: CLOUDFLARE_STUB, shortCircuit: true };
      }

      return next(specifier, context);
    },
  });

  try {
    const { consumeJobs } = await import("../src/index.ts");

    const runQueueJob = async (
      env: ReturnType<typeof fixture>["env"],
      transport: typeof fetch,
      jobId: string,
    ): Promise<string> => {
      let status = "none";

      await consumeJobs({
        queue: "jobs",
        messages: [{ body: { id: jobId }, ack() { status = "acked"; }, retry() { status = "retried"; } }],
      }, env, transport);

      return status;
    };

    const p9 = await (async () => {
      const f = fixture({
        response: {
          operations: [
            { kind: "channel_rename", channel: "prep", name: "raid-prep" },
            { kind: "member_roles", member: "Rowan", role: "Raider", mode: "give" },
          ],
        },
      });

      try {
        const queued: string[] = [];
        const env = { ...f.env, JOBS: { async send(job: { readonly id: string }) { queued.push(job.id); } } };

        const plan = await run(env, resolveDiscordAdmin(env, withDiscordGlobalLimit(f.transport, createDiscordGlobalLimit()), [
          { kind: "channel_rename", channel: "prep", name: "raid-prep" },
          { kind: "member_roles", member: "Rowan", role: "Raider", mode: "give" },
        ]));

        f.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Officer', ?, 'rename and promote', ?, '2026-10-05', 'filed', 'discord_admin')").run(REQUEST, OFFICER, CHANNEL, NOW);

        let confirmMeasure: ParityMeasurement;
        {
          await run(env, approveDiscordAdminPlan({ message_id: REQUEST, requester_id: OFFICER, channel_id: CHANNEL, created_at: NOW }, plan));
          await run(env, queueApply(env, REQUEST, NOW));
          const req = f.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST);

          confirmMeasure = { outcome: `${String(req?.["state"])}:queued=${queued.length}` };
        }

        let applyMeasure: ParityMeasurement;
        {
          const status = await runQueueJob(env, f.transport, `discord-admin:${REQUEST}`);
          const req = f.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST);
          const rank = f.database.prepare("SELECT rank FROM members WHERE id = ?").get(MEMBER)?.["rank"];
          const effects = journalRows(f).map(row => `${row.step}:${row.state}:${row.done}`).join(",");

          applyMeasure = { outcome: `${status}:${String(req?.["state"])}:${String(rank)}:${effects}:outbox=${outboxRows(f).length}` };
        }

        let deliverMeasure: ParityMeasurement;
        {
          const statuses: string[] = [];

          const initialQueued = queued.slice();

          for (const id of initialQueued) {
            if (id === `discord-admin:${REQUEST}`) continue;
            statuses.push(await runQueueJob(env, f.transport, id));
          }

          for (const id of queued) {
            if (id.startsWith("audit-log:")) {
              statuses.push(await runQueueJob(env, f.transport, id));
            }
          }

          deliverMeasure = { outcome: `${statuses.join(",")}:posts=${botLogPosts(f, BOT_LOG_CHANNEL).length}` };
        }

        return { confirmMeasure, applyMeasure, deliverMeasure };
      } finally {
        f.close();
      }
    })();

    const p10 = await (async () => {
      const fCreate = fixture({ response: { kind: "channel_create", name: "raid-notes", type: "text" } });

      let lostMeasure: ParityMeasurement;
      let takeoverMeasure: ParityMeasurement;

      try {
        await fCreate.mention();
        const env = fCreate.env;
        const lost = faultyTransport(fCreate.transport, [{ when: (method, url) => method === "POST" && url.endsWith("/channels"), mode: "after" }]);

        {
          const status = await runQueueJob(env, lost.transport, `discord-admin:${REQUEST}`);
          const job = fCreate.database.prepare("SELECT state, attempts FROM jobs WHERE id = ?").get(`discord-admin:${REQUEST}`);
          const effect = journalRows(fCreate)[0];
          const req = fCreate.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST);

          lostMeasure = { outcome: `${status}:job=${String(job?.["state"])}:${String(job?.["attempts"])}:effect=${String(effect?.state)}:req=${String(req?.["state"])}` };
        }

        fCreate.database.prepare("UPDATE discord_admin_lock SET token = 'crashed-worker', lease_until = 1 WHERE id = 1").run();
        fCreate.database.prepare("UPDATE discord_admin_effects SET fence = 'crashed-worker' WHERE message_id = ?").run(REQUEST);
        fCreate.database.prepare("UPDATE jobs SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(`discord-admin:${REQUEST}`);

        {
          const status = await runQueueJob(env, fCreate.transport, `discord-admin:${REQUEST}`);
          const effect = journalRows(fCreate)[0];
          const req = fCreate.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST);
          const step = fCreate.database.prepare("SELECT state, resource_id IS NOT NULL AS has_resource FROM discord_admin_steps WHERE message_id = ? AND step = 0").get(REQUEST);

          takeoverMeasure = { outcome: `${status}:effect=${String(effect?.state)}:${String(effect?.done)}:req=${String(req?.["state"])}:step=${String(step?.["state"])}:${String(step?.["has_resource"])}` };
        }
      } finally {
        fCreate.close();
      }

      const fRefused = fixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });

      let refusedMeasure: ParityMeasurement;

      try {
        await fRefused.mention();
        const env = fRefused.env;

        const refusing: typeof fetch = async (input, init) => {
          if ((init?.method ?? "GET") === "PATCH" && String(input).includes(`/channels/${PREP_CHANNEL}`)) {
            return new Response(JSON.stringify({ code: 50013 }), { status: 403 });
          }

          return fRefused.transport(input, init);
        };

        {
          const status = await runQueueJob(env, refusing, `discord-admin:${REQUEST}`);
          const effect = journalRows(fRefused)[0];
          const req = fRefused.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(REQUEST);
          const outbox = outboxRows(fRefused)[0];

          refusedMeasure = { outcome: `${status}:effect=${String(effect?.state)}:req=${String(req?.["state"])}:outbox=${String(outbox?.result)}` };
        }
      } finally {
        fRefused.close();
      }

      return { lostMeasure, takeoverMeasure, refusedMeasure };
    })();

    const p11 = await (async () => {
      const fUndo = fixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });

      let undoPrepareMeasure: ParityMeasurement;
      let undoApplyMeasure: ParityMeasurement;

      try {
        const recentNow = new Date(Date.now() - 60_000).toISOString();
        await fUndo.mention(REQUEST, "In Discord, rename #prep", { now: recentNow });
        await fUndo.flush(recentNow);

        const undoId = "500000000000000050";
        const originalReplyId = String(fUndo.database.prepare("SELECT reply_id FROM bot_requests WHERE message_id = ?").get(REQUEST)?.["reply_id"]);
        const queued: string[] = [];
        const env = { ...fUndo.env, JOBS: { async send(job: { readonly id: string }) { queued.push(job.id); } } };
        fUndo.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, undo_reply_id) VALUES (?, ?, 'Officer', ?, 'undo that', ?, ?, 'filed', 'discord_admin', ?, ?)").run(undoId, OFFICER, CHANNEL, recentNow, recentNow.slice(0, 10), `discord-admin:${undoId}`, originalReplyId);

        {
          const outcome = await run(env, prepareDiscordUndo(env, {
            message_id: undoId,
            requester_id: OFFICER,
            channel_id: CHANNEL,
            created_at: recentNow,
            undo_reply_id: originalReplyId,
          }));

          await run(env, queueApply(env, undoId, recentNow));
          const req = fUndo.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(undoId);

          undoPrepareMeasure = { outcome: `${outcome === "pending" ? outcome : outcome.reason}:${String(req?.["state"])}:queued=${queued.length}` };
        }

        {
          const status = await runQueueJob(env, fUndo.transport, `discord-admin:${undoId}`);
          const req = fUndo.database.prepare("SELECT state FROM discord_admin_requests WHERE message_id = ?").get(undoId);
          const outbox = outboxRows(fUndo, undoId)[0];

          undoApplyMeasure = { outcome: `${status}:req=${String(req?.["state"])}:outbox=${String(outbox?.kind)}:${String(outbox?.result)}` };
        }
      } finally {
        fUndo.close();
      }

      const fCancel = fixture({ response: { kind: "channel_rename", channel: "prep", name: "raid-prep" } });

      let cancelMeasure: ParityMeasurement;

      try {
        const env = fCancel.env;

        const plan = await run(env, resolveDiscordAdmin(env, withDiscordGlobalLimit(fCancel.transport, createDiscordGlobalLimit()), [
          { kind: "channel_rename", channel: "prep", name: "raid-prep" },
        ]));

        fCancel.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason) VALUES (?, ?, 'Officer', ?, 'rename', ?, '2026-10-05', 'filed', 'discord_admin')").run(REQUEST, OFFICER, CHANNEL, NOW);
        fCancel.database.prepare("INSERT INTO discord_admin_requests (message_id, requester_id, channel_id, operation, state, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, '2026-10-06T02:00:00.000Z')").run(REQUEST, OFFICER, CHANNEL, JSON.stringify(plan), NOW);

        {
          const marked = await run(env, Effect.flatMap(RequestCancelStore, s => s.cancel(REQUEST, OFFICER, NOW)));

          await run(env, approveDiscordAdminPlan({ message_id: REQUEST, requester_id: OFFICER, channel_id: CHANNEL, created_at: NOW }, plan));
          const req = fCancel.database.prepare("SELECT state, confirmed_by FROM discord_admin_requests WHERE message_id = ?").get(REQUEST);

          cancelMeasure = { outcome: `marked=${String(marked)}:state=${String(req?.["state"])}:confirmed=${String(req?.["confirmed_by"])}` };
        }
      } finally {
        fCancel.close();
      }

      return { undoPrepareMeasure, undoApplyMeasure, cancelMeasure };
    })();

    return {
      p9_confirm_and_queue: p9.confirmMeasure,
      p9_apply_discord_and_owner: p9.applyMeasure,
      p9_deliver_audit_log: p9.deliverMeasure,
      p10_create_lost_reply: p10.lostMeasure,
      p10_takeover_adopt: p10.takeoverMeasure,
      p10_refused_change: p10.refusedMeasure,
      p11_undo_prepare: p11.undoPrepareMeasure,
      p11_undo_apply: p11.undoApplyMeasure,
      p11_cancel_before_confirm: p11.cancelMeasure,
    };
  } finally {
    hooks.deregister();
  }
}

const ROUND_D7_BASE_PARITY: D7ParityReport = {
  p9_confirm_and_queue: {
    outcome: "applying:queued=1",
  },
  p9_apply_discord_and_owner: {
    outcome: "acked:applied:raider:0:applied:1,1:applied:1:outbox=2",
  },
  p9_deliver_audit_log: {
    outcome: "acked,acked,acked:posts=2",
  },
  p10_create_lost_reply: {
    outcome: "retried:job=running:1:effect=sending:req=applying",
  },
  p10_takeover_adopt: {
    outcome: "acked:effect=applied:1:req=applied:step=done:1",
  },
  p10_refused_change: {
    outcome: "acked:effect=failed:req=failed:outbox=failed",
  },
  p11_undo_prepare: {
    outcome: "pending:applying:queued=1",
  },
  p11_undo_apply: {
    outcome: "acked:req=applied:outbox=undo:applied",
  },
  p11_cancel_before_confirm: {
    outcome: "marked=true:state=cancelled:confirmed=null",
  },
};

test("Round D7 P9 to P11 keep outcomes equal to base", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});

  const actual = await measureD7Parity();

  assert.deepEqual(actual, ROUND_D7_BASE_PARITY);
});
