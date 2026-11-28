const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

const MAX_RESET_MS = 45 * 24 * 60 * 60 * 1000;

function keepFuture(ms, now) {
  if (!Number.isFinite(ms) || ms <= now || ms - now > MAX_RESET_MS) return null;
  return ms;
}

function hour24(hour, ampm) {
  let value = Number(hour);
  if (!ampm) return value;
  const marker = ampm.toLowerCase();
  if (marker === "pm" && value < 12) value += 12;
  if (marker === "am" && value === 12) value = 0;
  return value;
}

function zonedToUtc(year, monthIndex, day, hour, minute, timeZone) {
  const zone = !timeZone || /^(?:UTC|GMT|Z)$/i.test(timeZone) ? "UTC" : timeZone;
  const guess = Date.UTC(year, monthIndex, day, hour, minute);
  if (zone === "UTC") return guess;
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
        .formatToParts(new Date(guess))
        .map((part) => [part.type, part.value]),
    );
    const shown = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
    );
    return guess - (shown - guess);
  } catch {
    return guess;
  }
}

function datedReset(monthName, day, hour, minute, ampm, zone, now) {
  const month = MONTHS[String(monthName || "").slice(0, 3).toLowerCase()];
  if (month === undefined || !day) return null;
  const year = new Date(now).getUTCFullYear();
  const minuteValue = Number(minute || 0);
  const hourValue = hour === undefined || hour === "" ? 0 : hour24(hour, ampm);
  for (const candidateYear of [year, year + 1]) {
    const ms = zonedToUtc(candidateYear, month, Number(day), hourValue, minuteValue, zone || "UTC");
    const kept = keepFuture(ms, now);
    if (kept) return kept;
  }
  return null;
}

export function parseQuotaReset(text, now = Date.now()) {
  const raw = String(text || "").replace(/\u00b7/g, " ");
  const found = [];
  const add = (ms) => {
    const kept = keepFuture(ms, now);
    if (kept) found.push(kept);
  };

  for (const match of raw.matchAll(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?/g)) {
    let token = match[0].replace(" ", "T");
    if (!/[zZ]$|[+-]\d{2}:?\d{2}$/.test(token)) {
      if (/T\d{2}:\d{2}$/.test(token)) token += ":00";
      token += "Z";
    }
    add(Date.parse(token));
  }

  for (const match of raw.matchAll(/reset[_ ]?at["']?\s*[:=]\s*(\d{10,13})/gi)) {
    const value = Number(match[1]);
    add(value < 1e12 ? value * 1000 : value);
  }

  const month = "(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
  const timed = new RegExp(
    String.raw`(?:reset|resets|renews|available)\s+(?:on\s+|at\s+)?${month}\s+(\d{1,2})(?:st|nd|rd|th)?(?:,|\s+at)?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*(?:\(([^)]+)\)|([A-Za-z]+(?:\/[A-Za-z_]+)?)))?`,
    "gi",
  );
  for (const match of raw.matchAll(timed)) {
    add(datedReset(match[1], match[2], match[3], match[4], match[5], match[6] || match[7], now));
  }

  const dateOnly = new RegExp(
    String.raw`(?:reset|resets|renews)\s+(?:on\s+)?${month}\s+(\d{1,2})(?:st|nd|rd|th)?(?!\s*,?\s*\d)`,
    "gi",
  );
  for (const match of raw.matchAll(dateOnly)) {
    add(datedReset(match[1], match[2], 0, 0, "", "UTC", now));
  }

  for (const match of raw.matchAll(/(?:try again|retry|resets?|renews?)\s+in\s+(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)/gi)) {
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    const mult = unit.startsWith("sec") ? 1000 : unit.startsWith("min") ? 60_000 : unit.startsWith("hour") || unit.startsWith("hr") ? 3_600_000 : 86_400_000;
    add(now + amount * mult);
  }

  // Compact durations: "Resets in 107h55m50s", "retry in 45m", "resets in 2d 3h".
  for (const match of raw.matchAll(/(?:try again|retry|resets?|renews?)\s+in\s+((?:\d+\s*[dhms]\s*)+)(?![a-z])/gi)) {
    let ms = 0;
    for (const part of match[1].matchAll(/(\d+)\s*([dhms])/gi)) {
      ms += Number(part[1]) * { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 }[part[2].toLowerCase()];
    }
    if (ms > 0) add(now + ms);
  }

  for (const match of raw.matchAll(/retryDelay["']?\s*[:=]\s*"?(\d+)\s*s/gi)) {
    add(now + Number(match[1]) * 1000);
  }

  if (found.length === 0) return null;
  return Math.max(...found);
}

export function quotaCooldownUntil(text, now = Date.now(), fallbackMs = 20 * 60 * 1000) {
  const reset = parseQuotaReset(text, now);
  return new Date(reset || now + fallbackMs).toISOString();
}

export function laterQuotaReset(detail, currentUntil, now = Date.now()) {
  const reset = parseQuotaReset(detail, now);
  if (!reset) return null;
  const current = Date.parse(currentUntil || "");
  if (Number.isFinite(current) && reset <= current + 1000) return null;
  return new Date(reset).toISOString();
}
