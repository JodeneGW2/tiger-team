import { dieUnlessLeaseStop } from "./lease-stop.ts";
import { type DiscordFetch } from "@tiger/core/discord";
import { toError } from "@tiger/core/error";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { BotOperation } from "./operation-layer.ts";
import type { D1Failed } from "./stores/d1.ts";
import { SurveyStore } from "./stores/survey-store.ts";
import { chatTool } from "./capabilities/chat-tool.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { Snowflake } from "./capabilities/discord-id.ts";
import type { Audience } from "./capabilities/survey-model.ts";
import { manageSurveysAction, Surveys, type SurveyJobs } from "./capabilities/surveys.ts";
import { callDigest } from "./agent-parity-shared.ts";
import { AdminHttpError, adminDiscord } from "./discord-admin-http.ts";
import { nonceFor } from "./nonce.ts";
import {
  createDraft, isGm, listOnDemand, load, monthlyDraft, moveSurvey, previewCard, recipients, responseCounts, surveyPeriod, updateDraft,
} from "./survey.ts";

const decodePreviewBody = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

const decodePostedMessage = Schema.decodeUnknownSync(Schema.Struct({ id: Snowflake }));

interface SurveyToolsEnv {
  readonly DISCORD_BOT_TOKEN: string;
  readonly FORM_SECRET?: string | undefined;
}

interface SurveyToolsContext {
  readonly requester: string;
  readonly requestId: string;
  readonly channelId: string;
  readonly now: string;
}

export function surveyTools(env: SurveyToolsEnv, transport: DiscordFetch<BotOperation>, context: SurveyToolsContext): ReadOnlyTextTool<Error | D1Failed, BotOperation>[] {
  const { requester, requestId, channelId, now } = context;
  const secret = env.FORM_SECRET ?? "";
  const period = surveyPeriod(now);

  const eligibleCount = (audience: Audience) => Effect.map(recipients(audience), list => list.length);

  const jobs = {
    access: () => Effect.gen(function* () {
      if (!(yield* isGm(requester))) return "not_gm" as const;
      const ownDm = yield* Effect.flatMap(SurveyStore, store => store.isOwnDmChannel(channelId, requester));

      return ownDm ? "allowed" as const : "not_dm" as const;
    }),
    find: campaign => campaign === "monthly" ? monthlyDraft(period, now) : load(campaign),
    page: page => Effect.gen(function* () {
      const { campaigns, nextPage } = yield* listOnDemand(page);

      return { surveys: page === 1 ? [yield* monthlyDraft(period, now), ...campaigns] : campaigns, nextPage };
    }),
    duplicateTitles: () => Effect.map(
      Effect.flatMap(SurveyStore, store => store.listDuplicateTitles(period)),
      duplicates => new Set(duplicates.map(title => title.toLowerCase())),
    ),
    eligible: eligibleCount,
    counts: id => responseCounts(id),
    start: () => createDraft(requester, now),
    save: (draft, patch) => updateDraft(draft, patch, now),
    load: id => load(id),
    move: (ref, from, to) => moveSurvey(ref, from, to, now),
    buttons: secret !== "",
    preview: (draft, callId) => Effect.gen(function* () {
      const people = yield* recipients(draft.audience);
      const payload = yield* previewCard({ FORM_SECRET: secret }, draft, "", undefined, true, people);

      const nonce = yield* Effect.promise(async () => nonceFor(`survey-preview:${await callDigest(requestId, { id: callId })}`));

      const refused = yield* adminDiscord(env, transport, `/channels/${channelId}/messages`, "POST", {
        ...decodePreviewBody({ ...payload, content: (payload.content ?? "").slice(0, 1_950) }),
        nonce, enforce_nonce: true,
      }).pipe(
        Effect.flatMap(reply => Effect.tryPromise({ try: async () => decodePostedMessage(await reply.json()), catch: toError })),
        Effect.as(false),
        Effect.catch((failure): Effect.Effect<boolean, Error> => failure instanceof AdminHttpError && (failure.status === 403 || failure.status === 404) ? Effect.succeed(true) : Effect.fail(failure)),
        dieUnlessLeaseStop,
      );

      return refused ? "refused" as const : { eligible: people.length };
    }),
  } satisfies Omit<SurveyJobs, "callId">;

  return [chatTool(manageSurveysAction, call => Context.make(Surveys, { ...jobs, callId: call?.id }))];
}
