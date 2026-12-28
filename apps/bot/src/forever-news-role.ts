import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import type { DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import { D1Failed } from "./stores/d1.ts";
import { SettingsStore } from "./stores/settings-store.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { commandReply, signCommandId, verifyCommandId, type CommandComponentInput, type CommandContext } from "./command-context.ts";
import { sendDiscordRequest } from "./discord-rest.ts";
import { dieOnLeaseStop } from "./lease-stop.ts";
import { readSetting, writeSetting } from "./maintenance-post.ts";

export interface NewsPingOutcome {
  readonly outcome: "saved" | "unchanged" | "failed";
  readonly message: string;
}

export const NEWS_ROLE_NAME = "Forever News";

export const NEWS_ROLE_SETTING = "forever_news_role_id";

const SCOPE = "news";

const decodeSnowflakeOption = Schema.decodeUnknownOption(Snowflake);

const rolesSchema = Schema.Array(looseStruct({ id: Snowflake, name: Schema.String }));

const decodeRoles = Schema.decodeUnknownSync(rolesSchema);

const memberSchema = Schema.Struct({ roles: Schema.Array(Snowflake) });

const decodeMember = Schema.decodeUnknownSync(memberSchema);

interface NewsRoleEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID?: string;
  readonly FORM_SECRET?: string;
}

const newsJson = (response: Response): Effect.Effect<unknown, Error> => Effect.tryPromise({ try: () => response.json(), catch: toError });

const savedRoleId = (): Effect.Effect<string | null, D1Failed, SettingsStore> =>
  readSetting(NEWS_ROLE_SETTING).pipe(Effect.map(value => Option.getOrNull(decodeSnowflakeOption(value))));

export const findNewsRole = <R>(
  env: NewsRoleEnv,
  transport: DiscordFetch<R>,
  now: string,
): Effect.Effect<string | null, D1Failed, SettingsStore | R> => {
  const guild = env.DISCORD_GUILD_ID;

  if (guild === undefined || guild === "") return Effect.succeed(null);

  return Effect.gen(function* () {
    const roles = yield* sendDiscordRequest(env, transport, "GET", `/guilds/${encodeURIComponent(guild)}/roles`).pipe(
      Effect.flatMap(response => !response.ok || response.redirected
        ? Effect.fail(new Error(`Forever news could not read the roles: ${response.status}`))
        : Effect.flatMap(newsJson(response), body => Effect.try({ try: () => decodeRoles(body), catch: toError }))),
      Effect.mapError(cause => new D1Failed({ operation: "forever-news.readRoles", cause })),
    );

    const saved = yield* savedRoleId();

    if (saved !== null && roles.some(role => role.id === saved)) return saved;
    const named = roles.find(role => role.name === NEWS_ROLE_NAME);

    if (named === undefined) {
      console.warn(JSON.stringify({ event: "forever_news_role", outcome: "missing" }));

      return null;
    }

    yield* writeSetting(NEWS_ROLE_SETTING, named.id, now);

    return named.id;
  });
};

export function newsButtonId(secret: string): Promise<string> {
  return signCommandId(SCOPE, "toggle", "daily", secret);
}

export const changeNewsPing = <R>(
  env: NewsRoleEnv,
  transport: DiscordFetch<R>,
  actorId: string,
  now: string,
  want: "toggle" | "on" | "off",
): Effect.Effect<NewsPingOutcome, D1Failed, SettingsStore | R> => {
  const guild = env.DISCORD_GUILD_ID;

  if (guild === undefined || guild === "") {
    return Effect.succeed({ outcome: "failed", message: "The news ping doesn't work from here." });
  }

  return Effect.gen(function* () {
    const role = yield* findNewsRole(env, transport, now);

    if (role === null) return { outcome: "failed" as const, message: "The news ping isn't set up yet. Ask an officer." };
    const base = `/guilds/${encodeURIComponent(guild)}/members/${encodeURIComponent(actorId)}`;
    const member = yield* sendDiscordRequest(env, transport, "GET", base);

    if (!member.ok) return { outcome: "failed" as const, message: "I couldn't look you up. Try again in a minute." };
    const has = (yield* Effect.flatMap(newsJson(member), body => Effect.try({ try: () => decodeMember(body), catch: toError }))).roles.includes(role);

    if (want === "on" && has) return { outcome: "unchanged" as const, message: "You're in already. I'll ping you with the daily Forever news." };

    if (want === "off" && !has) return { outcome: "unchanged" as const, message: "You're not in the news ping, so nothing changed." };
    const changed = yield* sendDiscordRequest(env, transport, has ? "DELETE" : "PUT", `${base}/roles/${encodeURIComponent(role)}`);

    if (!changed.ok && !(has && changed.status === 404)) {
      return { outcome: "failed" as const, message: "That didn't go through. Try again in a minute." };
    }

    return {
      outcome: "saved" as const,
      message: has ? "Done. No more daily news pings for you." : "You're in. I'll ping you with the daily Forever news.",
    };
  }).pipe(
    dieOnLeaseStop,
    Effect.catch(() => Effect.succeed({ outcome: "failed" as const, message: "That didn't go through. Try again in a minute." })),
  );
};

export async function prepareNewsComponent(
  input: CommandComponentInput,
  ctx: Pick<CommandContext, "now" | "transport"> & { readonly env: NewsRoleEnv & { readonly FORM_SECRET: string } },
): Promise<Effect.Effect<Response | null, D1Failed, SettingsStore>> {
  const verified = await verifyCommandId(input.customId, ctx.env.FORM_SECRET);

  if (verified === null || verified.scope !== SCOPE || verified.action !== "toggle") return Effect.succeed(null);

  if (input.type !== 3) return Effect.succeed(commandReply("The news ping doesn't work from here."));

  return Effect.map(changeNewsPing(ctx.env, ctx.transport, input.actorId, ctx.now, "toggle"), result => commandReply(result.message));
}
