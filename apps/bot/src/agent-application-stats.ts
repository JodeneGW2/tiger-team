import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { answersSchema, type QuestionKey } from "@tiger/core/application";
import {
  APPLICATION_STATUSES,
  ApplicationStatsAccess,
  type ApplicationReads,
  applicationStats,
  type ApplicationStatsRecord,
  type ApplicationStatsServices,
} from "./capabilities/application-stats.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import { RequestTime, type Operation } from "./capabilities/contract.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import type { BotOperation } from "./operation-layer.ts";
import type { D1Failed } from "./stores/d1.ts";
import { FunnelStore, type StoredApplicationStatsRow } from "./stores/funnel-store.ts";
import { MembershipStore } from "./stores/membership-store.ts";

const decodeApplicationStatus = Schema.decodeUnknownSync(Schema.Literals(APPLICATION_STATUSES));

const decodeAnswers = Schema.decodeUnknownOption(answersSchema, { onExcessProperty: "error" });

function readAnswer(raw: string, question: QuestionKey): string | null {
  try {
    const parsed = decodeAnswers(JSON.parse(raw));

    return Option.isSome(parsed) ? parsed.value[question] ?? null : null;
  } catch {
    return null;
  }
}

function toApplicationStatsRecord(row: StoredApplicationStatsRow, question: QuestionKey): ApplicationStatsRecord {
  return {
    status: decodeApplicationStatus(row.status),
    archived: row.archived_at !== null,
    answer: readAnswer(row.answers, question),
  };
}

const officerReads = (requester: string): Operation<ApplicationReads | null> =>
  Effect.gen(function* () {
    const members = yield* MembershipStore;

    if (!(yield* members.isServingOfficer(requester))) return null;

    return {
      applications: (from, question) => Effect.flatMap(FunnelStore, funnel => funnel.readApplicationsForStats(from)).pipe(
        Effect.map(rows => rows.map(row => toApplicationStatsRecord(row, question))),
      ),
      funnel: from => Effect.flatMap(FunnelStore, funnel => funnel.readFunnelTotals(from)),
    };
  });

export const applicationStatsAccess = (requester: string, now: string): Context.Context<ApplicationStatsServices> =>
  Context.make(ApplicationStatsAccess, { officerReads: () => officerReads(requester) }).pipe(Context.add(RequestTime, { now }));

export const applicationStatsTool = (requester: string, now: string): ReadOnlyTextTool<Error | D1Failed, BotOperation> =>
  chatTool(applicationStats, applicationStatsAccess(requester, now));
