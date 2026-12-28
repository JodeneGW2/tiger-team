import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { processDiscordAdminJob } from "../src/discord-admin.ts";
import type { fixture } from "./discord-admin-fixture.ts";
import { NOW, REQUEST } from "./discord-admin-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, runLayer } from "./run-effect.ts";

export const LATER = "2026-10-05T02:05:00.000Z";

type Fixture = ReturnType<typeof fixture>;

export interface TransportFault {
  readonly when: (method: string, url: string) => boolean;
  readonly mode: "before" | "after" | "bad_gateway" | "timeout" | "abort";
  readonly times?: number;
}

export interface FaultyTransport {
  readonly transport: typeof fetch;
  readonly reasons: string[];
  readonly writes: string[];
}

export function faultyTransport(base: typeof fetch, faults: readonly TransportFault[] = []): FaultyTransport {
  const left = faults.map(fault => fault.times ?? 1);
  const reasons: string[] = [];
  const writes: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const url = String(input);
    const reason = new Headers(init?.headers).get("x-audit-log-reason");

    if (method !== "GET" && !url.includes("/messages")) {
      writes.push(`${method} ${new URL(url).pathname}`);

      if (reason !== null) reasons.push(decodeURIComponent(reason));
    }

    const index = faults.findIndex((fault, at) => (left[at] ?? 0) > 0 && fault.when(method, url));
    const fault = faults[index];

    if (fault === undefined) return base(input, init);
    left[index] = (left[index] ?? 1) - 1;

    if (fault.mode === "before") throw new TypeError("Synthetic network failure before the send");
    const response = await base(input, init);

    if (fault.mode === "after") throw new TypeError("Synthetic network failure after the send");

    if (fault.mode === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");

    if (fault.mode === "abort") throw new DOMException("The operation was aborted.", "AbortError");

    await response.body?.cancel();

    return new Response(null, { status: 502 });
  };

  return { transport, reasons, writes };
}

export async function applyJob(f: Fixture, transport: typeof fetch = f.transport, at: string = NOW, id: string = REQUEST, env: Fixture["env"] = f.env): Promise<void> {
  const job = await runLayer(JobsStore.layer(f.env.DB), Effect.flatMap(JobsStore, store => store.get({ member_id: "test" }, { id: `discord-admin:${id}` })));

  if (job === null) throw new Error(`No apply job for ${id}`);
  await run(env, processDiscordAdminJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(at)));
}

export function discordWrites(f: Fixture, method: string, like: string): number {
  return Number(f.fakeDb.prepare("SELECT count(*) AS n FROM calls WHERE method = ? AND path LIKE ? AND path NOT LIKE '%/messages%'").get(method, like)?.n);
}

export function journalRows(f: Fixture, id: string = REQUEST): { readonly step: number; readonly action: number; readonly state: string | null; readonly done: number; readonly fence: string | null; readonly operation_id: string | null; readonly snapshot: string }[] {
  return f.database.prepare("SELECT step, action, state, done, fence, operation_id, snapshot FROM discord_admin_effects WHERE message_id = ? ORDER BY step, action").all(id).map(row => ({
    step: Number(row["step"]), action: Number(row["action"]), state: row["state"] === null ? null : String(row["state"]), done: Number(row["done"]),
    fence: row["fence"] === null ? null : String(row["fence"]), operation_id: row["operation_id"] === null ? null : String(row["operation_id"]), snapshot: String(row["snapshot"]),
  }));
}

export function outboxRows(f: Fixture, id: string = REQUEST): { readonly step: number; readonly kind: string; readonly result: string; readonly line: string; readonly delivered_at: string | null }[] {
  return f.database.prepare("SELECT step, kind, result, line, delivered_at FROM audit_outbox WHERE request_id = ? ORDER BY step, kind").all(id).map(row => ({
    step: Number(row["step"]), kind: String(row["kind"]), result: String(row["result"]), line: String(row["line"]), delivered_at: row["delivered_at"] === null ? null : String(row["delivered_at"]),
  }));
}

export function botLogPosts(f: Fixture, channel: string): string[] {
  return f.fakeDb.prepare("SELECT body FROM calls WHERE method = 'POST' AND path = ? AND status = 200 ORDER BY seq").all(`/api/v10/channels/${channel}/messages`).map(row => String(JSON.parse(String(row["body"])).content));
}
