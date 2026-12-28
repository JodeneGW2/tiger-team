import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import { D1Failed, tryD1 } from "./d1.ts";

const uploadCharacterRowSchema = Schema.Struct({
  id: Schema.Finite,
  member_id: Schema.String,
  first_name: Schema.String,
  last_name: Schema.String,
  is_main: Schema.Finite,
});

const decodeUploadCharacterRows = Schema.decodeUnknownSync(Schema.Array(uploadCharacterRowSchema));

export type UploadCharacterRow = typeof uploadCharacterRowSchema.Type;

const evidenceConflictRowSchema = Schema.Struct({
  installId: Schema.String,
  seq: Schema.Finite,
  rseq: Schema.Finite,
  at: Schema.Finite,
  kind: Schema.String,
  payload: Schema.String,
  imported_by: Schema.NullOr(Schema.String),
});

const decodeEvidenceConflictRows = Schema.decodeUnknownSync(Schema.Array(evidenceConflictRowSchema));

export type EvidenceConflictRow = typeof evidenceConflictRowSchema.Type;

export class LegendaryEvidenceStoreError extends Data.TaggedError("LegendaryEvidenceStoreError")<{
  readonly code: "missing_raid";
  readonly reason: string;
}> {}

export interface EvidenceRaidRow {
  readonly start: number;
  readonly end: number;
  readonly revision: number;
}

export interface EvidencePackageRow {
  readonly raid_id: number;
  readonly install_id: string;
  readonly package_id: string;
  readonly snapshot_id: string;
  readonly data_schema: number;
  readonly addon_version: string;
  readonly bound_at: string;
  readonly member_id: string;
}

export interface EvidenceUploadRow {
  readonly seq: number;
  readonly rseq?: number | null;
  readonly received_at?: string;
  readonly kind: string;
  readonly at: number;
  readonly payload: string;
  readonly valid: number;
  readonly imported_by?: string | null;
  readonly package_id?: string | null;
  readonly qm_members_by_name?: string | null;
}

export interface EvidenceEventRow extends EvidenceUploadRow {
  readonly id: string;
  readonly installId: string;
  readonly memberId: string;
  readonly officer: number;
}

export interface EvidenceRecordRow {
  readonly id: number;
  readonly chain_id: number;
  readonly member_id: string;
  readonly kind: string;
  readonly source: string;
  readonly evidence: string | null;
  readonly at: string;
  readonly copy_key: string | null;
  readonly by: string;
  readonly reason: string | null;
  readonly voids_id: number | null;
}

export interface EvidenceBenchRow {
  readonly member_id: string;
  readonly from_minute: number;
  readonly to_minute: number;
}

export interface RawLegendaryEvidence {
  readonly raid: EvidenceRaidRow;
  readonly packages: readonly EvidencePackageRow[];
  readonly rows: readonly EvidenceEventRow[];
  readonly conflicts: readonly EvidenceConflictRow[];
  readonly records: readonly EvidenceRecordRow[];
  readonly activeInstall: { readonly member_id: string } | null;
  readonly bench: readonly EvidenceBenchRow[];
}

export class LegendaryEvidenceStore extends Context.Service<LegendaryEvidenceStore, {
  readonly readUploadCharacters: () => Effect.Effect<readonly UploadCharacterRow[], D1Failed>;
  readonly readEvidence: (raidId: number, uploadInstallId?: string) => Effect.Effect<RawLegendaryEvidence, D1Failed>;
}>()("tiger/bot/LegendaryEvidenceStore") {
  static layer(db: D1Database): Layer.Layer<LegendaryEvidenceStore> {
    return Layer.succeed(LegendaryEvidenceStore, LegendaryEvidenceStore.of({
      readUploadCharacters: () => tryD1("legendary-evidence.readUploadCharacters", async () =>
        decodeUploadCharacterRows((await db.prepare("SELECT id, member_id, first_name, last_name, is_main FROM characters WHERE archived_at IS NULL ORDER BY id").all()).results)),
      readEvidence: (raidId, uploadInstallId) => Effect.gen(function* () {
        const fetched = yield* Effect.all({
          raid: tryD1("legendary-evidence.readEvidence.raid", () => db.prepare(`SELECT unixepoch(starts_at) AS start, unixepoch(ends_at) AS end,
      COALESCE((SELECT revision FROM qm_chain_raid_revision WHERE raid_id = r.id), 0) AS revision
      FROM raids r WHERE id = ?`).bind(raidId).first<EvidenceRaidRow>()),
          packages: tryD1("legendary-evidence.readEvidence.packages", async () => (await db.prepare(`SELECT p.raid_id, p.install_id, p.package_id, p.snapshot_id, p.data_schema, p.addon_version, p.bound_at, d.member_id
      FROM qm_chain_packages p JOIN addon_installs i ON i.install_id = p.install_id JOIN addon_devices d ON d.id = i.device_id
      WHERE p.raid_id = ?`).bind(raidId).all<EvidencePackageRow>()).results),
          rows: tryD1("legendary-evidence.readEvidence.events", async () => (await db.prepare(`SELECT e.event_id AS id, e.install_id AS installId, e.seq, e.rseq, e.at, e.kind, e.payload, e.valid, e.package_id, e.received_at,
        e.qm_actor_id AS memberId, e.qm_members_by_name, (e.qm_actor_rank IN ('gm','officer','raid_lead') AND e.qm_device_valid = 1) AS officer
      FROM addon_events e WHERE e.raid_id = ? AND e.qm_actor_id IS NOT NULL ORDER BY e.at, e.install_id, e.seq`).bind(raidId).all<EvidenceEventRow>()).results),
          conflicts: tryD1("legendary-evidence.readEvidence.conflicts", async () =>
            decodeEvidenceConflictRows((await db.prepare("SELECT install_id AS installId, seq, rseq, at, kind, payload, imported_by FROM qm_chain_event_conflicts WHERE raid_id = ?").bind(raidId).all()).results)),
          records: tryD1("legendary-evidence.readEvidence.records", async () => (await db.prepare(`SELECT id, chain_id, member_id, kind, source, evidence, at, copy_key, by, reason, voids_id FROM qm_chain_events
      WHERE raid_id = ? ORDER BY id`).bind(raidId).all<EvidenceRecordRow>()).results),
          activeInstall: uploadInstallId === undefined
            ? Effect.succeed<{ readonly member_id: string } | null>(null)
            : tryD1("legendary-evidence.readEvidence.activeInstall", () => db.prepare(`SELECT d.member_id FROM addon_installs i JOIN addon_devices d ON d.id = i.device_id WHERE i.install_id = ?`)
                .bind(uploadInstallId).first<{ readonly member_id: string }>()),
          bench: tryD1("legendary-evidence.readEvidence.bench", async () => (await db.prepare("SELECT member_id, from_minute, to_minute FROM raid_bench_marks WHERE raid_id = ?").bind(raidId).all<EvidenceBenchRow>()).results),
        }, { concurrency: "unbounded" });

        if (fetched.raid === null) {
          return yield* Effect.fail(new D1Failed({
            operation: "legendary-evidence.readEvidence",
            cause: new LegendaryEvidenceStoreError({ code: "missing_raid", reason: "The Legendary snapshot has no raid." }),
          }));
        }

        return { ...fetched, raid: fetched.raid };
      }),
    }));
  }
}
