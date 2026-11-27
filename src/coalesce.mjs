/**
 * Run an async job on demand without overlap: requests that arrive while a run is in
 * flight (or within the debounce window) fold into exactly one follow-up run.
 * @param {{ run: (reasons: string[]) => Promise<unknown>, debounceMs?: number, onError?: (err: unknown) => void }} options
 */
export function createCoalescingRunner({ run, debounceMs = 2000, onError = () => {} }) {
  let running = false;
  let timer = null;
  let pending = [];

  const start = async () => {
    timer = null;
    if (running) return;
    running = true;
    const reasons = pending;
    pending = [];
    try {
      await run(reasons);
    } catch (err) {
      onError(err);
    } finally {
      running = false;
      if (pending.length > 0) schedule();
    }
  };

  const schedule = () => {
    if (timer || running) return;
    timer = setTimeout(start, debounceMs);
    timer.unref?.();
  };

  return {
    request(reason = "") {
      pending.push(String(reason));
      schedule();
    },
    isBusy: () => running || Boolean(timer),
  };
}
