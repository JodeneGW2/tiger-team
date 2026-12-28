import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface PendingChainMemberNotice {
  readonly notice_key: string;
  readonly member_id: string;
  readonly kind: "pass" | "possession" | "unresolved";
  readonly at: number;
}

export interface PendingChainIncident {
  readonly incident_key: string;
  readonly raid_id: number | null;
  readonly copy_key: string | null;
  readonly kind: string;
}

export interface UnreportedLegendaryRaid {
  readonly id: number;
  readonly title: string;
  readonly starts_at: string;
  readonly state: "incomplete" | null;
  readonly writer_count: number | null;
  readonly history: string | null;
  readonly gaps: string | null;
}

export interface OpenClosedRaidItem {
  readonly item_name: string;
  readonly copies: number;
}

const RELEASE_PENDING_INCIDENTS_SQL = `UPDATE qm_chain_incidents SET pending = 0 WHERE pending = 1 AND superseded_at IS NULL
    AND EXISTS (SELECT 1 FROM raids WHERE id = raid_id AND unixepoch(ends_at) + 21600 <= unixepoch(?))`;

const LIST_PENDING_MEMBER_NOTICES_SQL = `SELECT n.notice_key, n.member_id, n.kind, n.at FROM qm_chain_member_notices n
    WHERE n.notified_at IS NULL AND n.superseded_at IS NULL AND (n.kind <> 'unresolved' OR (n.at < unixepoch(?) AND EXISTS (
      SELECT 1 FROM qm_chain_copies c WHERE c.copy_key = json_extract(n.notice_key, '$[0]')
        AND json_extract(c.decision, '$.unresolved') = 1)))
    LIMIT 25`;

const MARK_MEMBER_NOTICE_NOTIFIED_SQL = "UPDATE qm_chain_member_notices SET notified_at = ? WHERE notice_key = ?";

const LIST_PENDING_INCIDENTS_SQL = "SELECT incident_key, raid_id, copy_key, kind FROM qm_chain_incidents WHERE notified_at IS NULL AND superseded_at IS NULL AND resolved_at IS NULL AND pending = 0 LIMIT 25";

const MARK_INCIDENT_NOTIFIED_SQL = "UPDATE qm_chain_incidents SET notified_at = ? WHERE incident_key = ?";

const LIST_UNREPORTED_RAIDS_SQL = `SELECT r.id, CASE WHEN r.title <> '' THEN r.title ELSE r.instance END AS title, r.starts_at, p.state, json_array_length(p.history) AS writer_count, p.history, p.gaps
    FROM raids r JOIN raid_loot_snapshots s ON s.raid_id = r.id
    LEFT JOIN qm_chain_reports p ON p.raid_id = r.id
    WHERE r.status <> 'cancelled' AND julianday(r.ends_at, '+6 hours') < julianday(?)
      AND json_type(s.payload, '$.legendary') = 'object' AND (p.state IS NULL OR p.state = 'incomplete')
      AND p.unreported_at IS NULL ORDER BY r.ends_at LIMIT 10`;

const LIST_LOOT_OFFICERS_SQL = `SELECT id FROM members WHERE left_at IS NULL
    AND (rank = 'gm' OR (rank = 'officer' AND json_valid(duties) AND EXISTS (SELECT 1 FROM json_each(duties) WHERE value = 'loot'))) ORDER BY id`;

const LIST_INSTALL_WRITERS_SQL = `SELECT DISTINCT d.member_id FROM json_each(?) h JOIN addon_installs a ON a.install_id = h.value
      JOIN addon_devices d ON d.id = a.device_id ORDER BY d.member_id`;

const MARK_RAID_UNREPORTED_SQL = `INSERT INTO qm_chain_reports (raid_id, state, history, gaps, updated_at, unreported_at)
      VALUES (?, 'incomplete', '[]', '[]', ?, ?) ON CONFLICT (raid_id) DO UPDATE SET unreported_at = excluded.unreported_at`;

const READ_SETTLEMENT_STATE_SQL = "SELECT state FROM addon_raid_settlements WHERE raid_id = ?";

const LIST_OPEN_CLOSED_RAID_ITEMS_SQL = `SELECT item_name, COUNT(*) AS copies FROM (
    SELECT slot_key, item_name, 0 AS recovered FROM addon_awards WHERE raid_id = ?1 AND state IN ('conflict', 'undelivered')
    UNION
    SELECT json_extract(e.payload, '$.slot_key'), json_extract(e.payload, '$.name'), 1 FROM addon_events e
    WHERE e.raid_id = ?1 AND e.install_id = ?2 AND e.seq IN (SELECT value FROM json_each(?3))
      AND NOT EXISTS (SELECT 1 FROM addon_awards a WHERE a.slot_key = json_extract(e.payload, '$.slot_key'))
    ) GROUP BY item_name ORDER BY MAX(recovered) DESC, item_name`;

const IS_ACTIVE_OFFICER_SQL = "SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL AND rank IN ('gm', 'officer')";

export interface AddonService {
  readonly releasePendingChainIncidents: (now: string) => Effect.Effect<void, D1Failed>;
  readonly listPendingChainMemberNotices: (now: string) => Effect.Effect<readonly PendingChainMemberNotice[], D1Failed>;
  readonly markChainMemberNoticeNotified: (noticeKey: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly listPendingChainIncidents: () => Effect.Effect<readonly PendingChainIncident[], D1Failed>;
  readonly markChainIncidentNotified: (incidentKey: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly listUnreportedLegendaryRaids: (now: string) => Effect.Effect<readonly UnreportedLegendaryRaid[], D1Failed>;
  readonly listLootOfficerIds: () => Effect.Effect<readonly string[], D1Failed>;
  readonly listInstallWriterMemberIds: (historyJson: string) => Effect.Effect<readonly string[], D1Failed>;
  readonly markLegendaryRaidUnreported: (raidId: number, now: string) => Effect.Effect<void, D1Failed>;
  readonly readSettlementState: (raidId: number) => Effect.Effect<string | null, D1Failed>;
  readonly listOpenClosedRaidItems: (raidId: number, installId: string, seqsJson: string) => Effect.Effect<readonly OpenClosedRaidItem[], D1Failed>;
  readonly isActiveOfficer: (memberId: string) => Effect.Effect<boolean, D1Failed>;
}

export class AddonStore extends Context.Service<AddonStore, AddonService>()("tiger/bot/AddonStore") {
  static layer(db: D1Database): Layer.Layer<AddonStore> {
    return Layer.succeed(AddonStore, AddonStore.of({
      releasePendingChainIncidents: now => Effect.asVoid(tryD1("addon.releasePendingChainIncidents", () =>
        db.prepare(RELEASE_PENDING_INCIDENTS_SQL).bind(now).run())),

      listPendingChainMemberNotices: now => tryD1("addon.listPendingChainMemberNotices", async () =>
        (await db.prepare(LIST_PENDING_MEMBER_NOTICES_SQL).bind(now).all<PendingChainMemberNotice>()).results),

      markChainMemberNoticeNotified: (noticeKey, now) => Effect.asVoid(tryD1("addon.markChainMemberNoticeNotified", () =>
        db.prepare(MARK_MEMBER_NOTICE_NOTIFIED_SQL).bind(now, noticeKey).run())),

      listPendingChainIncidents: () => tryD1("addon.listPendingChainIncidents", async () =>
        (await db.prepare(LIST_PENDING_INCIDENTS_SQL).all<PendingChainIncident>()).results),

      markChainIncidentNotified: (incidentKey, now) => Effect.asVoid(tryD1("addon.markChainIncidentNotified", () =>
        db.prepare(MARK_INCIDENT_NOTIFIED_SQL).bind(now, incidentKey).run())),

      listUnreportedLegendaryRaids: now => tryD1("addon.listUnreportedLegendaryRaids", async () =>
        (await db.prepare(LIST_UNREPORTED_RAIDS_SQL).bind(now).all<UnreportedLegendaryRaid>()).results),

      listLootOfficerIds: () => tryD1("addon.listLootOfficerIds", async () =>
        (await db.prepare(LIST_LOOT_OFFICERS_SQL).all<{ readonly id: string }>()).results.map(row => row.id)),

      listInstallWriterMemberIds: historyJson => tryD1("addon.listInstallWriterMemberIds", async () =>
        (await db.prepare(LIST_INSTALL_WRITERS_SQL).bind(historyJson).all<{ readonly member_id: string }>()).results.map(row => row.member_id)),

      markLegendaryRaidUnreported: (raidId, now) => Effect.asVoid(tryD1("addon.markLegendaryRaidUnreported", () =>
        db.prepare(MARK_RAID_UNREPORTED_SQL).bind(raidId, now, now).run())),

      readSettlementState: raidId => tryD1("addon.readSettlementState", async () =>
        (await db.prepare(READ_SETTLEMENT_STATE_SQL).bind(raidId).first<{ readonly state: string }>())?.state ?? null),

      listOpenClosedRaidItems: (raidId, installId, seqsJson) => tryD1("addon.listOpenClosedRaidItems", async () =>
        (await db.prepare(LIST_OPEN_CLOSED_RAID_ITEMS_SQL).bind(raidId, installId, seqsJson).all<OpenClosedRaidItem>()).results),

      isActiveOfficer: memberId => tryD1("addon.isActiveOfficer", async () =>
        await db.prepare(IS_ACTIVE_OFFICER_SQL).bind(memberId).first() !== null),
    }));
  }
}
