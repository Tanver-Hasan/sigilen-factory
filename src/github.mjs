import crypto from "node:crypto";
import { runCmd, runCmdOrThrow } from "./exec.mjs";

// Dry run (FACTORY_DRY_RUN=true, used to replay past issues): every GitHub write becomes a recorded no-op;
// reads still happen. GraphQL counts as a write only for mutations.
export const dryRunActions = [];
const MUTATING_CLI = /^(issue (comment|edit|close|create|reopen|lock)|pr (create|merge|close|edit|ready|comment|review|reopen)|label (create|edit|delete)|run (rerun|cancel))$/;
export function isGhMutation(args = []) {
  if (MUTATING_CLI.test(`${args[0]} ${args[1]}`)) return true;
  if (args[0] !== "api") return false;
  if (args[1] === "graphql") return args.some((a) => /\bmutation\b/.test(String(a)));
  const x = args.indexOf("-X");
  const method = x >= 0 ? String(args[x + 1] || "").toUpperCase() : args.some((a) => a === "-f" || a === "-F" || a === "--input" || a === "--field" || a === "--raw-field") ? "POST" : "GET";
  return method !== "GET";
}
async function ghRun(cmd, args, opts) {
  if (process.env.FACTORY_DRY_RUN === "true" && cmd === "gh" && isGhMutation(args)) {
    dryRunActions.push(args.slice(0, 3).join(" "));
    return { code: 0, stdout: args[0] === "pr" && args[1] === "create" ? "https://github.com/dry-run/dry-run/pull/0" : "", stderr: "" };
  }
  return runCmdOrThrow(cmd, args, opts);
}
import { withRetry } from "./resilience.mjs";

/** Idempotent `gh` reads retry transient failures (network, 5xx, rate limits) with backoff. */
const ghRead = (args, options) => withRetry(() => ghRun("gh", args, options));

const FACTORY_LABEL_SPECS = [
  { name: "factory:queued", color: "0e8a16", description: "Queued for VerifyX software factory" },
  { name: "unparked", color: "c2e0c6", description: "Brought back from parking: the factory treats it as current work" },
  { name: "deferred", color: "bfd4f2", description: "Owner deferred this issue; the factory leaves it out of the queue" },
  { name: "research-approved", color: "5319e7", description: "Owner approved the research proposal; the factory may write the design document" },
  { name: "factory:in-progress", color: "fbca04", description: "Claimed by a factory worker" },
  {
    name: "factory:ready-for-review",
    color: "1d76db",
    description: "Verified PR ready for human merge",
  },
  {
    name: "factory:blocked",
    color: "b60205",
    description: "Factory exhausted retries or hit a blocker",
  },
  {
    name: "maintain:drift",
    color: "d93f0b",
    description: "Production control-band drift detected by Phase 6 Maintain",
  },
];

async function ghGraphql(query, variables = {}) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(variables)) {
    if (typeof value === "number" || typeof value === "boolean") {
      args.push("-F", `${key}=${value}`);
    } else if (value !== undefined && value !== null) {
      args.push("-f", `${key}=${value}`);
    }
  }
  // Queries are safe to retry; mutations are not (a retried reply could post twice).
  const isQuery = !/^\s*mutation\b/.test(query);
  const { stdout } = isQuery
    ? await ghRead(args, { timeoutMs: 60_000 })
    : await ghRun("gh", args, { timeoutMs: 60_000 });
  const parsed = JSON.parse(stdout);
  if (parsed.errors?.length) {
    throw new Error(`GitHub GraphQL error: ${parsed.errors.map((e) => e.message).join("; ")}`);
  }
  return parsed.data;
}

/**
 * Fetch an Epic and all of its native GitHub sub-issues (paginated).
 */
export async function fetchEpicWithSubIssues(owner, name, epicNumber) {
  const epicQuery = `
    query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) {
          number
          title
          state
          body
          labels(first: 20) { nodes { name } }
          subIssuesSummary { total completed percentCompleted }
          subIssues(first: 50, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              number
              title
              state
              body
              labels(first: 20) { nodes { name } }
              timelineItems(first: 10, itemTypes: [CROSS_REFERENCED_EVENT]) {
                nodes {
                  ... on CrossReferencedEvent {
                    source {
                      ... on PullRequest { number state isDraft url headRefName }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  `;

  let cursor = null;
  let epic = null;
  const subIssues = [];

  for (let page = 0; page < 10; page++) {
    const data = await ghGraphql(epicQuery, {
      owner,
      name,
      number: Number(epicNumber),
      ...(cursor ? { cursor } : {}),
    });
    const issue = data.repository?.issue;
    if (!issue) {
      throw new Error(`Epic #${epicNumber} not found in ${owner}/${name}`);
    }
    if (!epic) {
      epic = {
        number: issue.number,
        title: issue.title,
        state: issue.state,
        body: issue.body ?? "",
        labels: issue.labels.nodes.map((l) => l.name),
        subIssuesSummary: issue.subIssuesSummary,
      };
    }

    for (const node of issue.subIssues.nodes) {
      const openPrs = (node.timelineItems?.nodes ?? [])
        .map((t) => t?.source)
        .filter((pr) => pr && pr.state === "OPEN")
        // A factory draft PR means the factory itself is still working the issue (early CI),
        // so it must not make the issue look "taken" to the planner or resume logic.
        .filter((pr) => !(pr.isDraft && String(pr.headRefName || "").startsWith("factory/issue-")));
      subIssues.push({
        number: node.number,
        title: node.title,
        state: node.state,
        body: node.body ?? "",
        labels: node.labels.nodes.map((l) => l.name),
        hasOpenPr: openPrs.length > 0,
        openPrs,
      });
    }

    if (!issue.subIssues.pageInfo.hasNextPage) break;
    cursor = issue.subIssues.pageInfo.endCursor;
  }

  return { epic, subIssues };
}

/**
 * Fetch open issues matching a label (used when running across a repo queue instead of one Epic).
 */
export async function fetchSingleIssue(owner, name, issueNumber) {
  const { stdout } = await ghRead([
      "issue",
      "view",
      String(issueNumber),
      "-R",
      `${owner}/${name}`,
      "--json",
      "number,title,state,body,labels",
    ],
    { timeoutMs: 30_000 }
  );
  const item = JSON.parse(stdout);
  return {
    number: item.number,
    title: item.title,
    state: (item.state || "OPEN").toUpperCase(),
    body: item.body ?? "",
    labels: (item.labels ?? []).map((l) => l.name),
    hasOpenPr: false,
  };
}

export async function fetchOpenIssuesByLabel(owner, name, label) {
  const { stdout } = await ghRead([
      "issue",
      "list",
      "-R",
      `${owner}/${name}`,
      "--state",
      "open",
      "--label",
      label,
      "--limit",
      "100",
      "--json",
      "number,title,state,body,labels,updatedAt",
    ],
    { timeoutMs: 60_000 }
  );
  const raw = JSON.parse(stdout);
  return raw.map((item) => ({
    number: item.number,
    title: item.title,
    state: (item.state || "OPEN").toUpperCase(),
    body: item.body ?? "",
    labels: (item.labels ?? []).map((l) => l.name),
    updatedAt: item.updatedAt || "",
    hasOpenPr: false,
  }));
}

/** All open issues (for backlog triage). */
export async function fetchOpenIssues(owner, name, limit = 300) {
  const { stdout } = await ghRead(["issue", "list", "-R", `${owner}/${name}`, "--state", "open", "--limit", String(limit), "--json", "number,title,body,labels,updatedAt"], { timeoutMs: 60_000 });
  return JSON.parse(stdout || "[]").map((i) => ({ number: i.number, title: i.title, body: i.body ?? "", labels: (i.labels ?? []).map((l) => l.name), updatedAt: i.updatedAt || "" }));
}

/**
 * Batch-query OPEN/CLOSED state for a set of dependency issue numbers via a single GraphQL call.
 */
export async function fetchIssueStates(owner, name, issueNumbers) {
  const unique = [...new Set(issueNumbers)].filter((n) => Number.isInteger(n) && n > 0);
  const map = new Map();
  if (unique.length === 0) return map;

  for (let i = 0; i < unique.length; i += 40) {
    const batch = unique.slice(i, i + 40);
    // "Depends on #N" can name a pull request: issue(number:) fails the whole query for it (#1176, #1197, #1259 made
    // every all-queued backlog load throw). issueOrPullRequest answers for both; a merged pull request counts as closed.
    const fields = batch.map((n) => `i${n}: issueOrPullRequest(number: ${n}) { ... on Issue { number state } ... on PullRequest { number state } }`).join("\n");
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
    const data = await ghGraphql(query, { owner, name });
    for (const n of batch) {
      const node = data.repository?.[`i${n}`];
      map.set(n, node?.state === "MERGED" ? "CLOSED" : node?.state ?? "OPEN");
    }
  }
  return map;
}

export async function ensureFactoryLabels(owner, name) {
  for (const spec of FACTORY_LABEL_SPECS) {
    await ghRun(
      "gh",
      [
        "label",
        "create",
        spec.name,
        "-R",
        `${owner}/${name}`,
        "--color",
        spec.color,
        "--description",
        spec.description,
        "--force",
      ],
      { timeoutMs: 30_000 }
    );
  }
}

/**
 * @param {string} owner
 * @param {string} name
 * @param {number} issueNumber
 * @param {{ add?: string[], remove?: string[] }} labels
 */
export async function editIssueLabels(owner, name, issueNumber, { add = [], remove = [] }) {
  reportAction(owner, name, issueNumber, "labels", { add, remove });
  const args = ["issue", "edit", String(issueNumber), "-R", `${owner}/${name}`];
  for (const l of add) args.push("--add-label", l);
  for (const l of remove) args.push("--remove-label", l);
  if (add.length === 0 && remove.length === 0) return;
  // Adding and removing labels gives the same result however often it runs, so a network blip or a 502 is retried.
  await withRetry(() => ghRun("gh", args, { timeoutMs: 30_000 }));
}

export async function fetchOpenEpics(owner, name) {
  const query = `
    query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) {
        issues(first: 50, states: OPEN, labels: ["epic"], orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes {
            number
            title
            url
            labels(first: 15) { nodes { name } }
            subIssuesSummary { total completed percentCompleted }
          }
        }
      }
    }
  `;
  const data = await ghGraphql(query, { owner, name });
  return (data.repository?.issues?.nodes ?? []).map((n) => ({
    number: n.number,
    title: n.title,
    url: n.url,
    labels: n.labels.nodes.map((l) => l.name),
    progress: n.subIssuesSummary ?? { total: 0, completed: 0, percentCompleted: 0 },
  }));
}

/**
 * Fetch a read-only snapshot of live Epics, native sub-issue parent links, open issues,
 * and recently closed issues for the Research & Plan Agent (keeps GH_TOKEN isolated on host).
 */
export async function fetchRepoIssuesSnapshot(owner, name, { maxOpen = 100, maxClosed = 25 } = {}) {
  const query = `
    query($owner: String!, $name: String!, $maxOpen: Int!, $maxClosed: Int!) {
      repository(owner: $owner, name: $name) {
        epics: issues(first: 30, states: OPEN, labels: ["epic"], orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes {
            number
            title
            labels(first: 10) { nodes { name } }
            subIssuesSummary { total completed percentCompleted }
            subIssues(first: 100) {
              nodes { number state }
            }
          }
        }
        openIssues: issues(first: $maxOpen, states: OPEN, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes {
            number
            title
            state
            labels(first: 12) { nodes { name } }
          }
        }
        closedIssues: issues(first: $maxClosed, states: CLOSED, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes {
            number
            title
            state
            labels(first: 10) { nodes { name } }
          }
        }
      }
    }
  `;

  const data = await ghGraphql(query, { owner, name, maxOpen, maxClosed });
  const repo = data.repository || {};
  const parentByIssue = new Map();

  const epics = (repo.epics?.nodes ?? []).map((ep) => {
    const subs = (ep.subIssues?.nodes ?? []).map((s) => {
      parentByIssue.set(s.number, ep.number);
      return { number: s.number, state: s.state };
    });
    return {
      number: ep.number,
      title: ep.title,
      labels: (ep.labels?.nodes ?? []).map((l) => l.name),
      progress: ep.subIssuesSummary ?? { total: subs.length, completed: 0, percentCompleted: 0 },
      subIssueNumbers: subs.map((s) => s.number),
    };
  });

  const epicNumbers = new Set(epics.map((e) => e.number));
  const mapIssue = (n) => {
    const labels = (n.labels?.nodes ?? []).map((l) => l.name);
    return {
      number: n.number,
      title: n.title,
      state: n.state,
      labels,
      isEpic: epicNumbers.has(n.number) || labels.includes("epic"),
      parentEpic: parentByIssue.get(n.number) ?? null,
    };
  };

  const openIssues = (repo.openIssues?.nodes ?? []).map(mapIssue).filter((i) => !i.isEpic);
  const recentClosedIssues = (repo.closedIssues?.nodes ?? []).map(mapIssue).filter((i) => !i.isEpic);

  return {
    fetchedAt: new Date().toISOString(),
    parentingStyle: "GitHub native sub-issues (linked to parent Epic) + `Parent Epic: #<N>` in body",
    epics,
    openIssues,
    orphanOpenIssues: openIssues.filter((i) => !i.parentEpic),
    recentClosedOrphans: recentClosedIssues.filter((i) => !i.parentEpic),
  };
}

export async function fetchIssueComments(owner, name, issueNumber, limit = 15) {
  const { stdout } = await ghRun(
    "gh",
    ["issue", "view", String(issueNumber), "-R", `${owner}/${name}`, "--json", "comments"],
    { timeoutMs: 30_000 }
  );
  const parsed = JSON.parse(stdout || "{}");
  const comments = Array.isArray(parsed.comments) ? parsed.comments : [];
  return comments.slice(-limit).map((c) => ({
    author: c.author?.login || "unknown",
    authorAssociation: c.authorAssociation || "",
    createdAt: c.createdAt || "",
    body: String(c.body || ""),
  }));
}

const recentComments = new Map();
// Set by the app: has this exact comment been posted on the issue in the last 10 minutes (from the durable event log)?
let commentPostedRecently = null;
export function setCommentDedupe(fn) {
  commentPostedRecently = fn;
}

// Every GitHub action the factory takes is reported to a sink (the app records it in the issue's event log).
let actionSink = null;
export function setActionSink(fn) {
  actionSink = fn;
}
const reportAction = (owner, name, issue, type, data) => {
  try {
    if (actionSink && issue) actionSink({ repo: `${owner}/${name}`, issue: Number(issue), type, data });
  } catch {
    // never fatal
  }
};

/** Hidden marker on every factory comment: tells factory comments from the owner's, whatever account posts them. */
export const FACTORY_MARKER = "<!-- verifyx-factory -->";
export const isFactoryComment = (comment) =>
  String(comment?.body || "").includes(FACTORY_MARKER) || /\[bot\]$/.test(String(comment?.author || ""));

const FACTORY_HEADING = /^\s*(?:<!--\s*factory|## Task brief|### (?:Factory|Claimed|Auto-Clarified|Coordinator|Waiting for prerequisites|Back in the queue|Split|Work in progress|Paused|Resuming|No longer waiting|Deploy|Stopped|Closing|\d+ issues? (?:is|are) waiting))/i;
const OWNER_VIA_UI = /^\s*### Owner Approval \(via Mission Control\)\s*/;
/**
 * The owner's own words on an issue: a comment they wrote on GitHub, or instructions they gave through Mission
 * Control (which the factory posts for them). Everything the factory wrote for itself is left out, including older
 * comments from before it marked its own, which are recognised by their headings.
 * @param {{ body?: string, author?: string }} comment
 * @returns {string} the owner's text, or "" when the comment is not the owner's own
 */
export function ownersOwnText(comment) {
  const body = String(comment?.body || "");
  if (/\[bot\]$/.test(String(comment?.author || ""))) return "";
  if (OWNER_VIA_UI.test(body)) {
    const said = body.replace(OWNER_VIA_UI, "").replace(FACTORY_MARKER, "").trim();
    return /^approved to proceed\.?$/i.test(said) ? "" : said;
  }
  if (body.includes(FACTORY_MARKER) || FACTORY_HEADING.test(body)) return "";
  return body.trim();
}

export async function commentOnIssue(owner, name, issueNumber, rawBody) {
  const body = String(rawBody).includes(FACTORY_MARKER) ? String(rawBody) : `${rawBody}\n\n${FACTORY_MARKER}`;
  // The same comment on the same issue within 10 minutes is a duplicate (overlapping runs, retries).
  const hash = crypto.createHash("sha1").update(String(body)).digest("hex");
  const key = `${owner}/${name}#${issueNumber}:${hash}`;
  if (Date.now() - (recentComments.get(key) || 0) < 10 * 60_000) return;
  // Also across restarts: a step re-run after a crash must not post its comment a second time.
  if (commentPostedRecently?.(`${owner}/${name}`, Number(issueNumber), hash)) return;
  // Reserved now so an overlapping run does not post it too; given back if the post fails, so a retry is not
  // then dropped as a duplicate (a failed "blocked" or "decision needed" comment used to be lost that way).
  recentComments.set(key, Date.now());
  if (recentComments.size > 1000) recentComments.delete(recentComments.keys().next().value);
  try {
    await ghRun(
      "gh",
      ["issue", "comment", String(issueNumber), "-R", `${owner}/${name}`, "--body", body],
      { timeoutMs: 30_000 }
    );
  } catch (err) {
    recentComments.delete(key);
    throw err;
  }
  reportAction(owner, name, issueNumber, "comment", { heading: String(rawBody).split("\n").find((l) => l.trim())?.slice(0, 160) || "", hash });
}

export async function closeIssue(owner, name, issueNumber, comment = "") {
  reportAction(owner, name, issueNumber, "closed", { heading: String(comment).split("\n").find((l) => l.trim())?.slice(0, 160) || "" });
  const args = ["issue", "close", String(issueNumber), "-R", `${owner}/${name}`];
  if (comment) args.push("--comment", String(comment).includes(FACTORY_MARKER) ? comment : `${comment}\n\n${FACTORY_MARKER}`);
  await ghRun("gh", args, { timeoutMs: 30_000 });
}

const recentIssues = [];

/**
 * Global safeguard for every place that opens issues (monitor, coordinator, prerequisites, split-offs,
 * follow-ups): the same title within a day returns the existing issue, and at most
 * FACTORY_MAX_ISSUES_PER_HOUR (default 12) are opened per repo per hour.
 */
export function issueCreationGuard(repo, title, { now = Date.now(), maxPerHour = Number(process.env.FACTORY_MAX_ISSUES_PER_HOUR) || 12 } = {}) {
  while (recentIssues.length && recentIssues[0].at < now - 86_400_000) recentIssues.shift();
  const key = String(title || "").trim().toLowerCase();
  const duplicate = recentIssues.find((r) => r.repo === repo && r.key === key);
  if (duplicate) return { duplicate };
  if (recentIssues.filter((r) => r.repo === repo && r.at >= now - 3_600_000).length >= maxPerHour) return { limited: true, maxPerHour };
  return {};
}

export async function createIssue(owner, name, { title, body, labels = [] }) {
  const guard = issueCreationGuard(`${owner}/${name}`, title);
  if (guard.duplicate) return { url: guard.duplicate.url, number: guard.duplicate.number, duplicate: true };
  if (guard.limited) throw new Error(`Issue creation paused: ${guard.maxPerHour} issues were already opened in the last hour (FACTORY_MAX_ISSUES_PER_HOUR).`);
  const args = [
    "issue",
    "create",
    "-R",
    `${owner}/${name}`,
    "--title",
    title,
    "--body",
    body,
  ];
  for (const l of labels) {
    if (l) args.push("--label", l);
  }
  const { stdout } = await ghRun("gh", args, { timeoutMs: 45_000 });
  const url = stdout.trim().split("\n").pop();
  const match = url.match(/\/issues\/(\d+)/);
  const number = match ? Number.parseInt(match[1], 10) : null;
  recentIssues.push({ repo: `${owner}/${name}`, key: String(title || "").trim().toLowerCase(), url, number, at: Date.now() });
  return { url, number };
}

/** Re-run the failed jobs of every failed workflow run for a commit (once, for a suspected flaky test). */
export async function rerunFailedRuns(owner, name, headSha, { conclusion = "failure" } = {}) {
  const wanted = conclusion === "cancelled" ? "cancelled" : "failure";
  const { stdout } = await ghRead(["api", `repos/${owner}/${name}/actions/runs?head_sha=${headSha}&per_page=20`, "--jq", `[.workflow_runs[] | select(.conclusion == "${wanted}") | .id]`], { timeoutMs: 30_000 });
  const ids = JSON.parse(stdout || "[]");
  // A cancelled run has no failed jobs to pick out: it is re-run whole.
  const flags = wanted === "cancelled" ? [] : ["--failed"];
  for (const id of ids.slice(0, 5)) await ghRun("gh", ["run", "rerun", String(id), ...flags, "-R", `${owner}/${name}`], { timeoutMs: 30_000 }).catch(() => {});
  return ids.length;
}

/**
 * Where CI time goes for a commit: for its slowest job, how long it waited for a runner (queue) and how long it ran.
 * Returns null when GitHub has no finished jobs for the commit yet.
 */
export async function fetchCiTiming(owner, name, headSha) {
  const { stdout } = await ghRead(["api", `repos/${owner}/${name}/actions/runs?head_sha=${headSha}&per_page=20`, "--jq", "[.workflow_runs[].id]"]);
  let slowest = null;
  for (const id of JSON.parse(stdout || "[]").slice(0, 8)) {
    const jobs = await ghRead(["api", `repos/${owner}/${name}/actions/runs/${id}/jobs?per_page=50`, "--jq", "[.jobs[] | {created_at, started_at, completed_at, name}]"]).catch(() => ({ stdout: "[]" }));
    for (const j of JSON.parse(jobs.stdout || "[]")) {
      const created = Date.parse(j.created_at || "");
      const started = Date.parse(j.started_at || "");
      const completed = Date.parse(j.completed_at || "");
      if (![created, started, completed].every(Number.isFinite) || completed < started) continue;
      const total = completed - created;
      if (!slowest || total > slowest.totalMs) slowest = { job: j.name, queueMs: Math.max(0, started - created), runMs: completed - started, totalMs: total };
    }
  }
  return slowest;
}

export async function linkSubIssue(owner, name, parentNumber, childNumber) {
  const { stdout } = await ghRun(
    "gh",
    ["api", `repos/${owner}/${name}/issues/${childNumber}`, "--jq", ".id"],
    { timeoutMs: 20_000 }
  );
  const childId = Number.parseInt(stdout.trim(), 10);
  if (!Number.isFinite(childId)) return;
  await ghRun(
    "gh",
    [
      "api",
      "--method",
      "POST",
      "-H",
      "Accept: application/vnd.github+json",
      `repos/${owner}/${name}/issues/${parentNumber}/sub_issues`,
      "-F",
      `sub_issue_id=${childId}`,
    ],
    { timeoutMs: 20_000 }
  );
}

/** @param {string} owner @param {string} name @param {{ base: string, head: string, title: string, body: string, draft?: boolean }} pr */
/** "OPEN", "CLOSED" or "MERGED"; null when GitHub could not say. */
export async function pullRequestState(owner, name, prNumber) {
  const res = await runCmd("gh", ["pr", "view", String(prNumber), "-R", `${owner}/${name}`, "--json", "state", "--jq", ".state"], { timeoutMs: 30_000 }).catch(() => null);
  const state = res?.code === 0 ? String(res.stdout || "").trim().toUpperCase() : "";
  return ["OPEN", "CLOSED", "MERGED"].includes(state) ? state : null;
}

export async function createPullRequest(owner, name, { base, head, title, body, draft = false }) {
  const repo = `${owner}/${name}`;
  const issue = Number(String(head).match(/issue-(\d+)/)?.[1]);
  const list = async (state) => {
    const res = await runCmd("gh", ["pr", "list", "-R", repo, "--head", head, "--state", state, "--json", "number,url,mergedAt", "--limit", "5"], { timeoutMs: 30_000 }).catch(() => null);
    return res?.code === 0 ? JSON.parse(res.stdout || "[]") : [];
  };
  // Idempotent: an open PR for the branch is reused.
  const open = (await list("open"))[0];
  if (open?.number) {
    reportAction(owner, name, issue, "pr_reused", { number: open.number });
    return { number: open.number, url: open.url, reused: true };
  }
  // A retry reopens the draft that was closed when the issue blocked, so its review history stays in one PR.
  const closed = (await list("closed")).find((pr) => !pr.mergedAt);
  // The reopen is checked: GitHub refuses it when the branch was deleted and pushed again (a rebuild), and the
  // closed number was then recorded as the open draft. Publishing #1092 failed on "pull request #1437 is closed"
  // and its implementer ran again for nothing. When it is not open afterwards, a new pull request is created.
  if (
    closed?.number &&
    (await ghRun("gh", ["pr", "reopen", String(closed.number), "-R", repo], { timeoutMs: 30_000 }).then(() => true, () => false)) &&
    (await pullRequestState(owner, name, closed.number)) !== "CLOSED"
  ) {
    await ghRun("gh", ["pr", "edit", String(closed.number), "-R", repo, "--title", title, "--body", body], { timeoutMs: 30_000 }).catch(() => {});
    reportAction(owner, name, issue, "pr_reopened", { number: closed.number });
    return { number: closed.number, url: closed.url, reused: true, reopened: true };
  }
  const { stdout } = await ghRun(
    "gh",
    ["pr", "create", "-R", repo, "--base", base, "--head", head, "--title", title, "--body", body, ...(draft ? ["--draft"] : [])],
    { timeoutMs: 60_000 }
  );
  const url = stdout.trim().split("\n").pop();
  const match = url.match(/\/pull\/(\d+)/);
  const created = { url, number: match ? Number.parseInt(match[1], 10) : null };
  reportAction(owner, name, issue, "pr_created", { number: created.number, draft });
  return created;
}

export async function fetchPrDetails(owner, name, prNumber) {
  // Query PR metadata, review threads, and StatusContexts via GraphQL (works on fine-grained PATs
  // without requiring the CheckRun GraphQL permission), then enrich with Actions workflow runs.
  const query = `
    query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          number
          url
          state
          mergeable
          mergeStateStatus
          headRefName
          headRefOid
          createdAt
          isDraft
          autoMergeRequest { enabledAt }
          mergedAt
          additions
          deletions
          changedFiles
          files(first: 100) {
            nodes { path }
          }
          commits(last: 1) {
            nodes {
              commit {
                statusCheckRollup {
                  state
                  contexts(first: 50) {
                    nodes {
                      ... on StatusContext { context state targetUrl }
                    }
                  }
                }
              }
            }
          }
          reviewThreads(first: 50) {
            nodes {
              id
              isResolved
              isOutdated
              path
              line
              comments(first: 10) {
                nodes {
                  id
                  author { login }
                  authorAssociation
                  body
                  createdAt
                }
              }
            }
          }
          reviews(first: 30) {
            nodes {
              id
              author { login }
              authorAssociation
              state
              body
              submittedAt
              commit { oid }
            }
          }
          comments(last: 30) {
            nodes {
              id
              author { login }
              authorAssociation
              body
              createdAt
            }
          }
        }
      }
    }
  `;
  const data = await ghGraphql(query, { owner, name, number: Number(prNumber) });
  const pr = data.repository?.pullRequest ?? null;
  if (!pr) return null;

  // Enrich statusCheckRollup with exact Check Runs (job names like "Verify / Checks") for headRefOid
  if (pr.headRefOid) {
    try {
      const { stdout } = await ghRead(
        ["api", `repos/${owner}/${name}/commits/${encodeURIComponent(pr.headRefOid)}/check-runs?per_page=100`],
        { timeoutMs: 30_000 }
      );
      const parsed = JSON.parse(stdout || "{}");
      const runs = latestCheckRuns(Array.isArray(parsed.check_runs) ? parsed.check_runs : []);
      const runContexts = runs.map((r) => ({
        name: r.name,
        status: r.status === "completed" ? "COMPLETED" : String(r.status || "PENDING").toUpperCase(),
        conclusion: r.conclusion ? String(r.conclusion).toUpperCase() : null,
        detailsUrl: r.html_url,
        app: r.app?.slug || "",
      }));

      const lastCommit = pr.commits?.nodes?.[0]?.commit;
      if (lastCommit) {
        if (!lastCommit.statusCheckRollup) {
          lastCommit.statusCheckRollup = { state: "PENDING", contexts: { nodes: [] } };
        }
        const existing = (lastCommit.statusCheckRollup.contexts?.nodes ?? []).filter(
          (n) => n && Object.keys(n).length > 0
        );
        lastCommit.statusCheckRollup.contexts = { nodes: [...existing, ...runContexts] };
      }
    } catch {
      // Fall back to StatusContext-only rollup if Actions API is unavailable
    }
  }

  return pr;
}

/**
 * One check run per name: the most recent. A commit often has the same job twice, the first cancelled when a second
 * workflow run for the same commit replaced it (opening a pull request and marking it ready a minute later does
 * this). Counting the cancelled one made every such pull request look like a CI failure that could not be
 * reproduced, and PR Pilot stopped on it.
 * @param {Array<{ name?: string, started_at?: string, completed_at?: string, id?: number }>} runs
 */
export function latestCheckRuns(runs) {
  const when = (r) => Date.parse(r?.started_at || r?.completed_at || "") || 0;
  const latest = new Map();
  for (const r of runs || []) {
    const key = String(r?.name || "");
    const cur = latest.get(key);
    if (!cur || when(r) > when(cur) || (when(r) === when(cur) && Number(r?.id || 0) > Number(cur?.id || 0))) latest.set(key, r);
  }
  return [...latest.values()];
}

export async function postPullRequestReview(owner, name, prNumber, { commitId, body, comments = [], event = "COMMENT" }) {
  const payload = {
    commit_id: commitId,
    body: body || "",
    event,
    comments: comments
      .filter((comment) => comment?.path && comment?.body && Number.isInteger(comment.line) && comment.line > 0)
      .map((comment) => ({
        path: comment.path,
        line: comment.line,
        side: "RIGHT",
        body: comment.body,
      })),
  };
  await ghRun(
    "gh",
    ["api", "--method", "POST", `repos/${owner}/${name}/pulls/${prNumber}/reviews`, "--input", "-"],
    { timeoutMs: 60_000, input: JSON.stringify(payload) }
  );
}

export async function replyToReviewThread(threadId, body) {
  const mutation = `
    mutation($threadId: ID!, $body: String!) {
      addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
        comment { id }
      }
    }
  `;
  await ghGraphql(mutation, { threadId, body });
}

export async function resolveReviewThread(threadId) {
  const mutation = `
    mutation($threadId: ID!) {
      resolveReviewThread(input: { threadId: $threadId }) {
        thread { id isResolved }
      }
    }
  `;
  await ghGraphql(mutation, { threadId });
}

/**
 * Merge a PR, or hand it to the branch's merge queue (`queue`): GitHub then tests it on top of main and the PRs
 * ahead of it and merges it only if that passes, so main never receives a failing commit.
 */
export async function mergePullRequest(owner, name, prNumber, { method = "squash", deleteBranch = true, queue = false }) {
  const flag = method === "rebase" ? "--rebase" : method === "merge" ? "--merge" : "--squash";
  const args = ["pr", "merge", String(prNumber), "-R", `${owner}/${name}`, flag];
  if (queue) args.push("--auto");
  else if (deleteBranch) args.push("--delete-branch");
  await ghRun("gh", args, { timeoutMs: 60_000 });
  return { queued: Boolean(queue) };
}

/** One issue with the fields needed to update it in place. */
export async function fetchIssueForUpdate(owner, name, issueNumber) {
  const { stdout } = await ghRead(
    ["issue", "view", String(issueNumber), "-R", `${owner}/${name}`, "--json", "number,title,body,state,url"],
    { timeoutMs: 30_000 }
  );
  return JSON.parse(stdout || "null");
}

/** Replace an issue's body (sent on stdin, so long bodies never hit argv limits). */
export async function editIssueBody(owner, name, issueNumber, body) {
  await ghRun("gh", ["issue", "edit", String(issueNumber), "-R", `${owner}/${name}`, "--body-file", "-"], {
    input: body,
    timeoutMs: 30_000,
  });
}

/** Issues whose body carries a factory marker (e.g. `factory-plan:<id>`), any state. */
export async function findIssuesByMarker(owner, name, marker) {
  const { stdout } = await ghRead(
    ["issue", "list", "-R", `${owner}/${name}`, "--state", "all", "--search", `"${marker}" in:body`, "--limit", "100", "--json", "number,url,body"],
    { timeoutMs: 60_000 }
  );
  return JSON.parse(stdout || "[]");
}

/** Recently merged PRs with their files, for post-merge quality signals (reverts, follow-up fixes). */
export async function listRecentlyMergedPrs(owner, name, { limit = 100 } = {}) {
  const { stdout } = await ghRead(
    ["pr", "list", "-R", `${owner}/${name}`, "--state", "merged", "--limit", String(limit), "--json", "number,title,body,mergedAt,files"],
    { timeoutMs: 60_000 }
  );
  return JSON.parse(stdout || "[]");
}

export async function markPullRequestReady(owner, name, prNumber) {
  await ghRun("gh", ["pr", "ready", String(prNumber), "-R", `${owner}/${name}`], { timeoutMs: 30_000 });
}

export async function editPullRequestBody(owner, name, prNumber, body) {
  await ghRun("gh", ["pr", "edit", String(prNumber), "-R", `${owner}/${name}`, "--body", body], {
    timeoutMs: 30_000,
  });
}

/** Branch that keeps the work of a closed factory pull request. */
export const archiveBranchName = (issueNumber, prNumber) => `factory-archive/issue-${issueNumber}-pr-${prNumber}`;

/**
 * Point a branch at a commit GitHub already has (a pull request's head stays fetchable after its branch is deleted).
 * Creating it again, or moving it, is fine: the result is the same branch at that commit.
 * @param {string} owner
 * @param {string} name
 * @param {string} branch
 * @param {string} sha
 */
export async function keepCommitOnBranch(owner, name, branch, sha) {
  if (!/^[0-9a-f]{40}$/.test(String(sha || ""))) throw new Error(`not a commit id: ${sha}`);
  try {
    await ghRun("gh", ["api", "-X", "POST", `repos/${owner}/${name}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${sha}`], { timeoutMs: 30_000 });
  } catch (err) {
    if (!/already exists|422/i.test(String(err?.message || err))) throw err;
    await ghRun("gh", ["api", "-X", "PATCH", `repos/${owner}/${name}/git/refs/heads/${branch}`, "-f", `sha=${sha}`, "-F", "force=true"], { timeoutMs: 30_000 });
  }
  return { branch, sha, url: `https://github.com/${owner}/${name}/tree/${branch}` };
}

export async function closePullRequest(owner, name, prNumber, comment = "", { deleteBranch = false } = {}) {
  const args = ["pr", "close", String(prNumber), "-R", `${owner}/${name}`];
  if (comment) args.push("--comment", comment);
  if (deleteBranch) args.push("--delete-branch");
  await ghRun("gh", args, { timeoutMs: 30_000 });
}

/**
 * Let GitHub merge the PR the moment its required checks pass (or add it to the merge queue).
 * `gh` merges immediately when nothing is pending.
 */
export async function enablePrAutoMerge(owner, name, prNumber, { method = "squash" } = {}) {
  const flag = method === "rebase" ? "--rebase" : method === "merge" ? "--merge" : "--squash";
  await ghRun("gh", ["pr", "merge", String(prNumber), "-R", `${owner}/${name}`, "--auto", flag], {
    timeoutMs: 60_000,
  });
}

export async function disablePrAutoMerge(owner, name, prNumber) {
  await ghRun("gh", ["pr", "merge", String(prNumber), "-R", `${owner}/${name}`, "--disable-auto"], {
    timeoutMs: 30_000,
  });
}

/** Start a GitHub Actions workflow run (`workflow_dispatch`); deploys and rollbacks always run there. */
export async function dispatchWorkflow(owner, name, workflow, { ref = "main", inputs = {} } = {}) {
  const args = ["workflow", "run", workflow, "-R", `${owner}/${name}`, "--ref", ref];
  for (const [key, value] of Object.entries(inputs)) args.push("-f", `${key}=${value}`);
  await ghRun("gh", args, { timeoutMs: 30_000 });
}

export async function updatePrBranch(owner, name, prNumber) {
  await ghRun(
    "gh",
    ["pr", "update-branch", String(prNumber), "-R", `${owner}/${name}`],
    { timeoutMs: 60_000 }
  );
  return true;
}

export async function listOpenFactoryPrs(owner, name) {
  const { stdout } = await ghRead(
    [
      "pr",
      "list",
      "-R",
      `${owner}/${name}`,
      "--state",
      "open",
      "--limit",
      "50",
      "--json",
      "number,title,headRefName,url,labels,isDraft",
    ],
    { timeoutMs: 60_000 }
  );
  const all = JSON.parse(stdout);
  if (process.env.FACTORY_SHEPHERD_ALL_PRS !== "false") {
    return all;
  }
  return all.filter((pr) => pr.headRefName?.startsWith("factory/issue-"));
}

export async function fetchRunFailedLogsById(owner, name, runId) {
  if (!runId) return "";
  try {
    const { stdout } = await ghRun(
      "gh",
      ["run", "view", String(runId), "-R", `${owner}/${name}`, "--log-failed"],
      { timeoutMs: 30_000 }
    );
    return failedLogExcerpt(String(stdout || ""));
  } catch {
    return "";
  }
}

/**
 * The part of a failed run's log that says why it failed. The log of every failed job comes back in one piece, and a
 * job that always fails on purpose ("Check free hosted runner", FACTORY_DEPLOY_IGNORE_JOBS) used to fill the last
 * 4,500 characters. The real error ("403 Authentication error" from the email-sending deploy) was cut off, so a
 * missing Cloudflare token permission was filed as a code fix for agents (#1208, #1519) four times since 26 Nov.
 * Lines of ignored jobs are dropped; error lines are kept with two lines before each.
 * @param {string} text
 */
export function failedLogExcerpt(text, { max = 4500, ignoreJobs = process.env.FACTORY_DEPLOY_IGNORE_JOBS ?? "Check free hosted runner" } = {}) {
  const ignored = String(ignoreJobs || "").split(",").map((s) => s.trim()).filter(Boolean);
  const lines = String(text || "").split(/\r?\n/).filter((l) => !ignored.some((j) => l.startsWith(`${j}\t`)));
  const ERR = /##\[error\]|\berror\b|\bfailed\b|denied|\b40[13]\b|exception|exit code [1-9]/i;
  const keep = new Set();
  lines.forEach((l, i) => {
    if (ERR.test(l)) for (let k = Math.max(0, i - 2); k <= i; k++) keep.add(k);
  });
  const picked = keep.size ? [...keep].sort((a, b) => a - b).map((i) => lines[i]) : lines;
  const out = picked.join("\n").trim();
  return out.length > max ? out.slice(-max) : out;
}

export async function rerunFailedWorkflow(owner, name, runId) {
  if (!runId) return false;
  await ghRun(
    "gh",
    ["run", "rerun", String(runId), "-R", `${owner}/${name}`, "--failed"],
    { timeoutMs: 30_000 }
  );
  return true;
}

export async function fetchRecentDeployRuns(owner, name, branch = "main") {
  const { stdout } = await ghRead(
    [
      "api",
      `repos/${owner}/${name}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=15`,
    ],
    { timeoutMs: 30_000 }
  );
  const parsed = JSON.parse(stdout || "{}");
  const runs = Array.isArray(parsed.workflow_runs) ? parsed.workflow_runs : [];
  return runs
    .filter((r) => /deploy/i.test(String(r.name || "")) || /deploy/i.test(String(r.path || "")))
    .map((r) => ({
      id: r.id,
      name: r.name,
      path: r.path,
      status: r.status,
      conclusion: r.conclusion,
      headSha: r.head_sha,
      htmlUrl: r.html_url,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
}

const IGNORED_CI_JOBS = /^check free hosted runner$/i;

/** CI job logs without ANSI colour codes and per-line timestamps. */
export function cleanCiLog(text) {
  return String(text || "")
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z /gm, "");
}

/**
 * Failure excerpts for a commit's failed CI jobs, read job by job. `gh run view --log-failed`
 * gives up on the first failed job without a log (such as a runner probe that never started),
 * which hid the real failure; here such jobs are skipped and said to have no log.
 */
export async function fetchFailedRunLogs(owner, name, headSha, { extract = (text) => text.slice(-4000) } = {}) {
  if (!headSha) return "";
  try {
    const { stdout } = await ghRun(
      "gh",
      ["api", `repos/${owner}/${name}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=10`],
      { timeoutMs: 30_000 }
    );
    const failedRuns = (JSON.parse(stdout || "{}").workflow_runs ?? []).filter(
      (r) => r.status === "completed" && !["success", "neutral", "skipped"].includes(String(r.conclusion))
    );
    const chunks = [];
    for (const run of failedRuns.slice(0, 3)) {
      const jobsRes = await ghRun("gh", ["api", `repos/${owner}/${name}/actions/runs/${run.id}/jobs?per_page=50`], { timeoutMs: 30_000 });
      const jobs = (JSON.parse(jobsRes.stdout || "{}").jobs ?? []).filter(
        (j) => ["failure", "timed_out"].includes(String(j.conclusion)) && !IGNORED_CI_JOBS.test(String(j.name || ""))
      );
      for (const job of jobs.slice(0, 3)) {
        const step = (job.steps || []).find((st) => st.conclusion === "failure")?.name;
        const header = `### Failed job: ${job.name}${step ? ` (step: ${step})` : ""} — ${job.html_url || ""}`;
        const logRes = await runCmd("gh", ["api", "--allow-escape-sequences", `repos/${owner}/${name}/actions/jobs/${job.id}/logs`], {
          timeoutMs: 120_000,
          maxCaptureBytes: 8 * 1024 * 1024,
        });
        const log = logRes.code === 0 ? cleanCiLog(logRes.stdout) : "";
        chunks.push(log.trim() ? `${header}\n\`\`\`\n${extract(log)}\n\`\`\`` : `${header}\n(No log is available for this job.)`);
      }
    }
    return chunks.join("\n\n");
  } catch {
    return "";
  }
}

/** Commit status shown in the PR's checks list (works with a personal token; check runs need an App). */
export async function setCommitStatus(owner, name, sha, { state, context, description = "", targetUrl = "" }) {
  const args = ["api", "-X", "POST", `repos/${owner}/${name}/statuses/${sha}`, "-f", `state=${state}`, "-f", `context=${context}`, "-f", `description=${String(description).slice(0, 140)}`];
  if (targetUrl) args.push("-f", `target_url=${targetUrl}`);
  await ghRun("gh", args, { timeoutMs: 30_000 });
}
