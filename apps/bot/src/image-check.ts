import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ApplicationAi } from "@tiger/core/application";
import { runDecisionModelWithUsage } from "./domain/ai-budget.ts";
import type { ModelUsageStore } from "./stores/model-usage-store.ts";
import { logEffectRecovery } from "./background-failures.ts";
import { findLeaseLost } from "./capabilities/lease.ts";

export interface ImageJudgeEnv {
  readonly AI: ApplicationAi;
  readonly AI_GATEWAY_NAME: string;
}

export const IMAGE_LIMIT_BYTES = 4 * 1024 * 1024;

export const IMAGE_FETCH_TIMEOUT_MS = 5_000;

const JUDGE_TIMEOUT_MS = 15_000;

export function imageType(bytes: Uint8Array): string | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";

  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";

  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";

  return null;
}

function toDataUrl(type: string, bytes: Uint8Array): string {
  let binary = "";

  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));

  return `data:${type};base64,${btoa(binary)}`;
}

export function imageDataUrl(bytes: Uint8Array): string | null {
  const type = imageType(bytes);

  return bytes.length === 0 || bytes.length > IMAGE_LIMIT_BYTES || type === null ? null : toDataUrl(type, bytes);
}

export interface JudgeBrief {
  readonly state: string;
  readonly instructions: string;
  readonly criteria: readonly [string, string];
  readonly feature: string;
  readonly timeoutMs?: number;
}

const unitScore = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

const judgeSchema = Schema.Struct({
  result: Schema.Struct({
    answers: Schema.Struct({
      level: Schema.Struct({
        type: Schema.Literal("score"),
        score: unitScore,
        confidence: unitScore,
        probabilities: Schema.Struct({ "0": unitScore, "1": unitScore }),
      }),
    }),
  }),
});

export const decodeJudgeOption = Schema.decodeUnknownOption(judgeSchema);

export const JUDGE_THRESHOLDS = { probability: 0.8, confidence: 0.6 } as const;

export interface ImageScore {
  readonly score: number;
  readonly confidence: number;
  readonly probabilities: { readonly "0": number; readonly "1": number };
}

export function consistentScore({ probabilities, score, confidence }: ImageScore): boolean {
  return Math.abs(probabilities["0"] + probabilities["1"] - 1) <= 0.02 && Math.abs(score - probabilities["1"]) <= 0.05 && confidence >= JUDGE_THRESHOLDS.confidence;
}

export const scoreImage = (
  env: Omit<ImageJudgeEnv, "DB">,
  image: string,
  brief: JudgeBrief,
): Effect.Effect<ImageScore | null, never, ModelUsageStore> => {
  if (image.startsWith("data:image/gif;")) return Effect.succeed(null);

  return runDecisionModelWithUsage(
    env.AI,
    "@cf/cloudflare/clef-flash",
    {
      state: brief.state,
      images: [image],
      questions: { level: { type: "score", instructions: brief.instructions, criteria: brief.criteria } },
    },
    { gateway: { id: env.AI_GATEWAY_NAME, skipCache: true, collectLog: false, metadata: { feature: brief.feature } } },
    brief.timeoutMs ?? JUDGE_TIMEOUT_MS,
  ).pipe(
    Effect.map(output => {
      const parsed = decodeJudgeOption(output);

      return Option.isSome(parsed) ? parsed.value.result.answers.level : null;
    }),
    Effect.catch(error => {
      const lease = findLeaseLost(error);

      if (lease !== null) return Effect.die(lease);

      return Effect.sync(() => {
        logEffectRecovery("image_check_recovery", "judge_model", error);

        return null;
      });
    }),
  );
};

export const judgeImage = (
  env: Omit<ImageJudgeEnv, "DB">,
  image: string,
  brief: JudgeBrief,
): Effect.Effect<"pass" | "fail" | "unavailable", never, ModelUsageStore> =>
  scoreImage(env, image, brief).pipe(
    Effect.map(answer => {
      if (answer === null) return "unavailable";

      return consistentScore(answer) && answer.probabilities["0"] >= JUDGE_THRESHOLDS.probability ? "pass" : "fail";
    }),
  );
