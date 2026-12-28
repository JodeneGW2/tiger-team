import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface RaidJobRaidRow {
  readonly id: number;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly instance: string;
  readonly size: number;
  readonly is_optional: number;
  readonly status: string;
  readonly discord_msg: string | null;
  readonly discord_thread: string | null;
  readonly event_id: string | null;
  readonly held_until: string | null;
}

export interface RaidCardSignupRow {
  readonly display_name: string;
  readonly character_name: string | null;
  readonly state: string;
}

function makeRaidJobService(db: D1Database) {
  return {
    listMaintenanceRaids: (now: string): Effect.Effect<readonly RaidJobRaidRow[], D1Failed> =>
      tryD1("raidJob.listMaintenanceRaids", async () => {
        const rows = await db.prepare(`
          SELECT id, starts_at, ends_at, instance, size, is_optional, status,
                 discord_msg, discord_thread, event_id, held_until
          FROM raids
          WHERE status IN ('planned', 'live', 'done')
            AND held_until IS NULL
            AND julianday(ends_at) >= julianday(?) - 1
            AND julianday(starts_at) <= julianday(?) + 1
          ORDER BY starts_at, id
        `).bind(now, now).all<RaidJobRaidRow>();

        return rows.results;
      }),

    markRaidLive: (raidId: number, now: string): Effect.Effect<void, D1Failed> =>
      Effect.asVoid(tryD1("raidJob.markRaidLive", () =>
        db.prepare("UPDATE raids SET status = 'live' WHERE id = ? AND status = 'planned' AND held_until IS NULL AND julianday(starts_at) <= julianday(?) AND julianday(ends_at) > julianday(?)").bind(raidId, now, now).run(),
      )),

    markRaidDone: (raidId: number, now: string): Effect.Effect<void, D1Failed> =>
      Effect.asVoid(tryD1("raidJob.markRaidDone", () =>
        db.prepare("UPDATE raids SET status = 'done' WHERE id = ? AND status IN ('planned', 'live') AND held_until IS NULL AND julianday(ends_at) <= julianday(?)").bind(raidId, now).run(),
      )),

    readRaid: (raidId: number): Effect.Effect<RaidJobRaidRow | null, D1Failed> =>
      tryD1("raidJob.readRaid", () =>
        db.prepare(`
          SELECT id, starts_at, ends_at, instance, size, is_optional, status,
                 discord_msg, discord_thread, event_id, held_until
          FROM raids WHERE id = ?
        `).bind(raidId).first<RaidJobRaidRow>(),
      ),

    listRaidCardSignups: (raidId: number): Effect.Effect<readonly RaidCardSignupRow[], D1Failed> =>
      tryD1("raidJob.listRaidCardSignups", async () => {
        const rows = await db.prepare(`
          SELECT members.display_name, characters.first_name || ' ' || characters.last_name AS character_name, signups.state
          FROM signups
          JOIN members ON members.id = signups.member_id AND members.left_at IS NULL
          LEFT JOIN characters ON characters.id = signups.character_id AND characters.member_id = signups.member_id
          WHERE signups.raid_id = ?
          ORDER BY CASE signups.state WHEN 'in' THEN 0 WHEN 'late' THEN 1 WHEN 'reserve' THEN 2 ELSE 3 END,
                   members.display_name
        `).bind(raidId).all<RaidCardSignupRow>();

        return rows.results;
      }),

    listRaidBossNames: (raidId: number): Effect.Effect<readonly { readonly boss: string }[], D1Failed> =>
      tryD1("raidJob.listRaidBossNames", async () => {
        const rows = await db.prepare("SELECT boss FROM raid_bosses WHERE raid_id = ? ORDER BY position, boss")
          .bind(raidId).all<{ readonly boss: string }>();

        return rows.results;
      }),

    listRaidLeadOfficerIds: (): Effect.Effect<readonly string[], D1Failed> =>
      tryD1("raidJob.listRaidLeadOfficerIds", async () => {
        const rows = await db.prepare(`
          SELECT id FROM members
          WHERE left_at IS NULL AND rank = 'officer' AND json_valid(duties) = 1
            AND EXISTS (SELECT 1 FROM json_each(duties) WHERE value = 'raid_lead')
          ORDER BY id
        `).all<{ readonly id: string }>();

        return rows.results.map(row => row.id);
      }),

    setRaidDiscordThreadIfMissing: (raidId: number, threadId: string): Effect.Effect<string | null, D1Failed> =>
      tryD1("raidJob.setRaidDiscordThreadIfMissing", async () => {
        const row = await db.prepare(`
          UPDATE raids SET discord_thread = COALESCE(discord_thread, ?)
          WHERE id = ? AND status <> 'cancelled' AND held_until IS NULL
          RETURNING discord_thread
        `).bind(threadId, raidId).first<{ readonly discord_thread: string }>();

        return row?.discord_thread ?? null;
      }),

  };
}

export class RaidJobStore extends Context.Service<RaidJobStore, ReturnType<typeof makeRaidJobService>>()("tiger/bot/RaidJobStore") {
  static layer(db: D1Database): Layer.Layer<RaidJobStore> {
    return Layer.succeed(RaidJobStore, RaidJobStore.of(makeRaidJobService(db)));
  }
}
