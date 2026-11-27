const TRANSIENT_GITHUB = /\b(?:50[0234]|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND)\b|socket hang up|timed? ?out|bad gateway|service unavailable|gateway timeout|secondary rate limit|rate limit exceeded|abuse detection|connection reset|TLS handshake/i;
const RATE_LIMITED = /secondary rate limit|rate limit exceeded|abuse detection|\b429\b/i;

/** Errors that a retry can fix: network blips, GitHub 5xx, and rate limits (not auth or 404s). */
export function isTransientGithubError(message = "") {
  return TRANSIENT_GITHUB.test(String(message));
}

/**
 * Retry an idempotent async call with exponential backoff and full jitter. Rate-limit errors
 * wait at least `rateLimitMinMs` (GitHub asks for at least a minute before retrying).
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ attempts?: number, baseMs?: number, maxMs?: number, rateLimitMinMs?: number,
 *   isRetryable?: (err: any) => boolean, onRetry?: (info: { attempt: number, delayMs: number, error: string }) => void,
 *   sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<T>}
 */
export async function withRetry(fn, options = {}) {
  const {
    attempts = 4,
    baseMs = 1000,
    maxMs = 30_000,
    rateLimitMinMs = 60_000,
    isRetryable = (err) => isTransientGithubError(err?.message),
    onRetry = () => {},
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts || !isRetryable(err)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      const backoff = Math.round(Math.random() * Math.min(maxMs, baseMs * 2 ** (attempt - 1)));
      const delayMs = RATE_LIMITED.test(message) ? Math.max(rateLimitMinMs, backoff) : backoff;
      onRetry({ attempt, delayMs, error: message.slice(0, 200) });
      await sleep(delayMs);
    }
  }
}
