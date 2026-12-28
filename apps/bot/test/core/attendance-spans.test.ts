import assert from "node:assert/strict";
import { test } from "node:test";
import { attendanceCoverage, type Span } from "../../src/stores/attendance-spans.ts";

test("attendance counts each second once for every order of short, overlapping or empty spans", () => {
  const spans: Span[] = [];

  for (let from = -2; from <= 2; from++) {
    for (let to = -2; to <= 2; to++) spans.push([from, to]);
  }

  for (const first of spans) {
    for (const other of spans) {
      const input = [first, other, first];
      const expected = [-2, -1, 0, 1].filter(second => input.some(([from, to]) => from <= second && second < to));
      const coverage = attendanceCoverage(input);

      assert.equal(coverage.seconds, expected.length);
      assert.deepEqual(coverage.spans.flatMap(([from, to]) => Array.from({ length: to - from }, (_, i) => from + i)), expected);
      assert.deepEqual(input, [first, other, first]);
    }
  }

  assert.deepEqual(attendanceCoverage([]), { spans: [], seconds: 0 });
  assert.deepEqual(attendanceCoverage([[1, 2], [0, 1]]), { spans: [[0, 2]], seconds: 2 });
});
