import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DISCORD_SNOWFLAKE_PATTERN } from "@tiger/core/discord-id";
import { createDiscordGlobalLimit, discordFetchWithRetry, withDiscordGlobalLimit } from "@tiger/core/discord";

export const snowflake = Schema.String.check(Schema.isPattern(DISCORD_SNOWFLAKE_PATTERN));

export const bitset = Schema.String.check(Schema.isPattern(/^\d+$/u));

export const overwriteSchema = Schema.Struct({ id: snowflake, type: Schema.Literals([0, 1]), allow: bitset, deny: bitset });

export const decodeMember = Schema.decodeUnknownSync(Schema.Struct({ roles: Schema.Array(snowflake) }));

export function oneRole<T extends { readonly name: string }>(roles: readonly T[], name: string): T {
  const matches = roles.filter(role => role.name === name);
  const [role] = matches;

  if (matches.length !== 1 || !role) throw new Error(`Expected one role named ${name}, found ${matches.length}.`);

  return role;
}

export function table(cell: (text: string) => string, headers: readonly string[], rows: readonly (readonly string[])[]): string {
  return [`| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`, ...rows.map(row => `| ${row.map(cell).join(" | ")} |`)].join("\n");
}

const decodeSnowflake = Schema.decodeUnknownSync(snowflake);

const decodeSelf = Schema.decodeUnknownSync(Schema.Struct({ id: snowflake }));

const decodeErrorCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));

type WriteMethod = "POST" | "PATCH" | "DELETE" | "PUT";

export async function connectAsBot<Body = never, Method extends WriteMethod = never>(
  options: { readonly guildId: string; readonly applicationId: string },
  transport: typeof fetch,
  identityError = "Use the Tiger Team bot's Agent Vault service.",
) {
  decodeSnowflake(options.guildId);
  decodeSnowflake(options.applicationId);
  const discord = withDiscordGlobalLimit(transport, createDiscordGlobalLimit());

  async function request(path: string, method: "GET" | Method = "GET", body?: Body): Promise<Response> {
    const init: RequestInit = { method };

    if (body !== undefined) {
      init.headers = new Headers({ "Content-Type": "application/json" });
      init.body = JSON.stringify(body);
    }

    const response = await Effect.runPromise(discordFetchWithRetry(discord, `https://discord.com/api/v10${path}`, init));

    if (!response.ok || response.redirected) throw new Error(`Discord ${method} failed with HTTP ${response.status}.`);

    return response;
  }

  const self = decodeSelf(await (await request("/users/@me", "GET")).json());

  if (self.id !== options.applicationId) throw new Error(identityError);

  return request;
}

export async function iconImage(directory: string, code: string): Promise<string | null> {
  try {
    const image = await readFile(resolve(directory, `${code}.png`));
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

    if (image.length > 256 * 1024 || !image.subarray(0, 8).equals(signature)) throw new Error(`Supply a PNG of at most 256 KiB: ${code}.png`);

    return `data:image/png;base64,${image.toString("base64")}`;
  } catch (error) {
    const io = decodeErrorCode(error);

    if (Option.isSome(io) && io.value.code === "ENOENT") return null;
    throw error;
  }
}
