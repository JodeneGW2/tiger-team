import { questions, type Answers } from "@tiger/core/application";
import assert from "node:assert/strict";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { prepareApplicationComponent, type ApplicationComponent, type ApplicationJobEnv } from "../src/application-jobs.ts";
import type { WaitUntilContext } from "../src/stores/d1.ts";
import { runPrepared, type WithDb } from "./run-effect.ts";

export async function runApplicationComponent(
  env: WithDb<ApplicationJobEnv>,
  input: ApplicationComponent,
  context: WaitUntilContext,
  transport: typeof fetch,
): Promise<Response> {
  const response = await runPrepared(env, prepareApplicationComponent(
    input, env, context, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
  ));

  assert.ok(response);

  return response;
}

export function answers(): Answers {
  const result: Answers = {};

  for (const question of questions) {
    if (question.kind === "number") {
      result[question.key] = "34";
    } else if (question.kind === "name") {
      result[question.key] = "Test Raider";
    } else if (question.kind === "text" || question.kind === "line") {
      result[question.key] = question.key;
    } else {
      const choice = question.choices[0];
      assert.ok(choice);
      result[question.key] = choice.value;
    }
  }

  return result;
}
