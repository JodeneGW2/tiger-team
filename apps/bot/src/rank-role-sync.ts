import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { SETTABLE_RANKS, type SettableRank } from "./stores/rank-policy.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import { sendDiscordRequest } from "./discord-rest.ts";
import { toError } from "@tiger/core/error";
import { rankLabel } from "./labels.ts";
import { D1Failed } from "./stores/d1.ts";
import { roleShowsOfficer } from "./rank-notice.ts";

export interface RankRoleEnv {
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_RANK_ROLE_IDS?: string;
  readonly DISCORD_GM_ROLE_ID?: string;
}

export type RankRoleKey = SettableRank | "founding";

export function desiredRankRoles(map: ReadonlyMap<RankRoleKey, string>, rank: RankRoleKey | "gm", founding: boolean, gmRole?: string): ReadonlySet<string> {
  const wanted = new Set<string>();
  const rankRole = rank === "gm" ? gmRole : map.get(rank);

  if (rankRole !== undefined) wanted.add(rankRole);

  if (founding) {
    const role = map.get("founding");

    if (role !== undefined) wanted.add(role);
  }

  return wanted;
}

const rankRoleMapSchema = Schema.Record(Schema.String, Snowflake);

const decodeRankRoleMapOption = Schema.decodeUnknownOption(rankRoleMapSchema);

export function rankRoleMap(env: RankRoleEnv): ReadonlyMap<RankRoleKey, string> | null {
  if (env.DISCORD_RANK_ROLE_IDS === undefined || env.DISCORD_RANK_ROLE_IDS.length === 0) return null;

  let parsed: Readonly<Record<string, string>>;

  try {
    const read = decodeRankRoleMapOption(JSON.parse(env.DISCORD_RANK_ROLE_IDS));

    if (Option.isNone(read)) return null;

    parsed = read.value;
  } catch {
    return null;
  }

  const map = new Map<RankRoleKey, string>();

  for (const rank of [...SETTABLE_RANKS, "founding"] as const) {
    const roleId = parsed[rank];

    if (roleId === undefined) return null;

    map.set(rank, roleId);
  }

  return map;
}

const decodeVisibilityRoles = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, permissions: Schema.String })));

export function syncRankRoles<R>(env: RankRoleEnv, memberId: string, rank: RankRoleKey | "gm", transport: DiscordFetch<R>, founding = false): Effect.Effect<boolean, D1Failed, R> {
  const map = rankRoleMap(env);
  const rankRole = rank === "gm" ? undefined : map?.get(rank);
  const foundingRole = map?.get("founding");

  if (map === null || foundingRole === undefined || (rank !== "gm" && rankRole === undefined)) return Effect.succeed(false);
  const wanted = desiredRankRoles(map, rank, founding);
  const base = `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/members/${encodeURIComponent(memberId)}/roles`;

  const send = (role: string, method: "PUT" | "DELETE") =>
    sendDiscordRequest(env, transport, method, `${base}/${encodeURIComponent(role)}`);

  return Effect.gen(function* () {
    for (const role of wanted) {
      const add = yield* send(role, "PUT");

      if (!add.ok || add.redirected) return yield* Effect.fail(new Error("The Discord role could not be added"));
    }

    for (const role of map.values()) {
      if (wanted.has(role)) continue;
      const removed = yield* send(role, "DELETE");

      if (!removed.ok && removed.status !== 404) return yield* Effect.fail(new Error("A Discord role could not be removed"));
    }

    return true;
  }).pipe(Effect.mapError(cause => new D1Failed({ operation: "rank-role-sync.syncRankRoles", cause })));
}

export function officerVisibilityText(env: RankRoleEnv, rank: SettableRank, transport: DiscordFetch): Effect.Effect<string> {
  const roleId = rankRoleMap(env)?.get(rank);

  if (roleId === undefined) return Effect.succeed("");

  return sendDiscordRequest(env, transport, "GET", `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/roles`).pipe(
    Effect.flatMap(response => Effect.tryPromise({ try: async () => decodeVisibilityRoles(await response.json()), catch: toError })),
    Effect.map(roles => {
      const role = roles.find(candidate => candidate.id === roleId);

      return role === undefined || roleShowsOfficer(role.permissions)
        ? ""
        : ` Their ${rankLabel(rank)} role cannot see \`/officer\` yet: give it Manage Events in Server Settings > Roles.`;
    }),
    Effect.catch(() => Effect.succeed("")),
  );
}
