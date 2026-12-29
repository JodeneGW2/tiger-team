import { DISCORD_SNOWFLAKE_PATTERN } from "@tiger/core/discord-id";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { AUDIT_PHRASES, type AuditCode } from "./audit-codes.ts";
import type { DiscordAdminPlan } from "./discord-admin-plan.ts";
import type { DiscordAdminEnv } from "./discord-admin.ts";
import {
  AuditOutboxStore,
  type AuditEntry,
  type AuditKind,
  type AuditResult,
  type OutboxRow,
} from "./stores/audit-outbox-store.ts";
import type { D1Failed } from "./stores/d1.ts";
import { RequestStore } from "./stores/request-store.ts";

export interface AuditBatchEntries {
  readonly entries: readonly AuditEntry[];
  readonly markFailures: boolean;
}

type AuditEnv = Pick<DiscordAdminEnv, "JOBS" | "DISCORD_BOT_LOG_CHANNEL_ID" | "DISCORD_GUILD_ID">;

const LABELS: Record<AuditKind, Record<AuditResult, string>> = {
  change: { applied: "Applied", failed: "Failed", uncertain: "Uncertain", skipped: "Skipped" },
  undo: { applied: "Undo finished", failed: "Undo failed", uncertain: "Undo uncertain", skipped: "Undo skipped" },
};

const MAX_TARGETS = 5;

const oneLine = (text: string, limit: number) => text.replace(/\s+/gu, " ").trim().slice(0, limit);

export type AuditReplyStores = AuditOutboxStore | RequestStore;

export function legacyOutcome(input: { readonly kind: AuditKind; readonly failed: boolean; readonly restored: boolean; readonly ownerChange: boolean }): string {
  const result: AuditResult = input.failed ? "failed" : input.kind === "undo" && !input.restored ? "skipped" : "applied";

  const codeOf = (): AuditCode => {
    if (input.failed) return "see_reply";

    if (input.kind === "undo") return input.restored ? "undone" : "nothing_to_undo";

    return input.ownerChange ? "role_choices_saved" : "settings_saved";
  };

  const code = codeOf();

  return `${LABELS[input.kind][result]}: ${AUDIT_PHRASES[code]}`;
}

export function auditLine(input: { readonly requester: string; readonly kind: AuditKind; readonly summary: string; readonly result: AuditResult; readonly code: AuditCode; readonly extra?: readonly string[]; readonly operation: string; readonly targets: readonly string[]; readonly undo: boolean }): string {
  return [
    `<@${input.requester}>`,
    `${input.kind === "undo" ? "Undo: " : ""}${oneLine(input.summary, 300)}`,
    `${LABELS[input.kind][input.result]}: ${[AUDIT_PHRASES[input.code], ...input.extra ?? []].join(" ")}`,
    `Code ${input.code}`,
    `Operation ${input.operation}`,
    input.targets.length > 0 ? `Targets ${input.targets.slice(0, MAX_TARGETS).join(", ")}` : "",
    input.undo ? "Undo available: reply undo" : "Undo not available",
  ].filter(part => part !== "").join(" | ");
}

interface StepFacts {
  readonly applied: number;
  readonly open: number;
  readonly reversible: boolean;
}

const stepFactsEffect = Effect.fnUntraced(function* (message: string, step: number): Effect.fn.Return<StepFacts, D1Failed, AuditOutboxStore> {
  const store = yield* AuditOutboxStore;
  const states = yield* store.readStepEffects(message, step);

  return {
    applied: states.filter(row => row.state === "applied").length,
    open: states.filter(row => row.state === "sending" || row.state === "uncertain").length,
    reversible: states.some(row => row.state === "applied" && row.kind !== "irreversible"),
  };
});

const isCreate = (step: DiscordAdminPlan["steps"][number]) => step.operation.kind === "channel_create" || step.operation.kind === "role_create";

function appliedCode(step: DiscordAdminPlan["steps"][number], facts: StepFacts): AuditCode {
  if (isCreate(step) && facts.applied > 0 && !facts.reversible) return "created_no_undo";

  return step.owner === undefined ? "settings_saved" : "role_choices_saved";
}

export function createsWithoutUndo(message: string, plan: DiscordAdminPlan): Effect.Effect<boolean, D1Failed, AuditOutboxStore> {
  return Effect.gen(function* () {
    for (const [index, step] of plan.steps.entries()) {
      if (isCreate(step) && (appliedCode(step, yield* stepFactsEffect(message, index)) === "created_no_undo")) return true;
    }

    return false;
  });
}

export function targetsOf(step: DiscordAdminPlan["steps"][number], created: string | null): string[] {
  const mentions = (open: string, ids: readonly string[]) => ids.flatMap(id => DISCORD_SNOWFLAKE_PATTERN.test(id) ? [`<${open}${id}>`] : []);
  const createdIds = created === null ? [] : [created];

  return [...new Set([
    ...mentions("#", step.channels.map(target => target.id)),
    ...mentions("@&", step.roles.map(target => target.id)),
    ...mentions("@", step.members.map(target => target.id)),
    ...step.operation.kind === "channel_create" ? mentions("#", createdIds) : [],
    ...step.operation.kind === "role_create" ? mentions("@&", createdIds) : [],
  ])];
}

export function summaryOf(step: DiscordAdminPlan["steps"][number]): string {
  const op = step.operation;

  const set = (...fields: readonly (readonly [string, boolean])[]) => {
    const names = fields.flatMap(([name, given]) => given ? [name.replaceAll("_", " ")] : []);

    return names.length === 0 ? "" : ` (${names.join(", ")})`;
  };

  return Match.value(op).pipe(
    Match.discriminatorsExhaustive("kind")({
      channel_permissions: current => `Change channel permissions: ${current.mode}`,
      channel_topic: () => "Set channel topic",
      channel_rename: () => "Rename channel",
      channel_create: current => `Create ${current.type} channel`,
      channel_move: () => "Move channel",
      channel_delete: () => "Delete channel",
      message_pin: current => current.mode === "pin" ? "Pin message" : "Unpin message",
      role_create: current => `Create role${set(["name", current.name !== undefined], ["color", current.color !== undefined], ["hoist", current.hoist !== undefined], ["mentionable", current.mentionable !== undefined], ["permissions", current.add_permissions !== undefined || current.remove_permissions !== undefined])}`,
      role_update: current => `Update role${set(["name", current.name !== undefined], ["color", current.color !== undefined], ["hoist", current.hoist !== undefined], ["mentionable", current.mentionable !== undefined], ["permissions", current.add_permissions !== undefined || current.remove_permissions !== undefined])}`,
      role_delete: () => "Delete role",
      member_roles: current => {
        if (step.owner?.kind === "member_create") return "Create Member roster entry";

        if (step.owner?.kind === "character" && step.owner.characterAfter !== undefined)
          return `Set main character: ${step.owner.characterAfter.class}, ${step.owner.characterAfter.role}, spec ${step.owner.characterAfter.spec || "unknown"}`;

        return step.owner?.kind === "rank" ? "Set member rank" : `${current.mode === "give" ? "Give" : "Remove"} member role`;
      },
      member_nickname: () => "Set member nickname",
      member_timeout: current => current.minutes === 0 ? "Remove member timeout" : `Time out member for ${current.minutes} minutes`,
      member_kick: () => "Kick member",
      member_ban: () => "Ban member",
      guild_settings: current => `Change server settings${set(["name", current.name !== undefined], ["description", current.description !== undefined], ["system_channel", current.system_channel !== undefined], ["afk_channel", current.afk_channel !== undefined], ["verification_level", current.verification_level !== undefined], ["default_notifications", current.default_notifications !== undefined])}`,
    }),
  );
}

export function auditEntries(input: { readonly row: { readonly message_id: string; readonly requester_id: string }; readonly plan: DiscordAdminPlan; readonly undo: boolean; readonly failure?: AuditCode | undefined }): Effect.Effect<AuditBatchEntries, D1Failed, AuditOutboxStore> {
  return Effect.gen(function* () {
    const store = yield* AuditOutboxStore;
    const { row, plan } = input;
    const kind: AuditKind = input.undo ? "undo" : "change";
    const steps = yield* store.readRequestSteps(row.message_id);
    const undone = input.undo ? new Set(yield* store.readUndoneSteps(row.message_id)) : new Set<number>();

    const entries: AuditEntry[] = [];
    const finished = new Set(steps.filter(item => item.state === "done").map(item => item.step));
    const unfinished = plan.steps.flatMap((_, index) => finished.has(index) ? [] : [index]);
    const stopped = input.undo ? unfinished.at(-1) : unfinished[0];

    for (const [index, step] of plan.steps.entries()) {
      const done = steps.find(item => item.step === index && item.state === "done");
      const common = { requester: row.requester_id, kind, summary: summaryOf(step), operation: `${row.message_id}.${index}`, targets: targetsOf(step, done?.resource_id ?? null) };

      if (done !== undefined) {
        const facts = input.undo ? null : yield* stepFactsEffect(row.message_id, index);
        const result: AuditResult = !input.undo || undone.has(index) ? "applied" : "skipped";
        const code: AuditCode = input.undo ? undone.has(index) ? "undone" : "undo_skipped" : facts === null ? "settings_saved" : appliedCode(step, facts);

        entries.push({ requestId: row.message_id, step: index, kind, result, line: auditLine({ ...common, result, code, undo: facts?.reversible === true }) });
        continue;
      }

      if (input.failure === undefined || index !== stopped) continue;
      const facts = yield* stepFactsEffect(row.message_id, index);
      const result: AuditResult = facts.open > 0 ? "uncertain" : "failed";

      const extra = [facts.applied > 0 ? "Some settings changed first." : "", result === "uncertain" ? "The result is not known. Check Discord." : "", "Later changes did not run."].filter(part => part !== "");
      entries.push({ requestId: row.message_id, step: index, kind, result, line: auditLine({ ...common, result, code: input.failure, extra, undo: !input.undo && facts.reversible }) });
    }

    return { entries, markFailures: input.failure !== undefined && !input.undo };
  });
}

export const DM_NOTE = "Request came from a DM.";

export function undoStepEntry(input: { readonly row: { readonly message_id: string; readonly requester_id: string }; readonly plan: DiscordAdminPlan; readonly step: number; readonly code: AuditCode }): Effect.Effect<AuditEntry, D1Failed, AuditOutboxStore> {
  return Effect.gen(function* () {
    const store = yield* AuditOutboxStore;
    const step = input.plan.steps[input.step];
    const result: AuditResult = (yield* store.hasUndoneStep(input.row.message_id, input.step)) ? "applied" : "skipped";
    const dm = yield* store.isFromDm(input.row.message_id);

    return { requestId: input.row.message_id, step: input.step, kind: "undo", result, line: auditLine({ requester: input.row.requester_id, kind: "undo", summary: step === undefined ? "Undo" : summaryOf(step), result, code: input.code, extra: dm ? [DM_NOTE] : [], operation: `${input.row.message_id}.${input.step}`, targets: step === undefined ? [] : targetsOf(step, null), undo: false }) };
  });
}

export function changeStepEntry(input: { readonly row: { readonly message_id: string; readonly requester_id: string }; readonly plan: DiscordAdminPlan; readonly step: number; readonly resource: string | null }): Effect.Effect<AuditEntry | null, D1Failed, AuditOutboxStore> {
  const step = input.plan.steps[input.step];

  if (step === undefined) return Effect.succeed(null);

  return Effect.gen(function* () {
    const store = yield* AuditOutboxStore;
    const facts = yield* stepFactsEffect(input.row.message_id, input.step);
    const dm = yield* store.isFromDm(input.row.message_id);

    return { requestId: input.row.message_id, step: input.step, kind: "change", result: "applied", line: auditLine({ requester: input.row.requester_id, kind: "change", summary: summaryOf(step), result: "applied", code: appliedCode(step, facts), extra: dm ? [DM_NOTE] : [], operation: `${input.row.message_id}.${input.step}`, targets: targetsOf(step, input.resource), undo: facts.reversible }) };
  });
}

export const replyOf = Effect.fnUntraced(function* (env: AuditEnv, requestId: string): Effect.fn.Return<{ readonly id: string; readonly link: string } | null | "wait", D1Failed, AuditReplyStores> {
  const store = yield* AuditOutboxStore;
  const requests = yield* RequestStore;
  const request = yield* store.readReplyTarget(requestId);

  if (request === null) return null;

  if (yield* requests.isDmChannel(request.channel_id)) return null;
  const posted = request.reply_job_id === null ? null : yield* store.getJob(request.reply_job_id);
  const id = posted?.result_ref?.split(":").at(-1) ?? request.reply_id;

  if (id !== null && id !== undefined && DISCORD_SNOWFLAKE_PATTERN.test(id)) return { id, link: `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${request.channel_id}/${id}` };

  return posted !== null && posted.state !== "failed" ? "wait" : null;
});

function visibleLine(line: string): string {
  return line.split(" | ")
    .filter(part => !/^(?:Code |Operation |Targets \d|Undo not available$)/u.test(part))
    .map(part => part === "Undo available: reply undo" ? "Reply undo to reverse this" : part.replace(/^Targets (?=<)/u, "On: "))
    .join("\n");
}

export const postPending = Effect.fnUntraced(function* (env: AuditEnv, rows: readonly OutboxRow[], link: string | null, now: string): Effect.fn.Return<void, D1Failed, AuditOutboxStore> {
  const channel = env.DISCORD_BOT_LOG_CHANNEL_ID;

  if (channel === undefined || channel === "") return;
  const store = yield* AuditOutboxStore;

  for (const row of rows) {
    const current = row.job_id === null ? null : yield* store.getJob(row.job_id);

    if (current?.state === "done") {
      yield* store.markDelivered(row.id, now);
      continue;
    }

    if (current !== null && current.state !== "failed") continue;
    const attempts = row.attempts + (current === null ? 0 : 1);
    const id = attempts === 0 ? `audit-log:${row.id}` : `audit-log:${row.id}:${attempts}`;
    const details = visibleLine(row.line);
    const content = link === null ? details : `${details}\n${link}`;
    const created = yield* store.createJob({ id, job_key: id, kind: "raid_command_post", payload: JSON.stringify({ channel_id: channel, message: { content, allowed_mentions: { parse: [] } } }), now });
    yield* store.recordJob(row.id, id, attempts);
    const queue = env.JOBS;

    if (queue && (created.created || created.job.state === "created")) {
      yield* Effect.tryPromise({
        try: () => queue.send({ id }),
        catch: () => undefined,
      }).pipe(
        Effect.catch(() => Effect.sync(() => {
          console.warn(JSON.stringify({ event: "audit_outbox_send_failed", id }));
        })),
      );
    }
  }
});

export function pendingFor(requestId: string): Effect.Effect<OutboxRow[], D1Failed, AuditOutboxStore> {
  return Effect.flatMap(AuditOutboxStore, store => store.pendingFor(requestId));
}

const LINK_WAIT_MS = 10 * 60_000;

export function sweepAuditOutbox(env: AuditEnv, now: string): Effect.Effect<void, D1Failed, AuditReplyStores> {
  return Effect.gen(function* () {
    const store = yield* AuditOutboxStore;
    const pending = yield* store.pendingBatch();

    for (const request of new Set(pending.map(row => row.request_id))) {
      const rows = pending.filter(row => row.request_id === request);
      const reply = yield* replyOf(env, request);

      if (reply === "wait" && rows.every(row => Date.parse(now) - Date.parse(row.created_at) < LINK_WAIT_MS)) continue;
      yield* postPending(env, rows, reply === "wait" || reply === null ? null : reply.link, now);
    }
  });
}
