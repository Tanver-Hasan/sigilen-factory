import assert from "node:assert/strict";
import test from "node:test";
import { scoreReview, summarizeReviewScores } from "../src/review-benchmark.mjs";

test("review benchmark: findings matched to known bugs by file and nearby line; precision, recall, F1, noise", () => {
  const bugs = [{ file: "packages/server/src/a.ts", line: 40 }, { file: "packages/server/src/b.ts" }];
  const s1 = scoreReview({ bugs, defects: [{ severity: "blocker", file: "packages/server/src/a.ts", line: 48 }, { severity: "major", file: "packages/server/src/c.ts", line: 3 }, { severity: "minor", file: "x" }] });
  assert.deepEqual(s1, { tp: 1, fp: 1, fn: 1 }, "minor findings are not scored; c.ts is a false positive; b.ts was missed");
  const s2 = scoreReview({ bugs: [], defects: [{ severity: "major", file: "a.ts" }] });
  assert.deepEqual(s2, { tp: 0, fp: 1, fn: 0 }, "any serious finding on a clean change is noise");
  assert.deepEqual(summarizeReviewScores([s1, s2]), { cases: 2, tp: 1, fp: 2, fn: 1, precision: 0.33, recall: 0.5, f1: 0.4, noisePerCase: 1 });
});
