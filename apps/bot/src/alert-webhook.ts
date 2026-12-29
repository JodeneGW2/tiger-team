import { sameSecret } from "./same-secret.ts";
import { sha256Hex } from "@tiger/core/crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AddonDiagnosticsBatchRequired, AddonDiagnosticsStore } from "./stores/addon-diagnostics-store.ts";
import { finishDiagnosticSample, MAX_DIAGNOSTIC_REPORTS, parseDiagnosticsBody, pendingDiagnosticSamples, type DiagnosticReport } from "./domain/addon-diagnostics.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { queueDirectMessage } from "./raid-post-queue.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";
import { incidentRoute, postIncident, type DeliveryOutcome, type IncidentEnv, type IncidentRoute, type SentryRoute } from "./sentry-incident.ts";

export interface AlertEnv extends Pick<RaidJobEnv, "JOBS" | "DISCORD_BOT_TOKEN">, IncidentEnv {
  readonly ALERT_WEBHOOK_SECRET?: string;
  readonly ALERT_DM_USER_ID?: string;
  readonly DISCORD_BOT_LOG_CHANNEL_ID?: string;
}

const alertSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  alert_type: Schema.optional(Schema.String),
});

const decodeAlert = Schema.decodeUnknownSync(alertSchema);

const MAX_ALERT_TITLE = 150;

const MAX_ALERT_TEXT = 1_700;

const MAX_ALERT_TYPE = 80;

export function cut(text: string, limit: number): string {
  const head = text.slice(0, limit);
  const last = head.charCodeAt(head.length - 1);

  return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head;
}

export async function digest(text: string): Promise<string> {
  return (await sha256Hex(text)).slice(0, 24);
}

export async function postAlert(webhookUrl: string, source: "tiger-team-alert" | "tiger-team-quartermaster" | "tiger-team-addon-report" | "tiger-team-sentry", name: string, text: string, alertType: string | null): Promise<DeliveryOutcome> {
  const event = "incident_fixer_forward_failed";
  const url = URL.parse(webhookUrl);

  if (url?.protocol !== "https:") {
    console.warn(JSON.stringify({ event, code: "invalid_url" }));

    return "stop";
  }

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source, name, text, alert_type: alertType, delivery_key: source === "tiger-team-alert" ? undefined : name }),
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });

    await response.body?.cancel().catch(() => undefined);

    if (response.ok) return "sent";
    console.warn(JSON.stringify({ event, status: response.status }));

    if (response.status === 429) return "retry";

    return response.status === 408 || response.status >= 500 ? "unknown" : "stop";
  } catch {
    console.warn(JSON.stringify({ event, code: "request_failed" }));

    return "unknown";
  }
}

interface ParsedAlert {
  readonly dmUserId: string;
  readonly title: string;
  readonly text: string;
  readonly alertType: string | null;
  readonly content: string;
  readonly delivery: string;
}

async function parseAlertRequest(request: Request, env: AlertEnv): Promise<ParsedAlert | Response> {
  const dmUserId = env.ALERT_DM_USER_ID;

  if (env.ALERT_WEBHOOK_SECRET === undefined || dmUserId === undefined) return new Response("Not found", { status: 404 });

  if (!sameSecret(request.headers.get("cf-webhook-auth") ?? "", env.ALERT_WEBHOOK_SECRET)) return new Response("Unauthorized", { status: 401 });
  const raw = await request.text();
  let alert: typeof alertSchema.Type;

  try {
    alert = decodeAlert(JSON.parse(raw));
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  const title = cut(alert.name ?? "Cloudflare alert", MAX_ALERT_TITLE);
  const text = cut(alert.text ?? "", MAX_ALERT_TEXT);
  const alertType = alert.alert_type === undefined ? null : cut(alert.alert_type, MAX_ALERT_TYPE);
  const type = alertType === null ? "" : `\n-# ${alertType}`;
  const content = `**${title}**\n${text}${type}`;
  const delivery = await digest(raw);

  return { dmUserId, title, text, alertType, content, delivery };
}

function dispatchParsedAlert(parsed: ParsedAlert, env: AlertEnv, now: string, waitUntil?: (work: Promise<void>) => void): Effect.Effect<Response, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    yield* queueDirectMessage(
      env,
      { jobId: `cloudflare-alert:${parsed.delivery}`, userId: parsed.dmUserId, fallbackChannelId: env.DISCORD_BOT_LOG_CHANNEL_ID ?? null },
      { content: parsed.content, allowed_mentions: { parse: [] } },
      now,
    );

    const route = incidentRoute(env);

    if (route?.kind === "sentry") {
      const outcome = yield* tryD1("alert-webhook.postIncident", () => postIncident(route, { kind: "cloudflare_alert", alertType: parsed.alertType, delivery: parsed.delivery }));

      if (outcome !== "sent") return new Response(null, { status: 503 });
    } else if (route?.kind === "fixer") {
      const forward = postAlert(route.url, "tiger-team-alert", parsed.title, parsed.text, parsed.alertType).then(() => undefined);

      if (waitUntil === undefined) yield* tryD1("alert-webhook.postAlert", () => forward);
      else waitUntil(forward);
    }

    return Response.json({ ok: true });
  });
}

export async function prepareCloudflareAlert(request: Request, env: AlertEnv, now: string, waitUntil?: (work: Promise<void>) => void): Promise<Effect.Effect<Response, D1Failed, JobsStore>> {
  const parsed = await parseAlertRequest(request, env);

  return parsed instanceof Response ? Effect.succeed(parsed) : dispatchParsedAlert(parsed, env, now, waitUntil);
}

const mapDiagnosticsError = <A, R>(program: Effect.Effect<A, D1Failed, R>): Effect.Effect<A, D1Failed, R> =>
  program.pipe(Effect.mapError(error => error.cause instanceof AddonDiagnosticsBatchRequired
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error));

export function forwardAddonDiagnostics(env: IncidentEnv): Effect.Effect<void, D1Failed, AddonDiagnosticsStore> {
  const route = incidentRoute(env);

  if (route === null) return Effect.void;

  return mapDiagnosticsError(Effect.gen(function* () {
    if ((yield* forwardReports(route)) && route.kind === "sentry") yield* forwardSamples(route);
  }));
}

function forwardReports(route: IncidentRoute): Effect.Effect<boolean, D1Failed, AddonDiagnosticsStore> {
  return Effect.gen(function* () {
    const store = yield* AddonDiagnosticsStore;
    const results = yield* store.listPendingReportsForForward(MAX_DIAGNOSTIC_REPORTS);

    if (results.length === 0) return true;

    const reports: DiagnosticReport[] = [];

    for (const row of results) {
      const report = parseDiagnosticsBody({ reports: [{ version: row.version, code: row.code, context: row.context }] })?.reports[0];

      if (report) {
        reports.push(report);
      } else {
        yield* store.finishReport(row, "obsolete");
      }
    }

    if (reports.length === 0) return true;

    if (route.kind === "sentry") {
      for (const report of reports) {
        const result = yield* tryD1("alert-webhook.postReport", () => postIncident(route, { kind: "quartermaster_addon", ...report }));

        if (result === "retry" || result === "unknown") return false;
        yield* store.finishReport(report, result === "sent" ? "sent" : "obsolete");
      }

      return true;
    }

    const text = JSON.stringify(reports);
    const name = `Quartermaster-${yield* tryD1("alert-webhook.digest", () => digest(text))}`;

    const result = yield* tryD1("alert-webhook.postReportAlert", () => postAlert(route.url, "tiger-team-quartermaster", name, text, "addon_diagnostics"));

    if (result === "retry" || result === "unknown") return false;

    yield* store.finishReportsBatch(reports, result === "sent" ? "sent" : "obsolete");

    return true;
  });
}

const MAX_DIAGNOSTIC_ISSUES_PER_BATCH = 3;

function forwardSamples(route: SentryRoute): Effect.Effect<void, D1Failed, AddonDiagnosticsStore> {
  return Effect.gen(function* () {
    const issues = new Set<string>();

    for (const sample of yield* pendingDiagnosticSamples(MAX_DIAGNOSTIC_REPORTS)) {
      const { id, createdAt, ...rest } = sample;
      const issue = JSON.stringify([sample.version, sample.category, sample.operation]);

      if (!issues.has(issue) && issues.size >= MAX_DIAGNOSTIC_ISSUES_PER_BATCH) continue;
      issues.add(issue);

      const result = yield* tryD1("alert-webhook.postSample", () => postIncident(route, { kind: "quartermaster_addon_sample", ...rest, occurredAt: createdAt }));

      if (result === "retry" || result === "unknown") return;
      yield* finishDiagnosticSample(id, result === "sent" ? "sent" : "obsolete");
    }
  });
}
