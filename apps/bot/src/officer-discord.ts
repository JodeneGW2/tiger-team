import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { toError } from "@tiger/core/error";
import { strictFields } from "@tiger/core/schema";
import { commandReply, type CommandContext, type CommandInput } from "./command-context.ts";
import { approveDiscordAdminPlan, queueApply, type DiscordAdminEnv } from "./discord-admin.ts";
import { levelFlags } from "./access-levels.ts";
import { discordAdminPlanSchema, liveServer, resolveDiscordAdmin, roleBlock, validateCallerAdminStep, validateAdminStep, type DiscordAdminPlan } from "./discord-admin-plan.ts";
import { AdminHttpError, AdminPlanError } from "./discord-admin-http.ts";
import { AdminPlanStore } from "./stores/admin-plan-store.ts";
import { AdminStore } from "./stores/admin-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";

const decodePlan = Schema.decodeUnknownSync(discordAdminPlanSchema, strictFields);

export type OfficerDiscordStores = AdminPlanStore | AdminStore | JobsStore;

export function handleOfficerDiscordCommand(input: CommandInput, ctx: CommandContext): Effect.Effect<Response, D1Failed, OfficerDiscordStores> {
  if (input.channelId === null) return Effect.succeed(commandReply("Use this command in a server channel."));

  return Effect.gen(function* () {
    const officer = yield* Effect.flatMap(AdminStore, store => store.isActiveOfficer(input.actorId));

    if (!officer) return commandReply("Only an active officer or the GM can change Discord.");

    return yield* Effect.gen(function* () {
      const plan = input.path[1] === "access"
        ? yield* accessPlan(ctx.env, ctx.transport, input).pipe(Effect.mapError(cause => new D1Failed({ operation: "officer-discord.accessPlan", cause })))
        : yield* rolePlan(ctx.env, ctx.transport, input);

      for (const step of plan.steps) yield* validateCallerAdminStep(ctx.env, ctx.transport, step, input.actorId, "caller");

      return commandReply(yield* start(ctx.env, input, plan, ctx.now));
    }).pipe(
      Effect.catch(failure => {
        const error = failure.cause;

        if (error instanceof AdminPlanError) return Effect.succeed(commandReply(error.message));

        if (error instanceof AdminHttpError && error.status !== 429 && error.status < 500) return Effect.succeed(commandReply(`${error.plain} Nothing was changed.`));

        return Effect.fail(failure);
      }),
    );
  });
}

const accessPlan = (env: DiscordAdminEnv, transport: DiscordFetch, input: CommandInput): Effect.Effect<DiscordAdminPlan, Error> =>
  Effect.gen(function* () {
    const channelId = String(input.values.get("channel"));
    const roleId = String(input.values.get("role"));
    const level = String(input.values.get("level"));

    if (level !== "see" && level !== "access" && level !== "hide" && level !== "reset") return yield* Effect.fail(new AdminPlanError("Pick a level from the list."));
    const server = yield* liveServer(env, transport);
    const channel = server.channels.find(item => item.id === channelId);
    const role = server.roles.find(item => item.id === roleId);

    if (!channel) return yield* Effect.fail(new AdminPlanError("That channel is not in this server."));

    if (!role) return yield* Effect.fail(new AdminPlanError("That role is not in this server."));
    const blocked = roleBlock(env, role, server.highest);

    if (blocked !== null) return yield* Effect.fail(new AdminPlanError(`I cannot change the ${role.name} role (${blocked}).`));
    const { permissions, mode } = levelFlags(level, channel.type);

    const step = {
      operation: { kind: "channel_permissions" as const, channels: [channel.name], roles: [role.name], members: [], permissions, mode },
      channels: [{ id: channel.id, name: channel.name }],
      roles: [{ id: role.id, name: role.name }],
      members: [],
    };

    yield* validateAdminStep(env, transport, step);

    return yield* Effect.try({ try: () => decodePlan({ kind: "operations", steps: [step] }), catch: toError });
  });

function rolePlan(env: DiscordAdminEnv, transport: DiscordFetch, input: CommandInput): Effect.Effect<DiscordAdminPlan, D1Failed, AdminPlanStore> {
  return resolveDiscordAdmin(env, transport, [{ kind: "role_create", name: String(input.values.get("name")).trim() }], undefined, undefined, false);
}

function start(env: DiscordAdminEnv, input: CommandInput, plan: DiscordAdminPlan, now: string): Effect.Effect<string, D1Failed, OfficerDiscordStores> {
  return Effect.gen(function* () {
    const officer = yield* Effect.flatMap(AdminStore, store => store.isActiveOfficer(input.actorId));

    if (!officer) return "Only an active officer or the GM can change Discord.";

    if (!env.JOBS || !env.FORM_SECRET) return "Discord admin is not configured. Ask the GM to check it.";
    const channelId = String(input.channelId);
    const text = `/${input.path.join(" ")}`;

    yield* Effect.flatMap(AdminStore, store =>
      store.insertOfficerCommandRequest({ messageId: input.id, actorId: input.actorId, channelId, text, now, requestDay: now.slice(0, 10), replyId: `discord-admin:${input.id}` }));
    yield* approveDiscordAdminPlan({ message_id: input.id, requester_id: input.actorId, channel_id: channelId, created_at: now }, plan);
    yield* queueApply(env, input.id, now);

    return "I will make that change and post the result here.";
  });
}
