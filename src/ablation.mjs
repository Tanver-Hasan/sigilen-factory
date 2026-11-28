// Reading an ablation honestly (after Uber's skill evals, which show a noise band from identical runs next to every
// comparison): the same configuration is replayed twice, and the difference between those two runs is the noise. A
// variant only counts as better or worse when it differs from the baseline by more than that.

/**
 * @param {Array<{ variant: string, successRate: number | null, baseline?: boolean, repeat?: boolean }>} results
 *   `baseline` marks the full configuration; `repeat` marks its identical second run.
 * @returns {{ baseline: number | null, noise: number | null, rows: Array<{ variant: string, successRate: number | null, delta: number | null, verdict: string }> }}
 */
export function summarizeAblation(results = []) {
  const base = results.find((r) => r.baseline && !r.repeat);
  const repeat = results.find((r) => r.repeat);
  const baseline = base && Number.isFinite(base.successRate) ? base.successRate : null;
  const noise = baseline !== null && repeat && Number.isFinite(repeat.successRate) ? Math.round(Math.abs(repeat.successRate - baseline) * 1000) / 1000 : null;
  const rows = results
    .filter((r) => !r.baseline && !r.repeat)
    .map((r) => {
      const delta = baseline !== null && Number.isFinite(r.successRate) ? Math.round((r.successRate - baseline) * 1000) / 1000 : null;
      let verdict = "no result";
      if (delta !== null) {
        if (noise === null) verdict = "no noise band: cannot say";
        else if (Math.abs(delta) <= noise) verdict = "within noise";
        // Removing something and doing better means the removed part was hurting.
        else verdict = delta > 0 ? "better without it" : "worse without it";
      }
      return { variant: r.variant, successRate: r.successRate ?? null, delta, verdict };
    });
  return { baseline, noise, rows };
}
