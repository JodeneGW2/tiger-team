import { READ_ACTIVE_MEMBER_RANK_SQL } from "./raid-ranks.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { raidLeadSql } from "./raid-store.ts";
import { tryD1, type D1Failed } from "./d1.ts";

export interface RaidRow {
  readonly id: number;
  readonly title: string;
  readonly instance: string;
  readonly starts_at: string;
  readonly status: string;
  readonly signed_in: number;
}

export interface BossRow {
  readonly raid: number;
  readonly boss: string;
  readonly status: string;
  readonly pulls: number;
  readonly killed_at: string | null;
}

export interface RankMain {
  readonly name: string;
  readonly className: string;
  readonly role: string;
}

export interface RaidTotalsRow {
  readonly held: number | null;
  readonly upcoming: number | null;
  readonly cancelled: number | null;
  readonly first_held: string | null;
  readonly last_held: string | null;
}

export interface PastRaidRow extends RaidRow {
  readonly attended: number | null;
}

export interface RaidOverviewInput {
  readonly now: string;
  readonly window: string;
  readonly filter: string | null;
  readonly limit: number;
}

export interface RaidOverview {
  readonly totals: RaidTotalsRow | null;
  readonly past: readonly PastRaidRow[];
  readonly upcoming: readonly RaidRow[];
  readonly bosses: readonly BossRow[];
}

export interface RankCountRow {
  readonly rank: string;
  readonly members: number;
  readonly tank: number;
  readonly healer: number;
  readonly melee: number;
  readonly ranged: number;
}

export interface ActiveMemberRow {
  readonly id: string;
  readonly name: string;
  readonly rank: string;
  readonly crew: string | null;
  readonly duties: string;
  readonly joined_at: string;
}

export interface CharacterLookupRow {
  readonly member_id: string;
  readonly name: string;
  readonly class: string;
  readonly spec: string;
  readonly is_main: number;
  readonly active: number;
}

export interface NamedMemberSource {
  readonly members: readonly ActiveMemberRow[];
  readonly characters: readonly CharacterLookupRow[];
}

export interface MemberCharacterRow {
  readonly id: number;
  readonly member_id: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly class: string;
  readonly spec: string;
}

export interface ApplicationStatusCount {
  readonly status: string;
  readonly applications: number;
}

export interface OfficerApplicationCounts {
  readonly applications: readonly ApplicationStatusCount[];
  readonly openTrialReviews: number;
}

export interface JoinedMemberRow {
  readonly id: string;
  readonly name: string;
  readonly rank: string;
  readonly crew: string | null;
  readonly joined_at: string;
  readonly main: string | null;
  readonly character: string | null;
}

export interface TrialMemberRow {
  readonly id: string;
  readonly name: string;
  readonly joined_at: string;
  readonly character: string | null;
}

export interface CrewCountRow {
  readonly crew: string;
  readonly members: number;
}

export interface MemberWindow {
  readonly joined: readonly JoinedMemberRow[];
  readonly trials: readonly TrialMemberRow[];
  readonly leftInWindow: number;
  readonly crews: readonly CrewCountRow[];
}

export interface RosterPageRow {
  readonly discord: string;
  readonly mention: string;
  readonly character: string | null;
  readonly role: string | null;
}

export interface CallerRow {
  readonly rank: string;
  readonly lead: number;
}

const RAID_TOTALS_SQL = `SELECT
    SUM(CASE WHEN status != 'cancelled' AND ends_at < ?1 THEN 1 ELSE 0 END) AS held,
    SUM(CASE WHEN status = 'planned' AND ends_at >= ?1 THEN 1 ELSE 0 END) AS upcoming,
    SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
    MIN(CASE WHEN status != 'cancelled' AND ends_at < ?1 THEN starts_at END) AS first_held,
    MAX(CASE WHEN status != 'cancelled' AND ends_at < ?1 THEN starts_at END) AS last_held
    FROM raids WHERE held_until IS NULL`;

const PAST_RAIDS_SQL = `SELECT r.id, r.title, r.instance, r.starts_at, r.status,
      (SELECT COUNT(*) FROM signups s WHERE s.raid_id = r.id AND s.state = 'in') AS signed_in,
      (SELECT SUM(CASE
          WHEN a.status IN ('present', 'late', 'left_early') THEN 1
          WHEN a.status IN ('no_show', 'reserve_unused', 'excused') THEN 0
        END) FROM attendance a WHERE a.raid_id = r.id) AS attended
    FROM raids r WHERE r.held_until IS NULL AND r.ends_at < ?1 AND r.starts_at >= ?2 AND (?3 IS NULL OR lower(r.title || ' ' || r.instance) LIKE ?3 ESCAPE '\\')
    ORDER BY r.starts_at DESC LIMIT ?4`;

const UPCOMING_RAIDS_SQL = "SELECT id, title, instance, starts_at, status, (SELECT COUNT(*) FROM signups s JOIN members m ON m.id = s.member_id AND m.left_at IS NULL WHERE s.raid_id = raids.id AND s.state = 'in') AS signed_in FROM raids WHERE ends_at >= ? AND status = 'planned' AND held_until IS NULL ORDER BY starts_at LIMIT 5";

const RAID_BOSSES_SQL = `SELECT r.id AS raid, b.boss, b.status, b.pulls, b.killed_at FROM raid_bosses b JOIN raids r ON r.id = b.raid_id
    WHERE r.held_until IS NULL AND r.starts_at >= ?1 AND (?2 IS NULL OR lower(b.boss || ' ' || r.instance) LIKE ?2 ESCAPE '\\') ORDER BY r.starts_at DESC, b.position LIMIT 60`;

const ROSTER_COUNTS_SQL = `WITH active AS (
    SELECT m.id, m.rank, (
      SELECT c.role FROM characters c
      WHERE c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
      ORDER BY c.id LIMIT 1
    ) AS main_role
    FROM members m WHERE m.left_at IS NULL
  )
  SELECT rank, COUNT(*) AS members,
    SUM(CASE WHEN rank IN ('raider', 'officer', 'gm') AND main_role = 'tank' THEN 1 ELSE 0 END) AS tank,
    SUM(CASE WHEN rank IN ('raider', 'officer', 'gm') AND main_role = 'healer' THEN 1 ELSE 0 END) AS healer,
    SUM(CASE WHEN rank IN ('raider', 'officer', 'gm') AND main_role = 'melee' THEN 1 ELSE 0 END) AS melee,
    SUM(CASE WHEN rank IN ('raider', 'officer', 'gm') AND main_role = 'ranged' THEN 1 ELSE 0 END) AS ranged
  FROM active GROUP BY rank ORDER BY members DESC, rank`;

const ACTIVE_MEMBERS_SQL = "SELECT id, display_name AS name, rank, crew, duties, joined_at FROM members WHERE left_at IS NULL ORDER BY joined_at, id";

const ALL_CHARACTERS_SQL = "SELECT member_id, first_name || ' ' || last_name AS name, class, spec, is_main, archived_at IS NULL AS active FROM characters ORDER BY id";

const ACTIVE_CHARACTERS_FOR_MEMBERS_SQL = "SELECT id, member_id, first_name, last_name, class, spec FROM characters WHERE archived_at IS NULL AND member_id IN (SELECT value FROM json_each(?)) ORDER BY is_main DESC, id";

const APPLICATIONS_BY_STATUS_SQL = "SELECT status, COUNT(*) AS applications FROM applications WHERE archived_at IS NULL GROUP BY status";

const OPEN_TRIAL_REVIEWS_SQL = "SELECT COUNT(*) AS n FROM trial_reviews WHERE status = 'open'";

const JOINED_IN_WINDOW_SQL = `SELECT m.id, m.display_name AS name, m.rank, m.crew, m.joined_at,
      c.class || ' ' || c.spec AS main, c.first_name || ' ' || c.last_name AS character
    FROM members m LEFT JOIN characters c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
    WHERE m.left_at IS NULL AND m.joined_at >= ?1 ORDER BY m.joined_at DESC LIMIT ?2`;

const TRIAL_MEMBERS_SQL = "SELECT m.id, m.display_name AS name, m.joined_at, c.first_name || ' ' || c.last_name AS character FROM members m LEFT JOIN characters c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL WHERE m.left_at IS NULL AND m.rank = 'trial' ORDER BY m.joined_at DESC LIMIT 20";

const LEFT_IN_WINDOW_SQL = "SELECT COUNT(*) AS n FROM members WHERE left_at IS NOT NULL AND left_at >= ?";

const CREW_COUNTS_SQL = "SELECT crew, COUNT(*) AS members FROM members WHERE left_at IS NULL AND crew IS NOT NULL GROUP BY crew ORDER BY crew";

const ROSTER_PAGE_SQL = `SELECT m.display_name AS discord, '<@' || m.id || '>' AS mention,
      c.first_name || ' ' || c.last_name AS character, c.role
    FROM members m LEFT JOIN characters c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
    WHERE m.left_at IS NULL AND m.rank IN ('raider', 'officer', 'gm')
    ORDER BY m.id LIMIT ? OFFSET ?`;

const DM_CHANNEL_SQL = "SELECT 1 AS dm FROM dm_channels WHERE channel_id = ? AND user_id = ?";

const MAIN_CHARACTER_SQL = "SELECT first_name || ' ' || last_name AS name, class AS className, role FROM characters WHERE member_id = ? AND is_main = 1 AND archived_at IS NULL";

const FOUNDING_MEMBER_SQL = "SELECT founding FROM members WHERE id = ?";

export class GuildFactsStore extends Context.Service<GuildFactsStore, {
  readonly readRaidOverview: (input: RaidOverviewInput) => Effect.Effect<RaidOverview, D1Failed>;
  readonly readRosterCounts: () => Effect.Effect<readonly RankCountRow[], D1Failed>;
  readonly readNamedMemberSource: () => Effect.Effect<NamedMemberSource, D1Failed>;
  readonly readActiveCharactersForMembers: (memberIds: readonly string[]) => Effect.Effect<readonly MemberCharacterRow[], D1Failed>;
  readonly readOfficerApplicationCounts: () => Effect.Effect<OfficerApplicationCounts, D1Failed>;
  readonly readMemberWindow: (window: string, limit: number) => Effect.Effect<MemberWindow, D1Failed>;
  readonly readRosterPage: (offset: number, limit: number) => Effect.Effect<readonly RosterPageRow[], D1Failed>;
  readonly readCaller: (memberId: string) => Effect.Effect<CallerRow | null, D1Failed>;
  readonly isDmChannel: (channelId: string, userId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readCallerRank: (memberId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readMainCharacter: (memberId: string) => Effect.Effect<RankMain | null, D1Failed>;
  readonly isFoundingMember: (memberId: string) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/GuildFactsStore") {
  static layer(db: D1Database): Layer.Layer<GuildFactsStore> {
    return Layer.succeed(GuildFactsStore, GuildFactsStore.of({
      readRaidOverview: input => tryD1("guild-facts.readRaidOverview", async () => {
        const [totals, past, upcoming, bosses] = await Promise.all([
          db.prepare(RAID_TOTALS_SQL).bind(input.now).first<RaidTotalsRow>(),
          db.prepare(PAST_RAIDS_SQL).bind(input.now, input.window, input.filter, input.limit).all<PastRaidRow>(),
          db.prepare(UPCOMING_RAIDS_SQL).bind(input.now).all<RaidRow>(),
          db.prepare(RAID_BOSSES_SQL).bind(input.window, input.filter).all<BossRow>(),
        ]);

        return { totals, past: past.results, upcoming: upcoming.results, bosses: bosses.results };
      }),
      readRosterCounts: () => tryD1("guild-facts.readRosterCounts", async () => (
        await db.prepare(ROSTER_COUNTS_SQL).all<RankCountRow>()
      ).results),
      readNamedMemberSource: () => tryD1("guild-facts.readNamedMemberSource", async () => {
        const [members, characters] = await Promise.all([
          db.prepare(ACTIVE_MEMBERS_SQL).all<ActiveMemberRow>(),
          db.prepare(ALL_CHARACTERS_SQL).all<CharacterLookupRow>(),
        ]);

        return { members: members.results, characters: characters.results };
      }),
      readActiveCharactersForMembers: memberIds => tryD1("guild-facts.readActiveCharactersForMembers", async () => (
        await db.prepare(ACTIVE_CHARACTERS_FOR_MEMBERS_SQL).bind(JSON.stringify(memberIds)).all<MemberCharacterRow>()
      ).results),
      readOfficerApplicationCounts: () => tryD1("guild-facts.readOfficerApplicationCounts", async () => {
        const [applications, reviews] = await Promise.all([
          db.prepare(APPLICATIONS_BY_STATUS_SQL).all<ApplicationStatusCount>(),
          db.prepare(OPEN_TRIAL_REVIEWS_SQL).first<{ readonly n: number }>(),
        ]);

        return { applications: applications.results, openTrialReviews: reviews?.n ?? 0 };
      }),
      readMemberWindow: (window, limit) => tryD1("guild-facts.readMemberWindow", async () => {
        const [joined, trials, left, crews] = await Promise.all([
          db.prepare(JOINED_IN_WINDOW_SQL).bind(window, limit).all<JoinedMemberRow>(),
          db.prepare(TRIAL_MEMBERS_SQL).all<TrialMemberRow>(),
          db.prepare(LEFT_IN_WINDOW_SQL).bind(window).first<{ readonly n: number }>(),
          db.prepare(CREW_COUNTS_SQL).all<CrewCountRow>(),
        ]);

        return {
          joined: joined.results,
          trials: trials.results,
          leftInWindow: left?.n ?? 0,
          crews: crews.results,
        };
      }),
      readRosterPage: (offset, limit) => tryD1("guild-facts.readRosterPage", async () => (
        await db.prepare(ROSTER_PAGE_SQL).bind(limit + 1, offset).all<RosterPageRow>()
      ).results),
      readCaller: memberId => tryD1("guild-facts.readCaller", () => (
        db.prepare(`SELECT rank, ${raidLeadSql()} AS lead FROM members WHERE id = ? AND left_at IS NULL`).bind(memberId).first<CallerRow>()
      )),
      isDmChannel: (channelId, userId) => tryD1("guild-facts.isDmChannel", async () => (
        await db.prepare(DM_CHANNEL_SQL).bind(channelId, userId).first() !== null
      )),
      readCallerRank: memberId => tryD1("guild-facts.readCallerRank", async () => (
        (await db.prepare(READ_ACTIVE_MEMBER_RANK_SQL).bind(memberId).first<{ readonly rank: string }>())?.rank ?? null
      )),
      readMainCharacter: memberId => tryD1("guild-facts.readMainCharacter", () => (
        db.prepare(MAIN_CHARACTER_SQL).bind(memberId).first<RankMain>()
      )),
      isFoundingMember: memberId => tryD1("guild-facts.isFoundingMember", async () => (
        (await db.prepare(FOUNDING_MEMBER_SQL).bind(memberId).first<{ readonly founding: number }>())?.founding === 1
      )),
    }));
  }
}
