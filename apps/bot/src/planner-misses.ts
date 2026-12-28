import * as Effect from "effect/Effect";
import { D1Failed } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { PlannerStore } from "./stores/planner-store.ts";
import { commandReply, signCommandId, verifyCommandId, type CommandComponentInput, type CommandContext } from "./command-context.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { discordAdminPlanSchema, readCallerServer } from "./discord-admin-plan.ts";
import { recoverEffectWith } from "./background-failures.ts";
import type { RequestEnv } from "./bot-requests.ts";

const decodePlanOption = Schema.decodeUnknownOption(discordAdminPlanSchema, strictFields);

export type PlannerMissStores = JobsStore | PlannerStore;

export function missWeek(now: string) {
  const end = new Date(now);
  end.setUTCHours(0, 0, 0, 0);
  end.setUTCDate(end.getUTCDate() - (end.getUTCDay() + 6) % 7);

  return { start: new Date(end.getTime() - 7 * 86_400_000).toISOString(), end: end.toISOString() };
}

export function runPlannerMissSummary(
  env: RequestEnv & { readonly DISCORD_BOT_LOG_CHANNEL_ID?: string },
  now: string,
): Effect.Effect<void, D1Failed, PlannerMissStores> {
  if (!env.JOBS || !env.DISCORD_BOT_LOG_CHANNEL_ID) return Effect.void;
  const jobsQueue = env.JOBS;
  const logChannelId = env.DISCORD_BOT_LOG_CHANNEL_ID;
  const week = missWeek(now);

  return Effect.gen(function* () {
    const rows = yield* Effect.flatMap(PlannerStore, store => store.listMissedRequests(week.start, week.end));
    const jobs = yield* JobsStore;

    for (const row of rows) {
      const id = `bot-miss:${week.end.slice(0, 10)}:${row.message_id}`;
      const reason = /^[a-z_]{1,48}$/u.test(row.reason ?? "") ? row.reason : "see request";

      const content = [`- Week: ${week.start.slice(0, 10)} to ${week.end.slice(0, 10)}`,
        `- Request: https://discord.com/channels/${env.DISCORD_GUILD_ID}/${row.channel_id}/${row.message_id}`,
        `- Result: ${row.reason === "needs_clarification" ? "asked" : row.state} | ${reason}`,
        `- End: ${row.final_state ?? "open"}`].join("\n");

      const customId = yield* Effect.tryPromise({
        try: () => signCommandId("miss", "sample", row.message_id, env.FORM_SECRET),
        catch: cause => new D1Failed({ operation: "planner-misses.signCommandId", cause }),
      });

      const created = yield* jobs.create({ member_id: "bot-misses" }, { id, job_key: id, kind: "raid_command_post", now,
        payload: JSON.stringify({ channel_id: logChannelId, message: { content, allowed_mentions: { parse: [] }, components: [{ type: 1, components: [{ type: 2, style: 2, label: "Add regression sample", custom_id: customId }] }] } }),
      });

      if (created.created || created.job.state === "created") {
        yield* Effect.tryPromise({
          try: () => jobsQueue.send({ id }),
          catch: cause => new D1Failed({ operation: "planner-misses.send", cause }),
        });
      }
    }
  });
}

const saveVerifiedPlannerMiss = (
  reference: string,
  input: CommandComponentInput,
  context: CommandContext,
): Effect.Effect<Response, D1Failed, PlannerStore> =>
  Effect.gen(function* () {
    const planner = yield* PlannerStore;

    if (!(yield* planner.isActiveOfficer(input.actorId))) return commandReply("Only an officer or the GM can add a regression sample in the bot log.");

    const row = yield* planner.readMissRequest(reference);

    if (!row) return commandReply("That request is missing.");

    const server = yield* recoverEffectWith("planner_misses_recovery", "read_caller_server", () => null, readCallerServer(context.env, context.transport, input.actorId, 1024n | 65536n));

    if (server === null) return commandReply("I could not check your access to that request. Try again.");

    if (!server.channels.some(channel => channel.id === row.channel_id)) return commandReply("You cannot read that request's channel.");

    const plan = row.operation
      ? yield* Effect.try({
        try: () => decodePlanOption(JSON.parse(row.operation ?? "")),
        catch: cause => new D1Failed({ operation: "planner-misses.decodePlan", cause }),
      })
      : Option.none();

    const gateReasons = ["unsafe_or_unclear", "out_of_scope", "officer_required", "code_change_unavailable", "not_on_roster"];
    const refusal = row.reason?.replace(/^discord_admin_reason:/u, "") ?? "";
    const pattern = refusal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

    const sample = gateReasons.includes(row.reason ?? "")
      ? { label: `saved-${reference}`, text: row.request_text, expect: "gate", verdict: row.reason === "officer_required" ? "discord_admin" : row.reason === "code_change_unavailable" || row.reason === "not_on_roster" ? "code_change" : row.reason }
      : Option.isSome(plan)
      ? { label: `saved-${reference}`, text: row.final_text ?? row.request_text, expect: "plan", operations: plan.value.steps.map(step => ({ kind: step.operation.kind, fields: step.operation })) }
      : { label: `saved-${reference}`, text: row.request_text, expect: "refuse", reason: row.reason === "needs_clarification" ? undefined : pattern, ask: row.reason === "needs_clarification" ? "[?]" : undefined };

    if (Option.isNone(plan) && row.state === "failed") return commandReply("That request has no checked result. Resolve it before adding a sample.");
    yield* planner.insertRegressionSample(reference, JSON.stringify({ ...sample, requestId: row.resolved_by ?? reference, requesterId: row.requester_id, channelId: row.channel_id }), input.actorId, context.now);

    return commandReply("Regression sample saved.");
  });

export async function preparePlannerMissComponent(
  input: CommandComponentInput,
  context: CommandContext,
): Promise<Effect.Effect<Response, D1Failed, PlannerStore>> {
  const verified = await verifyCommandId(input.customId, context.env.FORM_SECRET);

  if (!verified || verified.scope !== "miss" || verified.action !== "sample") return Effect.succeed(commandReply("That button is not valid."));

  if (input.channelId !== context.env.DISCORD_BOT_LOG_CHANNEL_ID) return Effect.succeed(commandReply("Only an officer or the GM can add a regression sample in the bot log."));

  return saveVerifiedPlannerMiss(verified.reference, input, context);
}
