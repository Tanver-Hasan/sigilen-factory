import fs from "node:fs";
import path from "node:path";
import { runCmd } from "./exec.mjs";
import { gitAuthArgs } from "./worktree.mjs";

// Sigilen moved its threat model from architecture/threat-model/ to docs/security/threat-model/ on 30 Nov. The
// merger only knew the old place, so after the move every pull request that adds a threat entry conflicted on it,
// nothing resolved it, and five reviewed pull requests were closed and rebuilt within half an hour.
export const THREAT_MODEL_DIRS = ["docs/security/threat-model", "architecture/threat-model"];
export const THREAT_MODEL_JSON_PATH = `${THREAT_MODEL_DIRS[0]}/threats.json`;
export const THREAT_MODEL_MD_PATH = `${THREAT_MODEL_DIRS[0]}/REGISTER.md`;
const ALLOWED_CONFLICT_FILES = new Set(THREAT_MODEL_DIRS.flatMap((d) => [`${d}/threats.json`, `${d}/REGISTER.md`]));

/** Where this checkout keeps its threat model (the first location that exists), as repository paths. */
export function threatModelPaths(worktreePath) {
  const dir = THREAT_MODEL_DIRS.find((d) => fs.existsSync(path.join(worktreePath, d, "threats.json"))) || THREAT_MODEL_DIRS[0];
  return { dir, json: `${dir}/threats.json`, md: `${dir}/REGISTER.md` };
}

function stableJson(value) {
  return JSON.stringify(value);
}

function deepEqual(a, b) {
  return stableJson(a) === stableJson(b);
}

/**
 * 3-way set-like merge for array fields (e.g. controls, tests, gaps, references, routes):
 * preserves items added by either branch and removes items explicitly deleted by one branch.
 */
function mergeArrayField(baseArr = [], oursArr = [], theirsArr = []) {
  const baseKeys = new Set(baseArr.map(stableJson));
  const oursKeys = new Set(oursArr.map(stableJson));
  const theirsKeys = new Set(theirsArr.map(stableJson));

  const deletedByOurs = new Set([...baseKeys].filter((k) => !oursKeys.has(k)));
  const deletedByTheirs = new Set([...baseKeys].filter((k) => !theirsKeys.has(k)));

  const out = [];
  const seen = new Set();

  const pushIfKept = (item, skipIfDeletedSet) => {
    const k = stableJson(item);
    if (seen.has(k)) return;
    if (skipIfDeletedSet?.has(k)) return;
    seen.add(k);
    out.push(item);
  };

  for (const item of oursArr) pushIfKept(item, deletedByTheirs);
  for (const item of theirsArr) pushIfKept(item, deletedByOurs);
  return out;
}

function mergeObject3Way(baseObj, oursObj, theirsObj, pathLabel) {
  const keys = new Set([
    ...Object.keys(baseObj || {}),
    ...Object.keys(oursObj || {}),
    ...Object.keys(theirsObj || {}),
  ]);
  const merged = {};

  for (const key of keys) {
    const bVal = baseObj?.[key];
    const oVal = oursObj?.[key];
    const tVal = theirsObj?.[key];

    if (deepEqual(oVal, tVal)) {
      if (oVal !== undefined) merged[key] = oVal;
      continue;
    }
    if (deepEqual(oVal, bVal)) {
      if (tVal !== undefined) merged[key] = tVal;
      continue;
    }
    if (deepEqual(tVal, bVal)) {
      if (oVal !== undefined) merged[key] = oVal;
      continue;
    }

    if (Array.isArray(oVal) && Array.isArray(tVal)) {
      merged[key] = mergeArrayField(Array.isArray(bVal) ? bVal : [], oVal, tVal);
      continue;
    }

    if (
      oVal &&
      tVal &&
      typeof oVal === "object" &&
      typeof tVal === "object" &&
      !Array.isArray(oVal) &&
      !Array.isArray(tVal)
    ) {
      const sub = mergeObject3Way(
        bVal && typeof bVal === "object" ? bVal : {},
        oVal,
        tVal,
        `${pathLabel}.${key}`
      );
      if (!sub.ok) return sub;
      merged[key] = sub.value;
      continue;
    }

    return { ok: false, reason: `conflicting_scalar:${pathLabel}.${key}` };
  }

  return { ok: true, value: merged };
}

function mergeKeyedCollection(baseList = [], oursList = [], theirsList = [], keyFn, sectionName) {
  const baseMap = new Map(baseList.map((item) => [keyFn(item), item]));
  const oursMap = new Map(oursList.map((item) => [keyFn(item), item]));
  const theirsMap = new Map(theirsList.map((item) => [keyFn(item), item]));

  const orderedKeys = [];
  const seen = new Set();
  for (const list of [theirsList, oursList]) {
    for (const item of list) {
      const k = keyFn(item);
      if (!seen.has(k)) {
        seen.add(k);
        orderedKeys.push(k);
      }
    }
  }

  const out = [];
  let addedFromMain = 0;
  let addedFromPr = 0;
  let mergedBoth = 0;

  for (const k of orderedKeys) {
    const b = baseMap.get(k);
    const o = oursMap.get(k);
    const t = theirsMap.get(k);

    if (o && !t) {
      if (!b) {
        out.push(o);
        addedFromPr++;
      } else if (!deepEqual(o, b)) {
        return { ok: false, reason: `delete_modify_conflict:${sectionName}:${k}` };
      }
      // else: deleted on main, unchanged in PR -> drop
      continue;
    }

    if (t && !o) {
      if (!b) {
        out.push(t);
        addedFromMain++;
      } else if (!deepEqual(t, b)) {
        return { ok: false, reason: `delete_modify_conflict:${sectionName}:${k}` };
      }
      // else: deleted in PR, unchanged on main -> drop
      continue;
    }

    // Present in both ours and theirs
    if (deepEqual(o, t)) {
      out.push(o);
    } else if (b && deepEqual(o, b)) {
      out.push(t);
    } else if (b && deepEqual(t, b)) {
      out.push(o);
    } else {
      const sub = mergeObject3Way(b || {}, o, t, `${sectionName}:${k}`);
      if (!sub.ok) return sub;
      out.push(sub.value);
      mergedBoth++;
    }
  }

  return { ok: true, list: out, stats: { addedFromMain, addedFromPr, mergedBoth } };
}

/**
 * Pure 3-way deterministic merger for Sigilen's architecture/threat-model/threats.json.
 * Fails closed on conflicting scalar edits so no security rationale is silently lost.
 */
export function mergeThreatModelJson(base, ours, theirs) {
  if (!base || !ours || !theirs || typeof base !== "object" || typeof ours !== "object" || typeof theirs !== "object") {
    return { ok: false, reason: "invalid_json_inputs" };
  }

  const merged = {};
  for (const scalarKey of ["version", "title", "scope"]) {
    const b = base[scalarKey];
    const o = ours[scalarKey];
    const t = theirs[scalarKey];
    if (deepEqual(o, t)) merged[scalarKey] = o;
    else if (deepEqual(o, b)) merged[scalarKey] = t;
    else if (deepEqual(t, b)) merged[scalarKey] = o;
    else return { ok: false, reason: `conflicting_scalar:root.${scalarKey}` };
  }

  // Pick the newer reviewed date when both sides bumped it
  const revDates = [ours.reviewed, theirs.reviewed, base.reviewed].filter(Boolean).sort();
  if (revDates.length > 0) {
    merged.reviewed = revDates[revDates.length - 1];
  }

  const sections = [
    { name: "sources", keyFn: (x) => x.id },
    { name: "boundaries", keyFn: (x) => x.id },
    { name: "components", keyFn: (x) => x.id },
    { name: "surfaces", keyFn: (x) => x.component },
    { name: "dynamicRoutes", keyFn: (x) => `${x.expression}::${x.component}` },
    { name: "threats", keyFn: (x) => x.id },
  ];

  const stats = { addedFromMain: 0, addedFromPr: 0, mergedBoth: 0 };

  for (const sec of sections) {
    const res = mergeKeyedCollection(
      base[sec.name] || [],
      ours[sec.name] || [],
      theirs[sec.name] || [],
      sec.keyFn,
      sec.name
    );
    if (!res.ok) return res;
    merged[sec.name] = res.list;
    stats.addedFromMain += res.stats.addedFromMain;
    stats.addedFromPr += res.stats.addedFromPr;
    stats.mergedBoth += res.stats.mergedBoth;
  }

  return { ok: true, merged, stats };
}

/**
 * Attempt a zero-LLM deterministic resolution of merge conflicts in a PR worktree
 * when the ONLY conflicted files are architecture/threat-model/threats.json and/or REGISTER.md.
 */
export async function tryResolveThreatModelConflict({
  worktreePath,
  baseBranch = "main",
  logger,
  generatedFiles = [],
}) {
  const { json: TM_JSON, md: TM_MD } = threatModelPaths(worktreePath);
  const fetchRes = await runCmd(
    "git",
    [...gitAuthArgs(), "fetch", "origin", `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`],
    {
      cwd: worktreePath,
      timeoutMs: 60_000,
    }
  );
  if (fetchRes.code !== 0) {
    return { resolved: false, reason: "git_fetch_failed" };
  }

  const mergeRes = await runCmd(
    "git",
    ["merge", "--no-commit", "--no-ff", `origin/${baseBranch}`],
    { cwd: worktreePath, timeoutMs: 60_000 }
  );

  if (mergeRes.code === 0) {
    // Already merged cleanly (or up-to-date)
    const statusRes = await runCmd("git", ["status", "--porcelain"], { cwd: worktreePath });
    if (statusRes.stdout.trim()) {
      await runCmd("git", ["commit", "--no-verify", "-m", `chore: merge origin/${baseBranch}`], {
        cwd: worktreePath,
        timeoutMs: 30_000,
      });
    }
    return { resolved: true, method: "clean_merge" };
  }

  const unmergedRes = await runCmd("git", ["diff", "--name-only", "--diff-filter=U"], {
    cwd: worktreePath,
    timeoutMs: 15_000,
  });
  let conflictedFiles = unmergedRes.stdout
    .split(/\r?\n/)
    .map((f) => f.trim())
    .filter(Boolean);

  // Generated files (e.g. a migrations bundle) conflict whenever both sides regenerate them: take main's
  // version, re-run the repo's generator on the merged sources, and stage the result. No model involved.
  const generators = new Map((generatedFiles || []).filter((g) => g?.path && g?.command).map((g) => [g.path, g.command]));
  const generatedConflicts = conflictedFiles.filter((f) => generators.has(f));
  const remaining = conflictedFiles.filter((f) => !generators.has(f));
  if (generatedConflicts.length > 0 && remaining.every((f) => ALLOWED_CONFLICT_FILES.has(f))) {
    for (const file of generatedConflicts) {
      await runCmd("git", ["checkout", "--theirs", "--", file], { cwd: worktreePath });
      const gen = await runCmd("bash", ["-c", generators.get(file)], { cwd: worktreePath, timeoutMs: 5 * 60_000 });
      if (gen.code !== 0) {
        await runCmd("git", ["merge", "--abort"], { cwd: worktreePath });
        return { resolved: false, reason: `generator_failed:${file}:${String(gen.stderr || gen.stdout).slice(0, 200)}`, conflictedFiles };
      }
      await runCmd("git", ["add", "--", file], { cwd: worktreePath });
    }
    logger?.info?.("generated_files_regenerated", { files: generatedConflicts });
    if (remaining.length === 0) {
      const commitRes = await runCmd("git", ["commit", "--no-verify", "-m", `chore: merge origin/${baseBranch}; regenerate ${generatedConflicts.join(", ")}`], { cwd: worktreePath });
      if (commitRes.code !== 0) {
        await runCmd("git", ["merge", "--abort"], { cwd: worktreePath });
        return { resolved: false, reason: "commit_failed", conflictedFiles };
      }
      return { resolved: true, method: "regenerated_generated_files", files: generatedConflicts };
    }
    conflictedFiles = remaining;
  }

  if (
    conflictedFiles.length === 0 ||
    conflictedFiles.some((f) => !ALLOWED_CONFLICT_FILES.has(f))
  ) {
    await runCmd("git", ["merge", "--abort"], { cwd: worktreePath });
    return {
      resolved: false,
      reason: "non_threat_model_conflicts",
      conflictedFiles,
    };
  }

  try {
    let stats = null;
    if (conflictedFiles.includes(TM_JSON)) {
      const [s1, s2, s3] = await Promise.all([
        runCmd("git", ["show", `:1:${TM_JSON}`], { cwd: worktreePath }),
        runCmd("git", ["show", `:2:${TM_JSON}`], { cwd: worktreePath }),
        runCmd("git", ["show", `:3:${TM_JSON}`], { cwd: worktreePath }),
      ]);
      if (s1.code !== 0 || s2.code !== 0 || s3.code !== 0) {
        await runCmd("git", ["merge", "--abort"], { cwd: worktreePath });
        return { resolved: false, reason: "git_stage_read_failed" };
      }

      const mergeOut = mergeThreatModelJson(
        JSON.parse(s1.stdout),
        JSON.parse(s2.stdout),
        JSON.parse(s3.stdout)
      );
      if (!mergeOut.ok) {
        await runCmd("git", ["merge", "--abort"], { cwd: worktreePath });
        return { resolved: false, reason: mergeOut.reason };
      }

      stats = mergeOut.stats;
      fs.writeFileSync(
        path.join(worktreePath, TM_JSON),
        JSON.stringify(mergeOut.merged, null, 2) + "\n",
        "utf8"
      );
      await runCmd("git", ["add", TM_JSON], { cwd: worktreePath });
    }

    // Regenerate REGISTER.md deterministically from merged threats.json
    const renderRes = await runCmd("node", ["scripts/threat-model.mjs", "render"], {
      cwd: worktreePath,
      timeoutMs: 30_000,
    });
    if (renderRes.code !== 0) {
      await runCmd("git", ["merge", "--abort"], { cwd: worktreePath });
      return { resolved: false, reason: `render_failed:${renderRes.stderr.slice(0, 200)}` };
    }
    await runCmd("git", ["add", TM_MD], { cwd: worktreePath });

    // Validate threat model integrity before committing
    const checkRes = await runCmd("node", ["scripts/threat-model.mjs", "check"], {
      cwd: worktreePath,
      timeoutMs: 30_000,
    });
    if (checkRes.code !== 0) {
      await runCmd("git", ["merge", "--abort"], { cwd: worktreePath });
      return { resolved: false, reason: `check_failed:${(checkRes.stderr || checkRes.stdout).slice(0, 200)}` };
    }

    const commitRes = await runCmd(
      "git",
      ["commit", "--no-verify", "-m", "chore: deterministically resolve threat-model conflict with main"],
      { cwd: worktreePath, timeoutMs: 30_000 }
    );
    if (commitRes.code !== 0) {
      await runCmd("git", ["merge", "--abort"], { cwd: worktreePath });
      return { resolved: false, reason: "git_commit_failed" };
    }

    logger?.info("threat_model_conflict_auto_resolved", {
      conflictedFiles,
      stats,
    });
    return { resolved: true, method: "deterministic_threat_model_merge", stats };
  } catch (err) {
    await runCmd("git", ["merge", "--abort"], { cwd: worktreePath }).catch(() => {});
    return { resolved: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

