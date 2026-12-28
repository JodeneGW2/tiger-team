import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DiscordFetch } from "@tiger/core/discord";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { logBotEvent, memberLabel } from "./bot-log.ts";
import { OfficerDmDrafts, sendDmToMembersAction, type DmMember, type ExistingDm, type NameSearch, type OfficerDmDraft } from "./capabilities/officer-dms.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { commandReply, signCommandId, verifyCommandId, type CommandComponentInput } from "./command-context.ts";
import { adminRead } from "./discord-calls.ts";
import { AdminHttpError, adminDiscord } from "./discord-admin-http.ts";
import { dieOnLeaseStop } from "./lease-stop.ts";
import { nonceFor } from "./nonce.ts";
import type { BotOperation } from "./operation-layer.ts";
import type { ChannelAudience } from "./agent-tool-registry.ts";
import { BotLogStore } from "./stores/bot-log-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { foldName } from "@tiger/core/name-fold";
import { mentionedId, OfficerDmStore, type StoredOfficerDm } from "./stores/officer-dm-store.ts";

const SCOPE = "odm";

const BUDGET_MS = 20_000;

const RESERVE_MS = 3_000;

const SEARCH_LIMIT = 1_000;

const STALE_MS = 120_000;

const UNSURE = "may have arrived, check before you send again";

export type OfficerDmStores = BotLogStore | OfficerDmStore;

export interface OfficerDmEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly DISCORD_GUILD_ID: string;
  readonly FORM_SECRET?: string | undefined;
}

export interface OfficerDmContext {
  readonly requester: string;
  readonly requestId: string;
  readonly channelId: string;
  readonly now: string;
  readonly audience?: ChannelAudience | undefined;
}

export interface OfficerDmComponentContext {
  readonly env: OfficerDmEnv;
  readonly transport: DiscordFetch;
  readonly now: string;
  readonly clock?: () => number;
}

const dmResultSchema = Schema.Struct({
  id: Snowflake,
  status: Schema.Literals(["sent", "failed", "unknown"]),
  reason: Schema.optional(Schema.String),
});

export type DmResult = typeof dmResultSchema.Type;

const decodeIds = Schema.decodeUnknownSync(Schema.Array(Snowflake));

const decodeParts = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const decodeResults = Schema.decodeUnknownSync(Schema.Array(dmResultSchema));

const decodeChannel = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

const decodeSearch = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ user: Schema.Struct({ id: Snowflake, username: Schema.String }) })));

const failDm = (operation: string, cause: unknown): D1Failed => new D1Failed({ operation, cause });

async function buttons(id: number, secret: string): Promise<Schema.Json[]> {
  const row = await Promise.all(([[3, "Post", "post"], [4, "Discard", "discard"]] as const)
    .map(async ([style, label, action]) => ({ type: 2, style, label, custom_id: await signCommandId(SCOPE, action, String(id), secret) })));

  return [{ type: 1, components: row }];
}

const mentions = (ids: readonly string[]): string => ids.map(id => `<@${id}>`).join(", ");

function previewBody(draft: Pick<StoredOfficerDm, "parts">, line: string, components: Schema.Json[]): Schema.JsonObject {
  return {
    content: line,
    embeds: decodeParts(JSON.parse(draft.parts)).map(part => ({ description: part })),
    components,
    allowed_mentions: { parse: [] },
  };
}

const draftLine = (draft: Pick<StoredOfficerDm, "recipients">): string =>
  `Draft DM to ${mentions(decodeIds(JSON.parse(draft.recipients)))}. Only the officer who asked can send it. Nothing is sent yet.`;

function usernameIds(env: OfficerDmEnv, transport: DiscordFetch<BotOperation>, wanted: string): Effect.Effect<readonly string[] | "unchecked" | "many", never, BotOperation> {
  const path = `/guilds/${env.DISCORD_GUILD_ID}/members/search?query=${encodeURIComponent(wanted.trim())}&limit=${SEARCH_LIMIT}`;
  const key = foldName(wanted);

  return adminRead(env, transport, path, decodeSearch).pipe(
    dieOnLeaseStop,
    Effect.map(found => found.length >= SEARCH_LIMIT ? "many" as const : found.flatMap(item => foldName(item.user.username) === key ? [item.user.id] : [])),
    Effect.catch(() => Effect.succeed("unchecked" as const)),
  );
}

function findMembers(env: OfficerDmEnv, transport: DiscordFetch<BotOperation>, wanted: string): Effect.Effect<NameSearch, D1Failed, BotOperation> {
  return Effect.gen(function* () {
    const store = yield* OfficerDmStore;
    const known = yield* store.findMembers(wanted);

    if (mentionedId(wanted) !== undefined) return known;
    const ids = yield* usernameIds(env, transport, wanted);

    if (ids === "unchecked" || ids === "many") return ids;
    const named = ids.length === 0 ? [] : yield* store.activeNames(ids);

    return [...new Map([...known, ...named].map(person => [person.id, person])).values()];
  });
}

const saveFailed: OfficerDmDraft = { outcome: "save_failed" };

const previewRefused: ExistingDm = { outcome: "preview_refused" };

function draftSummary(draft: StoredOfficerDm, knownNames?: ReadonlyMap<string, string>): ExistingDm {
  const wanted = decodeIds(JSON.parse(draft.recipients));
  const outcome = draft.status === "draft" ? "preview" : draft.status;

  return {
    outcome,
    id: draft.id,
    members: wanted.map(id => knownNames?.get(id) ?? `<@${id}>`),
    report: draft.status === "sent" ? resultLine(savedResults(draft), wanted) : "",
  };
}

function deliverPreview(
  env: OfficerDmEnv,
  transport: DiscordFetch<BotOperation>,
  context: OfficerDmContext,
  secret: string,
  draft: StoredOfficerDm,
  knownNames?: ReadonlyMap<string, string>,
): Effect.Effect<ExistingDm, never, BotOperation> {
  if (draft.status !== "draft" || draft.preview_message_id !== null) {
    return Effect.succeed(draftSummary(draft, knownNames));
  }

  if (draft.requester_id !== context.requester || draft.preview_channel_id !== context.channelId) {
    return Effect.succeed(previewRefused);
  }

  return Effect.gen(function* () {
    const store = yield* OfficerDmStore;
    const components = yield* Effect.promise(() => buttons(draft.id, secret));
    const nonce = yield* Effect.promise(() => nonceFor(`officer-dm-preview:${draft.id}`));
    const reply = yield* adminDiscord(env, transport, `/channels/${draft.preview_channel_id}/messages`, "POST", { ...previewBody(draft, draftLine(draft), components), nonce, enforce_nonce: true });
    const messageId = decodeChannel(yield* Effect.tryPromise({ try: () => reply.json(), catch: cause => failDm("officer-dm.preview", cause) })).id;
    const saved = yield* store.savePreviewMessageId(draft.id, messageId);

    if (saved) return draftSummary({ ...draft, preview_message_id: messageId }, knownNames);
    const latest = yield* store.readById(draft.id);

    if (latest !== null && (latest.status !== "draft" || latest.preview_message_id !== null)) {
      return draftSummary(latest, knownNames);
    }

    return previewRefused;
  }).pipe(
    dieOnLeaseStop,
    Effect.catch(() => Effect.succeed(previewRefused)),
  );
}

function existingDraft(
  env: OfficerDmEnv,
  transport: DiscordFetch<BotOperation>,
  context: OfficerDmContext,
  secret: string,
  callId: string,
) {
  return Effect.gen(function* () {
    const draft = yield* Effect.flatMap(OfficerDmStore, store => store.readByCall(context.requestId, callId));

    if (draft === null) return null;

    return yield* deliverPreview(env, transport, context, secret, draft);
  });
}

function saveAndPreview(
  env: OfficerDmEnv,
  transport: DiscordFetch<BotOperation>,
  context: OfficerDmContext,
  secret: string,
  callId: string,
  recipients: readonly DmMember[],
  parts: readonly string[],
) {
  return Effect.gen(function* () {
    const store = yield* OfficerDmStore;

    yield* store.insertDraft({
      requestId: context.requestId,
      callId,
      requesterId: context.requester,
      recipients: JSON.stringify(recipients.map(person => person.id)),
      parts: JSON.stringify(parts),
      previewChannelId: context.channelId,
      createdAt: context.now,
    });

    const draft = yield* store.readByCall(context.requestId, callId);

    if (draft === null) return saveFailed;

    return yield* deliverPreview(env, transport, context, secret, draft, new Map(recipients.map(person => [person.id, person.name])));
  });
}

function buildServices(env: OfficerDmEnv, transport: DiscordFetch<BotOperation>, context: OfficerDmContext, callId: string | undefined): Context.Context<OfficerDmDrafts> {
  const secret = env.FORM_SECRET;

  if (!secret) return Context.make(OfficerDmDrafts, { configured: false });

  return Context.make(OfficerDmDrafts, {
    configured: true,
    callId,
    officer: () => Effect.flatMap(OfficerDmStore, store => store.isOfficer(context.requester)),
    privatePlace: () => context.audience === "officers"
      ? Effect.succeed(true)
      : Effect.flatMap(OfficerDmStore, store => store.isOwnDm(context.channelId, context.requester)),
    existing: id => existingDraft(env, transport, context, secret, id),
    find: wanted => findMembers(env, transport, wanted),
    saveAndPreview: (id, recipients, parts) => saveAndPreview(env, transport, context, secret, id, recipients, parts),
  });
}

export function officerDmTools(env: OfficerDmEnv, transport: DiscordFetch<BotOperation>, context: OfficerDmContext): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  return [chatTool(sendDmToMembersAction, call => buildServices(env, transport, context, call?.id))];
}

interface Rejection {
  readonly delivered: boolean | null;
  readonly reason: string;
}

function classify(error: Error): Rejection {
  if (!(error instanceof AdminHttpError)) return { delivered: null, reason: UNSURE };

  if (error.status === 403) return { delivered: false, reason: "their DMs are closed to the bot" };

  if (error.status === 429) return { delivered: false, reason: "Discord was rate limiting the bot" };

  if (error.status === 408 || error.status >= 500) return { delivered: null, reason: UNSURE };

  return { delivered: false, reason: "Discord refused it" };
}

function sendParts(env: OfficerDmEnv, transport: DiscordFetch, userId: string, parts: readonly string[], clock: () => number, deadline: number): Effect.Effect<DmResult> {
  let sent = 0;
  let opened = false;

  const post = (path: string, body: Schema.Json): Effect.Effect<Response, Error> => {
    const call = adminDiscord(env, transport, path, "POST", body);

    return call.pipe(
      Effect.catch(error => {
        const wait = error instanceof AdminHttpError && error.status === 429 ? error.retryAfterMs ?? 1_000 : null;

        return wait !== null && clock() + wait < deadline ? Effect.andThen(Effect.sleep(wait), call) : Effect.fail(error);
      }),
    );
  };

  return Effect.gen(function* () {
    const reply = yield* post("/users/@me/channels", { recipient_id: userId });
    const channel = decodeChannel(yield* Effect.tryPromise({ try: () => reply.json(), catch: cause => failDm("officer-dm.dmChannel", cause) }));
    opened = true;

    for (const part of parts) {
      if (clock() >= deadline) return { id: userId, status: "failed", reason: `time ran out${sent > 0 ? ` (after ${sent} of ${parts.length} messages)` : ""}` } as const;
      yield* post(`/channels/${channel.id}/messages`, { content: part, allowed_mentions: { parse: [] } });
      sent += 1;
    }

    return { id: userId, status: "sent" } as const;
  }).pipe(Effect.catch((error): Effect.Effect<DmResult> => {
    const rejection = classify(error);
    const done = sent > 0 ? ` (after ${sent} of ${parts.length} messages)` : "";

    if (!opened) return Effect.succeed({ id: userId, status: "failed", reason: rejection.delivered === false ? rejection.reason : "Discord could not be reached" });

    return Effect.succeed({ id: userId, status: rejection.delivered === false ? "failed" : "unknown", reason: `${rejection.reason}${done}` });
  }));
}

export function resultLine(results: readonly DmResult[], wanted: readonly string[]): string {
  const sent = results.filter(result => result.status === "sent");
  const missing = wanted.filter(id => !results.some(result => result.id === id));

  return [
    sent.length > 0 ? `Sent to ${mentions(sent.map(result => result.id))}.` : "",
    ...results.flatMap(result => result.status === "failed" ? [`Failed for <@${result.id}>: ${result.reason ?? "Discord refused it"}.`] : []),
    ...results.flatMap(result => result.status === "unknown" ? [`Not sure for <@${result.id}>: ${result.reason ?? UNSURE}.`] : []),
    missing.length > 0 ? `Not sent: ${mentions(missing)}.` : "",
  ].filter(line => line !== "").join("\n");
}

const CLOSED = "This DM is closed already. Ask me again if you need a new one.";

const SENDING = "This DM is already going out. Don't press Post again.";

function editPreview(ctx: OfficerDmComponentContext, draft: StoredOfficerDm, line: string): Effect.Effect<void> {
  if (draft.preview_message_id === null) return Effect.void;

  return adminDiscord(ctx.env, ctx.transport, `/channels/${draft.preview_channel_id}/messages/${draft.preview_message_id}`, "PATCH", previewBody(draft, line, [])).pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.sync(() => {
      console.error(JSON.stringify({ event: "officer_dm_preview_edit", outcome: "failure", id: draft.id }));
    })),
  );
}

function logSent(ctx: OfficerDmComponentContext, draft: StoredOfficerDm, results: readonly DmResult[]): Effect.Effect<void, never, BotLogStore> {
  return Effect.gen(function* () {
    const safe = (id: string) => memberLabel(id).pipe(Effect.catch(() => Effect.succeed(id)));
    const names = (ids: readonly string[]) => Effect.forEach(ids, safe).pipe(Effect.map(list => list.join(", ") || "none"));
    const ofStatus = (status: DmResult["status"]) => results.flatMap(result => result.status === status ? [result.id] : []);
    const notSent = decodeIds(JSON.parse(draft.recipients)).filter(id => !results.some(result => result.id === id));

    yield* logBotEvent(`officer-dm:${draft.id}`, `${yield* safe(draft.decided_by ?? draft.requester_id)} had the bot DM members. Sent: ${yield* names(ofStatus("sent"))}. Failed: ${yield* names(ofStatus("failed"))}. Not sure: ${yield* names(ofStatus("unknown"))}. Not sent: ${yield* names(notSent)}. DM draft ${draft.id}.`, ctx.now);
  });
}

const savedResults = (draft: StoredOfficerDm): readonly DmResult[] => decodeResults(JSON.parse(draft.results ?? "[]"));

function handleVerified(id: number, action: string, input: CommandComponentInput, ctx: OfficerDmComponentContext): Effect.Effect<Response | null, D1Failed, OfficerDmStores> {
  return Effect.gen(function* () {
    const store = yield* OfficerDmStore;
    const draft = yield* store.readById(id);

    if (draft === null) return commandReply("I can't find that DM.");

    if (input.actorId !== draft.requester_id || !(yield* store.isOfficer(input.actorId))) return commandReply("Only the officer who asked can decide on this DM.");

    if (input.channelId !== draft.preview_channel_id || draft.preview_message_id === null || input.messageId !== draft.preview_message_id) {
      return commandReply("This button is not on the preview of this DM. Nothing was sent.");
    }

    const wanted = decodeIds(JSON.parse(draft.recipients));

    if (draft.status === "sent") return commandReply(resultLine(savedResults(draft), wanted));

    if (draft.status === "sending") {
      if (Date.parse(ctx.now) - Date.parse(draft.decided_at ?? ctx.now) < STALE_MS) return commandReply(SENDING);
      const results = savedResults(draft);
      yield* store.finish(draft.id, JSON.stringify(results));
      yield* logSent(ctx, draft, results);
      const line = resultLine(results, wanted);
      yield* editPreview(ctx, draft, `Draft DM. The send stopped early.\n${line}`);

      return commandReply(line);
    }

    if (draft.status !== "draft" || input.type !== 3) return commandReply(CLOSED);

    if (action === "discard") {
      if (!(yield* store.discard(draft.id, input.actorId, ctx.now))) return commandReply(CLOSED);
      yield* editPreview(ctx, draft, `Draft DM. Discarded by <@${input.actorId}>.`);

      return commandReply("Discarded.");
    }

    if (action !== "post") return null;

    if (!(yield* store.claim(draft.id, input.actorId, ctx.now))) return commandReply(SENDING);
    const parts = decodeParts(JSON.parse(draft.parts));
    const present = new Set((yield* store.activeNames(wanted)).map(person => person.id));
    const clock = ctx.clock ?? Date.now;
    const deadline = clock() + BUDGET_MS - RESERVE_MS;
    const results: DmResult[] = [];

    for (const userId of wanted) {
      if (clock() >= deadline) break;

      if (!present.has(userId)) {
        results.push({ id: userId, status: "failed", reason: "they left the guild" });
        yield* store.saveResults(draft.id, JSON.stringify(results));
        continue;
      }

      results.push({ id: userId, status: "unknown", reason: UNSURE });
      yield* store.saveResults(draft.id, JSON.stringify(results));
      results[results.length - 1] = yield* sendParts(ctx.env, ctx.transport, userId, parts, clock, deadline);
      yield* store.saveResults(draft.id, JSON.stringify(results));
    }

    yield* store.finish(draft.id, JSON.stringify(results));
    yield* logSent(ctx, { ...draft, decided_by: input.actorId }, results);
    const line = resultLine(results, wanted);
    yield* editPreview(ctx, draft, `Draft DM. Sent.\n${line}`);

    return commandReply(line);
  });
}

export async function prepareOfficerDmComponent(input: CommandComponentInput, ctx: OfficerDmComponentContext): Promise<Effect.Effect<Response | null, D1Failed, OfficerDmStores>> {
  const secret = ctx.env.FORM_SECRET ?? "";
  const verified = secret === "" ? null : await verifyCommandId(input.customId, secret);

  if (verified?.scope !== SCOPE) return Effect.succeed(null);
  const id = Number(verified.reference);

  if (!Number.isSafeInteger(id)) return Effect.succeed(commandReply("I can't find that DM."));

  return handleVerified(id, verified.action, input, ctx);
}
