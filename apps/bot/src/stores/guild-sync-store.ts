import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { batchRequiredError, runD1BatchWith, tryD1, type D1Failed } from "./d1.ts";

export class GuildSyncStoreError extends Data.TaggedError("GuildSyncStoreError")<{
  readonly operation: string;
  readonly reason: string;
}> {
  override get message(): string {
    return this.reason;
  }
}

const batchRequired = (reason: string) =>
  batchRequiredError(input => new GuildSyncStoreError(input), reason);

const DISPLAY_NAME_BATCH_SIZE = 100;

export interface DisplayNameUpdate {
  readonly memberId: string;
  readonly shown: string;
}

export interface TrackedMemberRow {
  readonly id: string;
  readonly display_name: string;
  readonly rank: string;
  readonly left_at: string | null;
}

export interface HeldDepartedSignupRow {
  readonly event_id: string;
  readonly member_id: string;
  readonly display_name: string;
}

export function snapshotSlot(atMs: number): string {
  return new Date(Math.floor(atMs / 300_000) * 300_000).toISOString();
}

export class GuildSyncStore extends Context.Service<GuildSyncStore, {
  readonly saveServerSnapshot: (slot: string, factsJson: string) => Effect.Effect<void, D1Failed>;
  readonly syncSeenMembers: (idsJson: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly listTrackedMembers: () => Effect.Effect<readonly TrackedMemberRow[], D1Failed>;
  readonly archiveDepartedMember: (memberId: string, now: string, logKey: string, line: string) => Effect.Effect<boolean, D1Failed>;
  readonly closeDepartedReminders: (now: string) => Effect.Effect<void, D1Failed>;
  readonly updateDisplayName: (memberId: string, shown: string) => Effect.Effect<boolean, D1Failed>;
  readonly updateDisplayNames: (updates: readonly DisplayNameUpdate[], onCommitted?: () => void) => Effect.Effect<boolean, D1Failed>;
  readonly listHeldDepartedSignups: (now: string) => Effect.Effect<readonly HeldDepartedSignupRow[], D1Failed>;
  readonly markDepartedSignupOut: (now: string, memberId: string, eventId: string, eventVersion: number) => Effect.Effect<void, D1Failed>;
  readonly isDeparted: (memberId: string) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/GuildSyncStore") {
  static layer(db: D1Database): Layer.Layer<GuildSyncStore> {
    return Layer.succeed(GuildSyncStore, GuildSyncStore.of({
      saveServerSnapshot: (slot, factsJson) => Effect.asVoid(tryD1("guild-sync.saveServerSnapshot", () =>
        db.prepare("INSERT OR REPLACE INTO server_snapshots(slot, source, facts) VALUES (?, 'members', ?)")
          .bind(slot, factsJson).run())),

      syncSeenMembers: (idsJson, now) => Effect.asVoid(runD1BatchWith(
        db,
        "guild-sync.syncSeenMembers",
        batchRequired("D1 batch is required for the member check"),
        () => [
          db.prepare(`INSERT INTO guild_members_seen (id, seen_at) SELECT value, ? FROM json_each(?) WHERE true
      ON CONFLICT(id) DO UPDATE SET seen_at = CASE WHEN julianday(excluded.seen_at) > julianday(guild_members_seen.seen_at) THEN excluded.seen_at ELSE guild_members_seen.seen_at END`).bind(now, idsJson),
          db.prepare("DELETE FROM guild_members_seen WHERE julianday(seen_at) <= julianday(?) AND id NOT IN (SELECT value FROM json_each(?))").bind(now, idsJson),
        ],
      )),

      listTrackedMembers: () => tryD1("guild-sync.listTrackedMembers", async () =>
        (await db.prepare("SELECT id, display_name, rank, left_at FROM members").all<TrackedMemberRow>()).results),

      archiveDepartedMember: (memberId, now, logKey, line) => Effect.map(runD1BatchWith(
        db,
        "guild-sync.archiveDepartedMember",
        batchRequired("D1 batch is required for departure logs"),
        () => [
          db.prepare(`UPDATE members SET left_at = ?1 WHERE id = ?2 AND left_at IS NULL
      AND (rank_set_at IS NULL OR julianday(rank_set_at) <= julianday(?1))
      AND NOT EXISTS (SELECT 1 FROM guild_members_seen AS g
        WHERE g.id = members.id AND julianday(g.seen_at) >= julianday(?1))
      AND NOT EXISTS (SELECT 1 FROM server_snapshots AS s, json_each(s.facts) AS seen
        WHERE s.source = 'members' AND s.slot >= ?3 AND json_extract(seen.value, '$.id') = members.id)`).bind(now, memberId, snapshotSlot(Date.parse(now))),
          db.prepare(`UPDATE member_reminders
      SET status = 'cancelled',
          finished_at = ?1,
          claimed_at = NULL
      WHERE member_id = ?2
        AND status = 'open'
        AND channel_ref IS NULL
        AND dm_ref IS NULL
        AND changes() = 1
        AND EXISTS (
          SELECT 1 FROM members
          WHERE id = ?2 AND left_at = ?1
        )`).bind(now, memberId),
          db.prepare(`UPDATE member_reminders
      SET status = 'sent',
          delivered_via = COALESCE(delivered_via, CASE WHEN channel_ref IS NOT NULL THEN 'channel' ELSE 'dm' END),
          finished_at = COALESCE(finished_at, ?1),
          claimed_at = NULL
      WHERE member_id = ?2
        AND status = 'open'
        AND (channel_ref IS NOT NULL OR dm_ref IS NOT NULL)
        AND EXISTS (
          SELECT 1 FROM members
          WHERE id = ?2 AND left_at = ?1
        )`).bind(now, memberId),
          db.prepare("INSERT OR IGNORE INTO bot_log_events(key, line, created_at) SELECT ?, ?, ? FROM members WHERE id = ? AND left_at = ?").bind(logKey, line, now, memberId, now),
          db.prepare("UPDATE signups SET raid_group = NULL WHERE member_id = ?1 AND raid_group IS NOT NULL AND EXISTS (SELECT 1 FROM members WHERE id = ?1 AND left_at = ?2)").bind(memberId, now),
        ],
      ), ([archived]) => (archived?.meta.changes ?? 0) > 0),

      closeDepartedReminders: now => Effect.asVoid(runD1BatchWith(
        db,
        "guild-sync.closeDepartedReminders",
        batchRequired("D1 batch is required for closing departed reminders"),
        () => [
          db.prepare(`UPDATE member_reminders
      SET status = 'cancelled',
          finished_at = COALESCE(
            (SELECT m.left_at FROM members AS m WHERE m.id = member_reminders.member_id AND m.left_at IS NOT NULL),
            ?1
          ),
          claimed_at = NULL
      WHERE status = 'open'
        AND channel_ref IS NULL
        AND dm_ref IS NULL
        AND EXISTS (
          SELECT 1 FROM members AS m
          WHERE m.id = member_reminders.member_id AND m.left_at IS NOT NULL
        )`).bind(now),
          db.prepare(`UPDATE member_reminders
      SET status = 'sent',
          delivered_via = COALESCE(delivered_via, CASE WHEN channel_ref IS NOT NULL THEN 'channel' ELSE 'dm' END),
          finished_at = COALESCE(finished_at, ?1),
          claimed_at = NULL
      WHERE status = 'open'
        AND (channel_ref IS NOT NULL OR dm_ref IS NOT NULL)
        AND EXISTS (
          SELECT 1 FROM members AS m
          WHERE m.id = member_reminders.member_id AND m.left_at IS NOT NULL
        )`).bind(now),
        ],
      )),

      updateDisplayName: (memberId, shown) => tryD1("guild-sync.updateDisplayName", async () => {
        const renamed = await db.prepare("UPDATE members SET display_name = ? WHERE id = ? AND left_at IS NULL AND display_name <> ?")
          .bind(shown, memberId, shown).run();

        return renamed.meta.changes === 1;
      }),

      updateDisplayNames: (updates, onCommitted) => {
        if (updates.length === 0) return Effect.succeed(false);

        return Effect.gen(function* () {
          let changed = false;

          for (let offset = 0; offset < updates.length; offset += DISPLAY_NAME_BATCH_SIZE) {
            const chunk = updates.slice(offset, offset + DISPLAY_NAME_BATCH_SIZE);

            const results = yield* runD1BatchWith(
              db,
              "guild-sync.updateDisplayNames",
              batchRequired("D1 batch is required for updating member display names"),
              () => chunk.map(update =>
                db.prepare("UPDATE members SET display_name = ? WHERE id = ? AND left_at IS NULL AND display_name <> ?")
                  .bind(update.shown, update.memberId, update.shown)),
            );

            if (results.some(result => result.meta.changes > 0)) {
              changed = true;
              onCommitted?.();
            }
          }

          return changed;
        });
      },

      listHeldDepartedSignups: now => tryD1("guild-sync.listHeldDepartedSignups", async () =>
        (await db.prepare(`
    SELECT DISTINCT r.event_id, s.member_id, m.display_name FROM signups AS s
    JOIN members AS m ON m.id = s.member_id AND m.left_at IS NOT NULL
    JOIN raids AS r ON r.id = s.raid_id
    WHERE (s.state <> 'out' OR s.event_place IS NOT NULL) AND r.event_id IS NOT NULL AND r.status = 'planned' AND julianday(r.ends_at) > julianday(?)
    ORDER BY r.starts_at, r.id, s.member_id LIMIT 50
  `).bind(now).all<HeldDepartedSignupRow>()).results),

      markDepartedSignupOut: (now, memberId, eventId, eventVersion) => Effect.asVoid(tryD1("guild-sync.markDepartedSignupOut", () =>
        db.prepare("UPDATE signups SET state = 'out', event_place = NULL, raid_group = NULL, updated_at = ? WHERE member_id = ? AND (state <> 'out' OR event_place IS NOT NULL OR raid_group IS NOT NULL) AND raid_id IN (SELECT id FROM raids WHERE event_id = ? AND status = 'planned' AND event_version = ?) AND EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NOT NULL)")
          .bind(now, memberId, eventId, eventVersion, memberId).run())),

      isDeparted: memberId => tryD1("guild-sync.isDeparted", async () =>
        await db.prepare("SELECT 1 FROM members WHERE id = ? AND left_at IS NOT NULL").bind(memberId).first() !== null),
    }));
  }
}
