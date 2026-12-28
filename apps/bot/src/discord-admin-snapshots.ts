import type { StepEffectSnapshotRow } from "./stores/admin-store.ts";
import type { DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import { afterSendFailure, resolveOpenDecision } from "@tiger/core/lifecycle/admin-operation";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { AuditCode } from "./audit-codes.ts";
import type { DiscordAdminEnv } from "./discord-admin.ts";
import { adminDiscord, freshDiscordReads, AdminHttpError, AdminPlanError, assertNoAdministrator } from "./discord-admin-http.ts";
import { FencedWrite, auditReason, beginSending, closeEntry, completeEntry, fencedTransport, prepareEntry, readEntry, refusedByDiscord, reopenEntry, takeEntry, writerHolds } from "./operation-journal.ts";
import { operationId, type JournalEntry, type JournalKey, type JournalWriter } from "./stores/operation-journal-store.ts";
import { D1Failed, d1Failure as failSnapshot } from "./stores/d1.ts";
import { DiscordAdminSnapshotStore, type ColumnValue, type RestoreOwnerTarget } from "./stores/discord-admin-snapshot-store.ts";
import type { OperationJournalStore } from "./stores/operation-journal-store.ts";
import { adminRead, discordFailed } from "./discord-calls.ts";
import { guildMembersPagePath, nextMemberAfter } from "./capabilities/discord-member-pagination.ts";

type SnapshotStores = DiscordAdminSnapshotStore | OperationJournalStore;

const fields = Schema.Record(Schema.String, Schema.Json);

type Fields = typeof fields.Type;

const snapshotSchema = Schema.Struct({
  kind: Schema.Literals(["fields", "overwrite", "roles", "create", "owner", "pin", "irreversible"]),
  path: Schema.String,
  read: Schema.String,
  method: Schema.String,
  before: Schema.NullOr(fields),
  after: fields,
  target: Schema.optional(Schema.String),
  channel: Schema.optional(Schema.Boolean),
  requested: Schema.optional(Schema.Array(Schema.String)),
});

type Snapshot = {
  kind: (typeof snapshotSchema.Type)["kind"];
  path: string;
  read: string;
  method: string;
  before: Fields | null;
  after: Fields;
  target?: string | undefined;
  channel?: boolean | undefined;
  requested?: readonly string[] | undefined;
};

const decodeFields = Schema.decodeUnknownSync(fields);

const decodeFieldsList = Schema.decodeUnknownSync(Schema.Array(fields));

const decodeFieldsOrListOption = Schema.decodeUnknownOption(Schema.Union([fields, Schema.Array(fields)]));

const decodeSnapshotValue = Schema.decodeUnknownSync(snapshotSchema);

const decodeSnapshot = (value: Schema.Json): Snapshot => ({ ...decodeSnapshotValue(value) });

const decodeOverwriteList = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, type: Schema.Json, allow: Schema.Json, deny: Schema.Json })));

const decodeString = Schema.decodeUnknownSync(Schema.String);

const decodeStrings = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const decodeFinite = Schema.decodeUnknownSync(Schema.Finite);

const decodeIdOption = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));

const decodeCharacterId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Int }));

const decodeCharacterFields = Schema.decodeUnknownSync(Schema.Struct({ class: Schema.String, spec: Schema.String, role: Schema.String }));

const decodeCharacterGuard = Schema.decodeUnknownSync(Schema.Struct({ class: Schema.String, role: Schema.String }));

const decodeColumnValue = Schema.decodeUnknownSync(Schema.Union([Schema.String, Schema.Finite, Schema.Null]));

const decodeChannelParents = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ parent_id: Schema.optional(Schema.NullOr(Schema.String)) })));

const decodeActiveThreads = Schema.decodeUnknownSync(Schema.Struct({ threads: Schema.Array(Schema.Struct({ parent_id: Schema.NullOr(Schema.String) })) }));

const decodeArchivedThreads = Schema.decodeUnknownSync(Schema.Struct({ threads: Schema.Array(Schema.Json) }));

const decodeChannelMessages = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String, author: Schema.Struct({ bot: Schema.optional(Schema.Boolean) }) })));

const decodeMemberPage = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ user: Schema.Struct({ id: Schema.String }), roles: Schema.Array(Schema.String) })));

const auditPage = Schema.Struct({ audit_log_entries: Schema.Array(Schema.Struct({ action_type: Schema.Finite, target_id: Schema.optional(Schema.NullOr(Schema.String)), reason: Schema.optional(Schema.String) })) });

const decodeAuditPage = Schema.decodeUnknownSync(auditPage);

const isFieldsArray = (value: Fields | readonly Fields[]): value is readonly Fields[] => Array.isArray(value);

const CREATED_CHANNEL_FIELDS = ["name", "type", "parent_id", "topic", "nsfw", "permission_overwrites"];

const CREATED_ROLE_FIELDS = ["name", "color", "hoist", "mentionable", "permissions"];

function selectFields(source: Fields, keys: readonly string[]): Fields {
  return Object.fromEntries(keys.map(key => [key, key === "permission_overwrites" && source[key]
    ? decodeOverwriteList(source[key]).map(({ id, type, allow, deny }) => ({ id, type, allow, deny })).toSorted((left, right) => left.id.localeCompare(right.id))
    : source[key] ?? null]));
}

function equal(left: Fields | null, right: Fields | null): boolean {
  if (left === null || right === null) return left === right;

  return Object.keys(left).length === Object.keys(right).length && Object.entries(left).every(([key, value]) => (key === "communication_disabled_until" && value !== null && right[key] !== null
    ? Date.parse(decodeString(value)) === Date.parse(decodeString(right[key])) : JSON.stringify(value) === JSON.stringify(right[key])));
}

type SnapshotDiscordEnv = Pick<DiscordAdminEnv, "DISCORD_BOT_TOKEN" | "DISCORD_GUILD_ID">;

function readOwnerSnapshot(saved: Snapshot): Effect.Effect<Fields | null, D1Failed, DiscordAdminSnapshotStore> {
  const target = Match.value(saved.path).pipe(
    Match.when("character", () => ({ kind: "character" as const, id: saved.read, memberId: saved.target ?? "" })),
    Match.when("override", () => ({ kind: "override" as const, memberId: saved.read, roleId: saved.target ?? "" })),
    Match.orElse(() => ({ kind: "member" as const, id: saved.read })),
  );

  return Effect.flatMap(DiscordAdminSnapshotStore, store => store.readOwnerRow(target)).pipe(
    Effect.map(row => row === null ? null : selectFields(row, Object.keys(saved.after))),
  );
}

function readSnapshot<R>(env: SnapshotDiscordEnv, transport: DiscordFetch<R>, saved: Snapshot): Effect.Effect<Fields | null, D1Failed, DiscordAdminSnapshotStore | R> {
  if (saved.kind === "owner") return readOwnerSnapshot(saved);
  const fresh = freshDiscordReads(transport);

  return Effect.gen(function*() {
    let value: Fields;

    if (saved.read.endsWith("/roles")) {
      const roles = yield* adminRead(env, fresh, saved.read, decodeFieldsList).pipe(discordFailed("discord-admin-snapshots.readSnapshot"));

      const role = roles.find(role => role.id === saved.target);

      if (!role) return null;
      value = role;
    } else {
      const fetched = yield* adminRead(env, fresh, saved.read, decodeFields).pipe(
        discordFailed("discord-admin-snapshots.readSnapshot"),
        Effect.catch(error => error.cause instanceof AdminHttpError && error.cause.status === 404 ? Effect.succeed(null) : Effect.fail(error)),
      );

      if (fetched === null) return null;
      value = fetched;
    }

    if (saved.kind === "overwrite") {
      const overwrites = decodeFieldsList(value.permission_overwrites ?? []);
      const held = overwrites.find(item => item.id === saved.target);

      return held ? selectFields(held, ["type", "allow", "deny"]) : null;
    }

    if (saved.kind === "roles") return { has: decodeStrings(value.roles).includes(saved.target ?? "") };

    return selectFields(value, Object.keys(saved.after));
  });
}

function buildSnapshot<R>(env: SnapshotDiscordEnv, transport: DiscordFetch<R>, path: string, method: string, body: Schema.Json | undefined): Effect.Effect<Snapshot, D1Failed, DiscordAdminSnapshotStore | R> {
  const guild = `/guilds/${env.DISCORD_GUILD_ID}`;
  const overwrite = /^\/channels\/(\d+)\/permissions\/(\d+)$/u.exec(path);
  const memberRole = /^(.+\/members\/\d+)\/roles\/(\d+)$/u.exec(path);
  const role = /^(.+\/roles)\/(\d+)$/u.exec(path);
  const pin = /^\/channels\/(\d+)\/messages\/pins\/(\d+)$/u.exec(path);

  return Effect.gen(function*() {
    const saved: Snapshot = { kind: "fields", path, read: path, method, before: null, after: Array.isArray(body) ? {} : decodeFields(body ?? {}) };

    if (method === "POST") {
      saved.kind = "create";
      saved.channel = path.endsWith("/channels");
      const created = saved.channel ? CREATED_CHANNEL_FIELDS : CREATED_ROLE_FIELDS;
      const asked = decodeFields(body ?? {});

      saved.after = selectFields(saved.after, created);
      saved.requested = created.filter(key => key in asked);
    } else if (overwrite) {
      saved.kind = "overwrite";
      saved.read = `/channels/${overwrite[1]}`;
      saved.target = overwrite[2];
    } else if (memberRole) {
      saved.kind = "roles";
      saved.read = memberRole[1] ?? "";
      saved.target = memberRole[2];
      saved.after = { has: method === "PUT" };
    } else if (pin) {
      saved.kind = "pin";
      saved.read = `/channels/${pin[1]}/messages/${pin[2]}`;
      saved.after = { pinned: method === "PUT" };
    } else if (method === "DELETE" || path.includes("/bans/")) saved.kind = "irreversible";
    else if (path === `${guild}/channels`) {
      const move = decodeFieldsList(body)[0];

      if (!move) return yield* Effect.fail(failSnapshot("discord-admin-snapshots.buildSnapshot", new AdminPlanError("The channel move is missing.")));
      saved.read = `/channels/${decodeString(move.id)}`;
      saved.after = selectFields(move, Object.keys(move).filter(key => key !== "id"));
    } else if (role) {
      saved.read = role[1] ?? "";
      saved.target = role[2];
    }

    if (saved.kind !== "create" && saved.kind !== "irreversible") saved.before = yield* readSnapshot(env, transport, saved);

    return saved;
  });
}

function withCreated(saved: Snapshot, path: string, id: string): void {
  saved.target = id;
  saved.read = saved.channel ? `/channels/${id}` : path;
  saved.path = saved.channel ? saved.read : `${path}/${id}`;
}

function savedResponse(saved: Snapshot): Response {
  return saved.method === "POST" ? Response.json({ id: saved.target }) : new Response(null, { status: 204 });
}

const CHANNEL_CREATE = 10;

const ROLE_CREATE = 30;

const findCreated = <R>(env: SnapshotDiscordEnv, transport: DiscordFetch<R>, saved: Snapshot, id: string): Effect.Effect<string | null, Error, R> => {
  const action = saved.channel ? CHANNEL_CREATE : ROLE_CREATE;

  return adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/audit-logs?action_type=${action}&limit=100`, decodeAuditPage).pipe(
    Effect.map(page => {
      const hits = page.audit_log_entries.filter(entry => entry.action_type === action && entry.reason === auditReason(id));

      return hits.length === 1 ? hits[0]?.target_id ?? null : null;
    }),
    Effect.catch(error => error instanceof AdminHttpError && refusedByDiscord(error.status) && error.status !== 429 ? Effect.succeed(null) : Effect.fail(error)),
  );
};

const CHANNEL_CREATE_DEFAULTS: Fields = { topic: null, nsfw: false, parent_id: null };

const ROLE_CREATE_DEFAULTS: Fields = { color: 0, hoist: false, mentionable: false };

function canonical(key: string, value: Schema.Json | undefined): Schema.Json {
  if (key === "topic") return value === "" || value === undefined ? null : value;

  if (key === "nsfw") return value ?? false;

  if (key === "permission_overwrites") return value ?? [];

  return value ?? null;
}

const createdAsSent = <R>(env: SnapshotDiscordEnv, transport: DiscordFetch<R>, saved: Snapshot): Effect.Effect<Fields | null, Error, R> =>
  Effect.gen(function*() {
    const sent = saved.requested;

    if (sent === undefined) return null;
    const defaults = saved.channel ? CHANNEL_CREATE_DEFAULTS : ROLE_CREATE_DEFAULTS;
    const expected: Record<string, Schema.Json> = {};

    for (const key of Object.keys(saved.after)) {
      if (sent.includes(key)) expected[key] = saved.after[key] ?? null;
      else if (key in defaults) expected[key] = defaults[key] ?? null;
      else if (key === "permission_overwrites" && saved.channel && (saved.after.parent_id ?? null) === null) expected[key] = [];
      else if (key === "permissions" && !saved.channel) {
        const roles = yield* adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/roles`, decodeFieldsList);
        const everyone = roles.find(role => role.id === env.DISCORD_GUILD_ID)?.permissions;

        if (everyone === undefined) return null;
        expected[key] = everyone;
      } else return null;
    }

    return expected;
  });

function adoptCreated<R>(env: SnapshotDiscordEnv, transport: DiscordFetch<R>, saved: Snapshot, path: string, id: string): Effect.Effect<void, D1Failed, DiscordAdminSnapshotStore | R> {
  return Effect.gen(function*() {
    withCreated(saved, path, id);
    const live = yield* readSnapshot(env, transport, saved);
    const expected = live === null ? null : yield* createdAsSent(env, transport, saved).pipe(discordFailed("discord-admin-snapshots.createdAsSent"));

    if (live === null || expected === null || Object.entries(expected).some(([key, value]) => JSON.stringify(canonical(key, value)) !== JSON.stringify(canonical(key, live[key])))) {
      saved.kind = "irreversible";

      return;
    }

    saved.after = { ...saved.after, ...live };
  });
}

const UNKNOWN_CREATE = "The create has an unknown result. Check Discord before you try it again.";

const unknownCreate = () => new AdminPlanError(UNKNOWN_CREATE, "unknown_result");

function resolveOpen<R>(env: SnapshotDiscordEnv, transport: DiscordFetch<R>, key: JournalKey, input: { readonly entry: JournalEntry; readonly saved: Snapshot; readonly writer: JournalWriter; readonly path: string }): Effect.Effect<Response | null, D1Failed, SnapshotStores | R> {
  const { entry, saved, writer } = input;
  const now = new Date().toISOString();
  const take = (to: "prepared" | "sending") => takeEntry(key, { from: entry, to, writer, now });

  return Effect.gen(function*() {
    const initial = resolveOpenDecision(entry.state, saved.kind, "unread");

    if (initial === "take_prepared") {
      yield* take("prepared");

      return null;
    }

    const uncertain = (reason: string): Effect.Effect<never, D1Failed, OperationJournalStore> =>
      Effect.gen(function*() {
        yield* take("sending");
        yield* closeEntry(key, { state: "uncertain", fence: writer.token, now });

        return yield* Effect.fail(failSnapshot("discord-admin-snapshots.resolveOpen", new AdminPlanError(reason, "unknown_result")));
      });

    let decision: ReturnType<typeof resolveOpenDecision>;

    if (initial === "probe_create") {
      const created = yield* findCreated(env, transport, saved, operationId(key)).pipe(discordFailed("discord-admin-snapshots.findCreated"));

      if (created === null) {
        decision = resolveOpenDecision(entry.state, saved.kind, "created_missing");
      } else {
        decision = resolveOpenDecision(entry.state, saved.kind, "created_found");

        if (decision === "adopt_and_complete") {
          yield* adoptCreated(env, transport, saved, input.path, created);
          yield* take("sending");
          yield* completeEntry(key, { snapshot: JSON.stringify(saved), fence: writer.token, now });

          return savedResponse(saved);
        }
      }
    } else {
      const current = yield* readSnapshot(env, transport, saved);
      const liveMatch = equal(current, saved.after) ? "matches_after" : equal(current, saved.before) ? "matches_before" : "diverged";
      decision = resolveOpenDecision(entry.state, saved.kind, liveMatch);

      if (decision === "complete_from_live") {
        yield* take("sending");
        yield* completeEntry(key, { snapshot: JSON.stringify(saved), fence: writer.token, now });

        return savedResponse(saved);
      }
    }

    if (decision === "take_prepared") {
      yield* take("prepared");

      return null;
    }

    return yield* uncertain(decision === "mark_uncertain_create" ? UNKNOWN_CREATE : "The target changed during a retry. Ask again.");
  });
}

export function recordedAdminDiscord<R>(env: SnapshotDiscordEnv, transport: DiscordFetch<R>, input: { message: string; index: number; action: number; writer: JournalWriter }, path: string, method: string, body?: Schema.Json): Effect.Effect<Response, D1Failed, SnapshotStores | R> {
  return Effect.gen(function*() {
    const fresh = freshDiscordReads(transport);
    const key: JournalKey = { message: input.message, step: input.index, action: input.action };
    const { writer } = input;
    const prior = yield* readEntry(key);

    if (prior?.state === "applied") return savedResponse(decodeSnapshot(JSON.parse(prior.snapshot)));
    let saved: Snapshot;

    if (prior === null || prior.state === "failed") {
      saved = yield* buildSnapshot(env, fresh, path, method, body);

      if (prior === null) yield* prepareEntry(key, { snapshot: JSON.stringify(saved), writer, now: new Date().toISOString() });
      else yield* takeEntry(key, { from: prior, to: "prepared", snapshot: JSON.stringify(saved), writer, now: new Date().toISOString() });
    } else {
      saved = decodeSnapshot(JSON.parse(prior.snapshot));
      const settled = yield* resolveOpen(env, fresh, key, { entry: prior, saved, writer, path });

      if (settled !== null) return settled;
    }

    yield* Effect.try({ try: () => assertNoAdministrator(body), catch: cause => failSnapshot("discord-admin-snapshots.recordedAdminDiscord", cause) });
    yield* beginSending(key, { writer, now: new Date().toISOString() });
    const sending = fencedTransport(writer, fresh);

    const response = yield* adminDiscord(env, sending, path, method, body, auditReason(operationId(key))).pipe(
      discordFailed("discord-admin-snapshots.recordedAdminDiscord"),
      Effect.catch(failure => Effect.gen(function*() {
      const error = failure.cause;

      const errorKind = error instanceof AdminHttpError && refusedByDiscord(error.status)
        ? "refused"
        : error instanceof FencedWrite
        ? "fenced"
        : "other";

      const action = afterSendFailure(errorKind);

      if (action === "close_failed_and_check_lock") {
        yield* closeEntry(key, { state: "failed", fence: writer.token, now: new Date().toISOString() });

        if (!(yield* writerHolds(writer))) {
          return yield* Effect.fail(failSnapshot("discord-admin-snapshots.recordedAdminDiscord", new FencedWrite()));
        }
      } else if (action === "reopen") {
        yield* reopenEntry(key, { fence: writer.token, now: new Date().toISOString() });
      }

      return yield* Effect.fail(failure);
    })));

    if (saved.kind === "create") {
      const made = Option.flatMap(
        yield* Effect.tryPromise({ try: () => response.clone().json(), catch: toError }).pipe(Effect.option),
        decodeIdOption,
      );

      if (Option.isSome(made)) withCreated(saved, path, made.value.id);
      else {
        const found = yield* findCreated(env, fresh, saved, operationId(key)).pipe(discordFailed("discord-admin-snapshots.findCreated"));

        if (found === null) {
          yield* closeEntry(key, { state: "uncertain", fence: writer.token, now: new Date().toISOString() });

          return yield* Effect.fail(failSnapshot("discord-admin-snapshots.recordedAdminDiscord", unknownCreate()));
        }

        yield* adoptCreated(env, fresh, saved, path, found);
      }
    }

    if (response.status !== 204 && saved.kind !== "irreversible") {
      const returned = Option.flatMap(
        yield* Effect.tryPromise({ try: () => response.clone().json(), catch: toError }).pipe(Effect.option),
        decodeFieldsOrListOption,
      );

      const actual = Option.isNone(returned) ? undefined : isFieldsArray(returned.value) ? returned.value.find(value => value.id === saved.read.split("/").at(-1)) : returned.value;

      if (actual) saved.after = { ...saved.after, ...selectFields(actual, Object.keys(saved.after).filter(key => actual[key] !== undefined)) };
    }

    yield* completeEntry(key, { snapshot: JSON.stringify(saved), fence: writer.token, now: new Date().toISOString() });

    return response;
  });
}

type AdminPlanOwner = NonNullable<import("./discord-admin-plan.ts").DiscordAdminPlan["steps"][number]["owner"]>;

export function recordAdminOwner(input: { message: string; index: number; officer: string; now: string; writer: JournalWriter }, owner: AdminPlanOwner): Effect.Effect<void, D1Failed, SnapshotStores> {
  return Effect.gen(function*() {
    let saved: Snapshot;

    if (owner.kind === "member_create") {
      saved = { kind: "irreversible", path: "member_create", read: owner.member.id, method: "D1", before: null,
        after: { id: owner.member.id, display_name: owner.member.name, rank: "member", founding: 0, duties: "[]", rank_set_by: input.officer, rank_set_at: input.now, joined_at: input.now, left_at: null, survey_optin: 0, timezone: null, memory_notice_at: null, memory_off: 0 } };
    } else if (owner.kind === "character") {
      const before = decodeCharacterId(owner.characterBefore);
      const after = decodeCharacterFields(owner.characterAfter);
      saved = { kind: "owner", path: "character", read: String(before.id), method: "D1", before: null, after, target: owner.before.id };
    } else {
      saved = { kind: "owner", path: "member", read: owner.before.id, method: "D1", before: null,
        after: owner.kind === "rank" ? { rank: owner.rank, founding: owner.founding, rank_set_by: input.officer, rank_set_at: input.now } : { duties: owner.duties } };
    }

    if (saved.kind === "owner") saved.before = yield* readOwnerSnapshot(saved);
    const at = new Date().toISOString();
    const store = yield* DiscordAdminSnapshotStore;
    const savedEffect = yield* store.upsertPreparedOwnerEffect({ message: input.message, step: input.index, snapshot: JSON.stringify(saved), writer: input.writer, now: at });

    if (!savedEffect && !(yield* writerHolds(input.writer))) {
      return yield* Effect.fail(failSnapshot("discord-admin-snapshots.recordAdminOwner", new FencedWrite()));
    }
  });
}

function restoreOwner(saved: Snapshot, input: { readonly message: string; readonly step: number; readonly action: number; readonly writer: JournalWriter }): Effect.Effect<void, D1Failed, SnapshotStores> {
  return Effect.gen(function*() {
    const expected: readonly ColumnValue[] = Object.entries(saved.after).map(([key, value]) => [key, decodeColumnValue(value)]);
    let target: RestoreOwnerTarget;

    if (saved.path === "character") {
      const old = decodeCharacterFields(saved.before);
      target = { kind: "character", id: saved.read, memberId: saved.target ?? "", before: old };
    } else {
      const old = decodeFields(saved.before);
      const before: readonly ColumnValue[] = Object.entries(old).map(([key, value]) => [key, decodeColumnValue(value)]);
      target = { kind: "member", id: saved.read, before };
    }

    const store = yield* DiscordAdminSnapshotStore;
    const outcome = yield* store.restoreOwner({ target, expected, key: { message: input.message, step: input.step, action: input.action }, writer: input.writer });

    if (outcome === "batch_required") return yield* Effect.fail(failSnapshot("discord-admin-snapshots.restoreOwner", new AdminPlanError("D1 batch support is required.")));

    if (outcome === "restored") return;

    if (!(yield* writerHolds(input.writer))) return yield* Effect.fail(failSnapshot("discord-admin-snapshots.restoreOwner", new FencedWrite()));

    return yield* Effect.fail(failSnapshot("discord-admin-snapshots.restoreOwner", new AdminPlanError("The member changed before undo. Skipped this step.", "changed_outside")));
  });
}

const checkCreatedChannel = <R>(env: SnapshotDiscordEnv, transport: DiscordFetch<R>, saved: Snapshot): Effect.Effect<void, Error, R> =>
  Effect.gen(function*() {
    const channel = yield* adminRead(env, transport, saved.read, decodeFields);

    if (channel.type === 4) {
      const channels = yield* adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/channels`, decodeChannelParents);

      if (channels.some(child => child.parent_id === saved.target)) return yield* Effect.fail(new AdminPlanError("The new category has channels. Skipped this step.", "in_use"));

      return;
    }

    const active = yield* adminRead(env, transport, `/guilds/${env.DISCORD_GUILD_ID}/threads/active`, decodeActiveThreads);

    if (active.threads.some(thread => thread.parent_id === saved.target)) return yield* Effect.fail(new AdminPlanError("The new channel has threads. Skipped this step.", "in_use"));

    for (const type of [0, 5].includes(decodeFinite(channel.type)) ? ["public", "private"] : [15, 16].includes(decodeFinite(channel.type)) ? ["public"] : []) {
      const archived = yield* adminRead(env, transport, `${saved.read}/threads/archived/${type}?limit=2`, decodeArchivedThreads);

      if (archived.threads.length > 0) return yield* Effect.fail(new AdminPlanError("The new channel has threads. Skipped this step.", "in_use"));
    }

    if (channel.type === 15 || channel.type === 16) return;
    let before = "";

    for (;;) {
      const messages = yield* adminRead(env, transport, `${saved.read}/messages?limit=100${before ? `&before=${before}` : ""}`, decodeChannelMessages);

      if (messages.some(message => message.author.bot !== true)) return yield* Effect.fail(new AdminPlanError("The new channel has messages from members. Skipped this step.", "in_use"));

      if (messages.length < 100) return;
      const last = messages.at(-1)?.id;

      if (!last || last === before) return yield* Effect.fail(new AdminPlanError("I could not check all messages. Skipped this step.", "check_incomplete"));
      before = last;
    }
  });

const checkCreatedRole = <R>(env: SnapshotDiscordEnv, transport: DiscordFetch<R>, saved: Snapshot): Effect.Effect<void, Error, R> =>
  Effect.gen(function*() {
    let after = "0";

    for (;;) {
      const page = yield* adminRead(env, transport, guildMembersPagePath(env.DISCORD_GUILD_ID, after), decodeMemberPage);

      if (page.some(member => member.roles.includes(saved.target ?? ""))) return yield* Effect.fail(new AdminPlanError("Members have the new role. Skipped this step.", "in_use"));

      const next = nextMemberAfter(page, after);

      if ("stalled" in next) return yield* Effect.fail(new AdminPlanError("I could not check all members. Skipped this step.", "check_incomplete"));

      if (next.done) return;
      after = next.nextAfter;
    }
  });

export function undoAdminEffects<R, RT>(env: SnapshotDiscordEnv, transport: DiscordFetch<RT>, message: string, effects: readonly StepEffectSnapshotRow[], guard: (roleMode?: "give" | "remove", character?: { readonly class: string; readonly role: string }) => Effect.Effect<void, D1Failed, R>, writer: JournalWriter): Effect.Effect<{ readonly text: string; readonly code: AuditCode }, D1Failed, SnapshotStores | R | RT> {
  return Effect.gen(function*() {
    const store = yield* DiscordAdminSnapshotStore;
    const pending: { effect: StepEffectSnapshotRow; saved: Snapshot }[] = [];

    for (const effect of effects) {
      const undoKey: JournalKey = { message, step: effect.step, action: effect.action };
      const priorState = yield* store.readUndoState(undoKey);

      if (priorState === "done" || priorState === "skipped") continue;
      const saved = decodeSnapshot(JSON.parse(effect.snapshot));

      if (saved.kind === "owner" && saved.path === "override") return yield* Effect.fail(failSnapshot("discord-admin-snapshots.undoAdminEffects", new AdminPlanError("This old role choice cannot be safely undone. Set the main character class and combat role instead. Skipped this step.", "not_undoable")));

      if (saved.kind === "irreversible") return yield* Effect.fail(failSnapshot("discord-admin-snapshots.undoAdminEffects", new AdminPlanError(saved.path === "member_create" ? "Creating a roster entry cannot be undone. Ask the GM to manage this member record. Skipped this step." : "This action cannot be undone. Skipped this step.", "not_undoable")));

      if (effect.done !== 1) return yield* Effect.fail(failSnapshot("discord-admin-snapshots.undoAdminEffects", new AdminPlanError("The old action has an unknown result. Skipped this step.", "unknown_result")));

      yield* guard(saved.kind === "roles" ? saved.before?.has === true ? "give" : "remove" : undefined, saved.kind === "owner" && saved.path === "character" ? decodeCharacterGuard(saved.before) : undefined);
      const current = yield* readSnapshot(env, transport, saved);

      if (priorState === "running" && equal(current, saved.kind === "create" ? null : saved.before)) {
        yield* store.markUndoDone(undoKey);
        continue;
      }

      if (!equal(current, saved.after)) return yield* Effect.fail(failSnapshot("discord-admin-snapshots.undoAdminEffects", new AdminPlanError("The value changed after the request. Skipped this step.", "changed_outside")));

      if (saved.kind === "create") yield* (saved.channel ? checkCreatedChannel : checkCreatedRole)(env, transport, saved).pipe(discordFailed("discord-admin-snapshots.checkCreated"));
      pending.push({ effect, saved });
    }

    for (const { effect, saved } of pending.reverse()) {
      yield* guard(saved.kind === "roles" ? saved.before?.has === true ? "give" : "remove" : undefined, saved.kind === "owner" && saved.path === "character" ? decodeCharacterGuard(saved.before) : undefined);

      if (!equal(yield* readSnapshot(env, transport, saved), saved.after)) return yield* Effect.fail(failSnapshot("discord-admin-snapshots.undoAdminEffects", new AdminPlanError("The value changed before undo. Skipped this step.", "changed_outside")));
      const undoKey: JournalKey = { message, step: effect.step, action: effect.action };
      yield* store.insertUndoRunning(undoKey);

      const reason = auditReason(operationId({ message, step: effect.step, action: effect.action }));
      const sending = fencedTransport(writer, transport);
      yield* Effect.try({ try: () => assertNoAdministrator(saved.kind === "owner" || saved.kind === "create" || saved.kind === "roles" ? undefined : saved.before), catch: cause => failSnapshot("discord-admin-snapshots.undoAdminEffects", cause) });

      if (saved.kind === "owner") {
        yield* restoreOwner(saved, { message, step: effect.step, action: effect.action, writer });
        continue;
      }

      if (saved.kind === "create") yield* adminDiscord(env, sending, saved.path, "DELETE", undefined, reason).pipe(discordFailed("discord-admin-snapshots.undoAdminEffects"));
      else if (saved.kind === "roles") yield* adminDiscord(env, sending, saved.path, saved.before?.has === true ? "PUT" : "DELETE", undefined, reason).pipe(discordFailed("discord-admin-snapshots.undoAdminEffects"));
      else if (saved.kind === "overwrite") yield* adminDiscord(env, sending, saved.path, saved.before === null ? "DELETE" : "PUT", saved.before ?? undefined, reason).pipe(discordFailed("discord-admin-snapshots.undoAdminEffects"));
      else if (saved.kind === "pin") yield* adminDiscord(env, sending, saved.path, saved.before?.pinned === true ? "PUT" : "DELETE", undefined, reason).pipe(discordFailed("discord-admin-snapshots.undoAdminEffects"));
      else if (saved.path.endsWith("/channels")) {
        const id = saved.read.split("/").at(-1) ?? "";
        yield* adminDiscord(env, sending, saved.path, "PATCH", [{ id, ...decodeFields(saved.before) }], reason).pipe(discordFailed("discord-admin-snapshots.undoAdminEffects"));
      } else yield* adminDiscord(env, sending, saved.path, "PATCH", decodeFields(saved.before), reason).pipe(discordFailed("discord-admin-snapshots.undoAdminEffects"));

      const marked = yield* store.markUndoDoneFenced(undoKey, writer);

      if (!marked) return yield* Effect.fail(failSnapshot("discord-admin-snapshots.undoAdminEffects", new FencedWrite()));
    }

    const confirmed = new Set(yield* store.listDoneUndoActions(message, effects[0]?.step ?? -1));
    const undone = effects.flatMap(effect => confirmed.has(effect.action) ? [decodeSnapshot(JSON.parse(effect.snapshot))] : []);

    if (undone.length === 0) return { text: "Nothing needed to change. Skipped this step.", code: "nothing_to_undo" };

    if (undone.every(saved => saved.kind === "create")) return { text: undone.every(saved => saved.channel) ? "Deleted the new channel." : "Deleted the new role.", code: "undone" };

    return { text: "Restored the old values.", code: "undone" };
  });
}
