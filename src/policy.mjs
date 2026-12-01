/**
 * Evaluate whether a verified PR qualifies for automatic merge or must park at
 * `factory:ready-for-review` for human merge.
 *
 * Security principle: FAIL CLOSED. Even if an issue is labeled P3 or documentation,
 * touching any high-risk path (migrations, vault, signer, control-plane, server,
 * wrangler configs, lockfiles, CI) ALWAYS forces human review.
 */
/**
 * True when `file` falls under a high-risk entry: a path prefix ("migrations/"), or "**\/x" for a path segment that
 * starts with x anywhere ("**\/wrangler" covers wrangler.toml and packages/<pkg>/wrangler.*.toml).
 */
export function matchesRiskPath(file, entry) {
  const p = String(entry);
  return p.startsWith("**/") ? `/${file}`.includes(`/${p.slice(3)}`) : String(file).startsWith(p);
}

/**
 * The merge policy for one repository: the global policy with the repository's `mergePolicy` overrides on top (its
 * `mode` included). FACTORY_MERGE_POLICY=human-only is the emergency stop and wins over every repository.
 */
export function effectiveMergePolicy(globalPolicy, repoConfig) {
  const merged = { ...(globalPolicy || {}), ...(repoConfig?.mergePolicy || {}) };
  if (globalPolicy?.envMode === "human-only") merged.mode = "human-only";
  return merged;
}

export function evaluateMergePolicy({
  mergePolicy,
  repoConfig,
  issueLabels = [],
  changedFiles = [],
  linesChanged = 0,
  ciGreen = false,
  verifierPassed = false,
  unresolvedThreads = 0,
  devinReviewClear = true,
}) {
  const reasons = [];

  if (!ciGreen) reasons.push("ci_not_green");
  if (!verifierPassed) reasons.push("independent_verifier_not_passed");
  if (unresolvedThreads > 0) reasons.push(`unresolved_review_threads:${unresolvedThreads}`);
  if (!devinReviewClear) reasons.push("devin_review_not_clear");

  if (reasons.length > 0) {
    return {
      action: "wait",
      autoMerge: false,
      reasons,
    };
  }

  if (mergePolicy.mode === "auto-all-verified") {
    const labelSet = new Set(issueLabels);
    if (labelSet.has("needs-owner-approval")) {
      return {
        action: "park_for_human",
        autoMerge: false,
        reasons: ["needs_owner_approval_label"],
      };
    }
    return {
      action: "auto_merge",
      autoMerge: true,
      reasons: ["all_verified_green"],
    };
  }

  // auto-verified: like auto-low-risk, minus the low-risk label requirement. High-risk paths and
  // labels still park for a human; pair it with gradual deploys + automatic rollback.
  if (mergePolicy.mode !== "auto-low-risk" && mergePolicy.mode !== "auto-verified") {
    return {
      action: "park_for_human",
      autoMerge: false,
      reasons: ["policy_mode_human_only"],
    };
  }

  const labelSet = new Set(issueLabels);
  const blockingLabels = (mergePolicy.requireHumanLabels ?? []).filter((l) => labelSet.has(l));
  // Opt-in: PRs blocked only by security-type labels may merge when small and fully verified (Gate B-Sec
  // passed, CI green, no open threads). High-risk paths still need a human. Off unless enabled.
  const sec = mergePolicy.securityAutoMerge;
  const securityAutoOk =
    Boolean(sec?.enabled) &&
    blockingLabels.length > 0 &&
    blockingLabels.every((l) => (sec.labels || ["security"]).includes(l)) &&
    verifierPassed &&
    ciGreen &&
    unresolvedThreads === 0 &&
    changedFiles.length <= (sec.maxFiles ?? 8) &&
    linesChanged <= (sec.maxLines ?? 300);
  if (blockingLabels.length > 0 && !securityAutoOk) {
    reasons.push(`high_risk_labels:${blockingLabels.join(",")}`);
  }

  const highRiskPrefixes = repoConfig.highRiskPathPrefixes ?? [];
  const highRiskFiles = changedFiles.filter((file) => highRiskPrefixes.some((prefix) => matchesRiskPath(file, prefix)));
  if (highRiskFiles.length > 0) {
    reasons.push(`high_risk_paths:${highRiskFiles.slice(0, 5).join(",")}`);
  }

  const hasLowRiskLabel = (mergePolicy.lowRiskLabels ?? []).some((l) => labelSet.has(l));
  const hasLowRiskPriority = (mergePolicy.lowRiskPriorities ?? []).some((l) => labelSet.has(l));
  if (mergePolicy.mode === "auto-low-risk" && !hasLowRiskLabel && !hasLowRiskPriority) {
    reasons.push("not_marked_low_risk_label_or_P3");
  }

  if (changedFiles.length === 0) {
    reasons.push("no_changed_files");
  }
  if (changedFiles.length > (mergePolicy.maxAutoMergeFiles ?? 12)) {
    reasons.push(`too_many_files:${changedFiles.length}`);
  }
  if (linesChanged > (mergePolicy.maxAutoMergeLines ?? 400)) {
    reasons.push(`diff_too_large:${linesChanged}`);
  }

  if (reasons.length > 0) {
    return {
      action: "park_for_human",
      autoMerge: false,
      reasons,
    };
  }

  return {
    action: "auto_merge",
    autoMerge: true,
    reasons: ["low_risk_verified_green"],
  };
}

/**
 * Ensure the implementer did not modify forbidden CI/lint/baseline gate files
 * unless the issue explicitly carries a ci/tooling label.
 */
export function checkForbiddenGateFiles({ repoConfig, issueLabels = [], changedFiles = [] }) {
  const labelSet = new Set(issueLabels);
  if (labelSet.has("ci") || labelSet.has("tooling")) {
    return { ok: true, violations: [] };
  }

  const forbidden = [
    ...(repoConfig.forbiddenGatePaths ?? []),
    "pnpm-workspace.yaml",
    ".npmrc",
    ".mcp.json",
  ];
  const violations = changedFiles.filter((file) =>
    forbidden.some((prefix) => file === prefix || file.startsWith(prefix))
  );
  return {
    ok: violations.length === 0,
    violations,
  };
}
