import assert from "node:assert/strict";
import { it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  FALLBACK_FOLLOWUP,
  generateFollowup,
  summarizeApplication,
  type Answers,
  type ApplicationAi,
  type ModelConfig,
} from "../../src/application.ts";

const TEXT_MODEL = "@cf/test/private-model";

const MARKER = "SECRET_APP_FAILURE_MARKER_991";

const MEMBER = "ApplicantPrivateName";

const SNOWFLAKE = "987654321098765432";

const TOKEN = "tok_live_secret_application_442";

function words(prefix: string, count: number): string {
  const result: string[] = [];

  for (let index = 1; index <= count; index += 1) result.push(`${prefix}${index}`);

  return result.join(" ");
}

function completeAnswers(): Answers {
  return {
    position: "reserve",
    history: `history-evidence ${words("history", 79)}`,
    followup: words("followup", 40),
    age: "34",
    timezone: "Central",
    schedule: "varies",
    availability: words("availability", 30),
    teams: "yes",
    class: "warrior",
    role: "tank",
    character: "Test Raider",
    experience: words("experience", 30),
    capability: words("capability", 50),
    preparation: words("preparation", 40),
    conduct: words("conduct", 50),
    loot: words("loot", 60),
    feedback: `feedback-evidence ${words("feedback", 39)}`,
    source: "other:A raid leader's stream",
  };
}

function rejectingConfig(): ModelConfig {
  const ai: ApplicationAi = {
    async run() {
      throw new Error(`gateway failure ${MARKER} member=${MEMBER} id=${SNOWFLAKE} token=${TOKEN}`);
    },
  };

  return { ai, gateway: "test-gateway", textModel: TEXT_MODEL };
}

function assertNoLeaks(warnings: readonly string[]): void {
  const joined = warnings.join("\n");

  for (const secret of [MARKER, MEMBER, SNOWFLAKE, TOKEN, TEXT_MODEL]) {
    assert.ok(!joined.includes(secret), `warning leaked ${secret}`);
  }
}

it.effect("generateFollowup logs only safe structured fields and falls back when AI rejects", () =>
  Effect.scoped(Effect.gen(function* () {
    const warnings: string[] = [];

    yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(console, "warn").mockImplementation((...args: readonly unknown[]) => {
        warnings.push(args.map(String).join(" "));
      })),
      spy => Effect.sync(() => spy.mockRestore()),
    );

    const result = yield* generateFollowup("Raid pull failed and we changed our healer cooldown assignment.", rejectingConfig());

    assert.deepEqual(result, { question: FALLBACK_FOLLOWUP, source: "fallback" });
    assert.deepEqual(warnings, [
      JSON.stringify({
        event: "application_ai",
        operation: "application-followup",
        outcome: "error",
        failure: "unknown",
      }),
    ]);
    assertNoLeaks(warnings);
  })));

it.effect("summarizeApplication logs only safe structured fields and returns null when AI rejects", () =>
  Effect.scoped(Effect.gen(function* () {
    const warnings: string[] = [];

    yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(console, "warn").mockImplementation((...args: readonly unknown[]) => {
        warnings.push(args.map(String).join(" "));
      })),
      spy => Effect.sync(() => spy.mockRestore()),
    );

    const result = yield* summarizeApplication(completeAnswers(), FALLBACK_FOLLOWUP, rejectingConfig());

    assert.equal(result, null);
    assert.deepEqual(warnings, [
      JSON.stringify({
        event: "application_ai",
        operation: "application-summary",
        outcome: "error",
        failure: "unknown",
      }),
    ]);
    assertNoLeaks(warnings);
  })));
