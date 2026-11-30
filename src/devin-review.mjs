const DEFAULT_DEVIN_REVIEWER_LOGINS = [
  "devin-ai-integration",
  "devin-ai-integration[bot]",
  "devin-review",
  "devin-review[bot]",
  "devin",
  "devin[bot]",
];

export const DEVIN_REVIEW_PREFIX = "Devin review:";

export function devinReviewerLogins(extra = process.env.FACTORY_DEVIN_REVIEWER_LOGINS || "") {
  const fromEnv = String(extra)
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set([...DEFAULT_DEVIN_REVIEWER_LOGINS, ...fromEnv])];
}

export function isDevinReviewerLogin(login, logins = devinReviewerLogins()) {
  const name = String(login || "").trim().toLowerCase();
  return Boolean(name) && logins.includes(name);
}

export function isDevinReviewBody(body) {
  return String(body || "").trimStart().startsWith(DEVIN_REVIEW_PREFIX);
}

function threadFromDevin(thread, logins) {
  const comments = thread?.comments?.nodes ?? [];
  return comments.some(
    (comment) => isDevinReviewerLogin(comment?.author?.login, logins) || isDevinReviewBody(comment?.body)
  );
}

const DEVIN_STATUS_HOST = /(^|\.)app\.devin\.ai$/i;

function isTrustedDevinTargetUrl(url) {
  try {
    const host = new URL(String(url || "")).hostname;
    return DEVIN_STATUS_HOST.test(host);
  } catch {
    return false;
  }
}

function hasPassingDevinStatusContext(pr, logins) {
  const contexts = pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  const appNames = logins.map((login) => login.replace(/\[bot\]$/, ""));
  return contexts.some((ctx) => {
    const label = String(ctx?.context || ctx?.name || "").trim();
    if (!/^devin\b/i.test(label)) return false;
    // Check runs: require a Devin app slug so a random CI job named "Devin Review" does not clear.
    if (ctx.app && !appNames.includes(String(ctx.app).toLowerCase())) return false;
    if ("conclusion" in ctx) {
      return (
        String(ctx.status || "").toUpperCase() === "COMPLETED" &&
        ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(String(ctx.conclusion || "").toUpperCase())
      );
    }
    // Real Devin posts a StatusContext (GraphQL has no CheckRun without extra permissions).
    // Require the target URL on app.devin.ai so any token with commit-status write cannot spoof it.
    const state = String(ctx.state || "").toUpperCase();
    return ["SUCCESS", "NEUTRAL"].includes(state) && isTrustedDevinTargetUrl(ctx.targetUrl);
  });
}

/**
 * A PR is clear when Devin has reviewed this head (via PR review, passing
 * "Devin Review" GitHub status check, or stored CLI review) and left no
 * unresolved comments. Missing review is pending. Unresolved Devin comments,
 * or a stored review that still has comments for this head, block merge.
 */
/**
 * Devin Review labels each comment with a kind: "bug", "security" or "analysis". An analysis comment is an
 * observation or a suggestion (a missing extra test, a rollout note), not a defect. Every push gets a new review and
 * new analysis comments, so treating them as defects to fix before merging kept pull requests going round: about
 * 4 in 10 of Devin's comments on #1335, #1436, #1437, #1486 and #1492 were analysis. They do not block a merge;
 * PR Pilot answers them as follow-ups. FACTORY_DEVIN_ANALYSIS_BLOCKS=true makes them block again.
 * @param {any} thread
 * @param {string[]} [logins]
 */
export function isAdvisoryThread(thread, logins = devinReviewerLogins()) {
  if (process.env.FACTORY_DEVIN_ANALYSIS_BLOCKS === "true") return false;
  const first = thread?.comments?.nodes?.[0];
  if (!first || !isDevinReviewerLogin(first?.author?.login, logins)) return false;
  const m = String(first.body || "").match(/<!--\s*devin-review-comment\s*(\{[\s\S]*?\})\s*-->/);
  if (!m) return false;
  try {
    return String(JSON.parse(m[1])?.kind || "").toLowerCase() === "analysis";
  } catch {
    return /"kind"\s*:\s*"analysis"/i.test(m[1]);
  }
}

export function assessDevinReview({ pr, saved, logins } = {}) {
  const allowed = logins || devinReviewerLogins();
  const headOid = pr?.headRefOid || "";
  const threads = pr?.reviewThreads?.nodes ?? [];
  const unresolved = threads.filter(
    (thread) => !thread?.isResolved && !thread?.isOutdated && threadFromDevin(thread, allowed) && !isAdvisoryThread(thread, allowed)
  );
  const reviews = (pr?.reviews?.nodes ?? []).filter((review) =>
    isDevinReviewerLogin(review?.author?.login, allowed)
  );
  const onHead = reviews.filter(
    (review) => !headOid || !review?.commit?.oid || review.commit.oid === headOid
  );
  const changesRequested = onHead.some(
    (review) => String(review?.state || "").toUpperCase() === "CHANGES_REQUESTED"
  );
  const stored = saved?.devinReview;
  const storedForHead = Boolean(stored?.headOid) && stored.headOid === headOid;

  if (unresolved.length > 0 || changesRequested) {
    return {
      status: "comments",
      commentCount: Math.max(unresolved.length, changesRequested ? 1 : 0),
      unresolved,
    };
  }
  if (storedForHead && stored.cleared === false && Number(stored.commentCount) > 0) {
    return {
      status: "comments",
      commentCount: Number(stored.commentCount),
      unresolved,
      comments: Array.isArray(stored.comments) ? stored.comments : [],
    };
  }
  if ((storedForHead && stored.cleared === true) || onHead.length > 0 || hasPassingDevinStatusContext(pr, allowed)) {
    return { status: "clear", commentCount: 0, unresolved: [] };
  }
  return { status: "pending", commentCount: 0, unresolved: [] };
}

export function normalizeDevinReviewComments(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const comments = [];
  for (const item of list) {
    const path = String(item?.path || item?.file || "").trim();
    const body = String(item?.body || item?.comment || "").trim();
    const line = Number.parseInt(item?.line, 10);
    if (!path || !body) continue;
    comments.push({
      path,
      line: Number.isInteger(line) && line > 0 ? line : null,
      body: body.startsWith(DEVIN_REVIEW_PREFIX) ? body : `${DEVIN_REVIEW_PREFIX} ${body}`,
    });
    if (comments.length >= 20) break;
  }
  return comments;
}
