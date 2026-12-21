// INTEGRATION CONTRACT for the mods: the Orchestrator folder of the Settings dialog (tab Orchestrator) and the values
// Herdr derives from it (bin/integration.py json). Every mod that imports these values calls refreshSettings() in its
// render: it reads the shared copy (one lookup) and reassigns the live bindings when it changed. The resident mod
// (tab-namer) keeps the shared copy in step with the settings files (loadSettings: at start, on a change
// of the settings folder, and after a save). No folder set: ORCHESTRATOR_DIR "" and every list empty, so each
// Orchestrator feature stays off.
import { shared, setShared, exec, appHome, watchFolder } from "herdr";
import { HERDR_DIR } from "./config.js";

export const SETTINGS_KEY = "herdr-settings.state";
export const SETTINGS_DIR = `${appHome()}/data/herdr-settings`;
const DEFAULTS = { orchestratorDir: "", orchestratorHomes: [], orchestratorSpaces: [], providerBin: "", workspace: "",
  protectedBranches: ["main", "master"], integrationBranches: [], projectIcons: {}, appSpacePrefixes: [] };

export let ORCHESTRATOR_DIR = "";
export let ORC_HOMES = [];
export let ORC_SPACES = [];
export let PROVIDER = "";
export let WORKSPACE = "";
export let PROTECTED_BRANCHES = DEFAULTS.protectedBranches;
export let INTEGRATION_BRANCHES = [];
export let PROJECT_ICONS = {};
export let APP_SPACE_PREFIXES = [];
let applied;

function apply(state) {
  const v = { ...DEFAULTS, ...(state && typeof state === "object" ? state : {}) };
  ORCHESTRATOR_DIR = typeof v.orchestratorDir === "string" ? v.orchestratorDir : "";
  ORC_HOMES = Array.isArray(v.orchestratorHomes) ? v.orchestratorHomes : [];
  ORC_SPACES = Array.isArray(v.orchestratorSpaces) ? v.orchestratorSpaces : [];
  PROVIDER = typeof v.providerBin === "string" ? v.providerBin : "";
  WORKSPACE = typeof v.workspace === "string" ? v.workspace : "";
  PROTECTED_BRANCHES = Array.isArray(v.protectedBranches) ? v.protectedBranches : DEFAULTS.protectedBranches;
  INTEGRATION_BRANCHES = Array.isArray(v.integrationBranches) ? v.integrationBranches : [];
  PROJECT_ICONS = v.projectIcons && typeof v.projectIcons === "object" ? v.projectIcons : {};
  APP_SPACE_PREFIXES = Array.isArray(v.appSpacePrefixes) ? v.appSpacePrefixes.filter((x) => typeof x === "string" && x) : [];
}

// Reassign the bindings from the shared copy when it changed; true when it did.
export function refreshSettings() {
  const state = shared(SETTINGS_KEY);
  if (state === applied) return false;
  applied = state;
  apply(state);
  return true;
}
refreshSettings();

export const hasOrchestrator = () => Boolean(ORCHESTRATOR_DIR);

// True when a folder is an Orchestrator folder or inside one.
export function inOrchestratorHome(cwd) {
  if (!cwd) return false;
  const dir = String(cwd).replace(/\/+$/, "");
  return ORC_HOMES.some((h) => dir === h || dir.startsWith(`${h}/`));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Read the settings files (through bin/integration.py, the one reader) into the shared copy.
export async function loadSettings() {
  try {
    const r = await exec("python3", ["-B", `${HERDR_DIR}/bin/integration.py`, "json"], { timeout: 15000 });
    if (r.code !== 0) return false;
    const v = JSON.parse(r.stdout);
    const state = {};
    for (const key of Object.keys(DEFAULTS)) state[key] = v[key];
    if (same(state, shared(SETTINGS_KEY))) return false;
    setShared(SETTINGS_KEY, state);
    refreshSettings();
    return true;
  } catch {
    return false;
  }
}

// Keep the shared copy in step while the mod runs: a load now, then one per change of the settings folder
// (falls back to a minute when the watch is refused).
export function watchSettings(cx) {
  cx.spawn(async () => {
    await loadSettings();
    for (;;) {
      let changed = [];
      try { await exec("mkdir", ["-p", SETTINGS_DIR]); changed = await watchFolder(SETTINGS_DIR); } catch {}
      if (!changed?.length) await exec("sleep", ["60"], { timeout: 70000 }).catch(() => {});
      await loadSettings();
    }
  });
}

// Run `<provider> <args>` and parse its JSON; fallback when there is no provider or the verb fails.
export async function providerJson(args, fallback = null, timeout = 20000) {
  if (!PROVIDER) return fallback;
  try {
    const r = await exec(PROVIDER, args, { timeout });
    return r.code === 0 ? JSON.parse(r.stdout) : fallback;
  } catch {
    return fallback;
  }
}
