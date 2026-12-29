import { discordFetchWithRetry, officersChannel, type DiscordFetch, DISCORD_API } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { recoverEffectWith, reportDefect } from "./background-failures.ts";
import { logBotEvent, plainName } from "./bot-log.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import type { EventNamespace } from "./events-object.ts";
import { syncRaidRecord } from "./events-raid-record.ts";
import { rankLabel } from "./labels.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { EventRaidStore } from "./stores/event-raid-store.ts";
import { GuildSyncStore, GuildSyncStoreError, snapshotSlot, type DisplayNameUpdate } from "./stores/guild-sync-store.ts";
import { JobsStore } from "./stores/jobs-store.ts";

export interface SyncEnv {
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_OFFICERS_CHANNEL_ID?: string;
  readonly EVENT_OBJECT?: EventNamespace;
}

export interface BulkDiscordMemberUser {
  readonly username?: string | null;
  readonly global_name?: string | null;
}

export interface BulkDiscordMember {
  readonly id: string;
  readonly shownName: string;
  readonly roles?: readonly string[];
  readonly nick?: string | null;
  readonly user?: BulkDiscordMemberUser;
}

interface MutableBulkDiscordMemberUser {
  username?: string | null;
  global_name?: string | null;
}

interface MutableBulkDiscordMember {
  id: string;
  shownName: string;
  roles?: readonly string[];
  nick?: string | null;
  user: BulkDiscordMemberUser;
}

export type GuildSyncServices = GuildSyncStore | BotLogStore | JobsStore | EventRaidStore;

const mapGuildSyncError = (error: D1Failed): D1Failed =>
  error.cause instanceof GuildSyncStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

const withGuildSync = <A>(
  run: (store: GuildSyncStore["Service"]) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, GuildSyncStore> =>
  Effect.flatMap(GuildSyncStore, run).pipe(Effect.mapError(mapGuildSyncError));

const PAGE = 1_000;

const SNOWFLAKE_PATTERN = /^[1-9]\d{0,19}$/u;

const MAX_UINT64 = 18_446_744_073_709_551_615n;

const decodeMemberPageOption = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({
  user: Schema.Struct({
    id: Schema.String.check(Schema.isPattern(SNOWFLAKE_PATTERN)),
    username: Schema.optional(Schema.NullOr(Schema.String)),
    global_name: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  nick: Schema.optional(Schema.NullOr(Schema.String)),
  roles: Schema.optional(Schema.Array(Snowflake)),
})));

export function fetchServerMemberSnapshot(
  env: SyncEnv,
  transport: DiscordFetch,
): Effect.Effect<ReadonlyMap<string, BulkDiscordMember> | null, D1Failed> {
  return Effect.gen(function* () {
    const members = new Map<string, BulkDiscordMember>();
    let after = "0";
    let afterBig = 0n;

    for (;;) {
      const response = yield* discordFetchWithRetry(transport, `${DISCORD_API}/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/members?limit=${PAGE}&after=${after}`, {
        headers: new Headers({ Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }),
      });

      if (!response.ok) return null;
      const body = yield* recoverEffectWith("member_sync_recovery", "parse_member_page", () => null, Effect.tryPromise({ try: () => response.json(), catch: toError }));
      const page = decodeMemberPageOption(body);

      if (Option.isNone(page)) return null;

      let added = 0;

      for (const entry of page.value) {
        const entryId = BigInt(entry.user.id);

        if (entryId <= afterBig || entryId > MAX_UINT64 || members.has(entry.user.id)) return null;

        added += 1;
        const shownName = entry.nick?.trim() || entry.user.global_name || entry.user.username || entry.user.id;
        const user: MutableBulkDiscordMemberUser = {};

        if (entry.user.username !== undefined) user.username = entry.user.username;

        if (entry.user.global_name !== undefined) user.global_name = entry.user.global_name;

        const memberSnapshot: MutableBulkDiscordMember = { id: entry.user.id, shownName, user };

        if (entry.roles !== undefined) memberSnapshot.roles = entry.roles;

        if (entry.nick !== undefined) memberSnapshot.nick = entry.nick;

        members.set(entry.user.id, memberSnapshot);
      }

      const last = page.value.at(-1)?.user.id;

      if (page.value.length < PAGE) {
        return members.size === 0 ? null : members;
      }

      if (last === undefined || added === 0) return null;
      const nextAfter = BigInt(last);

      if (nextAfter <= afterBig) return null;
      after = last;
      afterBig = nextAfter;
    }
  }).pipe(Effect.mapError(cause => new D1Failed({ operation: "member-sync.fetchServerMemberIds", cause })));
}

function persistServerSnapshot(members: ReadonlyMap<string, BulkDiscordMember>, seenAt: number): Effect.Effect<void, D1Failed, GuildSyncStore> {
  const slot = snapshotSlot(seenAt);
  const factsJson = JSON.stringify([...members].map(([id, member]) => ({ id, name: member.shownName })));

  return withGuildSync(store => store.saveServerSnapshot(slot, factsJson));
}

export function serverMemberIds(
  env: SyncEnv,
  transport: DiscordFetch,
): Effect.Effect<ReadonlyMap<string, string> | null, D1Failed, GuildSyncStore> {
  return Effect.gen(function* () {
    const members = yield* fetchServerMemberSnapshot(env, transport);

    if (members === null) return null;
    yield* persistServerSnapshot(members, Date.now());

    return new Map([...members].map(([id, member]) => [id, member.shownName]));
  });
}

function tellOfficers(env: SyncEnv, jobId: string, content: string, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  const channelId = officersChannel(env);

  if (channelId === null) return Effect.succeed(undefined);

  return Effect.gen(function* () {
    const created = yield* Effect.flatMap(JobsStore, store => store.create({ member_id: "member-sync" }, {
      id: jobId,
      job_key: jobId,
      kind: "raid_command_post",
      payload: JSON.stringify({ channel_id: channelId, message: { content, allowed_mentions: { parse: [] } } }),
      now,
    }));

    if (created.created) {
      yield* Effect.tryPromise({
        try: () => env.JOBS.send({ id: created.job.id }),
        catch: cause => new D1Failed({ operation: "member-sync.tellOfficers.send", cause }),
      });
    }
  });
}

function releaseEventPlaces(env: SyncEnv, now: string): Effect.Effect<void, D1Failed, GuildSyncStore | EventRaidStore> {
  const objects = env.EVENT_OBJECT;

  if (objects === undefined) return Effect.succeed(undefined);

  return Effect.gen(function* () {
    const held = yield* withGuildSync(store => store.listHeldDepartedSignups(now));

    for (const { event_id: eventId, member_id: memberId, display_name: displayName } of held) {
      yield* Effect.gen(function* () {
        if (!(yield* withGuildSync(store => store.isDeparted(memberId)))) return;

        const change = yield* Effect.tryPromise({
          try: () => objects.getByName(eventId).signup(memberId, displayName, null, now, [], "departure"),
          catch: cause => new D1Failed({ operation: "member-sync.releaseEventPlaces.signup", cause }),
        });

        if ("error" in change) return;
        yield* syncRaidRecord(change.event, now, undefined, { onlyWithdrawalFor: memberId });
        yield* withGuildSync(store => store.markDepartedSignupOut(now, memberId, eventId, change.event.version));
      }).pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.map(reportDefect("member_sync_release", cause), () => {
        console.warn(JSON.stringify({ event: "member_sync_release", outcome: "retry_pending", eventId }));
      })));
    }
  });
}

export function runMemberSync(
  env: SyncEnv,
  now: string,
  transport: DiscordFetch,
  onRosterChange?: () => void,
  onSnapshot?: (snapshot: ReadonlyMap<string, BulkDiscordMember>) => void,
): Effect.Effect<"member_list_unavailable" | void, D1Failed, GuildSyncServices> {
  return Effect.gen(function* () {
    const present = yield* fetchServerMemberSnapshot(env, transport);

    if (present === null) {
      yield* logBotEvent(`member-check:${now.slice(0, 13)}`, "Member check skipped: Discord did not return the member list.", now);

      return "member_list_unavailable";
    }

    onSnapshot?.(present);
    yield* persistServerSnapshot(present, Date.parse(now));
    yield* withGuildSync(store => store.syncSeenMembers(JSON.stringify([...present.keys()]), now));
    const tracked = yield* withGuildSync(store => store.listTrackedMembers());
    let changed = false;

    yield* Effect.gen(function* () {
      const pendingRenames: DisplayNameUpdate[] = [];

      for (const member of tracked) {
        if (member.left_at === null && !present.has(member.id)) {
          const key = `member-sync:left:${member.id}:${now}`;
          const line = `• ${plainName(member.display_name)} (${rankLabel(member.rank)}) left Discord. Record archived; loot kept.`;

          if (yield* withGuildSync(store => store.archiveDepartedMember(member.id, now, key, line))) changed = true;
        } else if (member.left_at !== null && present.has(member.id)) {
          yield* tellOfficers(env, `member-sync:returned:${member.id}:${member.left_at}`, `${member.display_name} is back in the Discord. They were ${rankLabel(member.rank)}. Restore them with \`/officer members rank\`. Their loot record is still there.`, now);
        } else if (member.left_at === null) {
          const shown = serverName(present.get(member.id)?.shownName);

          if (shown === null) continue;

          if (shown !== member.id && shown !== member.display_name) {
            pendingRenames.push({ memberId: member.id, shown });
          }
        }
      }

      if (pendingRenames.length > 0 && (yield* withGuildSync(store => store.updateDisplayNames(pendingRenames, () => { changed = true; })))) {
        changed = true;
      }
    }).pipe(Effect.ensuring(Effect.sync(() => {
      if (changed) onRosterChange?.();
    })));

    yield* withGuildSync(store => store.closeDepartedReminders(now));
    yield* releaseEventPlaces(env, now);
  });
}

function serverName(shown: string | undefined): string | null {
  const name = (shown ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim().slice(0, 64);

  return name === "" ? null : name;
}
