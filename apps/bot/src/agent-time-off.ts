import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { findLeaseLost } from "./capabilities/lease.ts";
import {
  GUILD_TIME_OFF_ACCESS_UNAVAILABLE_MESSAGE,
  GUILD_TIME_OFF_UNAVAILABLE_MESSAGE,
  GuildTimeOffReadError,
  type GuildNotice,
  type GuildTimeOffWireReply,
} from "./capabilities/away-data.ts";
import {
  GUILD_TIME_OFF_DENIED_MESSAGE,
  GUILD_TIME_OFF_INVALID_MESSAGE,
  GuildTimeOffAccess,
  GuildTimeOffDenied,
  GuildTimeOffEvidenceUnavailable,
  guildTimeOff,
  guildTimeOffContract,
  projectGuildTimeOffOutput,
  projectGuildTimeOffTool,
  type AuthorizedGuildTimeOff,
  type EmptyGuildTimeOff,
  type GuildTimeOffFailure,
  type GuildTimeOffOutput,
  type GuildTimeOffPage,
  type GuildTimeOffUnavailableReason,
  type LoadedGuildTimeOff,
  type RefusedGuildTimeOff,
  type UnavailableEvidenceGuildTimeOff,
} from "./capabilities/away.ts";
import { decodeInput, RequestTime, runDecoded, type InvalidInput } from "./capabilities/contract.ts";
import type { D1Failed } from "./stores/d1.ts";
import { failureOutcome } from "./store-effects.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { isServingOfficer, readGuildTimeOff } from "./domain/members.ts";
import type { GuildTimeOffRow } from "./stores/membership-store.ts";
import { postName } from "./game-name.ts";
import { MembershipStore } from "./stores/membership-store.ts";

export interface GuildTimeOffActionRequest {
  readonly memberId: string;
  readonly now: string;
}

export type GuildTimeOffActionOutcome =
  | { readonly kind: "loaded"; readonly decision: typeof LoadedGuildTimeOff.Type }
  | { readonly kind: "empty"; readonly decision: typeof EmptyGuildTimeOff.Type }
  | { readonly kind: "refused"; readonly decision: typeof RefusedGuildTimeOff.Type }
  | { readonly kind: "unavailable_evidence"; readonly decision: typeof UnavailableEvidenceGuildTimeOff.Type; readonly cause?: D1Failed }
  | { readonly kind: "invalid"; readonly error: InvalidInput };

type GuildTimeOffQueryRunner = <A>(program: Effect.Effect<A, D1Failed, MembershipStore>) => Effect.Effect<A, D1Failed>;

function formatNotice(row: GuildTimeOffRow): GuildNotice {
  return {
    member: postName(row.displayName, row.character),
    mention: `<@${row.memberId}>`,
    from: row.fromDate,
    to: row.toDate,
    reason: row.reasonClass ?? "other",
  };
}

function makeServices(
  { memberId, now }: GuildTimeOffActionRequest,
  runQuery: GuildTimeOffQueryRunner,
  onCause: (error: D1Failed) => void,
) {
  const actor = { member_id: memberId };

  function read<T>(
    reason: GuildTimeOffUnavailableReason,
    program: Effect.Effect<T, D1Failed, MembershipStore>,
  ) {
    return runQuery(program).pipe(
      Effect.catch(error => {
        const lease = findLeaseLost(error);

        if (lease !== null) return Effect.die(lease);

        onCause(error);

        return Effect.fail(new GuildTimeOffEvidenceUnavailable({
          reason,
          message: reason === "access" ? GUILD_TIME_OFF_ACCESS_UNAVAILABLE_MESSAGE : GUILD_TIME_OFF_UNAVAILABLE_MESSAGE,
        }));
      }),
    );
  }

  const authorize = () => read("access", isServingOfficer(actor.member_id)).pipe(
    Effect.flatMap((allowed): Effect.Effect<AuthorizedGuildTimeOff, GuildTimeOffDenied> => {
      if (!allowed) {
        return Effect.fail(new GuildTimeOffDenied({
          status: 403,
          reason: "not_officer",
          message: GUILD_TIME_OFF_DENIED_MESSAGE,
        }));
      }

      return Effect.succeed({
        memberId: actor.member_id,
        list: request => read("read", readGuildTimeOff(actor, {
          fromDate: request.from,
          toDate: request.to,
          limit: request.limit,
        })).pipe(
          Effect.map((page): GuildTimeOffPage => page.status === "denied"
            ? { status: "denied" }
            : { status: "ok", notices: page.notices.map(formatNotice), truncated: page.truncated }),
        ),
      });
    }),
  );

  return Context.make(GuildTimeOffAccess, { authorize }).pipe(
    Context.add(RequestTime, { now }),
  );
}

function toOutcome(
  result: Result.Result<GuildTimeOffOutput, GuildTimeOffFailure>,
  cause: D1Failed | undefined,
): GuildTimeOffActionOutcome {
  const decision = Result.isSuccess(result) ? result.success : result.failure;

  return Match.value(decision).pipe(
    Match.discriminatorsExhaustive("outcome")({
      loaded: current => ({ kind: "loaded" as const, decision: current }),
      empty: current => ({ kind: "empty" as const, decision: current }),
      refused: current => ({ kind: "refused" as const, decision: current }),
      unavailable_evidence: current => failureOutcome("unavailable_evidence", current, cause?.cause === undefined ? undefined : cause),
    }),
  );
}

function projectToolReply(result: GuildTimeOffActionOutcome): GuildTimeOffWireReply {
  return Match.value(result).pipe(
    Match.discriminator("kind")("loaded", "empty", current => projectGuildTimeOffOutput(current.decision)),
    Match.discriminatorsExhaustive("kind")({
      refused: current => ({ error: current.decision.message }),
      unavailable_evidence: current => { throw new GuildTimeOffReadError(current.decision.reason); },
      invalid: () => ({ error: GUILD_TIME_OFF_INVALID_MESSAGE }),
    }),
  );
}

export function runGuildTimeOff(
  request: GuildTimeOffActionRequest,
  input: Schema.Json = {},
): Effect.Effect<GuildTimeOffActionOutcome, never, MembershipStore> {
  if (request.memberId.trim() === "") return Exit.die(new Error("Guild time-off actor memberId must not be empty."));

  const decoded = decodeInput(guildTimeOffContract, input);

  if (Result.isFailure(decoded)) return Effect.succeed({ kind: "invalid", error: decoded.failure });

  return Effect.gen(function* () {
    const store = yield* MembershipStore;
    let cause: D1Failed | undefined;

    const services = makeServices(
      request,
      program => program.pipe(Effect.provideService(MembershipStore, store)),
      error => { cause = error; },
    );

    const result = yield* Effect.result(runDecoded(guildTimeOff, decoded.success, services));

    return toOutcome(result, cause);
  });
}

export function guildTimeOffTool(
  requester: string,
  now: string,
): ReadOnlyTextTool<Error, MembershipStore> {
  return projectGuildTimeOffTool(input => Effect.map(runGuildTimeOff({ memberId: requester, now }, input), projectToolReply));
}
