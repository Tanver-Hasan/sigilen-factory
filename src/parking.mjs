import fs from "node:fs";
import path from "node:path";

// Parking: issues intentionally left for later (labels such as `sdk`, `horizon:next`, `horizon:later`) stay out of
// "Needs you", the queue, decision reading and triage until brought back (`unparked`) or released by a milestone
// rule (e.g. SDK work once the server-build phases are done).

const releasedFile = (stateFile) => path.join(path.dirname(stateFile), "parking.json");

function readReleased(stateFile) {
  try {
    return JSON.parse(fs.readFileSync(releasedFile(stateFile), "utf8"));
  } catch {
    return {};
  }
}

/**
 * Labels that currently park issues in this repo (configured labels minus released ones).
 * @param {any} repoConfig
 * @param {string | null} [stateFile]
 */
export function parkedLabelsFor(repoConfig, stateFile = null) {
  const labels = repoConfig?.parking?.labels || [];
  const repoFull = `${repoConfig?.owner}/${repoConfig?.name}`;
  const released = new Set(stateFile ? readReleased(stateFile)[repoFull]?.labels || [] : []);
  return labels.filter((l) => !released.has(l));
}

const names = (labels = []) => labels.map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);

/** The parking label that applies to these labels, or null (`unparked` overrides parking). */
export function parkedBy(labels, parkedLabels = []) {
  const set = new Set(names(labels));
  if (set.has("unparked")) return null;
  return parkedLabels.find((l) => set.has(l)) || null;
}

/**
 * Display group for a parked issue (configured names first, e.g. SDK, Integrations, Next, Later).
 * @param {any[]} labels
 * @param {any} repoConfig
 * @param {string[]} parkedLabels
 */
export function parkedGroup(labels, repoConfig, parkedLabels) {
  const set = new Set(names(labels));
  const groups = repoConfig?.parking?.groups || {};
  const key = Object.keys(groups).find((k) => set.has(k)) || parkedBy(labels, parkedLabels) || "Later";
  return groups[key] || key;
}

/**
 * Release rule: when no open, unparked issue carries any of `releaseWhen.phaseLabels`, the labels in
 * `releaseWhen.release` stop parking (recorded once). Returns the newly released labels.
 */
export function checkParkingRelease({ repoConfig, stateFile, openIssues }) {
  const rule = repoConfig?.parking?.releaseWhen;
  if (!rule?.phaseLabels?.length || !rule?.release?.length || !stateFile) return [];
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const data = readReleased(stateFile);
  const already = new Set(data[repoFull]?.labels || []);
  const pending = rule.release.filter((l) => !already.has(l));
  if (!pending.length) return [];
  const parked = parkedLabelsFor(repoConfig, stateFile);
  const remaining = openIssues.filter((i) => names(i.labels).some((l) => rule.phaseLabels.includes(l)) && !parkedBy(i.labels, parked));
  if (remaining.length > 0) return [];
  data[repoFull] = { labels: [...already, ...pending], releasedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(releasedFile(stateFile)), { recursive: true });
  fs.writeFileSync(releasedFile(stateFile), JSON.stringify(data, null, 2));
  return pending;
}
