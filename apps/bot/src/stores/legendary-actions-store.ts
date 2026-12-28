import type { ActiveMemberMainRow } from "./addon-sync-store.ts";
import type { RosterCharacterRow } from "./addon-settlement-store.ts";
import { RAID_RANK_SQL } from "./raid-ranks.ts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import type { LegendaryMembershipFact } from "@tiger/core/legendary-snapshot";
import type { D1Database, D1Result, D1Value } from "@tiger/core/d1-types";
import { heldRaidVisible } from "./raid-store.ts";
import { D1Failed, tryD1 } from "./d1.ts";
import { duplicateHolderStatements } from "./legendary-holders.ts";

const activeMemberSQL = "EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL)";

const existingMemberSQL = "EXISTS (SELECT 1 FROM members WHERE id = ?)";

const officerSQL = `EXISTS (SELECT 1 FROM members WHERE id = ? AND left_at IS NULL
  AND (rank = 'gm' OR (rank = 'officer' AND EXISTS (SELECT 1 FROM json_each(duties) WHERE value = 'loot'))))`;

const savedEventSchema = Schema.Struct({ id: Schema.Int, raid_id: Schema.NullOr(Schema.Int) });

const decodeSavedEvent = Schema.decodeUnknownSync(savedEventSchema);

export class LegendaryActionsStoreError extends Data.TaggedError("LegendaryActionsStoreError")<{
  readonly code: "batch_required" | "duplicate_holder_batch_failed";
  readonly reason: string;
}> {}

export interface ActionActor {
  readonly memberId: string;
  readonly now: string;
  readonly key: string;
}

export type WriteCondition =
  | { readonly kind: "replay_only" }
  | { readonly kind: "held_transfer"; readonly recordId: number; readonly chainId: number; readonly viewerId: string }
  | {
    readonly kind: "awarded_copy";
    readonly chainId: number;
    readonly copyKey: string;
    readonly raidId: number;
    readonly winnerId: string;
    readonly viewerId: string;
    readonly unresolvedOnly: boolean;
  }
  | { readonly kind: "open_writer_gap"; readonly raidId: number; readonly installId: string }
  | { readonly kind: "active_holder"; readonly chainId: number; readonly copyKey: string; readonly memberId: string; readonly evidence: string };

function writePredicate(condition: WriteCondition): { readonly sql: string; readonly values: readonly D1Value[] } {
  return Match.value(condition).pipe(
    Match.discriminatorsExhaustive("kind")({
      replay_only: () => ({ sql: "0", values: [] }),
      held_transfer: held => ({
        sql: `EXISTS (SELECT 1 FROM qm_chain_events e JOIN raids r ON r.id = e.raid_id
          WHERE e.id = ? AND e.chain_id = ? AND e.kind = 'corrective_transfer' AND ${heldRaidVisible("r.held_until")})`,
        values: [held.recordId, held.chainId, held.viewerId],
      }),
      awarded_copy: awarded => ({
        sql: `EXISTS (SELECT 1 FROM qm_chain_copies c JOIN raids r ON r.id = c.raid_id
          WHERE c.chain_id = ? AND c.copy_key = ? AND c.raid_id = ? AND c.decision IS NOT NULL
            AND json_extract(c.decision, '$.winner') = ?${awarded.unresolvedOnly ? " AND json_extract(c.decision, '$.unresolved') = 1" : ""}
            AND ${heldRaidVisible("r.held_until")})`,
        values: [awarded.chainId, awarded.copyKey, awarded.raidId, awarded.winnerId, awarded.viewerId],
      }),
      open_writer_gap: gap => ({
        sql: `EXISTS (SELECT 1 FROM qm_chain_reports r, json_each(r.gaps) gap
          WHERE r.raid_id = ? AND gap.value ->> '$.installId' = ? AND gap.value ->> '$.lost' = 0)`,
        values: [gap.raidId, gap.installId],
      }),
      active_holder: holder => ({
        sql: `EXISTS (SELECT 1 FROM qm_chain_active_holders h
          WHERE h.chain_id = ? AND h.copy_key = ? AND h.member_id = ? AND h.evidence = ?)`,
        values: [holder.chainId, holder.copyKey, holder.memberId, holder.evidence],
      }),
    }),
  );
}

export interface SaveOptions {
  readonly evidence?: string;
  readonly ref?: number;
  readonly copy?: string | undefined;
  readonly raid?: number | undefined;
  readonly reason?: string;
  readonly condition?: WriteCondition | undefined;
}

export interface BoardChainRecord {
  readonly id: number;
  readonly name: string;
  readonly version: number | null;
  readonly active: number | null;
  readonly classes: string | null;
  readonly roles: string | null;
  readonly components: string | null;
  readonly activated: number;
}

export interface BoardRosterRecord {
  readonly id: string;
  readonly first_name: string | null;
  readonly last_name: string | null;
  readonly class: string | null;
  readonly role: string | null;
}

export interface BoardFactRecord {
  readonly id: number;
  readonly member_id: string;
  readonly kind: LegendaryMembershipFact["kind"];
  readonly by: string;
  readonly at: string;
  readonly voids_id: number | null;
  readonly reason: string | null;
  readonly fact_key: string | null;
}

export interface ChainIdentityRow {
  readonly id: number;
  readonly name: string;
  readonly precursor_id: number;
}

export interface MemberFactRow {
  readonly id: number;
  readonly kind: string;
  readonly voids_id: number | null;
  readonly by: string;
  readonly at: string;
  readonly evidence: string | null;
  readonly raid_id: number | null;
  readonly copy_key: string | null;
}

export interface ChainVersionRow {
  readonly version: number;
  readonly active: number;
  readonly classes: string;
  readonly roles: string;
  readonly components: string;
  readonly effective_at: string;
}

export interface CopyRefRow {
  readonly raid_id: number;
  readonly ends_at: string;
}

export interface SavedEventOutcome {
  readonly id: number;
  readonly replayRaidId: number | null;
}

export interface MainEligibilityRow {
  readonly role: string;
  readonly class: string;
}

export interface ActivationEventRow {
  readonly raid_start: number | null;
  readonly event_id: string;
  readonly install_id: string;
  readonly seq: number;
  readonly at: number;
  readonly payload: string;
  readonly raid_id: number | null;
  readonly member_id: string;
}

export interface UnassignedBoughIncidentRow {
  readonly id: number;
  readonly raid_id: number | null;
  readonly item_name: string;
}

export interface StoredCopyRow {
  readonly copy_key: string;
  readonly raid_id: number;
  readonly title: string;
  readonly decision: string | null;
}

export interface StoredReportRow {
  readonly raid_id: number;
  readonly state: string;
  readonly gaps: string;
}

export interface StoredIncidentRow {
  readonly kind: string;
  readonly superseded_at: string | null;
  readonly resolved_at: string | null;
  readonly pending: number;
}

export interface ConcurrentRosterRow {
  readonly id: number;
  readonly at: number;
  readonly payload: string;
}

export interface CorrectiveTransferRow {
  readonly evidence: string;
  readonly raid_id: number;
  readonly copy_key: string;
}

export interface VersionReceiptRow {
  readonly version: number;
  readonly at: string;
  readonly effective_at: string;
  readonly announcement: string;
}

export interface EligibleMainRow {
  readonly name: string;
  readonly class: string;
  readonly role: string;
}

export interface InsertVersionInput {
  readonly chainId: number;
  readonly version: number;
  readonly active: number;
  readonly classesJson: string;
  readonly rolesJson: string;
  readonly componentsJson: string;
  readonly memberId: string;
  readonly reason: string;
  readonly at: string;
  readonly effectiveAt: string;
  readonly requestKey: string;
  readonly announcement: string;
}

export interface HolderRefRow {
  readonly member_id: string;
  readonly raid_id: number | null;
}

export interface OtherHolderRow {
  readonly member_id: string;
  readonly evidence: string;
}

export interface TransferEventRow {
  readonly member_id: string;
  readonly raid_id: number;
  readonly copy_key: string;
}

interface SavedMatch {
  readonly where: string;
  readonly values: readonly D1Value[];
}

function savedMatch(
  actor: ActionActor,
  chainId: number,
  memberId: string,
  kind: string,
  source: "member" | "officer" | "check",
  options: SaveOptions,
): SavedMatch {
  const actorGuard = source === "member" ? activeMemberSQL : officerSQL;

  const values: readonly D1Value[] = [
    `command:${actor.key}`,
    actor.memberId,
    chainId,
    memberId,
    kind,
    source,
    options.evidence ?? null,
    options.ref ?? null,
    options.raid ?? null,
    options.copy ?? null,
    options.reason ?? null,
    actor.memberId,
  ];

  return {
    where: `fact_key = ? AND by = ? AND chain_id = ? AND member_id = ? AND kind = ? AND source = ?
        AND evidence IS ? AND voids_id IS ? AND raid_id IS ? AND copy_key IS ? AND reason IS ? AND ${actorGuard}`,
    values,
  };
}

export class LegendaryActionsStore extends Context.Service<LegendaryActionsStore, {
  readonly readBoardChain: (slug: string, now: string) => Effect.Effect<BoardChainRecord | null, D1Failed>;
  readonly readBoardMains: () => Effect.Effect<readonly BoardRosterRecord[], D1Failed>;
  readonly readBoardFacts: (chainId: number) => Effect.Effect<readonly BoardFactRecord[], D1Failed>;
  readonly readBoardPendingWinners: (chainId: number) => Effect.Effect<readonly string[], D1Failed>;
  readonly isActiveMember: (memberId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readChainBySlug: (slug: string) => Effect.Effect<ChainIdentityRow | null, D1Failed>;
  readonly readMemberFacts: (chainId: number, memberId: string, viewerId: string) => Effect.Effect<readonly MemberFactRow[], D1Failed>;
  readonly readLatestVersion: (chainId: number, at?: string) => Effect.Effect<ChainVersionRow | null, D1Failed>;
  readonly readCopy: (chainId: number, copy: string, actorId: string) => Effect.Effect<CopyRefRow | null, D1Failed>;
  readonly hasSavedEvent: (
    actor: ActionActor,
    chainId: number,
    memberId: string,
    kind: string,
    source: "member" | "officer" | "check",
    options: SaveOptions,
  ) => Effect.Effect<boolean, D1Failed>;
  readonly saveEvent: (
    actor: ActionActor,
    chainId: number,
    memberId: string,
    kind: string,
    source: "member" | "officer" | "check",
    options?: SaveOptions,
  ) => Effect.Effect<SavedEventOutcome | null, D1Failed>;
  readonly readActiveRaidMemberIds: () => Effect.Effect<readonly string[], D1Failed>;
  readonly readMainEligibility: (memberId: string) => Effect.Effect<MainEligibilityRow | null, D1Failed>;
  readonly readOpenWinnerCopies: (chainId: number, memberId: string) => Effect.Effect<readonly string[], D1Failed>;
  readonly readDeclaration: (requestKey: string, chainId: number, memberId: string) => Effect.Effect<{ readonly copy_key: string | null } | null, D1Failed>;
  readonly readActivationEvents: () => Effect.Effect<readonly ActivationEventRow[], D1Failed>;
  readonly readAllCharacters: () => Effect.Effect<readonly RosterCharacterRow[], D1Failed>;
  readonly readUnassignedBoughIncidents: () => Effect.Effect<readonly UnassignedBoughIncidentRow[], D1Failed>;
  readonly readVersions: (chainId: number) => Effect.Effect<readonly ChainVersionRow[], D1Failed>;
  readonly readMemberProfiles: (memberIds: readonly string[]) => Effect.Effect<readonly ActiveMemberMainRow[], D1Failed>;
  readonly readCopies: (chainId: number, raid: number | undefined, copy: string | undefined, actorId: string, offset: number) => Effect.Effect<readonly StoredCopyRow[], D1Failed>;
  readonly readReports: (raid: number | undefined, actorId: string, offset: number) => Effect.Effect<readonly StoredReportRow[], D1Failed>;
  readonly readIncidents: (auditRaid: number, actorId: string, copy: string | undefined) => Effect.Effect<readonly StoredIncidentRow[], D1Failed>;
  readonly readConcurrentRosters: (raidId: number, lootOpenAt: number, actorId: string) => Effect.Effect<readonly ConcurrentRosterRow[], D1Failed>;
  readonly readCorrectiveTransfer: (recordId: number, chainId: number, actorId: string) => Effect.Effect<CorrectiveTransferRow | null, D1Failed>;
  readonly readVersionReceipt: (requestKey: string, chainId: number, memberId: string) => Effect.Effect<VersionReceiptRow | null, D1Failed>;
  readonly readEligibleMains: () => Effect.Effect<readonly EligibleMainRow[], D1Failed>;
  readonly insertVersion: (input: InsertVersionInput) => Effect.Effect<boolean, D1Failed>;
  readonly readActiveHolder: (recordId: number, chainId: number) => Effect.Effect<HolderRefRow | null, D1Failed>;
  readonly readHolderEvent: (recordId: number, chainId: number) => Effect.Effect<HolderRefRow | null, D1Failed>;
  readonly readRaidEndsAt: (raidId: number) => Effect.Effect<string | null, D1Failed>;
  readonly hasOpenWriterGap: (raidId: number, installId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readOtherActiveHolder: (chainId: number, copy: string, excludeMemberId: string) => Effect.Effect<OtherHolderRow | null, D1Failed>;
  readonly readTransferEvent: (recordId: number, chainId: number) => Effect.Effect<TransferEventRow | null, D1Failed>;
  readonly hasPackage: (raidId: number, installId: string) => Effect.Effect<boolean, D1Failed>;
  readonly readInterestedMembers: (chainId: number) => Effect.Effect<readonly string[], D1Failed>;
  readonly hasActivation: (chainId: number) => Effect.Effect<boolean, D1Failed>;
  readonly readOpenSeasonWithOrder: () => Effect.Effect<number | null, D1Failed>;
  readonly hasCompletedJob: (jobId: string) => Effect.Effect<boolean, D1Failed>;
  readonly hasMissedActivationDm: (chainId: number) => Effect.Effect<boolean, D1Failed>;
  readonly insertActivation: (chainId: number, memberId: string, now: string, checksJson: string) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/LegendaryActionsStore") {
  static layer(db: D1Database): Layer.Layer<LegendaryActionsStore> {
    return Layer.succeed(LegendaryActionsStore, LegendaryActionsStore.of({
      readBoardChain: (slug, now) => tryD1("legendary-actions.readBoardChain", () => db.prepare(`
    SELECT c.id, c.name, v.version, v.active, v.classes, v.roles, v.components,
      EXISTS (
        SELECT 1 FROM qm_chain_activation a
        WHERE a.chain_id = c.id AND julianday(a.at) <= julianday(?2)
      ) AS activated
    FROM qm_chains c
    LEFT JOIN qm_chain_versions v ON v.chain_id = c.id AND v.version = (
      SELECT w.version FROM qm_chain_versions w
      WHERE w.chain_id = c.id AND julianday(w.effective_at) <= julianday(?2)
      ORDER BY w.version DESC LIMIT 1
    )
    WHERE c.slug = ?1
  `).bind(slug, now).first<BoardChainRecord>()),
      readBoardMains: () => tryD1("legendary-actions.readBoardMains", async () => (await db.prepare(`
      SELECT m.id, c.first_name, c.last_name, c.class, c.role
      FROM members m
      LEFT JOIN characters c ON c.member_id = m.id AND c.is_main = 1 AND c.archived_at IS NULL
      WHERE m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL})
    `).all<BoardRosterRecord>()).results),
      readBoardFacts: chainId => tryD1("legendary-actions.readBoardFacts", async () => (await db.prepare(`
      SELECT e.id, e.member_id, e.kind, e.by, e.at, e.voids_id, e.reason, e.fact_key
      FROM qm_chain_current_events e
      WHERE e.chain_id = ?1
        AND e.kind IN ('opt_in', 'leave', 'holder', 'holder_void', 'confirm_void')
        AND (e.raid_id IS NULL OR EXISTS (SELECT 1 FROM raids r WHERE r.id = e.raid_id AND r.held_until IS NULL))
      ORDER BY julianday(e.at), e.id
    `).bind(chainId).all<BoardFactRecord>()).results),
      readBoardPendingWinners: chainId => tryD1("legendary-actions.readBoardPendingWinners", async () => (await db.prepare(`
      SELECT DISTINCT json_extract(cp.decision, '$.winner') AS member_id
      FROM qm_chain_copies cp
      JOIN raids r ON r.id = cp.raid_id
      WHERE cp.chain_id = ?1
        AND r.held_until IS NULL
        AND cp.decision IS NOT NULL
        AND json_extract(cp.decision, '$.unresolved') = 1
        AND json_type(cp.decision, '$.winner') = 'text'
    `).bind(chainId).all<{ readonly member_id: string }>()).results.map(row => row.member_id)),
      isActiveMember: memberId => tryD1("legendary-actions.isActiveMember", async () =>
        await db.prepare(`SELECT 1 WHERE ${activeMemberSQL}`).bind(memberId).first() !== null),
      readChainBySlug: slug => tryD1("legendary-actions.readChainBySlug", () =>
        db.prepare("SELECT id, name, precursor_id FROM qm_chains WHERE slug = ?").bind(slug).first<ChainIdentityRow>()),
      readMemberFacts: (chainId, memberId, viewerId) => tryD1("legendary-actions.readMemberFacts", async () => (await db.prepare(`SELECT id, kind, voids_id, by, at, evidence, raid_id, copy_key
      FROM qm_chain_current_events WHERE chain_id = ? AND member_id = ?
      AND (raid_id IS NULL OR EXISTS (SELECT 1 FROM raids r WHERE r.id = qm_chain_current_events.raid_id AND ${heldRaidVisible("r.held_until")}))
      ORDER BY julianday(at), id`).bind(chainId, memberId, viewerId).all<MemberFactRow>()).results),
      readLatestVersion: (chainId, at) => tryD1("legendary-actions.readLatestVersion", () => db.prepare(`SELECT version, active, classes, roles, components, effective_at
      FROM qm_chain_versions WHERE chain_id = ? AND (? IS NULL OR julianday(effective_at) <= julianday(?))
      ORDER BY version DESC LIMIT 1`).bind(chainId, at ?? null, at ?? null).first<ChainVersionRow>()),
      readCopy: (chainId, copy, actorId) => tryD1("legendary-actions.readCopy", () => db.prepare(
        `SELECT c.raid_id, r.ends_at FROM qm_chain_copies c JOIN raids r ON r.id = c.raid_id WHERE c.chain_id = ? AND c.copy_key = ? AND c.decision IS NOT NULL AND ${heldRaidVisible("r.held_until")}`,
      ).bind(chainId, copy, actorId).first<CopyRefRow>()),
      hasSavedEvent: (actor, chainId, memberId, kind, source, options) => tryD1("legendary-actions.hasSavedEvent", async () => {
        const match = savedMatch(actor, chainId, memberId, kind, source, options);

        return await db.prepare(`SELECT 1 FROM qm_chain_events WHERE ${match.where}`).bind(...match.values).first() !== null;
      }),
      saveEvent: (actor, chainId, memberId, kind, source, options = {}) => {
        const evidence = options.evidence ?? null;
        const ref = options.ref ?? null;
        const raid = options.raid ?? null;
        const copy = options.copy ?? null;
        const reason = options.reason ?? null;
        const factKey = `command:${actor.key}`;
        const actorGuard = source === "member" ? activeMemberSQL : officerSQL;
        const targetGuard = source === "check" ? existingMemberSQL : activeMemberSQL;
        const predicate = options.condition === undefined ? undefined : writePredicate(options.condition);
        const extraGuard = predicate === undefined ? "" : ` AND ${predicate.sql}`;
        const extraValues = predicate?.values ?? [];
        const updatesDuplicates = raid === null && (kind === "holder" || kind === "holder_void");
        const batch = db.batch?.bind(db);

        if ((raid !== null || updatesDuplicates) && batch === undefined) {
          return Effect.fail(new D1Failed({
            operation: "legendary-actions.saveEvent",
            cause: new LegendaryActionsStoreError({ code: "batch_required", reason: "D1 batch is required for Legendary writes." }),
          }));
        }

        const insert = db.prepare(`INSERT INTO qm_chain_events (chain_id, member_id, kind, source, evidence, voids_id, raid_id, copy_key, reason, by, at, fact_key)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${actorGuard} AND ${targetGuard}${extraGuard}
      ON CONFLICT (fact_key) DO NOTHING RETURNING id, raid_id`)
          .bind(chainId, memberId, kind, source, evidence, ref, raid, copy, reason, actor.memberId, actor.now, factKey, actor.memberId, memberId, ...extraValues);

        const match = savedMatch(actor, chainId, memberId, kind, source, options);

        if (updatesDuplicates && batch !== undefined) {
          const statements = [
            insert,
            db.prepare(`SELECT id, raid_id FROM qm_chain_events WHERE ${match.where}`).bind(...match.values),
            db.prepare(`INSERT INTO qm_chain_write_guard (ready) SELECT EXISTS (SELECT 1 FROM qm_chain_events WHERE ${match.where})`).bind(...match.values),
            db.prepare("DELETE FROM qm_chain_write_guard"),
            ...duplicateHolderStatements(db, actor.now),
          ];

          return Effect.gen(function* () {
            const results = yield* tryD1("legendary-actions.saveEvent", () => batch(statements)).pipe(
              Effect.catch(failure =>
                failure.cause instanceof Error && failure.cause.message.includes("chain_raid_changed")
                  ? Effect.succeed<readonly D1Result[] | null>(null)
                  : Effect.fail(failure),
              ),
            );

            if (results === null) return null;

            if (results.length !== statements.length || results.some(result => !result.success)) {
              return yield* Effect.fail(new D1Failed({
                operation: "legendary-actions.saveEvent",
                cause: new LegendaryActionsStoreError({ code: "duplicate_holder_batch_failed", reason: "Legendary duplicate-holder batch failed." }),
              }));
            }

            const raw = results[0]?.results?.[0] ?? results[1]?.results?.[0];

            return raw === undefined ? null : { id: decodeSavedEvent(raw).id, replayRaidId: null };
          });
        }

        return tryD1("legendary-actions.saveEvent", async () => {
          const inserted = await insert.first<{ readonly id: number; readonly raid_id: number | null }>();

          const row = inserted ?? await db.prepare(`SELECT id, raid_id FROM qm_chain_events WHERE ${match.where}`)
            .bind(...match.values).first<{ readonly id: number; readonly raid_id: number | null }>();

          return row === null ? null : { id: row.id, replayRaidId: row.raid_id };
        });
      },
      readActiveRaidMemberIds: () => tryD1("legendary-actions.readActiveRaidMemberIds", async () => (await db.prepare(
        `SELECT id FROM members WHERE left_at IS NULL AND rank IN (${RAID_RANK_SQL})`,
      ).all<{ readonly id: string }>()).results.map(row => row.id)),
      readMainEligibility: memberId => tryD1("legendary-actions.readMainEligibility", () => db.prepare(
        `SELECT c.role, c.class FROM characters c JOIN members m ON m.id = c.member_id WHERE m.id = ? AND c.is_main = 1 AND c.archived_at IS NULL
          AND m.rank IN (${RAID_RANK_SQL})`,
      ).bind(memberId).first<MainEligibilityRow>()),
      readDeclaration: (requestKey, chainId, memberId) => tryD1("legendary-actions.readDeclaration", () => db.prepare(
        "SELECT copy_key FROM qm_chain_events WHERE fact_key IN (?, ?) AND by = ? AND chain_id = ? AND kind IN ('holder', 'member_receipt')",
      ).bind(`command:${requestKey}`, `command:${requestKey}:receipt`, memberId, chainId).first<{ readonly copy_key: string | null }>()),
      readOpenWinnerCopies: (chainId, memberId) => tryD1("legendary-actions.readOpenWinnerCopies", async () => (await db.prepare(
        `SELECT copy_key FROM qm_chain_copies JOIN raids r ON r.id = raid_id WHERE chain_id = ? AND ${heldRaidVisible("r.held_until")}
      AND json_extract(decision, '$.winner') = ? AND json_extract(decision, '$.unresolved') = 1`,
      ).bind(chainId, memberId, memberId).all<{ readonly copy_key: string }>()).results.map(row => row.copy_key)),
      readActivationEvents: () => tryD1("legendary-actions.readActivationEvents", async () => (await db.prepare(`SELECT e.event_id, e.install_id, e.seq, e.at, e.payload, e.raid_id, d.member_id, unixepoch(r.starts_at) AS raid_start
      FROM addon_events e JOIN addon_devices d ON d.id = e.device_id JOIN addon_installs i ON i.install_id = e.install_id AND i.device_id = e.device_id
      LEFT JOIN raids r ON r.id = e.raid_id
      WHERE e.valid = 1 AND (e.raid_id IN (
        SELECT raid_id FROM addon_events WHERE kind = 'given' AND json_extract(payload, '$.item_id') IN (266151, 266152, 266153)
      ) OR (e.raid_id IS NULL AND e.kind = 'given' AND json_extract(e.payload, '$.item_id') IN (266151, 266152, 266153))
        OR (e.kind = 'loot_seen' AND EXISTS (SELECT 1 FROM json_each(e.payload, '$.items') item
          WHERE item.value ->> '$.item_id' IN (266151, 266152, 266153))))
      ORDER BY e.at, e.raid_id, e.install_id, e.seq`).all<ActivationEventRow>()).results),
      readAllCharacters: () => tryD1("legendary-actions.readAllCharacters", async () => (await db.prepare(
        "SELECT id, member_id, first_name, last_name, is_main FROM characters",
      ).all<RosterCharacterRow>()).results),
      readUnassignedBoughIncidents: () => tryD1("legendary-actions.readUnassignedBoughIncidents", async () => (await db.prepare(`SELECT id, raid_id, item_name FROM loot_incidents
      WHERE to_member_id IS NULL AND lower(item_name) IN ('twisted bough of the world tree', 'bough of the world tree', 'taldramir')
      ORDER BY recorded_at, id`).all<UnassignedBoughIncidentRow>()).results),
      readVersions: chainId => tryD1("legendary-actions.readVersions", async () => (await db.prepare(
        "SELECT version, active, classes, roles, components, effective_at FROM qm_chain_versions WHERE chain_id = ? ORDER BY version DESC",
      ).bind(chainId).all<ChainVersionRow>()).results),
      readMemberProfiles: memberIds => tryD1("legendary-actions.readMemberProfiles", async () => (await db.prepare(`SELECT m.id, m.display_name, c.first_name || ' ' || c.last_name AS main
            FROM members m LEFT JOIN characters c ON c.member_id = m.id AND c.archived_at IS NULL AND c.is_main = 1
            WHERE m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL}) AND m.id IN (SELECT value FROM json_each(?))`)
        .bind(JSON.stringify(memberIds)).all<ActiveMemberMainRow>()).results),
      readCopies: (chainId, raid, copy, actorId, offset) => tryD1("legendary-actions.readCopies", async () => (await db.prepare(`SELECT c.copy_key, c.raid_id, r.title, c.decision FROM qm_chain_copies c JOIN raids r ON c.raid_id = r.id
        WHERE c.chain_id = ? AND (? IS NULL OR c.raid_id = ?) AND (? IS NULL OR c.copy_key = ?) AND c.decision IS NOT NULL AND ${heldRaidVisible("r.held_until")}
        ORDER BY r.starts_at DESC, c.raid_id DESC, c.copy_key LIMIT 18 OFFSET ?`)
        .bind(chainId, raid ?? null, raid ?? null, copy ?? null, copy ?? null, actorId, offset).all<StoredCopyRow>()).results),
      readReports: (raid, actorId, offset) => tryD1("legendary-actions.readReports", async () => (await db.prepare(`SELECT raid_id, state, gaps FROM qm_chain_reports JOIN raids r ON r.id = raid_id
        WHERE (? IS NULL OR raid_id = ?) AND ${heldRaidVisible("r.held_until")}
        ORDER BY raid_id DESC LIMIT 18 OFFSET ?`).bind(raid ?? null, raid ?? null, actorId, offset).all<StoredReportRow>()).results),
      readIncidents: (auditRaid, actorId, copy) => tryD1("legendary-actions.readIncidents", async () => (await db.prepare(`SELECT kind, superseded_at, resolved_at, pending FROM qm_chain_incidents JOIN raids r ON r.id = raid_id WHERE raid_id = ? AND ${heldRaidVisible("r.held_until")}
          AND (? IS NULL OR copy_key IS NULL OR copy_key = ?) AND (superseded_at IS NULL OR notified_at IS NOT NULL)
          ORDER BY superseded_at IS NOT NULL, incident_key LIMIT 18`).bind(auditRaid, actorId, copy ?? null, copy ?? null).all<StoredIncidentRow>()).results),
      readConcurrentRosters: (raidId, lootOpenAt, actorId) => tryD1("legendary-actions.readConcurrentRosters", async () => (await db.prepare(`SELECT r.id, e.at, e.payload FROM addon_events e JOIN raids r ON r.id = e.raid_id
          JOIN addon_installs a ON a.install_id = e.install_id AND a.device_id = e.device_id
          WHERE r.id <> ? AND e.at <= ? AND unixepoch(r.ends_at) >= ? AND r.status <> 'cancelled' AND r.is_optional = 0
            AND ${heldRaidVisible("r.held_until")} AND e.valid = 1 AND e.kind = 'roster' AND e.at = (
              SELECT MAX(p.at) FROM addon_events p WHERE p.raid_id = r.id AND p.kind = 'roster' AND p.valid = 1 AND p.at <= ?
            ) ORDER BY e.at DESC, r.id`).bind(raidId, lootOpenAt, lootOpenAt, actorId, lootOpenAt).all<ConcurrentRosterRow>()).results),
      readCorrectiveTransfer: (recordId, chainId, actorId) => tryD1("legendary-actions.readCorrectiveTransfer", () => db.prepare(`SELECT evidence, raid_id, copy_key FROM qm_chain_events e JOIN raids r ON r.id = e.raid_id
          WHERE e.id = ? AND chain_id = ? AND kind = 'corrective_transfer' AND ${heldRaidVisible("r.held_until")}`)
        .bind(recordId, chainId, actorId).first<CorrectiveTransferRow>()),
      readVersionReceipt: (requestKey, chainId, memberId) => tryD1("legendary-actions.readVersionReceipt", () => db.prepare(
        "SELECT version, at, effective_at, announcement FROM qm_chain_versions WHERE request_key = ? AND chain_id = ? AND by = ?",
      ).bind(requestKey, chainId, memberId).first<VersionReceiptRow>()),
      readEligibleMains: () => tryD1("legendary-actions.readEligibleMains", async () => (await db.prepare(`SELECT c.first_name || ' ' || c.last_name AS name, c.class, c.role FROM characters c JOIN members m ON m.id = c.member_id
            WHERE c.is_main = 1 AND c.archived_at IS NULL AND m.left_at IS NULL AND m.rank IN (${RAID_RANK_SQL}) ORDER BY name`)
        .all<EligibleMainRow>()).results),
      insertVersion: input => tryD1("legendary-actions.insertVersion", async () => {
        const result = await db.prepare(`INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at, request_key, announcement)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${officerSQL} ON CONFLICT DO NOTHING`).bind(
          input.chainId,
          input.version,
          input.active,
          input.classesJson,
          input.rolesJson,
          input.componentsJson,
          input.memberId,
          input.reason,
          input.at,
          input.effectiveAt,
          input.requestKey,
          input.announcement,
          input.memberId,
        ).run();

        return result.meta.changes === 1;
      }),
      readActiveHolder: (recordId, chainId) => tryD1("legendary-actions.readActiveHolder", () => db.prepare(
        "SELECT member_id, raid_id FROM qm_chain_active_holders WHERE id = ? AND chain_id = ?",
      ).bind(recordId, chainId).first<HolderRefRow>()),
      readHolderEvent: (recordId, chainId) => tryD1("legendary-actions.readHolderEvent", () => db.prepare(
        "SELECT member_id, raid_id FROM qm_chain_events WHERE id = ? AND chain_id = ? AND kind = 'holder'",
      ).bind(recordId, chainId).first<HolderRefRow>()),
      readRaidEndsAt: raidId => tryD1("legendary-actions.readRaidEndsAt", async () => {
        const row = await db.prepare("SELECT ends_at FROM raids WHERE id = ?").bind(raidId).first<{ readonly ends_at: string }>();

        return row?.ends_at ?? null;
      }),
      hasOpenWriterGap: (raidId, installId) => tryD1("legendary-actions.hasOpenWriterGap", async () =>
        await db.prepare(`SELECT 1 AS ok FROM qm_chain_reports r, json_each(r.gaps) gap
              WHERE r.raid_id = ? AND gap.value ->> '$.installId' = ? AND gap.value ->> '$.lost' = 0`)
          .bind(raidId, installId).first() !== null),
      readOtherActiveHolder: (chainId, copy, excludeMemberId) => tryD1("legendary-actions.readOtherActiveHolder", () => db.prepare(`SELECT member_id, evidence FROM qm_chain_active_holders
              WHERE chain_id = ? AND copy_key = ? AND member_id <> ? AND evidence IS NOT NULL
              ORDER BY id LIMIT 1`).bind(chainId, copy, excludeMemberId).first<OtherHolderRow>()),
      readTransferEvent: (recordId, chainId) => tryD1("legendary-actions.readTransferEvent", () => db.prepare(
        "SELECT member_id, raid_id, copy_key FROM qm_chain_events WHERE id = ? AND chain_id = ? AND kind = 'corrective_transfer'",
      ).bind(recordId, chainId).first<TransferEventRow>()),
      hasPackage: (raidId, installId) => tryD1("legendary-actions.hasPackage", async () =>
        await db.prepare("SELECT 1 FROM qm_chain_packages WHERE raid_id = ? AND install_id = ? LIMIT 1")
          .bind(raidId, installId).first() !== null),
      readInterestedMembers: chainId => tryD1("legendary-actions.readInterestedMembers", async () => (await db.prepare(`SELECT DISTINCT e.member_id FROM qm_chain_events e JOIN members m ON m.id = e.member_id
              WHERE e.chain_id = ? AND m.left_at IS NULL AND e.kind = 'opt_in'
                AND e.id = (SELECT MAX(x.id) FROM qm_chain_events x WHERE x.chain_id = e.chain_id AND x.member_id = e.member_id AND x.kind IN ('leave','opt_in'))`)
        .bind(chainId).all<{ readonly member_id: string }>()).results.map(row => row.member_id)),
      hasActivation: chainId => tryD1("legendary-actions.hasActivation", async () =>
        await db.prepare("SELECT 1 FROM qm_chain_activation WHERE chain_id = ?").bind(chainId).first() !== null),
      readOpenSeasonWithOrder: () => tryD1("legendary-actions.readOpenSeasonWithOrder", async () => {
        const row = await db.prepare("SELECT id FROM qm_seasons WHERE status = 'open' AND opening_order IS NOT NULL")
          .first<{ readonly id: number }>();

        return row?.id ?? null;
      }),
      hasCompletedJob: jobId => tryD1("legendary-actions.hasCompletedJob", async () =>
        await db.prepare("SELECT 1 AS ok FROM jobs WHERE id = ? AND state = 'done' AND result_ref IS NOT NULL")
          .bind(jobId).first() !== null),
      hasMissedActivationDm: chainId => tryD1("legendary-actions.hasMissedActivationDm", async () =>
        await db.prepare(`SELECT 1 FROM qm_chain_events e JOIN members m ON m.id = e.member_id
              WHERE e.chain_id = ? AND m.left_at IS NULL AND e.kind = 'opt_in'
                AND e.id = (SELECT MAX(x.id) FROM qm_chain_events x WHERE x.chain_id = e.chain_id AND x.member_id = e.member_id AND x.kind IN ('leave','opt_in'))
                AND NOT EXISTS (SELECT 1 FROM jobs WHERE id = 'legendary:activation-dm:' || e.chain_id || ':' || e.member_id AND state = 'done' AND result_ref IS NOT NULL) LIMIT 1`)
          .bind(chainId).first() !== null),
      insertActivation: (chainId, memberId, now, checksJson) => tryD1("legendary-actions.insertActivation", async () => {
        const activation = await db.prepare(`INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence)
              SELECT ?, ?, ?, ? WHERE ${officerSQL} ON CONFLICT DO NOTHING`)
          .bind(chainId, memberId, now, checksJson, memberId).run();

        return activation.meta.changes === 1;
      }),
    }));
  }
}
