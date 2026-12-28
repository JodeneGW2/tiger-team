import type { Operation, Operations } from "./contract.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { CancelRaidOutcome } from "../stores/raid-store.ts";
import type { RaidCancelled, Refusal, RunView } from "./events-contracts.ts";
import type { RaidCancelRunInput } from "./events-inputs.ts";
import type { RunMember } from "./events.ts";
import { NO_RAID } from "./raid-common.ts";

export const OFFICIAL_RAID_REASON_REQUIRED = "Give a reason to cancel an official raid. Nothing was changed.";

export const OFFICIAL_RAID_PAST = "That raid already started, so it cannot be cancelled. Nothing was changed.";

export const OFFICIAL_RAID_NOT_AUTHORIZED = "Only an Officer or the GM can cancel a raid. Nothing was changed.";

export const OFFICIAL_RAID_NOT_CANCELLABLE = "That raid cannot be cancelled. Nothing was changed.";

export const RAID_ALREADY_CANCELLED = "That raid is cancelled already. Nothing was changed.";

export interface RaidCancelTarget {
  readonly id: number;
  readonly label: string;
}

export interface RaidCancelNotice {
  readonly jobId: string;
  readonly title: string;
  readonly description: string;
}

export type EventCancelInspection =
  | { readonly kind: "non_official" }
  | {
    readonly kind: "official_raid";
    readonly version: number;
    readonly status: RunView["status"];
    readonly startsAt: string;
    readonly held: boolean;
  }
  | { readonly kind: "refused"; readonly message: string; readonly status: number };

export type EventRaidCancelRecord =
  | { readonly kind: "recorded"; readonly raid: RaidCancelTarget; readonly outcome: CancelRaidOutcome; readonly missingNoticeReason?: string }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly message: string };

export function isOfficialRaid(event: { readonly kind: RunView["kind"]; readonly unofficial?: boolean | undefined }): boolean {
  return event.kind === "raid" && event.unofficial !== true;
}

export function raidCancelNoticeJobId(raidId: number): string {
  return `raid-command:raid-cancel:${raidId}`;
}

export function raidCancelNotice(raidId: number, label: string, reason: string): RaidCancelNotice {
  return {
    jobId: raidCancelNoticeJobId(raidId),
    title: `Raid cancelled · ${label}`,
    description: `Reason: ${reason}`,
  };
}

export class RaidCancel extends Context.Service<RaidCancel, {
  readonly authorizeOfficer: () => Operation<string | null>;
  readonly isServingOfficer: () => Operation<boolean>;
  readonly raid: (id: number, now: string) => Operation<RaidCancelTarget | null>;
  readonly isHeld: (raidId: number) => Operation<boolean>;
  readonly cancel: (raidId: number, reason: string, now: string) => Operation<{ readonly outcome: CancelRaidOutcome; readonly missingNoticeReason?: string } | { readonly error: string }>;
  readonly inspectEvent: (job: { readonly actor: RunMember; readonly eventId: string }) => Operation<EventCancelInspection>;
  readonly recordEventCancel: (job: { readonly eventId: string; readonly reason: string; readonly now: string }) => Operation<EventRaidCancelRecord>;
  readonly postNotice: (notice: RaidCancelNotice, now: string) => Operation<boolean>;
}>()("tiger/raid-cancel/RaidCancel") {}

function finishRaidCancel(
  jobs: RaidCancel["Service"],
  raid: RaidCancelTarget,
  held: boolean,
  outcome: CancelRaidOutcome,
  reason: string,
  now: string,
  recoveredReason: string | undefined,
): Operation<RaidCancelled, Refusal> {
  if (outcome === "already_cancelled") {
    const unchanged = { outcome: "unchanged", message: RAID_ALREADY_CANCELLED } as const;
    const saved = recoveredReason?.trim() ?? "";

    if (held || saved === "") return Effect.succeed(unchanged);

    return jobs.postNotice(raidCancelNotice(raid.id, raid.label, saved), now).pipe(Effect.map(() => unchanged));
  }

  if (outcome === "not_authorized") return Effect.fail({ error: OFFICIAL_RAID_NOT_AUTHORIZED });

  if (outcome === "past") return Effect.fail({ error: OFFICIAL_RAID_PAST });

  if (outcome !== "cancelled") return Effect.fail({ error: OFFICIAL_RAID_NOT_CANCELLABLE });

  if (held) {
    return Effect.succeed({
      outcome: "cancelled",
      raid,
      noticeQueued: false,
      message: `Cancelled held raid ${raid.label}. Nothing was posted in #raid.`,
    });
  }

  return jobs.postNotice(raidCancelNotice(raid.id, raid.label, reason), now).pipe(
    Effect.map(noticeQueued => ({
      outcome: "cancelled" as const,
      raid,
      noticeQueued,
      message: noticeQueued
        ? "The raid is cancelled and the notice is queued for #raid."
        : "The raid is cancelled, but the #raid notice is not configured.",
    })),
  );
}

export function cancelRaidById(input: RaidCancelRunInput, now: string): Operation<RaidCancelled, Refusal, Operations | RaidCancel> {
  return Effect.gen(function*() {
    const jobs = yield* RaidCancel;
    const denied = yield* jobs.authorizeOfficer();

    if (denied !== null) return yield* Effect.fail({ error: denied });
    const raid = yield* jobs.raid(input.raid, now);

    if (raid === null) return yield* Effect.fail({ error: NO_RAID });
    const held = yield* jobs.isHeld(raid.id);
    const result = yield* jobs.cancel(raid.id, input.reason, now);

    if ("error" in result) return yield* Effect.fail({ error: `${result.error} Nothing was changed.` });

    return yield* finishRaidCancel(jobs, raid, held, result.outcome, input.reason, now, result.missingNoticeReason);
  });
}

export function finishEventRaidCancel(
  record: EventRaidCancelRecord,
  held: boolean,
  reason: string,
  now: string,
): Operation<RaidCancelled, Refusal, Operations | RaidCancel> {
  return Effect.gen(function*() {
    const jobs = yield* RaidCancel;

    if (record.kind === "missing") {
      return yield* Effect.fail({ error: "The raid event is cancelled, but its raid record was not found. Try again to save the reason." });
    }

    if (record.kind === "error") {
      return yield* Effect.fail({ error: `The raid event is cancelled, but saving the raid reason failed: ${record.message}` });
    }

    if (record.outcome === "cancelled" || record.outcome === "already_cancelled") {
      return yield* finishRaidCancel(jobs, record.raid, held, record.outcome, reason, now, record.missingNoticeReason);
    }

    if (record.outcome === "not_authorized") {
      return yield* Effect.fail({ error: "The raid event is cancelled, but only an Officer or the GM can update the raid record." });
    }

    return yield* Effect.fail({ error: "The raid event is cancelled, but the raid record could not be updated." });
  });
}
