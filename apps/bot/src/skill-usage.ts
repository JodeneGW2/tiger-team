import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { BotHistoryStore } from "./stores/bot-history-store.ts";
import type { D1Failed } from "./stores/d1.ts";
import { SKILLS, SKILL_REFERENCES, skillsFor } from "./agent-skills.ts";
import { PRELOAD_CALL, REPLY_CALL } from "./channel-context.ts";

export interface SkillUsage {
  readonly stale?: true;
  readonly loaded: readonly string[];
  readonly skipped: readonly string[];
  readonly unused: readonly string[];
}

const decodeDelivered = Schema.decodeUnknownOption(Schema.Struct({
  skills: Schema.Array(Schema.Struct({ name: Schema.String, instructions: Schema.String.check(Schema.isMinLength(1)) })),
  references: Schema.Array(Schema.Struct({ id: Schema.String, instructions: Schema.String.check(Schema.isMinLength(1)) })).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
}));

export function skillUsage(all: readonly { readonly callId: string; readonly tool: string; readonly result: string }[], officer = true): SkillUsage {
  const calls = all.filter(call => call.callId !== PRELOAD_CALL && call.callId !== REPLY_CALL);
  const loaded = new Set<string>();
  const visible = skillsFor(officer);
  let stale = false;

  for (const call of calls.filter(item => item.tool === "read_skill")) {
    const parsed = decodeDelivered((() => { try { return JSON.parse(call.result); } catch { return null; } })());

    if (Option.isNone(parsed)) continue;

    for (const { id } of parsed.value.references) {
      const reference = SKILL_REFERENCES.find(item => item.id === id);

      if (reference) loaded.add(reference.skill);
      else stale = true;
    }

    for (const { name } of parsed.value.skills) {
      if (SKILLS.some(skill => skill.name === name)) loaded.add(name);
      else stale = true;
    }
  }

  const used = new Set(calls.flatMap(call => call.tool === "read_skill" ? [] : [call.tool]));
  const covering = visible.filter(skill => loaded.has(skill.name));
  const skipped = [...used].filter(tool => !covering.some(skill => skill.tools.includes(tool) || skill.uses.includes(tool)));
  const unused = covering.filter(skill => skill.tools.length > 0 && ![...skill.tools, ...skill.uses].some(tool => used.has(tool))).map(skill => skill.name);

  return { loaded: [...loaded].filter(name => visible.some(skill => skill.name === name)), skipped, unused, ...(stale && { stale }) };
}

export function skillOutcome(id: string, officer: boolean, suggested: string | null): Effect.Effect<{
  readonly stale?: true;
  readonly suggested: string | null;
  readonly loaded: readonly string[];
  readonly followed: boolean | null;
  readonly uncoveredTools: number;
  readonly unusedGuides: number;
}, D1Failed, BotHistoryStore> {
  return Effect.map(Effect.flatMap(BotHistoryStore, store => store.listSkillTrace(id)), results => {
    const usage = skillUsage(results, officer);
    const visible = new Set(skillsFor(officer).map(skill => skill.name));
    const { loaded, stale } = usage;
    const hint = suggested && visible.has(suggested) ? suggested : null;

    return {
      ...(stale && { stale }),
      suggested: hint,
      loaded,
      followed: hint === null ? null : loaded.includes(hint),
      uncoveredTools: usage.skipped.length,
      unusedGuides: usage.unused.length,
    };
  });
}
