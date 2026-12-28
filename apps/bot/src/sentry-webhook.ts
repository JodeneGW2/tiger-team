import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ISO_DATETIME_OFFSET_PATTERN, strictFields } from "@tiger/core/schema";
import { D1Failed, tryD1Sync as trySync, tryD1 } from "./stores/d1.ts";
import { JobsStore, type JobClaimListener, type JobRecord } from "./stores/jobs-store.ts";
import { digest, postAlert, type AlertEnv } from "./alert-webhook.ts";

export interface SentryHookEnv extends AlertEnv {
  readonly SENTRY_WEBHOOK_SECRET?: string;
}

export const SENTRY_JOB = "sentry_issue";

const actor = { member_id: "sentry-issues" };

const project = Schema.Union([
  Schema.Struct({ id: Schema.Literal("4512593025761280"), slug: Schema.Literal("tiger-team-bot") }),
  Schema.Struct({ id: Schema.Literal("4512593025892352"), slug: Schema.Literal("tiger-team-agent") }),
]);

const issueId = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,19}$/u));

const actionSchema = Schema.Literals(["created", "unresolved"]);

const notification = Schema.Struct({
  action: actionSchema,
  data: Schema.Struct({ issue: Schema.Struct({
    id: issueId, project, status: Schema.Literal("unresolved"), lastSeen: Schema.String.check(Schema.isPattern(ISO_DATETIME_OFFSET_PATTERN)),
  }) }),
});

const ticket = Schema.Struct({
  project: Schema.Literals(["tiger-team-bot", "tiger-team-agent"]),
  issueId, action: actionSchema,
});

const decodeNotificationOption = Schema.decodeUnknownOption(notification);

const decodeTicket = Schema.decodeUnknownSync(ticket, strictFields);

async function signedBody(request: Request, secret: string): Promise<string | null> {
  const signature = request.headers.get("sentry-hook-signature");
  const reader = request.body?.getReader();

  if (!reader || !signature || !/^[a-f0-9]{64}$/u.test(signature)) return null;
  const bytes = new Uint8Array(256 * 1024);
  let length = 0;

  for (;;) {
    const chunk = await reader.read();

    if (chunk.done) break;

    if (length + chunk.value.length > bytes.length) {
      await reader.cancel();

      return null;
    }

    bytes.set(chunk.value, length);
    length += chunk.value.length;
  }

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const mac = Uint8Array.from(signature.match(/../gu) ?? [], hex => Number.parseInt(hex, 16));
  const raw = bytes.subarray(0, length);

  return await crypto.subtle.verify("HMAC", key, mac, raw) ? new TextDecoder().decode(raw) : null;
}

async function parseSentryIssueRequest(request: Request, env: SentryHookEnv): Promise<{ readonly id: string; readonly payload: string } | Response> {
  if (request.method !== "POST" || !env.SENTRY_WEBHOOK_SECRET || env.SENTRY_INCIDENTS_ENABLED !== "true") return new Response(null, { status: 404 });

  const body = await signedBody(request, env.SENTRY_WEBHOOK_SECRET);

  if (body === null) return new Response(null, { status: 401 });

  if (request.headers.get("sentry-hook-resource") !== "issue") return new Response(null, { status: 204 });
  const parsed = decodeNotificationOption(await new Response(body).json().catch(() => null));

  if (Option.isNone(parsed)) return new Response(null, { status: 204 });

  if (!env.INCIDENT_FIXER_WEBHOOK_URL) return new Response(null, { status: 503 });
  const { action, data: { issue } } = parsed.value;
  const id = `sentry:${issue.project.slug}:${issue.id}:${action === "created" ? "created" : issue.lastSeen}`;
  const payload = JSON.stringify({ project: issue.project.slug, issueId: issue.id, action });

  return { id, payload };
}

function storeSentryIssue(parsed: { readonly id: string; readonly payload: string }, env: SentryHookEnv, now: string): Effect.Effect<Response, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const { job } = yield* jobs.create(actor, { id: parsed.id, job_key: parsed.id, kind: SENTRY_JOB, payload: parsed.payload, now });

    if (job.state === "created") {
      yield* enqueue(env, job.id, now).pipe(Effect.catch(() => Effect.sync(() => { console.warn("sentry_issue_enqueue_deferred"); })));
    }

    return new Response(null, { status: 202 });
  });
}

export async function prepareSentryIssue(request: Request, env: SentryHookEnv, now: string): Promise<Effect.Effect<Response, D1Failed, JobsStore>> {
  const parsed = await parseSentryIssueRequest(request, env);

  return parsed instanceof Response ? Effect.succeed(parsed) : storeSentryIssue(parsed, env, now);
}

function enqueue(env: SentryHookEnv, id: string, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const queue = env.JOBS;
    yield* tryD1("sentry-webhook.enqueueSend", () => queue.send({ id }));
    yield* Effect.flatMap(JobsStore, store => store.markEnqueued(actor, { id, now }));
  });
}

export function recoverSentryIssues(env: SentryHookEnv, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  if (!env.INCIDENT_FIXER_WEBHOOK_URL || env.SENTRY_INCIDENTS_ENABLED !== "true") return Effect.void;

  return Effect.gen(function* () {
    const jobs = yield* Effect.flatMap(JobsStore, store => store.listRecoverable(actor, { kinds: [SENTRY_JOB], now }));

    for (const job of jobs) yield* enqueue(env, job.id, now);
  });
}

export function deliverSentryIssue(job: JobRecord, env: SentryHookEnv, onClaim?: JobClaimListener): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const claimed = yield* jobs.claim(actor, { id: job.id, now: new Date().toISOString() }, onClaim);

    if (!claimed) return;
    const attempt = { id: claimed.id, attempt: claimed.lease };

    yield* Effect.gen(function* () {
      const issue = yield* trySync("sentry-webhook.decodeTicket", () => decodeTicket(JSON.parse(claimed.payload)));
      const url = env.INCIDENT_FIXER_WEBHOOK_URL;

      if (!url || env.SENTRY_INCIDENTS_ENABLED !== "true") {
        return yield* Effect.fail(new D1Failed({ operation: "sentry-webhook.disabled", cause: new Error("Sentry issue delivery is disabled") }));
      }

      const suffix = issue.action === "unresolved" ? `-reopen-${yield* tryD1("sentry-webhook.digest", () => digest(claimed.id))}` : "";
      const result = yield* tryD1("sentry-webhook.postAlert", () => postAlert(url, "tiger-team-sentry", `Sentry-${issue.project}-${issue.issueId}${suffix}`, JSON.stringify(issue), "sentry_issue"));

      if (result === "stop") {
        yield* jobs.fail(actor, { ...attempt, now: new Date().toISOString(), error: "automated issue triage refused the Sentry issue" });

        return;
      }

      if (result !== "sent") {
        return yield* Effect.fail(new D1Failed({ operation: "sentry-webhook.failed", cause: new Error("Sentry issue delivery failed") }));
      }

      yield* jobs.complete(actor, { ...attempt, now: new Date().toISOString() });
    }).pipe(
      Effect.catch(error => jobs.retry(actor, { ...attempt, now: new Date().toISOString() }).pipe(
        Effect.andThen(Effect.fail(error)),
      )),
    );
  });
}
