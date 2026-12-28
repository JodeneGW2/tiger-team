import * as Effect from "effect/Effect";
import { officersChannel } from "@tiger/core/discord";
import { failureCode } from "./background-failures.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { MemberKeyStore, MemberKeyStoreError, type FlagNoticeGroup } from "./stores/member-key-store.ts";
import { RosterNameStore, RosterNameStoreError } from "./stores/roster-name-store.ts";

export type GuildRosterStores = MemberKeyStore | RosterNameStore | JobsStore;

const mapRosterError = (error: D1Failed): D1Failed =>
  error.cause instanceof MemberKeyStoreError || error.cause instanceof RosterNameStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

const BATCH = 5;

const LIST_LIMIT = 15;

export interface GuildRosterEnv {
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_OFFICERS_CHANNEL_ID?: string;
}

const actor = { member_id: "guild-roster" } as const;

function lines(group: FlagNoticeGroup): string {
  return group.flags.map(flag => `• ${flag.member}${flag.names.length === 0 ? "" : ` (${flag.names.join(", ")})`}`).join("\n");
}

function pages(group: FlagNoticeGroup): FlagNoticeGroup[] {
  const result: FlagNoticeGroup[] = [];
  let flags: FlagNoticeGroup["flags"] = [];

  for (const flag of group.flags) {
    const next = { eventId: group.eventId, flags: [...flags, flag] };

    if (flags.length && (flags.length >= LIST_LIMIT || openedNotice(next).length > 1950)) {
      result.push({ eventId: group.eventId, flags });
      flags = [];
    }

    flags = [...flags, flag];
  }

  if (flags.length) result.push({ eventId: group.eventId, flags });

  return result;
}

export function openedNotice(group: FlagNoticeGroup): string {
  const one = group.flags.length === 1;

  return [
    `Guild roster check. ${one ? "This member is" : "These members are"} in Discord, but none of their linked characters was on the in-game guild roster at the last officer scan:`,
    lines(group),
    "To check: open the guild window in game, tick Show Offline Members and search the names. A renamed or unlinked character shows up here too. If they are on the roster, this clears itself at the next scan. If they left the guild, you decide what happens next. I changed nothing.",
  ].join("\n");
}

export function clearedNotice(group: FlagNoticeGroup): string {
  return `Back on the guild roster, so the check is closed:\n${lines(group)}`;
}

const post = (
  env: Omit<GuildRosterEnv, "DB">,
  channel: string,
  key: string,
  content: string,
  now: string,
): Effect.Effect<void, D1Failed, JobsStore> =>
  Effect.gen(function* () {
    const jobs = yield* JobsStore;

    const created = yield* jobs.create(actor, {
      id: key,
      job_key: key,
      kind: "raid_command_post",
      payload: JSON.stringify({ channel_id: channel, message: { content, allowed_mentions: { parse: [] } } }),
      now,
    });

    if (created.created || created.job.state === "created") yield* tryD1("guild-roster.sendJob", () => env.JOBS.send({ id: key }));
  });

export const announceGuildRoster = (
  env: Omit<GuildRosterEnv, "DB">,
  now: string,
): Effect.Effect<void, D1Failed, GuildRosterStores> => {
  const channel = officersChannel(env);

  if (channel === null) return Effect.void;

  return Effect.gen(function* () {
    const memberKeys = yield* MemberKeyStore;

    for (const kind of ["open", "clear"] as const) {
      const groups = yield* (kind === "open" ? memberKeys.listFlagsToAnnounce() : memberKeys.listFlagsToClear()).pipe(Effect.mapError(mapRosterError));

      for (const group of groups) {
        for (const page of pages(group)) {
          const key = `guild-roster:${kind}:${group.eventId}:${page.flags[0]?.flagId}`;

          yield* post(env, channel, key, kind === "open" ? openedNotice(page) : clearedNotice(page), now);
          yield* memberKeys.markFlagsAnnounced(kind, page.flags.map(flag => flag.flagId), now).pipe(Effect.mapError(mapRosterError));
        }
      }
    }
  });
};

export const processGuildRosters = (
  env: Omit<GuildRosterEnv, "DB">,
  now: string,
): Effect.Effect<void, never, GuildRosterStores> =>
  Effect.gen(function* () {
    const memberKeys = yield* MemberKeyStore;
    const rosterNames = yield* RosterNameStore;
    const pending = yield* memberKeys.listPendingGuildRosters(now, BATCH).pipe(Effect.mapError(mapRosterError));

    for (const item of pending) {
      const result = yield* memberKeys.applyGuildRoster({ ...item, now }).pipe(Effect.mapError(mapRosterError));

      if (result.outcome !== "applied") yield* memberKeys.recordGuildRosterOutcome(item.eventId, result.outcome, now).pipe(Effect.mapError(mapRosterError));
    }

    const pendingEventId = yield* memberKeys.readPendingReconciledEventId();

    if (pendingEventId !== null) {
      const checked = yield* rosterNames.reconcileRosterNames(now).pipe(Effect.mapError(mapRosterError));

      if (checked !== pendingEventId) return;
      yield* memberKeys.markReconciledEventId(checked);
    }

    yield* announceGuildRoster(env, now);
  }).pipe(
    Effect.catch(failure => Effect.sync(() => {
      console.error(JSON.stringify({ event: "guild_roster", outcome: "failure", error: failureCode(failure.cause) }));
    })),
  );
