// Is a Gate A failure this change's fault? A check can fail in code the change never touched and could not have
// affected: the default branch is already broken there, or the environment drifted (a dependency's types). Sending
// that to the fixer burns its retries and then blocks the issue, for every issue that runs the same check (VerifyX
// #1155 and #1157 were both blocked by one typecheck error in a package neither had touched).
//
// Plain code decides it from the workspace manifests: a change can reach the packages it edits and every package that
// depends on them, directly or through others. A failure whose every located error is in a package outside that reach,
// in files the change did not edit, is not the change's. Changes to root configuration (lock file, tsconfig, tool
// configs) can reach anything, so nothing is concluded for them.
import { extractFailureFacts } from "./failure-context.mjs";
import { workspaceDependencies } from "./past-work.mjs";

const GROUP = "(?:packages|apps|services)";
const ROOT_REACH = /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|pnpm-workspace\.yaml|\.npmrc|tsconfig[^/]*\.json|[^/]+\.config\.[cm]?[jt]s|vitest\.[^/]+|\.eslintrc[^/]*|biome\.json)$/;
const norm = (p) => String(p || "").replace(/^\.?\//, "");
const packageOf = (file) => (norm(file).match(new RegExp(`^(${GROUP}/[^/]+)/`)) || [])[1] || null;

/** Files a check's output reports errors in, as repository paths (package-relative paths are resolved). */
export function errorFiles(output = "") {
  const out = String(output || "");
  const files = new Set();
  // "packages/dashboard typecheck: src/pages/X.tsx(546,24): error TS7006" (a recursive run prefixes the package).
  for (const m of out.matchAll(new RegExp(`(${GROUP}/[\\w.@-]+)\\s+[\\w:-]+:\\s+((?:[\\w@.-]+/)*[\\w.-]+\\.[cm]?[jt]sx?)[(:]\\d+`, "g"))) files.add(norm(`${m[1]}/${m[2]}`));
  const facts = extractFailureFacts(out);
  for (const [loc] of facts.tsErrors) files.add(norm(loc.replace(/:\d+$/, "")));
  for (const loc of facts.locations) files.add(norm(loc.replace(/:\d+$/, "")));
  // Keep only paths that name a workspace package: the rest cannot be placed.
  return [...files].filter((f) => packageOf(f)).sort();
}

/** The packages a change can affect: the ones it edits and everything that depends on them, transitively. */
export function reachOf(changedFiles = [], table = new Map()) {
  const reach = new Set(changedFiles.map(packageOf).filter(Boolean));
  const queue = [...reach];
  while (queue.length) {
    for (const dependent of table.get(queue.pop())?.dependents || []) {
      if (!reach.has(dependent)) {
        reach.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return reach;
}

/**
 * Decide whether a failed check is beyond the change's reach.
 * @param {{ output: string, changedFiles: string[], checkoutPath: string }} params
 * @returns {{ foreign: boolean, why: string, files: string[], packages: string[] }}
 */
export function failureBeyondReach({ output, changedFiles = [], checkoutPath }) {
  const no = (why) => ({ foreign: false, why, files: [], packages: [] });
  const changed = changedFiles.map(norm).filter(Boolean);
  if (changed.length === 0) return no("the change has no files");
  if (changed.some((f) => ROOT_REACH.test(f) && !packageOf(f))) return no("the change edits root configuration, which can affect any package");
  const files = errorFiles(output);
  if (files.length === 0) return no("the output names no file in a workspace package");
  if (files.some((f) => changed.includes(f))) return no("an error is in a file the change edits");
  const table = workspaceDependencies(checkoutPath);
  if (table.size === 0) return no("no workspace manifests to reason from");
  const reach = reachOf(changed, table);
  const packages = [...new Set(files.map(packageOf))].sort();
  const within = packages.filter((p) => reach.has(p));
  if (within.length > 0) return no(`the change can affect ${within.join(", ")}`);
  return { foreign: true, why: `every error is in ${packages.join(", ")}, which the change does not edit and which does not depend on anything it edits`, files: files.slice(0, 10), packages };
}

/** The marker that identifies the one open "default branch is broken" issue for a check and a set of packages. */
export function mainBrokenMarker(check, packages = []) {
  return `<!-- factory:main-broken:${String(check).replace(/[^\w-]/g, "")}:${packages.map((p) => p.replace(/[^\w/-]/g, "")).join(",")} -->`;
}

/** Title and body of the issue that asks for the default branch to be fixed. */
export function mainBrokenIssue({ check, verdict, output, branch = "main", foundOn }) {
  const excerpt = String(output || "").split("\n").filter((l) => /error|fail/i.test(l)).slice(0, 12).join("\n").slice(0, 1800);
  return {
    title: `Main is broken: ${check} fails in ${verdict.packages.join(", ")}`.slice(0, 200),
    body: [
      `\`${check}\` fails in ${verdict.packages.map((p) => `\`${p}\``).join(", ")} on work that does not touch ${verdict.packages.length === 1 ? "it" : "them"} (found on #${foundOn}), so the failure is already on \`${branch}\` or comes from the environment (for example a dependency's types).`,
      "",
      "```",
      excerpt || "(no error lines captured)",
      "```",
      "",
      "## Acceptance criteria",
      `- [ ] \`${check}\` passes for ${verdict.packages.map((p) => `\`${p}\``).join(", ")} on a clean checkout of \`${branch}\``,
      "- [ ] The cause is fixed in the code or the dependency version, not by loosening the check",
      "",
      `Files with errors: ${verdict.files.map((f) => `\`${f}\``).join(", ")}`,
      "",
      mainBrokenMarker(check, verdict.packages),
    ].join("\n"),
  };
}
