import { CREW_NAMES, CREWS, type CrewSlug } from "@tiger/core/crews";
import { DiscordRateLimitError, discordFetchWithRetry, type DiscordFetch, DISCORD_API } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { reportDefect } from "./background-failures.ts";
import * as Schema from "effect/Schema";
import { logBotEvent, plainName } from "./bot-log.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { crewLabel, crewRoles, type CrewEnv } from "./crew.ts";
import { decoded, discordFailed } from "./discord-calls.ts";
import { bullets, fitRows } from "./discord-format.ts";
import { KNOWN_DUTIES } from "@tiger/core/duties";
import { SETTABLE_RANKS } from "./stores/rank-policy.ts";
import { dutyLabel, rankLabel } from "./labels.ts";
import { applyMemberRoleOverrides, migrateMemberRoleOverrides } from "./member-role-overrides.ts";
import { memberRoleConfig, MEMBER_ROLE_NAMES, type MemberRoleSettings } from "./member-roles.ts";
import type { BulkDiscordMember } from "./member-sync.ts";
import { desiredRankRoles, rankRoleMap, type RankRoleEnv, type RankRoleKey } from "./rank-role-sync.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { ReconciliationStore, ReconciliationStoreError, type RawReconcileMemberRow } from "./stores/reconciliation-store.ts";
import { RoleStore } from "./stores/role-store.ts";
import { RosterNameStore } from "./stores/roster-name-store.ts";
import { loadNicknameEvidence, stillVerified, verifiedMainName } from "./verified-nickname.ts";
import type { NicknameEvidence } from "./stores/roster-name-store.ts";

interface ReconcileEnv extends MemberRoleSettings, RankRoleEnv, Pick<CrewEnv, "DISCORD_CREW_ROLE_IDS"> {
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_BOT_LOG_CHANNEL_ID?: string;
}

export type ReconcileServices = ReconciliationStore | RoleStore | RosterNameStore | BotLogStore | JobsStore;

const mapReconcileError = (error: D1Failed): D1Failed =>
  error.cause instanceof ReconciliationStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.message) })
    : error;

const withReconcile = <A>(
  run: (store: ReconciliationStore["Service"]) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, ReconciliationStore> =>
  Effect.flatMap(ReconciliationStore, run).pipe(Effect.mapError(mapReconcileError));

const decodeIdOption = Schema.decodeUnknownOption(Snowflake);

const decodeMapOption = Schema.decodeUnknownOption(Schema.Record(Schema.String, Snowflake));

const decodeDutiesOption = Schema.decodeUnknownOption(Schema.Array(Schema.Literals(KNOWN_DUTIES)));

const memberSchema = Schema.Struct({
  id: Schema.String, display_name: Schema.String, rank: Schema.Literals(["gm", "founding", ...SETTABLE_RANKS]),
  founding: Schema.Finite, duties: Schema.String, crew: Schema.NullOr(Schema.Literals(CREWS)),
  class: Schema.NullOr(Schema.String), role: Schema.NullOr(Schema.String), spec: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String), role_overrides: Schema.optional(Schema.String),
});

const decodeMember = Schema.decodeUnknownSync(memberSchema);

const decodeChannelId = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

const decodeRetryAfterOption = Schema.decodeUnknownOption(Schema.Struct({ retry_after: Schema.optional(Schema.Finite) }));

export type ReconcileMember = typeof memberSchema.Type;

export interface ManagedRoles {
  readonly ranks: ReadonlyMap<RankRoleKey, string>;
  readonly gm: string;
  readonly crews: Readonly<Record<CrewSlug, string>> | null;
  readonly duties: Readonly<Record<string, string>>;
  readonly classes: Readonly<Record<string, string>>;
  readonly raids: Readonly<Record<string, string>>;
  readonly ids: ReadonlySet<string>;
  readonly names: ReadonlyMap<string, string>;
}

export function managedRoles(env: ReconcileEnv): ManagedRoles | null {
  const characters = memberRoleConfig(env);
  const ranks = rankRoleMap(env);
  const gm = decodeIdOption(env.DISCORD_GM_ROLE_ID);
  const duties = decodeMapOption(JSON.parse(env.DISCORD_DUTY_ROLE_IDS ?? "{}"));
  const crews = crewRoles(env);

  if (characters === null || ranks === null || Option.isNone(gm) || Option.isNone(duties) || crews.kind === "invalid") return null;
  const crewIds = crews.kind === "on" ? Object.values(crews.roles) : [];
  const ids = [gm.value, ...ranks.values(), ...Object.values(duties.value), ...characters.ids, ...crewIds];

  if (new Set(ids).size !== ids.length || ids.includes(env.DISCORD_GUILD_ID) || Object.keys(duties.value).some(code => !KNOWN_DUTIES.some(duty => duty === code))) return null;
  const names = new Map<string, string>([[gm.value, "GM"]]);

  for (const [code, role] of ranks) names.set(role, rankLabel(code));

  for (const [code, role] of Object.entries(duties.value)) names.set(role, dutyLabel(code));

  if (crews.kind === "on") for (const slug of CREWS) names.set(crews.roles[slug], CREW_NAMES[slug]);

  for (const [code, role] of Object.entries({ ...characters.classes, ...characters.raids })) names.set(role, MEMBER_ROLE_NAMES.get(code) ?? code);

  return { ranks, gm: gm.value, crews: crews.kind === "on" ? crews.roles : null, duties: duties.value, classes: characters.classes, raids: characters.raids, ids: new Set(ids), names };
}

export function desiredManagedRoles(member: ReconcileMember, config: ManagedRoles): ReadonlySet<string> | null {
  const duties = decodeDutiesOption(JSON.parse(member.duties));

  if (Option.isNone(duties)) return null;
  const wanted = new Set(desiredRankRoles(config.ranks, member.rank, member.founding === 1, config.gm));

  for (const duty of duties.value) {
    const role = config.duties[duty];

    if (role === undefined) return null;
    wanted.add(role);
  }

  for (const [code, map] of [[member.class?.trim().toLowerCase() ?? null, config.classes], [member.role, config.raids]] as const) {
    if (code === null) continue;
    const role = Object.hasOwn(map, code) ? map[code] : undefined;

    if (role === undefined) return null;
    wanted.add(role);
  }

  if (config.crews !== null && member.crew !== null) wanted.add(config.crews[member.crew]);
  applyMemberRoleOverrides(wanted, member.role_overrides ?? "[]", [...Object.values(config.classes), ...Object.values(config.raids)]);

  return wanted;
}

export function managedRoleDiff(held: ReadonlySet<string>, wanted: ReadonlySet<string>, managed: ReadonlySet<string>) {
  return {
    added: [...wanted].filter(role => !held.has(role)),
    removed: [...held].filter(role => managed.has(role) && !wanted.has(role)),
  };
}

const LEASE_MS = 240_000;

const CREW_GRACE_MS = 45 * 60_000;

function syncCrewFromDiscord(
  member: ReconcileMember,
  held: readonly string[],
  crews: Readonly<Record<CrewSlug, string>>,
  now: string,
): Effect.Effect<ReconcileMember | null, D1Failed, ReconciliationStore | BotLogStore> {
  return Effect.gen(function* () {
    const heldCrews = CREWS.filter(slug => held.includes(crews[slug]));
    const liveCrew = heldCrews[0] ?? null;

    if (heldCrews.length > 1 || liveCrew === member.crew) return member;
    const cutoff = new Date(Date.parse(now) - CREW_GRACE_MS).toISOString();

    if (yield* withReconcile(store => store.isCrewFresh(member.id, cutoff))) return member;
    const changed = yield* withReconcile(store => store.updateCrewFromDiscord(member.id, liveCrew, member.crew, now));

    if (!changed) return null;
    yield* logBotEvent(`crew-sync:${member.id}:${now}`, `${plainName(member.display_name)} is in ${crewLabel(liveCrew)} now. Set in Discord.`, now);

    return { ...member, crew: liveCrew };
  });
}

class RatePause extends Error {
  readonly retryAt: number;

  constructor(retryAt: number) {
    super("Discord role check will continue after the rate limit");

    this.retryAt = retryAt;
  }
}

interface Correction {
  readonly member: string;
  readonly name: string;
  readonly added: string[];
  readonly removed: string[];
}

const decodeGuildMember = Schema.decodeUnknownSync(Schema.Struct({
  roles: Schema.Array(Snowflake),
  nick: Schema.optional(Schema.NullOr(Schema.String)),
  user: Schema.optional(Schema.Struct({ username: Schema.optional(Schema.NullOr(Schema.String)), global_name: Schema.optional(Schema.NullOr(Schema.String)) })),
}));

function queuePost(env: ReconcileEnv, key: string, channel: string, content: string, now: string): Effect.Effect<void, D1Failed, JobsStore> {
  return Effect.gen(function* () {
    const created = yield* Effect.flatMap(JobsStore, store => store.create({ member_id: "role-reconciliation" }, {
      id: key,
      job_key: key,
      kind: "raid_command_post",
      payload: JSON.stringify({ channel_id: channel, message: { content, allowed_mentions: { parse: [] } } }),
      now,
    }));

    if (created.created) {
      yield* Effect.tryPromise({
        try: () => env.JOBS.send({ id: created.job.id }),
        catch: cause => new D1Failed({ operation: "role-reconciliation.queuePost.send", cause }),
      });
    }
  });
}

type Requester = (path: string, method?: string, body?: Readonly<Record<string, string>>) => Effect.Effect<Response, D1Failed>;

function remindSpec(
  env: ReconcileEnv,
  member: ReconcileMember,
  now: string,
  request: Requester,
): Effect.Effect<void, D1Failed, ReconciliationStore | JobsStore> {
  if (member.class === null || member.spec === null || member.spec.trim() !== "") return Effect.succeed(undefined);

  return Effect.gen(function* () {
    const claimed = yield* withReconcile(store => store.claimSpecReminder(member.id, now));

    if (!claimed) {
      const previous = yield* withReconcile(store => store.readSpecReminderOutcome(member.id));

      if (previous !== "pending") return;
    }

    yield* Effect.gen(function* () {
      const response = yield* request("/users/@me/channels", "POST", { recipient_id: member.id });

      if (!response.ok) {
        yield* withReconcile(store => store.setSpecReminderOutcome(member.id, response.status === 403 ? "closed" : "failed"));

        return;
      }

      const { id: channel } = yield* decoded(decodeChannelId)(response).pipe(discordFailed("role-reconciliation.remindSpec.decode"));

      const content = `Set your spec before the next raid. Run \`/me character set\` with your character name, class, and spec. Use the spec you plan to raid with. Your main is ${member.name ?? member.display_name}.`;

      yield* queuePost(env, `member-spec:${member.id}`, channel, content, now);
      yield* withReconcile(store => store.setSpecReminderOutcome(member.id, "queued"));
    }).pipe(Effect.catch(error => Effect.gen(function* () {
      if (error.cause instanceof RatePause) {
        yield* withReconcile(store => store.deletePendingSpecReminder(member.id));

        return yield* Effect.fail(error);
      }

      yield* withReconcile(store => store.setSpecReminderOutcome(member.id, "failed"));
    })));
  });
}

function setVerifiedNickname(
  member: ReconcileMember,
  target: string,
  base: string,
  now: string,
  stillCurrent: () => Effect.Effect<boolean, D1Failed, ReconciliationStore>,
  request: Requester,
  proof: NicknameEvidence,
): Effect.Effect<void, D1Failed, ReconciliationStore | RosterNameStore> {
  return Effect.gen(function* () {
    const supportsBatch = yield* Effect.map(ReconciliationStore, store => store.supportsBatch);

    if (!supportsBatch) {
      return yield* Effect.fail(new D1Failed({ operation: "role-reconciliation.setVerifiedNickname", cause: new Error("D1 batch is required for a nickname change") }));
    }

    if (!(yield* stillVerified(member.id, target, proof, now)) || !(yield* stillCurrent())) return;
    const response = yield* request(base, "PATCH", { nick: target });
    const refused = response.status === 400 || response.status === 403;

    if (!refused && (!response.ok || response.redirected)) {
      return yield* Effect.fail(new D1Failed({ operation: "role-reconciliation.setVerifiedNickname", cause: new Error("Discord nickname change failed") }));
    }

    yield* withReconcile(store => store.commitVerifiedNickname(refused
      ? {
        outcome: "refused",
        memberId: member.id,
        target,
        logKey: `nickname-refused:${member.id}:${target}`,
        line: `Nickname not set: Discord refused ${plainName(target)} for ${plainName(member.display_name)}.`,
        now,
      }
      : { outcome: "set", memberId: member.id, target, previousDisplayName: member.display_name, now }));
  });
}

export function runRoleReconciliation(
  env: ReconcileEnv,
  now: string,
  transport: DiscordFetch,
  clock: () => number = Date.now,
  bulkMembers?: ReadonlyMap<string, BulkDiscordMember>,
): Effect.Effect<boolean, D1Failed, ReconcileServices> {
  let config: ManagedRoles | null;

  try {
    config = managedRoles(env);
  } catch {
    config = null;
  }

  return Effect.gen(function* () {
    if (config === null) {
      yield* logBotEvent(`role-map:${now.slice(0, 10)}`, "Role fix skipped: the role map is incomplete.", now);

      return true;
    }

    const activeConfig = config;
    const started = clock();
    const slot = Math.floor(Date.parse(now) / 300_000);
    const token = crypto.randomUUID();
    const claimed = yield* withReconcile(store => store.claimReconciliationLease(slot, token, started + LEASE_MS, started));

    if (!claimed) return false;
    yield* migrateMemberRoleOverrides(activeConfig, now);
    const corrections: Correction[] = [];
    let retryAt: number | null = null;
    let blockedUntil = 0;
    let lastRequest = 0;

    const headers = { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" };

    const requestFailed = (method: string, cause: unknown): D1Failed => new D1Failed({ operation: `role-reconciliation.request.${method}`, cause });

    const request: Requester = (path, method = "GET", body) =>
      Effect.gen(function* () {
        if (blockedUntil > clock()) return yield* requestFailed(method, new RatePause(blockedUntil));

        if (clock() - started >= LEASE_MS - 20_000) return yield* requestFailed(method, new RatePause(clock()));
        const delay = Math.max(0, 50 - (clock() - lastRequest));

        if (delay > 0) yield* Effect.sleep(delay);
        lastRequest = clock();

        const response = yield* discordFetchWithRetry(transport, `${DISCORD_API}${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) }, { retryRateLimits: false }).pipe(
          Effect.mapError(cause => requestFailed(method, cause instanceof DiscordRateLimitError ? new RatePause(clock() + cause.retryAfterMs) : cause)),
        );

        if (response.status === 429) {
          const parsed = Option.flatMap(
            yield* Effect.tryPromise({ try: () => response.json(), catch: toError }).pipe(Effect.option),
            decodeRetryAfterOption,
          );

          const seconds = Number((Option.isSome(parsed) ? parsed.value.retry_after : undefined) ?? response.headers.get("retry-after") ?? 1);

          return yield* requestFailed(method, new RatePause(clock() + Math.ceil((Number.isFinite(seconds) && seconds >= 0 ? seconds : 1) * 1_000)));
        }

        if (response.headers.get("x-ratelimit-remaining") === "0") {
          const seconds = Number(response.headers.get("x-ratelimit-reset-after"));

          if (Number.isFinite(seconds) && seconds > 0) blockedUntil = clock() + Math.ceil(seconds * 1_000);
        }

        return response;
      });

    const stillCurrent = (memberId: string, seen: RawReconcileMemberRow): Effect.Effect<boolean, D1Failed, ReconciliationStore> =>
      withReconcile(store => store.readMemberAndRenewLease(memberId, token, clock() + LEASE_MS, clock())).pipe(
        Effect.map(checked => checked.renewed && checked.current !== null && JSON.stringify(checked.current) === JSON.stringify(seen)),
      );

    const fetchLiveMember = (base: string): Effect.Effect<ReturnType<typeof decodeGuildMember> | null, D1Failed> =>
      Effect.gen(function* () {
        const response = yield* request(base);

        if (!response.ok || response.redirected) return null;

        return yield* decoded(decodeGuildMember)(response).pipe(discordFailed("role-reconciliation.decodeGuildMember"));
      });

    let evidence: NicknameEvidence | undefined;

    const body = Effect.gen(function* () {
      const attempts = yield* withReconcile(store => store.readActiveNicknameCooldowns(now));
      const cooldown = new Map(attempts.map(row => [row.member_id, row.nickname]));
      const cursor = yield* withReconcile(store => store.readCursor());
      const rows = yield* withReconcile(store => store.listActiveMembers(cursor));

      for (const raw of rows) {
        let member = yield* Effect.try({
          try: () => decodeMember(raw),
          catch: cause => new D1Failed({ operation: "role-reconciliation.decodeMember", cause }),
        });

        let seen: RawReconcileMemberRow = raw;
        const correction: Correction = { member: member.id, name: member.name ?? member.display_name, added: [], removed: [] };

        const skipped = yield* Effect.gen(function* () {
          const base = `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/members/${encodeURIComponent(member.id)}`;
          const snapshot = bulkMembers?.get(member.id);
          let live: ReturnType<typeof decodeGuildMember> | null;

          if (snapshot?.roles !== undefined) {
            const snapshotRoles = snapshot.roles;
            live = { roles: snapshotRoles, nick: snapshot.nick, user: snapshot.user };

            if (activeConfig.crews !== null) {
              const crews = activeConfig.crews;
              const snapshotCrews = CREWS.filter(slug => snapshotRoles.includes(crews[slug]));
              const snapshotCrew = snapshotCrews[0] ?? null;

              if (snapshotCrews.length <= 1 && snapshotCrew !== member.crew) {
                const cutoff = new Date(Date.parse(now) - CREW_GRACE_MS).toISOString();

                if (!(yield* withReconcile(store => store.isCrewFresh(member.id, cutoff)))) {
                  live = yield* fetchLiveMember(base);
                }
              }
            }
          } else {
            live = yield* fetchLiveMember(base);
          }

          if (live === null) return true;

          const held = live.roles;
          const shown = live.nick?.trim() || live.user?.global_name || live.user?.username || null;
          const mismatch = member.name !== null && member.name !== shown && cooldown.get(member.id) !== member.name;

          if (mismatch && evidence === undefined) evidence = yield* loadNicknameEvidence(now);
          const target = mismatch && evidence ? verifiedMainName(member.id, evidence) : null;

          yield* remindSpec(env, member, now, request);

          if (activeConfig.crews !== null) {
            const crews = activeConfig.crews;
            const synced = yield* syncCrewFromDiscord(member, held, crews, now);

            if (synced === null) return true;

            if (synced.crew !== member.crew) seen = { ...raw, crew: synced.crew };
            member = synced;
          }

          const currentMember = member;

          const wanted = yield* Effect.try({
            try: () => desiredManagedRoles(currentMember, activeConfig),
            catch: cause => new D1Failed({ operation: "role-reconciliation.desiredManagedRoles", cause }),
          });

          if (wanted === null) return true;
          const diff = managedRoleDiff(new Set(held), wanted, activeConfig.ids);

          for (const [method, roles, done] of [["PUT", diff.added, correction.added], ["DELETE", diff.removed, correction.removed]] as const) {
            for (const role of roles) {
              if (!(yield* stillCurrent(currentMember.id, seen))) {
                return yield* Effect.fail(new D1Failed({ operation: "role-reconciliation.stillCurrent", cause: new Error("Member or lease changed") }));
              }

              const changed = yield* request(`${base}/roles/${encodeURIComponent(role)}`, method);

              if (!changed.ok || changed.redirected) {
                return yield* Effect.fail(new D1Failed({ operation: "role-reconciliation.roleChange", cause: new Error("Discord role change failed") }));
              }

              done.push(role);
            }
          }

          if (target !== null && evidence) {
            const proof = evidence;

            yield* Effect.gen(function* () {
              const checkedAt = new Date(clock()).toISOString();
              yield* setVerifiedNickname(currentMember, target, base, checkedAt, () => stillCurrent(currentMember.id, seen), request, proof);
            }).pipe(Effect.catchCause(cause => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
              const found = Cause.findErrorOption(cause);
              const inner = Option.isSome(found) ? found.value.cause : Cause.squash(cause);

              if (inner instanceof RatePause) return Effect.failCause(cause);

              return Effect.map(reportDefect("nickname_update", cause), () => {
                console.warn(JSON.stringify({ event: "nickname_update_failed", member_id: currentMember.id }));
              });
            }));
          }

          return false;
        }).pipe(Effect.catchCause(cause => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          const found = Cause.findErrorOption(cause);
          const inner = Option.isSome(found) ? found.value.cause : Cause.squash(cause);

          if (inner instanceof RatePause) {
            retryAt = inner.retryAt;

            return Effect.succeed(false);
          }

          return Effect.map(reportDefect("role_reconciliation", cause), () => {
            console.warn(JSON.stringify({ event: "role_reconciliation_failed", member_id: member.id }));

            return false;
          });
        }));

        if (skipped) continue;

        if (correction.added.length > 0 || correction.removed.length > 0) {
          corrections.push(correction);
          console.log(JSON.stringify({ event: "role_reconciled", member_id: correction.member, added: correction.added, removed: correction.removed }));
        }

        if (retryAt !== null) break;
        yield* withReconcile(store => store.updateCursor(member.id, token));
      }
    });

    const postCorrections = Effect.gen(function* () {
      if (corrections.length > 0 && env.DISCORD_BOT_LOG_CHANNEL_ID) {
        const names = activeConfig.names;
        const details = corrections.map(row => `${plainName(row.name)} (${[...row.added.map(role => `+${names.get(role) ?? role}`), ...row.removed.map(role => `-${names.get(role) ?? role}`)].join(", ")})`);
        const content = roleSummary(details);

        yield* queuePost(env, `role-reconciled:${slot}`, env.DISCORD_BOT_LOG_CHANNEL_ID, content, now);
      }
    });

    const bodyExit = yield* Effect.exit(body);
    const postExit = yield* Effect.exit(postCorrections);
    const releaseExit = yield* Effect.exit(withReconcile(store => store.releaseLease(retryAt ?? 0, token)));

    if (Exit.isFailure(releaseExit)) return yield* Effect.failCause(releaseExit.cause);

    if (Exit.isFailure(postExit)) return yield* Effect.failCause(postExit.cause);

    if (Exit.isFailure(bodyExit)) return yield* Effect.failCause(bodyExit.cause);

    return retryAt === null;
  });
}

export function roleSummary(details: readonly string[]): string {
  const title = `**Fixed roles for ${details.length} ${details.length === 1 ? "member" : "members"}**`;

  return `${title}\n${fitRows(bullets(details), 1_900 - title.length - 1)}`;
}
