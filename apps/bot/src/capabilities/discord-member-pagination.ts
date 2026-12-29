import { DISCORD_SNOWFLAKE_PATTERN } from "@tiger/core/discord-id";

export const MEMBER_PAGE_SIZE = 1_000;

export const MEMBER_PAGE_LIMIT = 10;

export const MEMBER_NAME_LIMIT = 10;

export function guildMembersPagePath(guildId: string, after: string): string {
  return `/guilds/${guildId}/members?limit=${MEMBER_PAGE_SIZE}&after=${after}`;
}

export type MemberPageAdvance =
  | { readonly done: true }
  | { readonly done: false; readonly nextAfter: string }
  | { readonly stalled: true };

export function nextMemberAfter<T extends { readonly user: { readonly id: string } }>(
  page: readonly T[],
  after: string,
): MemberPageAdvance {
  if (page.length < MEMBER_PAGE_SIZE) return { done: true };
  const last = page.at(-1)?.user.id;

  if (last === undefined || !DISCORD_SNOWFLAKE_PATTERN.test(last) || (after !== "0" && !DISCORD_SNOWFLAKE_PATTERN.test(after))) return { stalled: true };

  return BigInt(last) > BigInt(after) ? { done: false, nextAfter: last } : { stalled: true };
}
