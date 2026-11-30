import { durableReady } from "./durable-flag.mjs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { renderPrompt } from "./config.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { extractFinalJson } from "./gates.mjs";
import { closeIssue, commentOnIssue } from "./github.mjs";

const quantile = (sorted, p) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))]) : null);
const redactUrl = (url) => String(url).replace(/\?.*$/, "");

/**
 * Time a configured HTTP probe against the live system: sequential requests (rate-limited by design),
 * p50/p95 and status counts. Tenants come from postDeploy.testTenants; client-credential secrets come from
 * the environment and are never logged.
 */
export async function measureHttpProbe(probe, { tenants = {}, env = process.env, maxRequests = 60, fetchImpl = fetch } = {}) {
  const name = probe?.name || probe?.url || "probe";
  const tenant = probe?.tenant ? tenants[probe.tenant] : null;
  if (probe?.tenant && !tenant) return { name, skipped: `no "${probe.tenant}" test tenant configured (postDeploy.testTenants.${probe.tenant})` };
  const url = String(probe?.url || "").replaceAll("{tenant}", tenant || "");
  if (!/^https:\/\//.test(url)) return { name, skipped: "probe url must be https://" };
  const headers = { ...(probe.headers || {}) };
  let body;
  if (probe.auth?.grant === "client_credentials") {
    const id = env[probe.auth.clientIdEnv];
    const secret = env[probe.auth.clientSecretEnv];
    if (!id || !secret) return { name, skipped: `missing ${probe.auth.clientIdEnv} / ${probe.auth.clientSecretEnv}` };
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret, ...(probe.auth.scope ? { scope: probe.auth.scope } : {}) }).toString();
  } else if (probe.body !== undefined) {
    body = typeof probe.body === "string" ? probe.body : JSON.stringify(probe.body);
    headers["content-type"] ||= "application/json";
  }
  const n = Math.max(1, Math.min(Number(probe.requests) || 20, maxRequests));
  const times = [];
  const statuses = {};
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    try {
      const res = await fetchImpl(url, { method: probe.method || "GET", headers, body, redirect: "manual", signal: AbortSignal.timeout(10_000) });
      await res.arrayBuffer().catch(() => {});
      statuses[res.status] = (statuses[res.status] || 0) + 1;
    } catch {
      statuses.error = (statuses.error || 0) + 1;
    }
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return { name, url: redactUrl(url), requests: n, p50Ms: quantile(times, 0.5), p95Ms: quantile(times, 0.95), maxMs: Math.round(times.at(-1)), statuses, measuredFrom: "the factory host (not regional)" };
}

/**
 * A functional check on the live test tenant (postDeploy.journeys): get a management token with the test tenant's
 * client credentials, then create a custom role, give it a scope, read both back, and delete it. Everything it
 * creates carries a "factory-probe-" id and is removed again, also when a step fails. Secrets come from the
 * environment and are never logged or returned.
 * @param {{ base: string, clientId?: string, clientSecret?: string, fetchImpl?: typeof fetch, now?: number }} input
 */
export async function runCustomRoleJourney({ base, clientId, clientSecret, fetchImpl = fetch, now = Date.now() }) {
  const name = "custom role: create, set scopes, read back, delete";
  if (!clientId || !clientSecret) return { name, skipped: "missing FACTORY_TEST_TENANT_CLIENT_ID / FACTORY_TEST_TENANT_CLIENT_SECRET" };
  const steps = [];
  const step = async (label, method, path, body, token) => {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": typeof body === "string" ? "application/x-www-form-urlencoded" : "application/json" } : {}) },
      body: body ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const json = await res.json().catch(() => null);
    steps.push({ step: label, status: res.status, ...(json?.error ? { error: String(json.error) } : {}) });
    return { res, json };
  };
  const t = await step("token (audience urn:management)", "POST", "/token", new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret, audience: "urn:management", scope: "management:roles:read management:roles:write" }).toString());
  const token = t.json?.access_token;
  if (!token) {
    const why = t.json?.error === "invalid_scope" ? "the test tenant's app is not granted management:roles:read and management:roles:write" : `no management token (HTTP ${t.res.status})`;
    return { name, ok: false, skipped: why, steps };
  }
  const id = `factory-probe-${now}`;
  let ok = false;
  try {
    const created = await step("create role", "POST", "/management/roles", { id, name: `Factory probe ${now}`, description: "Created and removed by the factory's after-deploy check" }, token);
    if (created.res.status >= 300) return { name, ok, steps };
    await step("set role scopes", "PUT", `/management/roles/${encodeURIComponent(id)}/scopes`, { scopes: ["openid"] }, token);
    const role = await step("read role", "GET", `/management/roles/${encodeURIComponent(id)}`, null, token);
    const scopes = await step("read role scopes", "GET", `/management/roles/${encodeURIComponent(id)}/scopes`, null, token);
    ok = role.res.status === 200 && scopes.res.status === 200 && Array.isArray(scopes.json?.scopes) && scopes.json.scopes.includes("openid");
  } finally {
    await step("delete role", "DELETE", `/management/roles/${encodeURIComponent(id)}`, null, token).catch(() => {});
  }
  return { name, ok, steps };
}

/** Journeys configured for this repository, run against the test tenant. */
export async function runJourneys(pd, { env = process.env, fetchImpl = fetch } = {}) {
  const tenant = env.FACTORY_TEST_TENANT || pd?.testTenant || "";
  const out = [];
  for (const j of pd?.journeys || []) {
    if (!tenant) {
      out.push({ name: j, skipped: "no test tenant (FACTORY_TEST_TENANT)" });
      continue;
    }
    const base = String(pd.testTenantUrl || "https://{tenant}.verifyx.tanver.xyz").replaceAll("{tenant}", tenant);
    if (j === "custom-role") out.push(await runCustomRoleJourney({ base, clientId: env.FACTORY_TEST_TENANT_CLIENT_ID, clientSecret: env.FACTORY_TEST_TENANT_CLIENT_SECRET, fetchImpl }));
    else out.push({ name: j, skipped: "unknown journey" });
  }
  return out;
}

/**
 * Worker wall time before vs after the deploy from Cloudflare's own analytics, per Cloudflare location when
 * the dataset offers it (falls back to the whole Worker). Needs a read-only token (Account Analytics: Read).
 */
export async function fetchCloudflareLatency({ cloudflare, token, deployedAt, windowMin = 30, fetchImpl = fetch }) {
  if (!cloudflare?.accountId || !token || !(cloudflare?.scripts?.length > 0)) {
    return { skipped: "Cloudflare analytics not configured (postDeploy.cloudflare.accountId + scripts, FACTORY_CF_ANALYTICS_TOKEN)" };
  }
  const deployed = Date.parse(deployedAt || "");
  if (!Number.isFinite(deployed)) return { skipped: "deploy time unknown" };
  const windows = { before: [deployed - windowMin * 60_000, deployed], after: [deployed, deployed + windowMin * 60_000] };
  const query = (dims) =>
    `query($account: String!, $scripts: [String!], $start: Time!, $end: Time!) { viewer { accounts(filter: { accountTag: $account }) { workersInvocationsAdaptive(limit: 500, filter: { scriptName_in: $scripts, datetime_geq: $start, datetime_leq: $end }) { dimensions { ${dims} } sum { requests } quantiles { wallTimeP50 wallTimeP95 wallTimeP99 } } } } }`;
  const run = async (dims, [start, end]) => {
    const res = await fetchImpl("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query: query(dims), variables: { account: cloudflare.accountId, scripts: cloudflare.scripts, start: new Date(start).toISOString(), end: new Date(end).toISOString() } }),
      signal: AbortSignal.timeout(20_000),
    });
    const json = await res.json();
    if (json.errors?.length) throw new Error(String(json.errors[0].message || "GraphQL error"));
    return (json.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive || []).map((r) => ({
      key: r.dimensions?.coloCode || r.dimensions?.scriptName || "all",
      requests: r.sum?.requests || 0,
      // Workers wall time is reported in microseconds.
      wallP50Ms: Math.round((r.quantiles?.wallTimeP50 || 0) / 100) / 10,
      wallP95Ms: Math.round((r.quantiles?.wallTimeP95 || 0) / 100) / 10,
      wallP99Ms: Math.round((r.quantiles?.wallTimeP99 || 0) / 100) / 10,
    }));
  };
  let lastError = "";
  for (const dims of ["coloCode", "scriptName"]) {
    try {
      return { by: dims === "coloCode" ? "Cloudflare location" : "Worker", windowMin, before: await run(dims, windows.before), after: await run(dims, windows.after) };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { error: lastError.slice(0, 240) };
}

/**
 * Run a deployed issue's after-deploy checks: measure (probes + Cloudflare analytics), let a model judge each
 * criterion against the numbers, post the results, and close the post-deploy issue when everything passed.
 */
export async function runPostDeployChecks({ config, repoConfig, state, item, logger = null, agent = invokeAgent, fetchImpl = fetch, gh = { commentOnIssue, closeIssue } }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const pd = repoConfig.postDeploy || {};
  const checks = (item.deferredChecks || []).filter((c) => c?.criterion);
  const maxRequests = Number(process.env.FACTORY_POST_DEPLOY_MAX_REQUESTS) || Number(pd.maxRequests) || 60;
  const probes = [];
  for (const probe of (pd.probes || []).slice(0, 6)) probes.push(await measureHttpProbe(probe, { tenants: pd.testTenants || {}, maxRequests, fetchImpl }));
  const cloudflare = await fetchCloudflareLatency({
    cloudflare: pd.cloudflare,
    token: process.env.FACTORY_CF_ANALYTICS_TOKEN,
    deployedAt: item.postDeployCheck?.deployedAt,
    windowMin: Number(pd.delayMin) || 30,
    fetchImpl,
  });
  const journeys = await runJourneys(pd, { fetchImpl }).catch((err) => [{ name: "journeys", error: String(err?.message || err).slice(0, 200) }]);
  const measurements = { probes, journeys, cloudflare };
  const cwd = path.join(config.runtime.reposDir, repoConfig.name);
  const prompt = renderPrompt("post-deploy-judge", {
    ISSUE_NUMBER: item.issueNumber,
    PR_NUMBER: item.prNumber || "",
    DEPLOYED_AT: item.postDeployCheck?.deployedAt || "",
    CHECKS: checks.map((c) => `- ${c.criterion}${c.evidence ? ` (verifier note: ${c.evidence})` : ""}`).join("\n"),
    MEASUREMENTS: JSON.stringify(measurements, null, 2),
  });
  const res = await agent({ config, state, logger, role: "verifier", tier: "standard", prompt, worktreePath: cwd, baseRepoPath: cwd, readOnly: true });
  const results = ((res.ok && extractFinalJson(res.stdout)?.results) || []).filter((r) => r?.criterion);
  const statusOf = (r) => (["PASS", "FAIL"].includes(String(r.status).toUpperCase()) ? String(r.status).toUpperCase() : "INCONCLUSIVE");
  const overall =
    results.length >= checks.length && results.every((r) => statusOf(r) === "PASS")
      ? "passed"
      : results.some((r) => statusOf(r) === "FAIL")
        ? "failed"
        : "inconclusive";
  const lines = [
    `### After-deploy checks for #${item.issueNumber}: ${overall.toUpperCase()}`,
    "",
    ...(results.length
      ? results.map((r) => `- **${statusOf(r)}** — ${r.criterion}${r.measurement ? `\n  - ${String(r.measurement).slice(0, 400)}` : ""}${r.missing ? `\n  - Missing: ${String(r.missing).slice(0, 300)}` : ""}`)
      : ["- No judgement was produced (the CLIs failed or returned nothing usable)."]),
    "",
    "<details><summary>Measurements</summary>",
    "",
    "```json",
    JSON.stringify(measurements, null, 2).slice(0, 6000),
    "```",
    "</details>",
  ];
  const target = item.postDeployIssue || item.issueNumber;
  await gh.commentOnIssue(repoConfig.owner, repoConfig.name, target, lines.join("\n")).catch(() => {});
  if (overall === "passed" && item.postDeployIssue) {
    await gh.closeIssue(repoConfig.owner, repoConfig.name, item.postDeployIssue, "All after-deploy checks passed (measured by the factory).").catch(() => {});
  }
  state.upsertItem(repoFull, item.issueNumber, { postDeployCheck: { ...(item.postDeployCheck || {}), status: overall, ranAt: new Date().toISOString(), results } });
  logger?.info?.("post_deploy_checks_done", { issue: item.issueNumber, status: overall });
  return { status: overall, results, measurements };
}

/** Run the checks that are due (a few per pass), for issues deployed at least postDeploy.delayMin ago. */
export async function runDuePostDeployChecks({ config, repoConfig, state, logger = null, skipDurable = durableReady(), now = Date.now(), run = runPostDeployChecks, limit = 2 }) {
  if (process.env.FACTORY_POST_DEPLOY_CHECKS === "false") return [];
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const due = (state.listItems?.() || [])
    .filter((it) => it.repo === repoFull && it.postDeployCheck?.status === "pending" && Date.parse(it.postDeployCheck.dueAt || "") <= now && !(skipDurable && it.durableAfterMerge))
    .slice(0, limit);
  const out = [];
  for (const item of due) {
    state.upsertItem(repoFull, item.issueNumber, { postDeployCheck: { ...item.postDeployCheck, status: "running" } });
    out.push(await run({ config, repoConfig, state, item, logger }).catch((err) => {
      state.upsertItem(repoFull, item.issueNumber, { postDeployCheck: { ...item.postDeployCheck, status: "pending" } });
      return { status: "error", error: err instanceof Error ? err.message : String(err) };
    }));
  }
  return out;
}
