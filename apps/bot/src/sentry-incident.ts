import { sha256Hex } from "@tiger/core/crypto";
import * as Match from "effect/Match";
import type { DiagnosticDetail, DiagnosticUploader } from "./domain/addon-diagnostics.ts";

export interface SentryIncidentEnv {
  readonly SENTRY_DSN?: string | undefined;
  readonly SENTRY_ENVIRONMENT?: string | undefined;
  readonly SENTRY_RELEASE?: string | undefined;
  readonly SENTRY_INCIDENTS_ENABLED?: string | undefined;
}

export interface IncidentEnv extends SentryIncidentEnv {
  readonly INCIDENT_FIXER_WEBHOOK_URL?: string | undefined;
}

export type DeliveryOutcome = "sent" | "retry" | "unknown" | "stop";

export type Incident =
  | { readonly kind: "quartermaster_addon"; readonly version: string; readonly code: string; readonly context: string }
  | {
    readonly kind: "quartermaster_addon_sample"; readonly version: string; readonly category: DiagnosticDetail["category"]; readonly operation: string;
    readonly key: string; readonly reason: "shape" | "milestone"; readonly context: string; readonly detail: DiagnosticDetail;
    readonly uploader: DiagnosticUploader | undefined; readonly occurredAt: string;
  }
  | { readonly kind: "discord_addon_report"; readonly reportKey: string; readonly report: string }
  | { readonly kind: "cloudflare_alert"; readonly alertType: string | null; readonly delivery: string };

export type SentryRoute = { readonly kind: "sentry"; readonly endpoint: string; readonly key: string; readonly environment: string | undefined; readonly release: string | undefined };

export type IncidentRoute = SentryRoute | { readonly kind: "fixer"; readonly url: string };

type Failure = { readonly status: number } | { readonly code: string };

interface SentryEvent {
  readonly event_id: string;
  readonly timestamp: string;
  readonly platform: "other";
  readonly level: "error";
  readonly logger: string;
  extra?: { readonly report: string };
  exception?: { readonly values: readonly SentryException[] };
  breadcrumbs?: { readonly values: readonly SentryBreadcrumb[] };
  contexts?: Readonly<Record<string, Readonly<Record<string, string | number | boolean>>>>;
  readonly message: string;
  readonly fingerprint: readonly string[];
  readonly tags: Readonly<Record<string, string>>;
  readonly sdk: { readonly name: string; readonly version: string };
  environment?: string;
  release?: string;
}

interface SentryException {
  readonly type: string;
  readonly value: string;
  readonly mechanism: { readonly type: "generic"; readonly handled: true };
  stacktrace?: { readonly frames: readonly { readonly filename: string; readonly lineno: number; readonly in_app: true }[] };
}

interface SentryBreadcrumb {
  readonly timestamp: string;
  readonly type: "default";
  readonly category: "addon.event";
  readonly level: "info";
  readonly message: string;
}

interface EventParts {
  timestamp?: string;
  release?: string;
  exception?: SentryEvent["exception"];
  breadcrumbs?: SentryEvent["breadcrumbs"];
  contexts?: SentryEvent["contexts"];
}

interface Description {
  readonly fingerprint: readonly string[];
  readonly ids: readonly string[];
  readonly message: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly parts?: EventParts;
}

const ALERT_TYPE = /^[a-z][a-z0-9_]{0,79}$/u;

function parseDsn(dsn: string | undefined): { readonly endpoint: string; readonly key: string } | null {
  if (!dsn) return null;

  try {
    const url = new URL(dsn);
    const parts = url.pathname.split("/").filter(Boolean);
    const project = parts.pop();

    if (url.protocol !== "https:" || url.username === "" || project === undefined || !/^\d+$/u.test(project)) return null;

    return { endpoint: `${url.origin}${parts.map(part => `/${part}`).join("")}/api/${project}/envelope/`, key: decodeURIComponent(url.username) };
  } catch {
    return null;
  }
}

export function incidentRoute(env: IncidentEnv): IncidentRoute | null {
  if (env.SENTRY_INCIDENTS_ENABLED === "true") {
    const dsn = parseDsn(env.SENTRY_DSN);

    if (dsn === null) {
      console.warn(JSON.stringify({ event: "sentry_incident_failed", code: "invalid_dsn" }));

      return null;
    }

    return { kind: "sentry", ...dsn, environment: env.SENTRY_ENVIRONMENT, release: env.SENTRY_RELEASE };
  }

  return env.INCIDENT_FIXER_WEBHOOK_URL ? { kind: "fixer", url: env.INCIDENT_FIXER_WEBHOOK_URL } : null;
}

type Sample = Extract<Incident, { readonly kind: "quartermaster_addon_sample" }>;

function present<Value extends string | number | boolean>(values: Readonly<Record<string, Value | undefined>>): Record<string, Value> {
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, Value] => entry[1] !== undefined));
}

function sampleTags({ version, category, context, reason, detail, uploader }: Sample) {
  return {
    incident_source: "tiger-team-quartermaster", alert_type: "addon_diagnostics", addon_version: version, addon_code: "addon_action_failed", addon_context: context,
    addon_category: category, addon_site: detail.site, addon_schema: String(detail.schema), addon_sample: reason === "shape" ? "shape" : "hits",
    ...present({ addon_trigger: detail.trigger, addon_group: detail.group, addon_role: detail.role, addon_instance: detail.instance, uploader_kind: uploader?.kind }),
  };
}

function frames({ context, detail }: Sample) {
  const locations = detail.stack ?? (context.includes("@") ? [context.slice(context.indexOf("@") + 1)] : []);

  return [...locations].reverse().map(location => ({ filename: location.slice(0, location.indexOf(":")), lineno: Number(location.slice(location.indexOf(":") + 1)), in_app: true as const }));
}

function sampleParts(sample: Sample): EventParts {
  const { version, category, operation, detail, uploader, reason, occurredAt } = sample;
  const stackFrames = frames(sample);
  const at = Date.parse(occurredAt);
  const exception: SentryException = { type: category, value: `${category} in ${operation}`, mechanism: { type: "generic", handled: true } };

  if (stackFrames.length > 0) exception.stacktrace = { frames: stackFrames };

  const fixed = {
    addon: present({ version, build: detail.build, interface: detail.interface }),
    occurrence: present({ schema: detail.schema, sample: reason, trigger: detail.trigger, site: detail.site, hits: detail.hits, sessions: detail.sessions, span: detail.span }),
    state: present({
      combat: detail.combat, encounter: detail.encounter, chatLocked: detail.chatLocked, lootOpen: detail.lootOpen, synced: detail.synced,
      secretApi: detail.secretApi, modernAuras: detail.modernAuras, partyLoot: detail.partyLoot, modernCraft: detail.modernCraft,
    }),
    group: present({ group: detail.group, size: detail.size, role: detail.role, lootMethod: detail.lootMethod, instance: detail.instance, panel: detail.panel }),
  };

  const contexts = detail.qa === undefined ? fixed : { ...fixed, qa: detail.qa };

  const parts: EventParts = { timestamp: occurredAt, release: `tiger-team-quartermaster@${version}`, exception: { values: [exception] }, contexts };

  if (detail.trail !== undefined) {
    parts.breadcrumbs = { values: detail.trail.map(step => ({
      timestamp: new Date(at - step.ago * 1_000).toISOString(), type: "default" as const, category: "addon.event" as const, level: "info" as const, message: step.event,
    })) };
  }

  if (uploader !== undefined) parts.contexts = { ...contexts, uploader: present({ kind: uploader.kind, version: uploader.version }) };

  return parts;
}

function describe(incident: Incident): Description {
  return Match.value(incident).pipe(
    Match.withReturnType<Description>(),
    Match.discriminatorsExhaustive("kind")({
      quartermaster_addon: current => {
        const { version, code, context } = current;
        const fingerprint = ["quartermaster-addon", version, code, context];

        return { fingerprint, ids: fingerprint, parts: { release: `tiger-team-quartermaster@${version}` }, message: `Quartermaster addon ${code} ${version} ${context}`,
          tags: { incident_source: "tiger-team-quartermaster", alert_type: "addon_diagnostics", addon_version: version, addon_code: code, addon_context: context } };
      },
      quartermaster_addon_sample: current => {
        const { version, category, operation, key } = current;
        const fingerprint = ["quartermaster-addon", version, category, operation];

        return { fingerprint, ids: ["quartermaster-addon-sample", version, category, operation, key, current.occurredAt], message: `Quartermaster addon ${category} ${version} ${operation}`,
          tags: sampleTags(current), parts: sampleParts(current) };
      },
      discord_addon_report: current => {
        const fingerprint = ["discord-addon-report", current.reportKey];

        return { fingerprint, ids: fingerprint, message: `Discord addon bug report ${current.reportKey}`,
          tags: { incident_source: "tiger-team-addon-report", alert_type: "addon_bug_report", report_key: current.reportKey } };
      },
      cloudflare_alert: current => {
        const alertType = current.alertType !== null && ALERT_TYPE.test(current.alertType) ? current.alertType : "unknown";
        const fingerprint = ["cloudflare-alert", alertType, current.delivery];

        return { fingerprint, ids: fingerprint, message: `Cloudflare alert ${alertType}`,
          tags: { incident_source: "tiger-team-alert", alert_type: alertType } };
      },
    }),
  );
}

export async function postIncident(route: SentryRoute, incident: Incident): Promise<DeliveryOutcome> {
  const { fingerprint, ids, message, tags, parts } = describe(incident);
  const eventId = (await sha256Hex(JSON.stringify(ids))).slice(0, 32);
  const now = new Date().toISOString();

  const event: SentryEvent = {
    event_id: eventId, timestamp: parts?.timestamp ?? now, platform: "other", level: "error", logger: "tiger-team.incident", message, fingerprint, tags,
    sdk: { name: "tiger-team.incident", version: "1" },
  };

  if (incident.kind === "discord_addon_report") event.extra = { report: incident.report };

  if (route.environment !== undefined) event.environment = route.environment;

  const release = parts?.release ?? route.release;

  if (release !== undefined) event.release = release;

  if (parts?.exception !== undefined) event.exception = parts.exception;

  if (parts?.breadcrumbs !== undefined) event.breadcrumbs = parts.breadcrumbs;

  if (parts?.contexts !== undefined) event.contexts = parts.contexts;

  const envelope = [{ event_id: eventId, sent_at: now }, { type: "event", content_type: "application/json" }, event].map(part => JSON.stringify(part)).join("\n");
  const failed = (detail: Failure) => { console.warn(JSON.stringify({ event: "sentry_incident_failed", ...detail })); };

  try {
    const response = await fetch(route.endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_client=tiger-team-incident/1, sentry_key=${route.key}` },
      body: `${envelope}\n`,
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });

    await response.body?.cancel().catch(() => undefined);

    if (response.status === 200) return "sent";
    failed({ status: response.status });

    if (response.status === 429) return "retry";

    return response.status === 408 || response.status >= 500 ? "unknown" : "stop";
  } catch {
    failed({ code: "request_failed" });

    return "unknown";
  }
}
