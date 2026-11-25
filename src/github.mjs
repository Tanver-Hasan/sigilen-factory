import { runCmdOrThrow } from "./exec.mjs";

const FACTORY_LABEL_SPECS = [
  { name: "factory:queued", color: "0e8a16", description: "Queued for VerifyX software factory" },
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
  const { stdout } = await runCmdOrThrow("gh", args, { timeoutMs: 60_000 });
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
                      ... on PullRequest { number state isDraft url }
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
        .filter((pr) => pr && pr.state === "OPEN");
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
export async function fetchOpenIssuesByLabel(owner, name, label) {
  const { stdout } = await runCmdOrThrow(
    "gh",
    [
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
      "number,title,state,body,labels",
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
    hasOpenPr: false,
  }));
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
    const fields = batch.map((n) => `i${n}: issue(number: ${n}) { number state }`).join("\n");
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
    const data = await ghGraphql(query, { owner, name });
    for (const n of batch) {
      const node = data.repository?.[`i${n}`];
      map.set(n, node?.state ?? "OPEN");
    }
  }
  return map;
}

export async function ensureFactoryLabels(owner, name) {
  for (const spec of FACTORY_LABEL_SPECS) {
    await runCmdOrThrow(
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

export async function editIssueLabels(owner, name, issueNumber, { add = [], remove = [] }) {
  const args = ["issue", "edit", String(issueNumber), "-R", `${owner}/${name}`];
  for (const l of add) args.push("--add-label", l);
  for (const l of remove) args.push("--remove-label", l);
  if (add.length === 0 && remove.length === 0) return;
  await runCmdOrThrow("gh", args, { timeoutMs: 30_000 });
}

export async function commentOnIssue(owner, name, issueNumber, body) {
  await runCmdOrThrow(
    "gh",
    ["issue", "comment", String(issueNumber), "-R", `${owner}/${name}`, "--body", body],
    { timeoutMs: 30_000 }
  );
}

export async function createPullRequest(owner, name, { base, head, title, body }) {
  const { stdout } = await runCmdOrThrow(
    "gh",
    [
      "pr",
      "create",
      "-R",
      `${owner}/${name}`,
      "--base",
      base,
      "--head",
      head,
      "--title",
      title,
      "--body",
      body,
    ],
    { timeoutMs: 60_000 }
  );
  const url = stdout.trim().split("\n").pop();
  const match = url.match(/\/pull\/(\d+)/);
  return {
    url,
    number: match ? Number.parseInt(match[1], 10) : null,
  };
}

export async function fetchPrDetails(owner, name, prNumber) {
  const query = `
    query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          number
          url
          state
          mergeable
          headRefName
          headRefOid
          commits(last: 1) {
            nodes {
              commit {
                statusCheckRollup {
                  state
                  contexts(first: 50) {
                    nodes {
                      ... on CheckRun { name status conclusion detailsUrl }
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
                  body
                  createdAt
                }
              }
            }
          }
        }
      }
    }
  `;
  const data = await ghGraphql(query, { owner, name, number: Number(prNumber) });
  return data.repository?.pullRequest ?? null;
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

export async function mergePullRequest(owner, name, prNumber, { method = "squash", deleteBranch = true }) {
  const flag = method === "rebase" ? "--rebase" : method === "merge" ? "--merge" : "--squash";
  const args = ["pr", "merge", String(prNumber), "-R", `${owner}/${name}`, flag];
  if (deleteBranch) args.push("--delete-branch");
  await runCmdOrThrow("gh", args, { timeoutMs: 60_000 });
}

export async function listOpenFactoryPrs(owner, name) {
  const { stdout } = await runCmdOrThrow(
    "gh",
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
      "number,title,headRefName,url,labels",
    ],
    { timeoutMs: 60_000 }
  );
  return JSON.parse(stdout).filter((pr) => pr.headRefName?.startsWith("factory/issue-"));
}
