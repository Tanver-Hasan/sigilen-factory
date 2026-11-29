const MAX_TIMER_MS = 2_147_000_000;

export function planQuotaReopens(cooldowns = {}, nowMs = Date.now()) {
  const plans = [];
  for (const [driver, entry] of Object.entries(cooldowns || {})) {
    // Every cooldown gets a check when it ends, whatever caused it. Only quota limits used to: a CLI benched for a
    // failed login or as "not installed" stayed out of the pool until the next restart.
    if (!entry?.until) continue;
    const untilMs = Date.parse(entry.until);
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) continue;
    plans.push({
      driver,
      untilMs,
      delayMs: Math.min(untilMs - nowMs, MAX_TIMER_MS),
    });
  }
  return plans.sort((a, b) => a.untilMs - b.untilMs);
}

export function createQuotaReopenScheduler({
  schedule = setTimeout,
  cancel = clearTimeout,
  now = () => Date.now(),
} = {}) {
  const timers = new Map();

  return {
    /**
     * @param {Record<string, { until?: string, reason?: string }> | null | undefined} cooldowns
     * @param {(driver: string) => void} onFire
     */
    sync(cooldowns, onFire) {
      const plans = planQuotaReopens(cooldowns, now());
      const next = new Map(plans.map((plan) => [plan.driver, plan.untilMs]));
      let changed = false;
      for (const [driver, existing] of timers) {
        if (next.get(driver) !== existing.untilMs) {
          cancel(existing.timer);
          timers.delete(driver);
          changed = true;
        }
      }
      for (const plan of plans) {
        if (timers.get(plan.driver)?.untilMs === plan.untilMs) continue;
        const timer = schedule(() => {
          timers.delete(plan.driver);
          onFire(plan.driver);
        }, plan.delayMs);
        timer?.unref?.();
        timers.set(plan.driver, { untilMs: plan.untilMs, timer });
        changed = true;
      }
      return { drivers: plans.map((plan) => plan.driver), changed };
    },
    stop() {
      for (const existing of timers.values()) cancel(existing.timer);
      timers.clear();
    },
  };
}
