import * as Match from "effect/Match";
import type { AwayFiled, MyTimeOffNotice } from "./capabilities/away-data.ts";
import {
  AWAY_FILE_INVALID_MESSAGE,
  AWAY_FILE_SAVED_MESSAGE,
  AWAY_FILE_UNCHANGED_MESSAGE,
} from "./capabilities/away-file.ts";
import type { AwayFileActionOutcome } from "./away-file-action.ts";
import type { AbsenceRecord } from "./stores/member-command-store.ts";

export function projectAbsenceNotice(record: AbsenceRecord): MyTimeOffNotice {
  return {
    noticeId: record.removalToken,
    from: record.fromDate,
    to: record.toDate,
    reason: record.reasonClass ?? "other",
  };
}

export function projectAwayFiled(result: AwayFileActionOutcome): AwayFiled {
  return Match.value(result).pipe(
    Match.withReturnType<AwayFiled>(),
    Match.discriminatorsExhaustive("kind")({
      applied: current => {
        if (current.decision.outcome === "saved") {
          return {
            outcome: "saved",
            notice: current.decision.notice,
            withdrawnSignups: current.decision.withdrawnSignups,
            message: AWAY_FILE_SAVED_MESSAGE,
          };
        }

        return {
          outcome: "unchanged",
          notice: current.decision.notice,
          message: AWAY_FILE_UNCHANGED_MESSAGE,
        };
      },
      refused: current => ({ error: current.decision.message }),
      invalid: () => ({ error: AWAY_FILE_INVALID_MESSAGE }),
      unavailable_evidence: current => ({ error: current.decision.message, retryable: true }),
      unknown_commit: current => {
        const raw = current.cause?.cause;

        throw raw !== undefined ? raw : new Error(current.decision.message);
      },
    }),
  );
}
