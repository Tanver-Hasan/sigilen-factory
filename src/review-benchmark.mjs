// Review benchmark scoring (after Uber's uReview benchmark: real changes with known bugs, scored on precision, recall
// and F1, plus noise). A finding matches a known bug when it cites the same file and, if the bug names a line, a line
// within `slack` lines of it. Each known bug is matched at most once.

/** @param {{ defects?: any[], bugs?: Array<{ file: string, line?: number }>, slack?: number }} input */
export function scoreReview({ defects = [], bugs = [], slack = 15 }) {
  const serious = defects.filter((d) => ["blocker", "major"].includes(String(d?.severity).toLowerCase()));
  const matched = new Set();
  let tp = 0;
  for (const d of serious) {
    const file = String(d?.file || "").split(":")[0];
    const idx = bugs.findIndex((b, i) => !matched.has(i) && b.file === file && (!b.line || !d?.line || Math.abs(Number(b.line) - Number(d.line)) <= slack));
    if (idx >= 0) {
      matched.add(idx);
      tp += 1;
    }
  }
  return { tp, fp: serious.length - tp, fn: bugs.length - matched.size };
}

/** Precision, recall, F1 and false positives per case, summed over cases. */
export function summarizeReviewScores(scores) {
  const tp = scores.reduce((n, s) => n + s.tp, 0);
  const fp = scores.reduce((n, s) => n + s.fp, 0);
  const fn = scores.reduce((n, s) => n + s.fn, 0);
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const f1 = precision && recall ? (2 * precision * recall) / (precision + recall) : precision === null && recall === null ? null : 0;
  const round = (x) => (x === null ? null : Math.round(x * 100) / 100);
  return { cases: scores.length, tp, fp, fn, precision: round(precision), recall: round(recall), f1: round(f1), noisePerCase: scores.length ? round(fp / scores.length) : null };
}
