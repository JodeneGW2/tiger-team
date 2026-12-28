import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import {
  AuthorityVectors,
  evaluateAuthority,
} from "../src/authority-matrix.ts";
import {
  assessEvidenceCompleteness,
  combineGateVerdicts,
  createReadingDecoder,
  evaluateAuthorityPure,
  evaluateGate,
  evaluateVerdictVector,
  gateVerdictAllows,
  isVerifiedReading,
  meet,
  toCountsOnly,
  verifyAuthorityProfile,
  verifyAuthorityVectors,
  verifyVerdictVectors,
  type GateVerdict,
  type Verdict,
} from "../src/conformance.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

const VENDOR_DIR = path.join(REPO_ROOT, "tools", "conformance");

const VerdictVectorSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  input: Schema.Struct({
    op: Schema.String,
    values: Schema.optionalKey(Schema.Array(Schema.String)),
    raw: Schema.optionalKey(Schema.Unknown),
  }),
  expected: Schema.Union([Schema.String, Schema.Boolean]),
});

const decodeAuthorityVectors = Schema.decodeUnknownSync(
  Schema.fromJsonString(AuthorityVectors),
);

const decodeVerdictVectors = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.NonEmptyArray(VerdictVectorSchema)),
);

const authorityVectors = decodeAuthorityVectors(
  readFileSync(path.join(VENDOR_DIR, "vectors", "authority-boundary.v1.json"), "utf8"),
);

const verdictVectors = decodeVerdictVectors(
  readFileSync(path.join(VENDOR_DIR, "vectors", "verdict-lattice.v1.json"), "utf8"),
);

const VERDICTS: readonly Verdict[] = ["pass", "unknown", "fail"];

const GATE_VERDICTS: readonly GateVerdict[] = ["pass", "fail", "unknown", "retired"];

test("vendored conformance and verdict modules keep zero runtime imports outside verdict.ts", () => {
  const runner = readFileSync(path.join(VENDOR_DIR, "src", "conformance.ts"), "utf8");
  const lattice = readFileSync(path.join(VENDOR_DIR, "src", "verdict.ts"), "utf8");

  for (const source of [runner, lattice]) {
    const runtimeOnly = source.replace(/^import\s+type\s+[\s\S]*?;\s*$/gmu, "");

    assert.doesNotMatch(
      runtimeOnly,
      /(?:from\s*|require\s*\(\s*|import\s*\(?\s*)["']effect(?:\/|["'])/u,
    );
    assert.doesNotMatch(
      runtimeOnly,
      /(?:from\s*|require\s*\(\s*|import\s*\(?\s*)["'](?!\.\/verdict\.ts["'])/u,
    );
  }
});

test("verifyAuthorityVectors and verifyVerdictVectors pass all 970 vendored cases", () => {
  const pureReport = verifyAuthorityVectors(authorityVectors);
  assert.deepEqual(pureReport, { total: 858, passed: 858, mismatches: [] });

  const schemaReport = verifyAuthorityVectors(authorityVectors, evaluateAuthority);
  assert.deepEqual(schemaReport, { total: 858, passed: 858, mismatches: [] });

  const verdictReport = verifyVerdictVectors(verdictVectors);
  assert.deepEqual(verdictReport, { total: 112, passed: 112, mismatches: [] });
});

test("verifyAuthorityVectors, verifyVerdictVectors, and verifyAuthorityProfile catch mutants and invalid suites", () => {
  const staleReport = verifyAuthorityVectors(authorityVectors, facts =>
    facts.revocationEpoch === facts.currentRevocationEpoch
      ? evaluateAuthorityPure(facts)
      : "allow",
  );

  assert.deepEqual(
    staleReport.mismatches.map(item => item.id),
    ["state/stale-epoch", "state/revocation-before-denial"],
  );

  const permissiveVerdictReport = verifyVerdictVectors(verdictVectors, input => {
    if (input.op === "combine" && input.values?.includes("unknown") === true) {
      return evaluateVerdictVector({
        ...input,
        values: input.values.map(value => (value === "unknown" ? "pass" : value)),
      });
    }

    return evaluateVerdictVector(input);
  });

  assert.ok(
    permissiveVerdictReport.mismatches.some(
      item => item.id === "combine/unknown/pass" && item.expected === "unknown" && item.actual === "pass",
    ),
  );

  assert.throws(() => verifyAuthorityVectors([]), /Empty/u);
  assert.throws(() => verifyVerdictVectors([...verdictVectors, ...verdictVectors]), /repeated/u);

  const sample = { id: "local", input: { owner: 1 }, expected: "allow" } as const;
  assert.throws(() => verifyAuthorityProfile([], () => "allow"), /Empty/u);
  assert.throws(() => verifyAuthorityProfile([sample, sample], () => "allow"), /repeated vector id: local/u);
  assert.throws(() => verifyAuthorityProfile([{ ...sample, id: " " }], () => "allow"), /Missing/u);
});

test("assessEvidenceCompleteness matches the lattice rules across all gate combinations up to length four", () => {
  const sequences: (readonly GateVerdict[])[] = [[]];

  for (let length = 1; length <= 4; length += 1) {
    const previous = sequences.filter(item => item.length === length - 1);

    for (const prefix of previous) {
      for (const gate of GATE_VERDICTS) {
        sequences.push([...prefix, gate]);
      }
    }
  }

  for (const gates of sequences) {
    let activeCount = 0;
    let observedCount = 0;
    let retiredCount = 0;
    let unknownCount = 0;
    let hasFail = false;

    for (const gate of gates) {
      if (gate === "retired") {
        retiredCount += 1;
        continue;
      }

      activeCount += 1;

      if (gate === "unknown") {
        unknownCount += 1;
      } else {
        observedCount += 1;

        if (gate === "fail") hasFail = true;
      }
    }

    const allows = activeCount > 0 && observedCount === activeCount && !hasFail;
    const assessment = assessEvidenceCompleteness(gates);

    assert.equal(assessment.retiredCount, retiredCount);
    assert.equal(assessment.unknownCount, unknownCount);
    assert.equal(assessment.observedCount, observedCount);
    assert.equal(assessment.completeness === "empty", observedCount === 0);
    assert.equal(assessment.completeness === "partial", observedCount > 0 && unknownCount > 0);
    assert.equal(assessment.completeness === "complete", activeCount > 0 && observedCount === activeCount);
    assert.equal(assessment.verdict === "fail", hasFail);
    assert.equal(assessment.verdict === "pass", allows);
    assert.equal(gateVerdictAllows(combineGateVerdicts(gates)), allows);
  }
});

test("meet satisfies idempotence, commutativity, and associativity", () => {
  for (const a of VERDICTS) {
    assert.equal(meet(a, a), a);

    for (const b of VERDICTS) {
      assert.equal(meet(a, b), meet(b, a));

      for (const c of VERDICTS) {
        assert.equal(meet(a, meet(b, c)), meet(meet(a, b), c));
      }
    }
  }
});

test("createReadingDecoder seals readings against forgery and cross-decoder reuse", () => {
  const decoder = createReadingDecoder(
    (count: number) => count,
    count => (count === 0 ? "pass" : "fail"),
  );

  const other = createReadingDecoder(
    (count: number) => count,
    () => "pass",
  );

  const reading = decoder.read(0);
  assert.equal(isVerifiedReading(reading), true);
  assert.equal(Object.isFrozen(reading), true);
  assert.equal(evaluateGate(decoder, reading), "pass");
  assert.equal(evaluateGate(decoder, decoder.read(1)), "fail");
  assert.equal(evaluateGate(decoder, other.read(1)), "unknown");

  for (const fake of [
    { value: 0, verdict: "pass" },
    { ...reading },
    structuredClone(reading),
    null,
    undefined,
  ]) {
    assert.equal(isVerifiedReading(fake), false);
    assert.equal(evaluateGate(decoder, fake), "unknown");
  }

  const rows = VERDICTS.map(verdict => ({ verdict, label: "synthetic", count: 1 }));
  assert.deepEqual(toCountsOnly(rows), { pass: 1, fail: 1, unknown: 1 });
  assert.equal(toCountsOnly([]), undefined);
});
