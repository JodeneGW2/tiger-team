import * as Schema from "effect/Schema";
import { PROD_VARS } from "../prod-vars.ts";
import { connectAsBot, decodeMember, oneRole, snowflake } from "./discord-script.ts";

const roleSchema = Schema.Struct({ id: snowflake, name: Schema.String, position: Schema.Finite, managed: Schema.Boolean, color: Schema.Int });

const decodeRoles = Schema.decodeUnknownSync(Schema.Array(roleSchema));

export const CLASS_COLORS: ReadonlyMap<string, number> = new Map([
  ["Warrior", 0xc79c6e],
  ["Paladin", 0xf58cba],
  ["Hunter", 0xabd473],
  ["Rogue", 0xfff569],
  ["Priest", 0xffffff],
  ["Shaman", 0x0070de],
  ["Mage", 0x69ccf0],
  ["Warlock", 0x9482c9],
  ["Druid", 0xff7d0a],
]);

export const UNCOLORED_RANKS: readonly string[] = ["GM", "Officer", "Raider", "Trial", "Reserve", "Member", "Founding Member"];

export interface RoleColorOptions {
  readonly guildId: string;
  readonly applicationId: string;
  readonly mode: "check" | "apply";
}

export interface RoleColorReport {
  readonly changes: readonly string[];
  readonly byHand: readonly string[];
  readonly unchanged: readonly string[];
}

export async function setRoleColors(options: RoleColorOptions, transport: typeof fetch): Promise<RoleColorReport> {
  const request = await connectAsBot<{ readonly color: number }, "PATCH">(options, transport);
  const guild = `/guilds/${options.guildId}`;
  const roles = decodeRoles(await (await request(`${guild}/roles`, "GET")).json());
  const member = decodeMember(await (await request(`${guild}/members/${options.applicationId}`, "GET")).json());
  const held = new Set(member.roles);
  const top = Math.max(0, ...roles.filter(role => held.has(role.id)).map(role => role.position));
  const changes: string[] = [];
  const byHand: string[] = [];
  const unchanged: string[] = [];

  const wanted: readonly (readonly [string, number])[] = [...CLASS_COLORS, ...UNCOLORED_RANKS.map((name): readonly [string, number] => [name, 0])];

  for (const [name, color] of wanted) {
    const role = oneRole(roles, name);

    if (role.color === color) {
      unchanged.push(name);
      continue;
    }

    if (role.managed || role.position >= top) {
      byHand.push(name);
      continue;
    }

    changes.push(color === 0 ? `Clear color: ${name}` : `Color ${name}: #${color.toString(16).padStart(6, "0")}`);

    if (options.mode === "apply") await request(`${guild}/roles/${role.id}`, "PATCH", { color });
  }

  return { changes, byHand, unchanged };
}

if (import.meta.main) {
  try {
    const report = await setRoleColors({
      guildId: PROD_VARS.DISCORD_GUILD_ID,
      applicationId: PROD_VARS.DISCORD_APPLICATION_ID,
      mode: process.argv.includes("--apply") ? "apply" : "check",
    }, fetch);

    console.log(JSON.stringify(report, null, 2));
  } catch {
    console.error("The role color check failed.");
    process.exitCode = 1;
  }
}
