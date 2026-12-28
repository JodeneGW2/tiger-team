import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { heldRaidVisible } from "./raid-store.ts";
import { tryD1, type D1Failed } from "./d1.ts";

export interface PlannerDirectoryRow {
  readonly name: string;
  readonly rank: string;
  readonly duties: string;
  readonly character: string | null;
  readonly class: string | null;
  readonly spec: string | null;
  readonly role: string | null;
}

export interface PlannerKnowledgeRow {
  readonly title: string;
  readonly url: string;
  readonly text: string;
}

export interface PlannerRaidRow {
  readonly id: number;
  readonly title: string;
  readonly instance: string;
  readonly size: number;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly is_optional: number;
  readonly status: string;
  readonly held_until: string | null;
  readonly draftExpiresAt: string | null;
  readonly confirmedAt: string | null;
}

export interface PlannerUpcomingRaidsInput {
  readonly officer: number;
  readonly now: string;
  readonly audience: string;
  readonly limit: number;
  readonly offset: number;
}

export interface PlannerCharacterRow {
  readonly id: number;
  readonly first_name: string;
  readonly last_name: string;
  readonly class: string;
  readonly spec: string;
  readonly role: string;
  readonly is_main: number;
  readonly level: number | null;
}

export interface PlannerSignupRow {
  readonly raid: number;
  readonly title: string;
  readonly instance: string;
  readonly starts_at: string;
  readonly status: string;
  readonly state: string;
  readonly character: string | null;
}

export interface ReplyChainRow {
  readonly content: string;
  readonly direction: "received" | "posted";
  readonly created_at: string;
}

export interface PlannerMissRow {
  readonly message_id: string;
  readonly channel_id: string;
  readonly state: string;
  readonly reason: string | null;
  readonly resolved_by: string | null;
  readonly final_state: string | null;
}

export interface PlannerMissRequestRow {
  readonly request_text: string;
  readonly requester_id: string;
  readonly channel_id: string;
  readonly state: string;
  readonly reason: string | null;
  readonly resolved_by: string | null;
  readonly conversation_text: string | null;
  readonly final_text: string | null;
  readonly operation: string | null;
}

export interface PlannerService {
  readonly isActiveMember: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly listActiveDirectory: () => Effect.Effect<readonly PlannerDirectoryRow[], D1Failed>;
  readonly searchKnowledge: (terms: string) => Effect.Effect<readonly PlannerKnowledgeRow[], D1Failed>;
  readonly listUpcomingRaids: (input: PlannerUpcomingRaidsInput) => Effect.Effect<readonly PlannerRaidRow[], D1Failed>;
  readonly listOwnCharacters: (memberId: string) => Effect.Effect<readonly PlannerCharacterRow[], D1Failed>;
  readonly listOwnSignups: (memberId: string, now: string, limit: number) => Effect.Effect<readonly PlannerSignupRow[], D1Failed>;
  readonly readReplyChain: (requestId: string, channelId: string, requesterId: string | null) => Effect.Effect<readonly ReplyChainRow[], D1Failed>;
  readonly listMissedRequests: (start: string, end: string) => Effect.Effect<readonly PlannerMissRow[], D1Failed>;
  readonly isActiveOfficer: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readMissRequest: (messageId: string) => Effect.Effect<PlannerMissRequestRow | null, D1Failed>;
  readonly insertRegressionSample: (requestId: string, sampleJson: string, addedBy: string, addedAt: string) => Effect.Effect<void, D1Failed>;
}

export class PlannerStore extends Context.Service<PlannerStore, PlannerService>()("tiger/bot/PlannerStore") {
  static layer(db: D1Database): Layer.Layer<PlannerStore> {
    return Layer.succeed(PlannerStore, PlannerStore.of({
      isActiveMember: memberId => tryD1("planner.isActiveMember", async () =>
        await db.prepare("SELECT 1 FROM members WHERE id = ? AND left_at IS NULL").bind(memberId).first() !== null),

      listActiveDirectory: () => tryD1("planner.listActiveDirectory", async () =>
        (await db.prepare(`SELECT m.display_name AS name, m.rank, m.duties, c.first_name || ' ' || c.last_name AS character, c.class, c.spec, c.role
        FROM members m LEFT JOIN characters c ON c.member_id = m.id AND c.archived_at IS NULL
        WHERE m.left_at IS NULL ORDER BY m.joined_at, m.id, c.id`).all<PlannerDirectoryRow>()).results),

      searchKnowledge: terms => tryD1("planner.searchKnowledge", async () =>
        (await db.prepare(`SELECT k.title, k.url, k.text FROM knowledge_fts f JOIN knowledge_sections k ON k.id = f.rowid
        WHERE knowledge_fts MATCH ? ORDER BY rank LIMIT 6`).bind(terms).all<PlannerKnowledgeRow>()).results),

      listUpcomingRaids: input => tryD1("planner.listUpcomingRaids", async () =>
        (await db.prepare(`
        SELECT r.id, r.title, r.instance, r.size, r.starts_at, r.ends_at, r.is_optional, r.status, r.held_until,
          CASE WHEN ? AND r.starts_at > ? THEN (SELECT expires_at FROM raid_roster_proposals
            WHERE raid_id = r.id AND status = 'draft' AND expires_at > ?) END AS draftExpiresAt,
          CASE WHEN ? THEN (SELECT MAX(confirmed_at) FROM raid_roster_proposals
            WHERE raid_id = r.id AND status = 'confirmed') END AS confirmedAt
        FROM raids r WHERE r.ends_at >= ? AND r.status = 'planned' AND ${heldRaidVisible()}
        ORDER BY r.starts_at, r.id LIMIT ? OFFSET ?`)
          .bind(input.officer, input.now, input.now, input.officer, input.now, input.audience, input.limit, input.offset)
          .all<PlannerRaidRow>()).results),

      listOwnCharacters: memberId => tryD1("planner.listOwnCharacters", async () =>
        (await db.prepare("SELECT id, first_name, last_name, class, spec, role, is_main, level FROM characters WHERE member_id = ? AND archived_at IS NULL ORDER BY is_main DESC, id LIMIT 20").bind(memberId).all<PlannerCharacterRow>()).results),

      listOwnSignups: (memberId, now, limit) => tryD1("planner.listOwnSignups", async () =>
        (await db.prepare(`SELECT r.id AS raid, r.title, r.instance, r.starts_at, r.status, s.state, c.first_name || ' ' || c.last_name AS character
        FROM signups s JOIN raids r ON r.id = s.raid_id LEFT JOIN characters c ON c.id = s.character_id AND c.member_id = s.member_id
        WHERE s.member_id = ? AND r.ends_at >= ? AND ${heldRaidVisible("r.held_until")} ORDER BY r.starts_at, r.id LIMIT ?`).bind(memberId, now, memberId, limit).all<PlannerSignupRow>()).results),

      readReplyChain: (requestId, channelId, requesterId) => tryD1("planner.readReplyChain", async () =>
        (await db.prepare(`WITH RECURSIVE chain(message_id, reference_id, content, direction, created_at, depth) AS (
    SELECT message_id, reference_id, content, direction, created_at, 0 FROM bot_messages WHERE message_id = ? AND channel_id = ? AND (? IS NULL OR direction = 'posted' OR author_id = ?)
    UNION ALL SELECT m.message_id, m.reference_id, m.content, m.direction, m.created_at, c.depth + 1
    FROM bot_messages m JOIN chain c ON m.message_id = c.reference_id WHERE m.channel_id = ? AND c.depth < 12 AND (? IS NULL OR m.direction = 'posted' OR m.author_id = ?))
    SELECT content, direction, created_at FROM chain ORDER BY depth DESC`).bind(requestId, channelId, requesterId, requesterId, channelId, requesterId, requesterId).all<ReplyChainRow>()).results),

      listMissedRequests: (start, end) => tryD1("planner.listMissedRequests", async () =>
        (await db.prepare(`SELECT r.message_id, r.channel_id, CASE WHEN a.state = 'failed' THEN 'failed' ELSE r.state END AS state, r.reason, r.resolved_by,
    CASE WHEN r.reason = 'needs_clarification' AND r.resolved_by IS NULL THEN 'waiting for reply' ELSE coalesce(a.state, final.state, r.result_outcome, r.state) END AS final_state
    FROM bot_requests r LEFT JOIN bot_requests final ON final.message_id = r.resolved_by
    LEFT JOIN discord_admin_requests a ON a.message_id = coalesce(r.resolved_by, r.message_id)
    WHERE r.created_at >= ? AND r.created_at < ? AND (r.state IN ('refused', 'failed') OR a.state = 'failed')
    ORDER BY r.created_at`).bind(start, end).all<PlannerMissRow>()).results),

      isActiveOfficer: memberId => tryD1("planner.isActiveOfficer", async () =>
        await db.prepare("SELECT id FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')").bind(memberId).first() !== null),

      readMissRequest: messageId => tryD1("planner.readMissRequest", () =>
        db.prepare(`SELECT r.request_text, r.requester_id, r.channel_id, r.state, r.reason, r.resolved_by, r.conversation_text, final.request_text AS final_text, a.operation
    FROM bot_requests r LEFT JOIN bot_requests final ON final.message_id = r.resolved_by
    LEFT JOIN discord_admin_requests a ON a.message_id = coalesce(r.resolved_by, r.message_id)
    WHERE r.message_id = ?`).bind(messageId).first<PlannerMissRequestRow>()),

      insertRegressionSample: (requestId, sampleJson, addedBy, addedAt) => Effect.asVoid(tryD1("planner.insertRegressionSample", () =>
        db.prepare("INSERT OR IGNORE INTO regression_samples(request_id, sample, added_by, added_at) VALUES (?, ?, ?, ?)")
          .bind(requestId, sampleJson, addedBy, addedAt).run())),
    }));
  }
}
