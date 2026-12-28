import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";

export interface AuctionSnapshotPointer {
  readonly last_synced_at: string | null;
  readonly snapshot_version: string | null;
}

export interface AuctionSyncState {
  readonly snapshot_version: string | null;
  readonly ruleset_id: number | null;
  readonly auction_house_id: number | null;
  readonly auctions_last_modified: string | null;
  readonly commodities_last_modified: string | null;
  readonly last_synced_at: string | null;
}

export interface ClaimAuctionSyncLeaseInput {
  readonly token: string;
  readonly leaseUntil: number;
  readonly slot: number;
  readonly nowMs: number;
}

export interface PublishAuctionSnapshotInput {
  readonly version: string;
  readonly slot: number;
  readonly now: string;
  readonly rulesetId: number;
  readonly auctionHouseId: number;
  readonly auctionsLastModified: string | null;
  readonly commoditiesLastModified: string | null;
  readonly token: string;
}

const READ_SNAPSHOT_POINTER_SQL = "SELECT last_synced_at, snapshot_version FROM ah_sync_state WHERE id = 1";

const CLAIM_SYNC_LEASE_SQL = "UPDATE ah_sync_state SET lease_token = ?, lease_until = ? WHERE id = 1 AND last_slot < ? AND retry_at <= ? AND lease_until <= ?";

const RELEASE_SYNC_LEASE_SQL = "UPDATE ah_sync_state SET lease_token = NULL, lease_until = 0, retry_at = ? WHERE id = 1 AND lease_token = ?";

const READ_SYNC_STATE_SQL = "SELECT snapshot_version, ruleset_id, auction_house_id, auctions_last_modified, commodities_last_modified, last_synced_at FROM ah_sync_state WHERE id = 1";

const PUBLISH_SYNC_SNAPSHOT_SQL = `UPDATE ah_sync_state SET snapshot_version = ?, last_slot = ?, lease_token = NULL, lease_until = 0, retry_at = 0, last_synced_at = ?,
      ruleset_id = ?, auction_house_id = ?, auctions_last_modified = ?, commodities_last_modified = ? WHERE id = 1 AND lease_token = ?`;

export class AuctionStore extends Context.Service<AuctionStore, {
  readonly readSnapshotPointer: () => Effect.Effect<AuctionSnapshotPointer | null, D1Failed>;
  readonly claimSyncLease: (input: ClaimAuctionSyncLeaseInput) => Effect.Effect<boolean, D1Failed>;
  readonly releaseSyncLease: (retryAt: number, token: string) => Effect.Effect<void, D1Failed>;
  readonly readSyncState: () => Effect.Effect<AuctionSyncState | null, D1Failed>;
  readonly publishSyncSnapshot: (input: PublishAuctionSnapshotInput) => Effect.Effect<boolean, D1Failed>;
}>()("tiger/bot/AuctionStore") {
  static layer(db: D1Database): Layer.Layer<AuctionStore> {
    return Layer.succeed(AuctionStore, AuctionStore.of({
      readSnapshotPointer: () => tryD1("auction.readSnapshotPointer", () =>
        db.prepare(READ_SNAPSHOT_POINTER_SQL).first<AuctionSnapshotPointer>()),


      claimSyncLease: input => tryD1("auction.claimSyncLease", async () => {
        const result = await db.prepare(CLAIM_SYNC_LEASE_SQL)
          .bind(input.token, input.leaseUntil, input.slot, input.nowMs, input.nowMs).run();

        return result.meta.changes === 1;
      }),

      releaseSyncLease: (retryAt, token) => Effect.asVoid(tryD1("auction.releaseSyncLease", () =>
        db.prepare(RELEASE_SYNC_LEASE_SQL).bind(retryAt, token).run())),

      readSyncState: () => tryD1("auction.readSyncState", () =>
        db.prepare(READ_SYNC_STATE_SQL).first<AuctionSyncState>()),

      publishSyncSnapshot: input => tryD1("auction.publishSyncSnapshot", async () => {
        const result = await db.prepare(PUBLISH_SYNC_SNAPSHOT_SQL)
          .bind(input.version, input.slot, input.now, input.rulesetId, input.auctionHouseId, input.auctionsLastModified, input.commoditiesLastModified, input.token).run();

        return result.meta.changes === 1;
      }),
    }));
  }
}
