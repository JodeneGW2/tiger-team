import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const config = new URL("../../addon/coherence.config.json", import.meta.url);

const { tests } = JSON.parse(readFileSync(config, "utf8"));

const perf = tests.find(({ files }) => files.includes("test/qa/perf.lua"));

const match = new RegExp(perf.testMatch);

const sample = "perf ui_crafts_broad_search   ops=1    alloc=100";

const warning = "  ADVISORY ui_crafts_broad_search: cpu_p50=28000us";

const pass = "PASS qa seed=713941";

assert.match(`PASS ${sample}\n${pass}`, match);

assert.match(`ADVISORY ${sample}\n${warning}\n${pass}`, match);

assert.doesNotMatch(`FAIL ${sample}\n  BUDGET allocation\nFAIL qa seed=713941`, match);

assert.doesNotMatch(`PASS perf raid40_groups_open ops=0 alloc=0\n${pass}`, match);

assert.doesNotMatch(`ADVISORY ${sample}\n${warning}\n`, match);
