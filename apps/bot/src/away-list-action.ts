import { catchCapabilityStoreError, runCapabilityWithStore, type StoreQueryRunner } from "./capability-query.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import {
  AWAY_LIST_ACCESS_UNAVAILABLE_MESSAGE,
  AWAY_LIST_UNAVAILABLE_MESSAGE,
  AwayListReadError,
  type MyTimeOffWireReply,
} from "./capabilities/away-data.ts";
import {
  AWAY_LIST_NOT_MEMBER_MESSAGE,
  AwayListAccess,
  AwayListDenied,
  AwayListEvidenceUnavailable,
  AwayListRequest,
  myTimeOff,
  projectMyTimeOffOutput,
  projectMyTimeOffTool,
  type AuthorizedAwayList,
  type AwayListPage,
  type AwayListSource,
  type AwayListUnavailableReason,
  type EmptyAwayList,
  type LoadedAwayList,
  type RefusedAwayList,
  type UnavailableEvidenceAwayList,
} from "./capabilities/away-list.ts";
import { InvalidInput, RequestTime, runEffect } from "./capabilities/contract.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { projectAbsenceNotice } from "./away-notice.ts";
import { mapMemberCommandError } from "./domain/member-commands.ts";
import type { D1Failed } from "./stores/d1.ts";
import { failureOutcome } from "./store-effects.ts";
import { MemberCommandStore } from "./stores/member-command-store.ts";

export interface AwayListActionRequest {
  readonly memberId: string;
  readonly source: AwayListSource;
  readonly now: string;
}

export type AwayListActionOutcome =
  | { readonly kind: "loaded"; readonly decision: typeof LoadedAwayList.Type }
  | { readonly kind: "empty"; readonly decision: typeof EmptyAwayList.Type }
  | { readonly kind: "refused"; readonly decision: typeof RefusedAwayList.Type }
  | { readonly kind: "unavailable_evidence"; readonly decision: typeof UnavailableEvidenceAwayList.Type; readonly cause?: D1Failed };

function makeServices(
  { memberId, source, now }: AwayListActionRequest,
  runQuery: StoreQueryRunner<MemberCommandStore>,
  onCause: (error: D1Failed) => void,
) {
  const actor = { member_id: memberId };

  const read = <T>(reason: AwayListUnavailableReason, work: (store: MemberCommandStore["Service"]) => Effect.Effect<T, D1Failed>) =>
    catchCapabilityStoreError(
      runQuery(Effect.flatMap(MemberCommandStore, work)).pipe(Effect.mapError(mapMemberCommandError)),
      onCause,
      () => new AwayListEvidenceUnavailable({
        reason,
        message: reason === "access" ? AWAY_LIST_ACCESS_UNAVAILABLE_MESSAGE : AWAY_LIST_UNAVAILABLE_MESSAGE,
      }),
    );

  const authorize = () => read("access", store => store.profile(actor)).pipe(
    Effect.flatMap((profile): Effect.Effect<AuthorizedAwayList, AwayListDenied> => {
      if (profile === null) {
        return Effect.fail(new AwayListDenied({
          status: 403,
          reason: "not_member",
          message: AWAY_LIST_NOT_MEMBER_MESSAGE,
        }));
      }

      return Effect.succeed({
        memberId: actor.member_id,
        rank: profile.rank,
        list: at => read("read", store => store.awayList(actor, { now: at })).pipe(
          Effect.map((page): AwayListPage => page === null
            ? { status: "not_member" }
            : { status: "ok", notices: page.absences.map(projectAbsenceNotice), omittedCount: page.omittedCount }),
        ),
      });
    }),
  );

  return Context.make(AwayListRequest, { source }).pipe(
    Context.add(AwayListAccess, { authorize }),
    Context.add(RequestTime, { now }),
  );
}

function toOutcome(
  decision: typeof LoadedAwayList.Type | typeof EmptyAwayList.Type | typeof RefusedAwayList.Type | typeof UnavailableEvidenceAwayList.Type,
  cause: D1Failed | undefined,
): AwayListActionOutcome {
  return Match.value(decision).pipe(
    Match.discriminatorsExhaustive("outcome")({
      loaded: current => ({ kind: "loaded" as const, decision: current }),
      empty: current => ({ kind: "empty" as const, decision: current }),
      refused: current => ({ kind: "refused" as const, decision: current }),
      unavailable_evidence: current => failureOutcome("unavailable_evidence", current, cause?.cause === undefined ? undefined : cause),
    }),
  );
}

function projectToolReply(result: AwayListActionOutcome): MyTimeOffWireReply {
  return Match.value(result).pipe(
    Match.discriminator("kind")("loaded", "empty", current => projectMyTimeOffOutput(current.decision)),
    Match.discriminatorsExhaustive("kind")({
      refused: current => ({ error: current.decision.message }),
      unavailable_evidence: current => { throw new AwayListReadError(current.decision.reason); },
    }),
  );
}

export function runAwayList(
  request: AwayListActionRequest,
): Effect.Effect<AwayListActionOutcome, never, MemberCommandStore> {
  if (request.memberId.trim() === "") return Exit.die(new Error("Away list actor memberId must not be empty."));

  return runCapabilityWithStore(
    MemberCommandStore,
    (runQuery, onCause) => runEffect(myTimeOff, null, makeServices(request, runQuery, onCause)).pipe(
      Effect.catch(failure => failure instanceof InvalidInput ? Effect.die(failure) : Effect.succeed(failure)),
    ),
    toOutcome,
  );
}

export function myTimeOffTool(
  requester: string,
  now: string,
): ReadOnlyTextTool<Error, MemberCommandStore> {
  return projectMyTimeOffTool(() => Effect.map(runAwayList({ memberId: requester, source: "chat", now }), projectToolReply));
}
