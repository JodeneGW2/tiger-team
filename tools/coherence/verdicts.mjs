import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const qaScope = "apps/bot: QA scope (chokepoint)";

const rulesOf = report => report.flatMap(({ project, invariants }) => invariants.map(rule => ({ ...rule, key: `${project}: ${rule.name} (${rule.form})` })));

export function problems(report, expected) {
  if (!Array.isArray(report) || !report.every(project => Array.isArray(project?.invariants))) return ["Coherence did not return a project report. Run this check in a Git checkout."];

  const found = [];

  if (expected.join("\n") !== [...new Set(expected)].sort().join("\n")) found.push("Keep tools/coherence/rules.txt sorted, with each rule once.");

  const rules = rulesOf(report);

  const counts = Map.groupBy(rules, rule => rule.key);

  for (const key of expected) if (!counts.has(key)) found.push(`Missing rule: ${key}`);

  for (const [key, list] of counts) {
    if (!expected.includes(key)) found.push(`Unexpected rule: ${key}`);

    if (list.length > 1) found.push(`Duplicate rule: ${key} appears ${list.length} times`);
  }

  for (const rule of rules) {
    if (rule.verdict !== "pass") found.push(`${rule.key}: ${rule.verdict}: ${rule.reason}`);
    else if (rule.mode === "batched" && !rule.reason?.startsWith("1 test under ")) found.push(`${rule.key}: ${rule.reason}. Give the rule one exact test title.`);
  }

  if (!rules.some(rule => rule.key === qaScope && rule.grade === "visibility-choked")) found.push("QA scope failed. Keep qaSchema private to addon-diagnostics.ts.");

  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [reportPath, rulesPath] = process.argv.slice(2);

  let report;

  try {
    report = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch {
    report = undefined;
  }

  if (Array.isArray(report)) {
    for (const rule of rulesOf(report.filter(project => Array.isArray(project?.invariants)))) {
      console.log(`${rule.key}: ${rule.verdict}`);
    }
  }

  const found = problems(report, readFileSync(rulesPath, "utf8").split("\n").filter(Boolean));

  for (const problem of found) console.error(problem);

  process.exitCode = found.length ? 1 : 0;
}
