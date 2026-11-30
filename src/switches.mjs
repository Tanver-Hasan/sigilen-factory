import { writeJsonAtomic } from "./atomic-file.mjs";
import fs from "node:fs";
import path from "node:path";

// Runtime on/off switches for risky features, changeable from Mission Control without a rebuild
// (stored in switches.json next to the factory state). Unset switches keep their default.

export const SWITCHES = {
  claims: "Start new work (claim queued issues)",
  work: "Agents working (off = all work is paused and saved; nothing runs until it is resumed)",
  coordinator: "Coordinator runs (dependencies, prerequisites, duplicates, splits)",
  decisions: "Read the owner's decisions on waiting issues",
  triage: "Backlog triage (propose issues ready to queue)",
  reconcile: "Reconcile labels with GitHub every 10 minutes",
};

let cache = { at: 0, file: "", data: {} };
const fileFor = (stateFile) => path.join(path.dirname(stateFile), "switches.json");

export function readSwitches(stateFile) {
  const file = fileFor(stateFile);
  if (cache.file === file && Date.now() - cache.at < 5_000) return cache.data;
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // none set
  }
  cache = { at: Date.now(), file, data };
  return data;
}

export function isOn(stateFile, name, defaultOn = true) {
  const v = readSwitches(stateFile)[name];
  return typeof v === "boolean" ? v : defaultOn;
}

export function setSwitch(stateFile, name, on) {
  if (!(name in SWITCHES)) throw new Error(`Unknown switch: ${name}`);
  const data = { ...readSwitches(stateFile), [name]: Boolean(on) };
  writeJsonAtomic(fileFor(stateFile), data);
  cache = { at: Date.now(), file: fileFor(stateFile), data };
  return data;
}
