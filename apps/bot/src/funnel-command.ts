import * as Effect from "effect/Effect";
import { commandReply, type CommandInput } from "./command-context.ts";
import { isServingOfficer } from "./domain/members.ts";
import { postFunnelReport, type FunnelReportEnv, type FunnelServices } from "./funnel-report.ts";
import { type D1Failed } from "./stores/d1.ts";
import { MembershipStore } from "./stores/membership-store.ts";

export const FUNNEL_FORBIDDEN = "Only officers and the GM can post the funnel report.";

export const FUNNEL_NO_CHANNEL = "No bot log channel is configured, so the report has nowhere to go.";

export const FUNNEL_POSTED = "Posting the funnel report in #bot-log.";

export type FunnelCommandServices = FunnelServices | MembershipStore;

export interface FunnelCommandEffectContext {
  readonly env: FunnelReportEnv;
  readonly now: string;
}

export const postFunnelReportNow = (
  env: FunnelReportEnv,
  actorId: string,
  key: string,
  now: string,
): Effect.Effect<{ readonly posted: boolean; readonly message: string }, D1Failed, FunnelCommandServices> =>
  Effect.gen(function* () {
    if (!(yield* isServingOfficer(actorId))) return { posted: false, message: FUNNEL_FORBIDDEN };
    const jobId = yield* postFunnelReport(env, now, `funnel-report:${key}`);

    return jobId === null ? { posted: false, message: FUNNEL_NO_CHANNEL } : { posted: true, message: FUNNEL_POSTED };
  });

export const handleFunnelCommand = (
  input: CommandInput,
  context: FunnelCommandEffectContext,
): Effect.Effect<Response, D1Failed, FunnelCommandServices> =>
  postFunnelReportNow(context.env, input.actorId, `manual:${input.id}`, context.now).pipe(
    Effect.map(result => commandReply(result.message)),
  );
