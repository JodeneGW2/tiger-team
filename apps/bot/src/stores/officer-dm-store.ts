import { foldName } from "@tiger/core/name-fold";
import { DISCORD_SNOWFLAKE_PATTERN } from "@tiger/core/discord-id";
import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface StoredOfficerDm {
  readonly id: number;
  readonly request_id: string;
  readonly requester_id: string;
  readonly recipients: string;
  readonly parts: string;
  readonly status: "draft" | "sending" | "sent" | "discarded";
  readonly preview_channel_id: string;
  readonly preview_message_id: string | null;
  readonly decided_by: string | null;
  readonly decided_at: string | null;
  readonly results: string | null;
}

export interface InsertOfficerDmInput {
  readonly requestId: string;
  readonly callId: string;
  readonly requesterId: string;
  readonly recipients: string;
  readonly parts: string;
  readonly previewChannelId: string;
  readonly createdAt: string;
}

export interface MemberMatch {
  readonly id: string;
  readonly name: string;
}

const COLUMNS = "id, request_id, requester_id, recipients, parts, status, preview_channel_id, preview_message_id, decided_by, decided_at, results";

const MENTION = /^<@!?(\d{17,20})>$/u;

export function mentionedId(wanted: string): string | undefined {
  const trimmed = wanted.trim();

  return MENTION.exec(trimmed)?.[1] ?? (DISCORD_SNOWFLAKE_PATTERN.test(trimmed) ? trimmed : undefined);
}

export class OfficerDmStore extends Context.Service<OfficerDmStore, {
  readonly isOfficer: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly isOwnDm: (channelId: string, userId: string) => Effect.Effect<boolean, D1Failed>;
  readonly findMembers: (wanted: string) => Effect.Effect<readonly MemberMatch[], D1Failed>;
  readonly activeNames: (ids: readonly string[]) => Effect.Effect<readonly MemberMatch[], D1Failed>;
  readonly insertDraft: (input: InsertOfficerDmInput) => Effect.Effect<void, D1Failed>;
  readonly readById: (id: number) => Effect.Effect<StoredOfficerDm | null, D1Failed>;
  readonly readByCall: (requestId: string, callId: string) => Effect.Effect<StoredOfficerDm | null, D1Failed>;
  readonly savePreviewMessageId: (id: number, messageId: string) => Effect.Effect<boolean, D1Failed>;
  readonly claim: (id: number, actorId: string, now: string) => Effect.Effect<boolean, D1Failed>;
  readonly saveResults: (id: number, results: string) => Effect.Effect<void, D1Failed>;
  readonly finish: (id: number, results: string) => Effect.Effect<void, D1Failed>;
  readonly discard: (id: number, actorId: string, now: string) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/OfficerDmStore") {
  static layer(db: D1Database): Layer.Layer<OfficerDmStore> {
    return Layer.succeed(OfficerDmStore, OfficerDmStore.of({
      isOfficer: memberId => tryD1("officer-dm.isOfficer", async () =>
        await db.prepare("SELECT 1 FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')").bind(memberId).first() !== null),

      isOwnDm: (channelId, userId) => tryD1("officer-dm.isOwnDm", async () =>
        await db.prepare("SELECT 1 FROM dm_channels WHERE channel_id = ? AND user_id = ?").bind(channelId, userId).first() !== null),

      findMembers: wanted => tryD1("officer-dm.findMembers", async () => {
        const id = mentionedId(wanted);

        if (id !== undefined) return (await db.prepare("SELECT id, display_name AS name FROM members WHERE id = ? AND left_at IS NULL").bind(id).all<MemberMatch>()).results;
        const key = foldName(wanted);
        const people = await db.prepare("SELECT id, display_name AS name FROM members WHERE left_at IS NULL").all<MemberMatch>();

        const mains = await db.prepare(`SELECT m.id, m.display_name AS name, c.first_name || ' ' || c.last_name AS character
          FROM characters c JOIN members m ON m.id = c.member_id
          WHERE m.left_at IS NULL AND c.is_main = 1 AND c.archived_at IS NULL`).all<MemberMatch & { readonly character: string }>();

        const found = new Map<string, MemberMatch>();

        for (const person of people.results) if (foldName(person.name) === key) found.set(person.id, person);

        for (const main of mains.results) if (foldName(main.character) === key) found.set(main.id, { id: main.id, name: main.name });

        return [...found.values()];
      }),

      activeNames: ids => tryD1("officer-dm.activeNames", async () => {
        const marks = ids.map(() => "?").join(", ");

        return (await db.prepare(`SELECT id, display_name AS name FROM members WHERE left_at IS NULL AND id IN (${marks})`).bind(...ids).all<MemberMatch>()).results;
      }),

      insertDraft: input => Effect.asVoid(tryD1("officer-dm.insertDraft", () =>
        db.prepare("INSERT OR IGNORE INTO officer_dm_drafts (request_id, call_id, requester_id, recipients, parts, preview_channel_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(input.requestId, input.callId, input.requesterId, input.recipients, input.parts, input.previewChannelId, input.createdAt).run())),

      readById: id => tryD1("officer-dm.readById", () => db.prepare(`SELECT ${COLUMNS} FROM officer_dm_drafts WHERE id = ?`).bind(id).first<StoredOfficerDm>()),

      readByCall: (requestId, callId) => tryD1("officer-dm.readByCall", () =>
        db.prepare(`SELECT ${COLUMNS} FROM officer_dm_drafts WHERE request_id = ? AND call_id = ?`).bind(requestId, callId).first<StoredOfficerDm>()),

      savePreviewMessageId: (id, messageId) => tryD1("officer-dm.savePreviewMessageId", async () =>
        (await db.prepare("UPDATE officer_dm_drafts SET preview_message_id = ? WHERE id = ? AND status = 'draft' AND preview_message_id IS NULL")
          .bind(messageId, id).run()).meta.changes === 1),

      claim: (id, actorId, now) => tryD1("officer-dm.claim", async () =>
        (await db.prepare("UPDATE officer_dm_drafts SET status = 'sending', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'draft'").bind(actorId, now, id).run()).meta.changes === 1),

      saveResults: (id, results) => Effect.asVoid(tryD1("officer-dm.saveResults", () =>
        db.prepare("UPDATE officer_dm_drafts SET results = ? WHERE id = ? AND status = 'sending'").bind(results, id).run())),

      finish: (id, results) => Effect.asVoid(tryD1("officer-dm.finish", () =>
        db.prepare("UPDATE officer_dm_drafts SET status = 'sent', results = ? WHERE id = ? AND status = 'sending'").bind(results, id).run())),

      discard: (id, actorId, now) => tryD1("officer-dm.discard", async () =>
        (await db.prepare("UPDATE officer_dm_drafts SET status = 'discarded', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'draft'").bind(actorId, now, id).run()).meta.changes === 1),
    }));
  }
}
