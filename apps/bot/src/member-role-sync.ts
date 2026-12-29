import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { DiscordFetch } from "@tiger/core/discord";
import { sendDiscordRequest } from "./discord-rest.ts";
import { logBotEvent, logName } from "./bot-log.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { applyMemberRoleOverrides, migrateMemberRoleOverrides } from "./member-role-overrides.ts";
import { memberRoleConfig, type MemberRoleConfig, type MemberRoleSettings } from "./member-roles.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { type D1Failed } from "./stores/d1.ts";
import { RoleStore, type RoleDeliveryRow } from "./stores/role-store.ts";

export type MemberRoleDeliveryOperation =
  | "applyOverrides"
  | "getMember"
  | "addRole"
  | "removeRole"
  | "readMember"
  | "decodeManagedRoles";

export class MemberRoleDeliveryFailed extends Data.TaggedError("MemberRoleDeliveryFailed")<{
  readonly operation: MemberRoleDeliveryOperation;
  readonly cause: unknown;
}> {}

interface RoleSyncEnv extends MemberRoleSettings {
  readonly DISCORD_BOT_TOKEN: string;
}

const decodeMemberOption = Schema.decodeUnknownOption(Schema.Struct({ roles: Schema.Array(Schema.String) }));

const decodeRoleIds = Schema.decodeUnknownSync(Schema.Array(Snowflake));

const reconcileMemberRoles = (
  config: MemberRoleConfig,
  now: string,
): Effect.Effect<void, D1Failed, RoleStore | BotLogStore> =>
  Effect.gen(function* () {
    yield* migrateMemberRoleOverrides(config, now);
    const roleStore = yield* RoleStore;
    yield* roleStore.reconcileMemberRoles(config.key, JSON.stringify(config.ids), now);
  });

const current = (delivery: RoleDeliveryRow, token: string): Effect.Effect<boolean, D1Failed, RoleStore> =>
  Effect.flatMap(RoleStore, store => store.isDeliveryCurrent(delivery.member_id, delivery.revision, token));

export const deliverMemberRoles = (
  env: RoleSyncEnv,
  config: MemberRoleConfig,
  delivery: RoleDeliveryRow,
  token: string,
  transport: DiscordFetch,
  onMutated?: (memberId: string) => void,
): Effect.Effect<string | null, D1Failed | MemberRoleDeliveryFailed, RoleStore> =>
  Effect.gen(function* () {
    const wantedClass = delivery.desired_class === null || !Object.hasOwn(config.classes, delivery.desired_class) ? undefined : config.classes[delivery.desired_class];
    const wantedRaid = delivery.desired_role === null || !Object.hasOwn(config.raids, delivery.desired_role) ? undefined : config.raids[delivery.desired_role];

    if ((delivery.desired_class !== null && wantedClass === undefined) || (delivery.desired_role !== null && wantedRaid === undefined)) return "invalid_character";

    const wanted = yield* Effect.try({
      try: () => {
        const set = new Set([wantedClass, wantedRaid].flatMap(value => value === undefined ? [] : [value]));
        applyMemberRoleOverrides(set, delivery.role_overrides, config.ids);

        return set;
      },
      catch: cause => new MemberRoleDeliveryFailed({ operation: "applyOverrides", cause }),
    });

    const base = `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/members/${encodeURIComponent(delivery.member_id)}`;

    const request = (
      path: string,
      method: "GET" | "PUT" | "DELETE",
      operation: "getMember" | "addRole" | "removeRole",
    ) =>
      sendDiscordRequest(env, transport, method, path).pipe(
        Effect.mapError(cause => new MemberRoleDeliveryFailed({ operation, cause })),
      );

    const response = yield* request(base, "GET", "getMember");

    if (response.redirected || response.type === "opaqueredirect") return `discord_${response.status}`;

    if (response.status === 404) return wanted.size === 0 ? null : "member_not_in_server";

    if (response.status !== 200) return `discord_${response.status}`;

    const body = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: cause => new MemberRoleDeliveryFailed({ operation: "readMember", cause }),
    });

    const member = decodeMemberOption(body);

    if (Option.isNone(member)) return "invalid_discord_member";
    const held = new Set(member.value.roles);

    const managed = yield* Effect.try({
      try: () => decodeRoleIds(JSON.parse(delivery.managed_role_ids)),
      catch: cause => new MemberRoleDeliveryFailed({ operation: "decodeManagedRoles", cause }),
    });

    const changes = [...managed.flatMap(role => held.has(role) && !wanted.has(role) ? [{ role, method: "DELETE" as const }] : []),
      ...[...wanted].flatMap(role => held.has(role) ? [] : [{ role, method: "PUT" as const }])];

    let mutated = false;

    for (const change of changes) {
      if (!(yield* current(delivery, token))) return "changed";

      if (!mutated) {
        mutated = true;
        onMutated?.(delivery.member_id);
      }

      const changed = yield* request(
        `${base}/roles/${encodeURIComponent(change.role)}`,
        change.method,
        change.method === "PUT" ? "addRole" : "removeRole",
      );

      if (changed.redirected || changed.type === "opaqueredirect" || changed.status !== 204) return `discord_${changed.status}`;
    }

    return (yield* current(delivery, token)) ? null : "changed";
  });

export const runMemberRoleSync = (
  env: RoleSyncEnv,
  now: string,
  transport: DiscordFetch,
  memberId: string | null = null,
  onMutated?: (memberId: string) => void,
): Effect.Effect<void, D1Failed, RoleStore | BotLogStore> => {
  const config = memberRoleConfig(env);

  if (config === null) return Effect.void;

  return Effect.gen(function* () {
    yield* reconcileMemberRoles(config, now);
    const roleStore = yield* RoleStore;
    const due = yield* roleStore.listDueDeliveries(now, memberId, 20);

    for (const delivery of due) {
      const token = crypto.randomUUID();
      const leaseUntil = new Date(Date.now() + 10 * 60_000).toISOString();
      const claimed = yield* roleStore.claimDelivery(delivery.member_id, delivery.revision, token, leaseUntil, now);

      if (!claimed) continue;

      const error = yield* deliverMemberRoles(env, config, delivery, token, transport, onMutated).pipe(
        Effect.catchTag("MemberRoleDeliveryFailed", () => Effect.succeed<string | null>("request_failed")),
      );

      const retryAt = new Date(Date.parse(now) + Math.min(60, 5 * 2 ** Math.min(delivery.attempts, 4)) * 60_000).toISOString();

      yield* roleStore.finishDelivery({
        memberId: delivery.member_id,
        revision: delivery.revision,
        error,
        retryAt,
        now,
        token,
      });

      if (error === "invalid_character" || error === "member_not_in_server" || /^discord_4\d\d$/u.test(error ?? "") && error !== "discord_429" && error !== "discord_408") {
        const reason = Match.value(error).pipe(
          Match.when("invalid_character", () => "unknown class or role"),
          Match.when("member_not_in_server", () => "not in server"),
          Match.orElse(() => "Discord refused"),
        );

        yield* logBotEvent(`role-sync:${delivery.member_id}:${delivery.revision}`, `Roles not set: ${yield* logName(delivery.member_id)} (${reason}).`, now);
      }
    }
  });
};
