/**
 * Run attempts concurrently and settle on the first result that `isWinner` accepts, aborting
 * the others (each attempt receives its own AbortSignal). Wall-clock time is the fastest winning
 * attempt, not the sum. Resolves `{ winner, results }`; `winner` is null when none qualified.
 * @template T
 * @param {Array<(signal: AbortSignal) => Promise<T>>} attempts
 * @param {(result: T) => boolean} isWinner
 */
export function raceAttempts(attempts, isWinner) {
  const controllers = attempts.map(() => new AbortController());
  const results = new Array(attempts.length);
  return new Promise((resolve) => {
    let settled = false;
    let remaining = attempts.length;
    const finish = (winner) => {
      if (settled) return;
      settled = true;
      resolve({ winner, results });
    };
    attempts.forEach((attempt, idx) => {
      Promise.resolve()
        .then(() => attempt(controllers[idx].signal))
        .then(
          (value) => {
            results[idx] = value;
            if (!settled && isWinner(value)) {
              controllers.forEach((c, j) => j !== idx && c.abort());
              finish(value);
            }
          },
          (err) => {
            results[idx] = { error: err instanceof Error ? err.message : String(err) };
          }
        )
        .finally(() => {
          remaining -= 1;
          if (remaining === 0) finish(null);
        });
    });
  });
}
