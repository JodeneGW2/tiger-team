import * as Effect from "effect/Effect";
import { AddonReportStore } from "./stores/addon-report-store.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { cut, digest, postAlert } from "./alert-webhook.ts";
import { incidentRoute, postIncident, type IncidentEnv } from "./sentry-incident.ts";

export interface AddonReportEnv extends IncidentEnv {
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_ADDON_REPORT_CHANNEL_ID?: string | undefined;
}

export type AddonReportMessage = typeof addonReportMessageSchema.Type;

export const MAX_REPORT_LENGTH = 1_500;

export const AUTHOR_LIMIT = 5;

export const TOTAL_LIMIT = 20;

const MIN_REPORT_WORDS = 3;

const WINDOW_MS = 3_600_000;

const MEMBER_MESSAGE_TYPES = [0, 19];

const HIDDEN = /[^\P{Cc}\n\t]|\p{Cf}/gu;

const MENTION = /<@[!&]?\d+>/gu;

const CHANNEL = /<#\d+>/gu;

const ATTACHMENT_LINK = /https?:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/(?:ephemeral-)?attachments\/\S+/giu;

export function reportText(content: string): string {
  const plain = content.replace(/\r\n?/gu, "\n").replace(HIDDEN, "").replace(MENTION, "@mention").replace(CHANNEL, "#channel").replace(ATTACHMENT_LINK, "[attachment link]");

  const text = plain.replace(/\n{3,}/gu, "\n\n").trim();
  const bounded = cut(text, MAX_REPORT_LENGTH);

  const words = text.replace(/@mention|#channel|\[attachment link\]/gu, match => " ".repeat(match.length))
    .replace(/^[\t >]*\d{1,9}[.)](?=\s|$)/gmu, match => " ".repeat(match.length));

  return /[\p{L}\p{N}\p{So}]/u.test(words.slice(0, bounded.length)) ? bounded : "";
}

function isShortChat(report: string): boolean {
  const words = report.replace(/@mention|#channel/gu, "").split(/\s+/u).filter(word => /[\p{L}\p{N}]/u.test(word));

  return words.length < MIN_REPORT_WORDS;
}

function sentryReportText(report: string): string {
  const cleaned = report
    .replace(/https?:\/\/\S+/giu, "[link]")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/gu, "[email]")
    .replace(/\d{15,}/gu, "[id]")
    .replace(/(?:bearer\s+|(?:token|password|secret|api[_-]?key)\s*[:=]\s*)\S+/giu, "[credential]")
    .replace(/[\w-]{32,}/gu, "[redacted]");

  return cut(cleaned, MAX_REPORT_LENGTH);
}

export const REPORT_LEASE_MS = 30_000;

export const addonReportMessageSchema = Schema.Struct({
  id: Snowflake,
  guild_id: Schema.optional(Snowflake),
  channel_id: Snowflake,
  content: Schema.String.check(Schema.isMaxLength(4_000)),
  author: Schema.Struct({ id: Snowflake, bot: Schema.optional(Schema.Boolean) }),
  webhook_id: Schema.optional(Snowflake),
  has_attachments: Schema.optional(Schema.Boolean),
  type: Schema.optional(Schema.Int),
});

export function isAddonReportPost(input: AddonReportMessage, env: Pick<AddonReportEnv, "DISCORD_GUILD_ID" | "DISCORD_ADDON_REPORT_CHANNEL_ID"> & IncidentEnv): boolean {
  const channel = env.DISCORD_ADDON_REPORT_CHANNEL_ID;

  if (!channel || incidentRoute(env) === null) return false;

  if (input.guild_id !== env.DISCORD_GUILD_ID || input.channel_id !== channel) return false;

  return !input.author.bot && !input.webhook_id && MEMBER_MESSAGE_TYPES.includes(input.type ?? 0);
}

export type ReportOutcome = "ignored" | "done" | "retry" | "stopped";

export function dispatchAddonReport(input: AddonReportMessage, env: AddonReportEnv, now: string): Effect.Effect<ReportOutcome, D1Failed, AddonReportStore> {
  const route = incidentRoute(env);

  if (route === null || !isAddonReportPost(input, env)) return Effect.succeed("ignored");
  const report = reportText(input.content);

  if (report === "" || (!input.has_attachments && isShortChat(report))) return Effect.succeed("ignored");

  return Effect.gen(function* () {
    const store = yield* AddonReportStore;

    if (!(yield* store.isActiveMember(input.author.id))) return "ignored";

    const since = new Date(Date.parse(now) - WINDOW_MS).toISOString();

    const changes = yield* store.insertReport({
      messageId: input.id,
      authorId: input.author.id,
      now,
      since,
      authorLimit: AUTHOR_LIMIT,
      totalLimit: TOTAL_LIMIT,
    });

    const row = yield* store.readReport(input.id);

    if (row?.state === "limited" && changes === 1) console.warn(JSON.stringify({ event: "addon_report_limited" }));

    if (row?.state === "failed") return "stopped";

    if (row?.state !== "pending") return "done";

    if (row.retry_until !== null && row.retry_until <= now) {
      yield* store.failExpiredReport(input.id, now);

      return "stopped";
    }

    const owner = crypto.randomUUID();
    const deadline = new Date(Date.parse(now) + 55 * 60_000).toISOString();

    const claimed = yield* store.claimReport({
      owner,
      leaseUntil: new Date(Date.parse(now) + REPORT_LEASE_MS).toISOString(),
      deadline,
      messageId: input.id,
      expectedRetryUntil: row.retry_until,
      now,
    });

    if (!claimed) return "retry";

    const key = yield* tryD1("addon-report.digest", () => digest(input.id));

    const text = JSON.stringify({ messageId: input.id, report, hasAttachments: input.has_attachments === true });

    const outcome = route.kind === "sentry"
      ? yield* tryD1("addon-report.postIncident", () => postIncident(route, { kind: "discord_addon_report", reportKey: key, report: sentryReportText(report) }))
      : yield* tryD1("addon-report.postAlert", () => postAlert(route.url, "tiger-team-addon-report", `AddonReport-${key}`, text, "addon_bug_report"));

    const state = Match.value(outcome).pipe(
      Match.withReturnType<Parameters<AddonReportStore["Service"]["finishReport"]>[0]["state"]>(),
      Match.when("sent", () => "sent"),
      Match.when("stop", () => "failed"),
      Match.orElse(() => "pending"),
    );

    const retryUntil = outcome === "unknown" ? row.retry_until ?? deadline : row.retry_until;
    yield* store.finishReport({ state, retryUntil, messageId: input.id, owner });

    return Match.value(outcome).pipe(
      Match.withReturnType<ReportOutcome>(),
      Match.when("sent", () => "done"),
      Match.when("stop", () => "stopped"),
      Match.orElse(() => "retry"),
    );
  });
}
