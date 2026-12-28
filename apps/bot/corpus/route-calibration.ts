import * as Effect from "effect/Effect";
import { readFileSync } from "node:fs";
import * as Schema from "effect/Schema";
import type { ApplicationAi } from "@tiger/core/application";
import { judgeRoute, type RouteCase, type RouteDecision } from "../src/agent-route.ts";
import { agentSkillCatalog } from "../src/agent-skills.ts";
import { loadCorpus } from "./load.ts";
import { routingCases } from "./routing.ts";
import { MEMBERS } from "./world.ts";

interface Observation {
  readonly id: string;
  readonly expect: RouteCase["expect"];
  readonly decision: Pick<RouteDecision, "complex" | "reason" | "reasoning">;
}

export function sweepRoutes(observations: readonly Observation[]) {
  const summary = [];

  for (const sample of ["historical", "pairs", "holdout"]) {
    const group = observations.filter(item => (item.id.startsWith("hold-") ? "holdout" : /^h\d+$/u.test(item.id) ? "historical" : "pairs") === sample);

    if (group.length === 0) continue;
    const judged = group.filter(item => item.decision.complex !== null);
    const simple = judged.filter(item => item.expect === "default");
    const complex = judged.filter(item => item.expect === "opus");
    const skipped = group.filter(item => item.decision.reason === "too_short").length;

    for (const threshold of [0.6, 0.65, 0.7, 0.75, 0.8]) {
      const upgraded = (item: Observation) => item.decision.complex !== null && (item.decision.reasoning !== undefined || item.decision.complex >= threshold);
      summary.push({
        sample, threshold, skipped, failed: group.length - judged.length - skipped,
        simple: simple.length, complex: complex.length,
        unnecessary: simple.filter(upgraded).length,
        missed: complex.length - complex.filter(upgraded).length,
      });
    }
  }

  return summary;
}

const decodeHeldOutCases = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^hold-\d{2}$/u)),
  text: Schema.String.check(Schema.isMinLength(12)),
  expect: Schema.Literals(["opus", "default"]),
  officer: Schema.Boolean,
})));

export function heldOutCases(): readonly RouteCase[] {
  const file = new URL("./routing-holdout.json", import.meta.url);

  return decodeHeldOutCases(JSON.parse(readFileSync(file, "utf8")));
}

export async function calibrateRoutes(ai: ApplicationAi, gateway: string, withSkills: boolean, options: { sample?: "development" | "holdout"; reverse?: boolean } = {}) {
  const roles = new Map(MEMBERS.map(member => [`member.${member.key}`, member.rank]));

  const officers = new Set(loadCorpus().filter(item => {
    const who = item.turns.at(-1)?.who;
    const rank = who && roles.get(who);

    return rank === "gm" || rank === "officer";
  }).map(item => item.id));

  const observations = [];

  for (const item of options.sample === "holdout" ? heldOutCases() : routingCases()) {
    const skills = withSkills ? [...agentSkillCatalog(item.officer ?? officers.has(item.id))] : [];

    if (options.reverse) skills.reverse();
    const signals = item.signals ?? { repliesToMessage: false, mentionedMembers: 0, links: 0, attachments: 0 };
    const decision = await Effect.runPromise(judgeRoute(ai, gateway, { text: item.text, signals, skills }));
    observations.push({ id: item.id, expect: item.expect, decision });
  }

  return sweepRoutes(observations);
}
