// Code over models (after Uber's skill-efficiency work): pull the facts out of a failure's output with plain code, so
// the fixer starts at the right file and line instead of spending turns reading logs. Nothing here calls a model.

const SOURCE = "(?:[cm]?[jt]sx?|py|go|rs|sql|toml|json|ya?ml)";

/** Failing tests, TypeScript errors and file:line locations found in a check's output. */
export function extractFailureFacts(text = "") {
  const out = String(text || "");
  const tests = new Set();
  for (const re of [/^\s*FAIL\s+(\S.+?)\s*$/gm, /^\s*[✖×]\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?\s*$/gm, /^\s*not ok \d+ - (.+?)\s*$/gm]) {
    for (const m of out.matchAll(re)) {
      const name = m[1].trim();
      if (name && !/^failing tests:?$/i.test(name) && name.length < 200) tests.add(name);
    }
  }
  const tsErrors = new Map();
  for (const m of out.matchAll(new RegExp(`^(\\S+\\.${SOURCE})\\((\\d+),\\d+\\): error (TS\\d+): (.+)$`, "gm"))) {
    tsErrors.set(`${m[1]}:${m[2]}`, `${m[3]} ${m[4].trim()}`.slice(0, 160));
  }
  const locations = new Set();
  for (const m of out.matchAll(new RegExp(`((?:[\\w@.-]+\\/)+[\\w.-]+\\.${SOURCE}):(\\d+)(?::\\d+)?`, "g"))) {
    if (/node_modules|node:internal|(^|\/)dist\//.test(m[1])) continue;
    locations.add(`${m[1].replace(/^\/data\/worktrees\/[^/]+\//, "")}:${m[2]}`);
  }
  return { tests: [...tests].slice(0, 12), tsErrors: [...tsErrors.entries()].slice(0, 15), locations: [...locations].slice(0, 15) };
}

/** A short "where to look" block for the fixer prompt, or "" when the output names nothing. */
export function failureContext(text = "") {
  const { tests, tsErrors, locations } = extractFailureFacts(text);
  const tsKeys = new Set(tsErrors.map(([loc]) => loc));
  const others = locations.filter((loc) => !tsKeys.has(loc));
  if (!tests.length && !tsErrors.length && !others.length) return "";
  return [
    "## Where to look (extracted from the output by the factory, no model involved)",
    tests.length ? `Failing tests:\n${tests.map((t) => `- ${t}`).join("\n")}` : "",
    tsErrors.length ? `Type errors:\n${tsErrors.map(([loc, msg]) => `- ${loc}: ${msg}`).join("\n")}` : "",
    others.length ? `Locations in the output:\n${others.map((l) => `- ${l}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}
