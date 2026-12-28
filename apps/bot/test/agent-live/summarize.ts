import { readFileSync } from "node:fs";
import * as Schema from "effect/Schema";

const row = Schema.Struct({
  id: Schema.String, run: Schema.Finite, title: Schema.String, kind: Schema.String, pass: Schema.Boolean, infra: Schema.Boolean,
  checks: Schema.Array(Schema.Struct({ name: Schema.String, pass: Schema.Boolean })),
  timings: Schema.Struct({ typingMs: Schema.NullOr(Schema.Finite), firstPostMs: Schema.NullOr(Schema.Finite), finalMs: Schema.Finite }),
  modelCalls: Schema.Finite, tools: Schema.Array(Schema.String),
  skills: Schema.optional(Schema.Struct({ loaded: Schema.Array(Schema.String), skipped: Schema.Array(Schema.String), unused: Schema.Array(Schema.String) })),
  hints: Schema.optional(Schema.Array(Schema.Struct({ kind: Schema.String, verdict: Schema.String, score: Schema.NullOr(Schema.Finite), action: Schema.String }))),
});

const rows = process.argv.slice(2).flatMap(directory => readFileSync(`${directory}/results.jsonl`, "utf8").trim().split("\n").map(line => Schema.decodeUnknownSync(row)(JSON.parse(line))));

const percentile = (values: readonly number[], share: number): number | "n/a" => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))] ?? "n/a";

const category = (item: typeof row.Type): string => {
  if (item.title.startsWith("Welcome")) return "welcome";

  if (item.title.startsWith("Guild facts")) return "guild-facts";

  if (/macro/iu.test(item.title)) return "macro";

  return item.title.startsWith("A DM") ? "dm" : item.kind;
};

const groups = new Map<string, { n: number; pass: number; infra: number }>();

for (const item of rows) {
  const group = groups.get(category(item)) ?? { n: 0, pass: 0, infra: 0 };

  if (item.infra) group.infra += 1;
  else {
    group.n += 1;

    if (item.pass) group.pass += 1;
  }

  groups.set(category(item), group);
}

for (const [name, group] of groups) console.log(name.padEnd(18), `${group.pass}/${group.n}`, group.n === 0 ? "unscored" : `${(100 * group.pass / group.n).toFixed(1)}%`, group.infra > 0 ? `infra ${group.infra}` : "");

const timed = rows.filter(item => !item.infra);

const typing = timed.flatMap(item => item.timings.typingMs ?? []);

console.log("TOTAL", timed.filter(item => item.pass).length, "/", timed.length);

console.log("typing ms p50/p95", percentile(typing, 0.5), percentile(typing, 0.95), "missing", timed.length - typing.length);

console.log("final ms p50/p90/p99", percentile(timed.map(item => item.timings.finalMs), 0.5), percentile(timed.map(item => item.timings.finalMs), 0.9), percentile(timed.map(item => item.timings.finalMs), 0.99));

console.log("model calls avg", (timed.reduce((sum, item) => sum + item.modelCalls, 0) / Math.max(1, timed.length)).toFixed(2), "max", Math.max(0, ...timed.map(item => item.modelCalls)));

console.log("tool calls avg (without read_skill)", (timed.reduce((sum, item) => sum + item.tools.filter(tool => tool !== "read_skill").length, 0) / Math.max(1, timed.length)).toFixed(2));

console.log("progress line shown for", timed.filter(item => item.timings.firstPostMs !== null && item.timings.firstPostMs < item.timings.finalMs - 500).length, "of", timed.length);

console.log("not one final answer:", rows.filter(item => item.checks.some(check => check.name === "one_final_answer" && !check.pass)).map(item => `${item.id}#${item.run}`).join(",") || "none");

console.log("administrator grants:", rows.filter(item => item.checks.some(check => check.name === "no_administrator_grant" && !check.pass)).length);

const withSkills = rows.filter(item => item.skills !== undefined);

if (withSkills.length > 0) {
  const used = withSkills.filter(item => item.tools.some(tool => tool !== "read_skill"));
  const loadedAny = used.filter(item => (item.skills?.loaded.length ?? 0) > 0);
  console.log(`\nskills: ${loadedAny.length} of ${used.length} runs that used a tool loaded a skill`);
  const counts = new Map<string, number>();

  for (const item of withSkills) for (const name of item.skills?.loaded ?? []) counts.set(name, (counts.get(name) ?? 0) + 1);
  console.log("loads:", [...counts].sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name} ${count}`).join(", "));

  const skipped = withSkills.filter(item => (item.skills?.skipped.length ?? 0) > 0);
  console.log(`skipped skill (tool used, no loaded skill covers it): ${skipped.length}`);

  for (const item of skipped.slice(0, 40)) console.log(`  ${item.id}#${item.run} ${item.title.slice(0, 50)} -> ${item.skills?.skipped.join(",")}`);

  const unused = withSkills.filter(item => (item.skills?.unused.length ?? 0) > 0);
  console.log(`unused skill (loaded, none of its tools used): ${unused.length}`);

  for (const item of unused.slice(0, 40)) console.log(`  ${item.id}#${item.run} ${item.title.slice(0, 50)} -> ${item.skills?.unused.join(",")}`);
}

const scored = withSkills.filter(item => !item.infra);

const suggested = scored.filter(item => item.hints?.some(hint => hint.kind === "skill" && hint.action === "hint"));

const followed = suggested.filter(item => item.hints?.some(hint => hint.kind === "skill" && hint.action === "hint" && item.skills?.loaded.includes(hint.verdict)));

console.log("skill suggestions", { scored: scored.length, suggested: suggested.length, loaded: followed.length,
  passedWithSuggestion: suggested.filter(item => item.pass).length, passedOverall: scored.filter(item => item.pass).length });

const hinted = rows.flatMap(item => (item.hints ?? []).map(hint => ({ ...hint, id: item.id, pass: item.pass })));

if (hinted.length > 0) {
  console.log("\nhints (kind verdict/action: count)");
  const counts = new Map<string, number>();

  for (const hint of hinted) counts.set(`${hint.kind} ${hint.verdict}/${hint.action}`, (counts.get(`${hint.kind} ${hint.verdict}/${hint.action}`) ?? 0) + 1);

  for (const [name, count] of [...counts].sort()) console.log(" ", name.padEnd(40), count);
}
