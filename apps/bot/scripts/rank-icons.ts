import { fileURLToPath } from "node:url";
import * as Schema from "effect/Schema";
import { PROD_VARS } from "../prod-vars.ts";
import { connectAsBot, decodeMember, oneRole, iconImage, snowflake } from "./discord-script.ts";

const roleSchema = Schema.Struct({ id: snowflake, name: Schema.String, position: Schema.Finite, managed: Schema.Boolean, icon: Schema.optional(Schema.NullOr(Schema.String)) });

const decodeGuildInfo = Schema.decodeUnknownSync(Schema.Struct({ features: Schema.Array(Schema.String) }));

const decodeRoles = Schema.decodeUnknownSync(Schema.Array(roleSchema));

export const RANK_ICONS: ReadonlyMap<string, string> = new Map([
  ["GM", "gm"],
  ["Tiger Team", "bot"],
  ["Officer", "officer"],
  ["Raider", "raider"],
  ["Trial", "trial"],
  ["Reserve", "reserve"],
  ["Member", "member"],
  ["Founding Member", "founding"],
]);

export interface RankIconOptions {
  readonly guildId: string;
  readonly applicationId: string;
  readonly mode: "check" | "apply";
  readonly force: boolean;
  readonly iconDirectory: string;
}

export interface RankIconReport {
  readonly changes: readonly string[];
  readonly byHand: readonly string[];
  readonly missing: readonly string[];
  readonly withIcon: readonly string[];
}

export async function setRankIcons(options: RankIconOptions, transport: typeof fetch): Promise<RankIconReport> {
  const request = await connectAsBot<{ readonly icon: string }, "PATCH">(options, transport);
  const guild = `/guilds/${options.guildId}`;
  const guildInfo = decodeGuildInfo(await (await request(guild, "GET")).json());

  if (!guildInfo.features.includes("ROLE_ICONS")) throw new Error("The server has no role icons; it needs boost level 2.");
  const roles = decodeRoles(await (await request(`${guild}/roles`, "GET")).json());
  const member = decodeMember(await (await request(`${guild}/members/${options.applicationId}`, "GET")).json());
  const held = new Set(member.roles);
  const top = Math.max(0, ...roles.filter(role => held.has(role.id)).map(role => role.position));
  const changes: string[] = [];
  const byHand: string[] = [];
  const missing: string[] = [];
  const withIcon: string[] = [];

  for (const [name, code] of RANK_ICONS) {
    const role = oneRole(roles, name);
    const image = await iconImage(options.iconDirectory, code);

    if (image === null) {
      missing.push(`${code}.png`);
      continue;
    }

    const hasIcon = (role.icon ?? null) !== null;

    if (hasIcon) withIcon.push(name);

    if (hasIcon && !options.force) continue;

    if (role.managed || role.position >= top) {
      byHand.push(name);
      continue;
    }

    changes.push(`Upload role icon: ${name}`);

    if (options.mode === "apply") {
      await request(`${guild}/roles/${role.id}`, "PATCH", { icon: image });

      if (!hasIcon) withIcon.push(name);
    }
  }

  return { changes, byHand, missing, withIcon };
}

if (import.meta.main) {
  try {
    const report = await setRankIcons({
      guildId: PROD_VARS.DISCORD_GUILD_ID,
      applicationId: PROD_VARS.DISCORD_APPLICATION_ID,
      mode: process.argv.includes("--apply") ? "apply" : "check",
      force: process.argv.includes("--force"),
      iconDirectory: fileURLToPath(new URL("../assets/rank-icons/", import.meta.url)),
    }, fetch);

    console.log(JSON.stringify(report, null, 2));
  } catch {
    console.error("The rank icon check failed.");
    process.exitCode = 1;
  }
}
