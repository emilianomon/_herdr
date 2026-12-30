// Space favicons and colors. Copied into herdr-spaces, herdr-picker, tab-switcher, herdr-questions, herdr-feedbacks and
// herdr-tabs by bin/tab-namer-install.sh, next to config.js and settings.js (the Settings Orchestrator folder's values).
// The Orchestrator space (a name in ORC_SPACES) shows the gold crown (orchestrator-space.svg, installed next to this
// file). Any other space shows its project's favicon in place of its letter avatar: a space named `[<word><N>] ...` or
// `<app space prefix><word>` that of its word (PROJECT_ICONS maps a word to a favicon key), else any space when every terminal in it
// works in repos of ONE project that has a favicon in the collection (faviconsDir of the workflow values, copied
// to <app home>/mods/herdr-spaces/favicons by bin/favicon-collect.py; under mods/ so a changed file reloads live).
// Repos are the first folders under the workspace of the Settings (else the folder holding this repo).
// herdr-spaces runs the collector for repos with no favicon yet and publishes the map in shared "herdr.favicons".
import { image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { shared, setShared } from "herdr";
import { HERDR_DIR } from "./config.js";
import { ORC_SPACES, PROJECT_ICONS, APP_SPACE_PREFIXES, WORKSPACE, refreshSettings, hasOrchestrator } from "./settings.js";

export { WORKSPACE };
export const COLLECTOR = `${HERDR_DIR}/bin/favicon-collect.py`;
export const KEY = "herdr.favicons"; // { "<project key>": "mods/herdr-spaces/favicons/<file>" }

const flat = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
export const favicons = () => shared(KEY) ?? {};

// The workspace repo a folder is in (its first folder under WORKSPACE), or null (also with no workspace set).
export function repoOf(path) {
  refreshSettings();
  if (!WORKSPACE || !path || !path.startsWith(`${WORKSPACE}/`)) return null;
  const parts = path.slice(WORKSPACE.length + 1).split("/");
  return parts[0] || null;
}

// A repo's favicon: the longest project key its name starts with (acme-api-2 -> acme).
export function repoIcon(repo, map = favicons()) {
  if (!repo) return null;
  const n = flat(repo);
  let best = null;
  for (const k of Object.keys(map)) if (n.startsWith(k) && (!best || k.length > best.length)) best = k;
  return best ? map[best] : null;
}

// The folders of a space: its terminals' live folders, else the folder it was made in.
export function spaceDirs(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((t) => t.id));
  const dirs = ps.filter((p) => tabs.has(p.tab) && p.cwd).map((p) => p.cwd);
  return dirs.length ? dirs : s.folder ? [s.folder] : [];
}

const TASK_TAG = /^\[([a-z]+)\d*\]/; // the `[<word><N>]` prefix of a task space's name, the number optional

// TASK SPACE: a local space named `[<word><N>] ...`, only while an Orchestrator folder is set (INTEGRATION CONTRACT).
export function isTaskSpace(s) {
  refreshSettings();
  return hasOrchestrator() && !s.machine && TASK_TAG.test(s.name ?? "");
}

// Space name -> favicon key: a `[<word><N>]` prefix or an app space `<app space prefix><word>`; the word's key is
// its PROJECT_ICONS entry, else the word itself. The name wins over the folders, so a space that also runs a repo of another project keeps it.
function prefixIcon(name, map) {
  const n = String(name ?? "");
  const pre = APP_SPACE_PREFIXES.find((p) => n.startsWith(p));
  const word = TASK_TAG.exec(n)?.[1] ?? (pre ? /^([a-z]+)$/.exec(n.slice(pre.length))?.[1] : null);
  const k = word && (Object.hasOwn(PROJECT_ICONS ?? {}, word) ? PROJECT_ICONS[word] : word);
  return k && map[k] ? map[k] : null;
}

// A space's favicon path (relative to the app home, for image()), or null: local spaces only.
export const ORCHESTRATOR_ICON = "mods/herdr-spaces/orchestrator-space.svg";
export const isOrchestratorSpace = (s) => {
  refreshSettings();
  const name = s?.name?.toLowerCase();
  return Boolean(name) && (ORC_SPACES ?? []).includes(name);
};
export function spaceIcon(s, ps, map = favicons()) {
  if (!s || s.machine) return null;
  if (isOrchestratorSpace(s)) return ORCHESTRATOR_ICON;
  const byName = prefixIcon(s.name, map);
  if (byName) return byName;
  const icons = new Set(spaceDirs(s, ps).map((d) => repoIcon(repoOf(d), map)));
  return icons.size === 1 ? [...icons][0] : null;
}

// What a stored color name looks like on an avatar: one strong color per hue, light and dark alike, in the order new
// spaces get them.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

export function spaceColor(t, s, colors = shared("space.colors") ?? {}) {
  const c = colors[s?.id] ?? "ansi6";
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
}

// Space colors, kept by space id in shared "space.colors": a theme
// color name ("ansi6") or a picked #rrggbb. A space seen without one gets
// the theme color fewest spaces use, once, so adding or renaming spaces moves nothing.
export function keepSpaceColors(all) {
  const saved = shared("space.colors") ?? {}, ids = new Set(all.map((s) => s.id));
  const kept = Object.fromEntries(Object.entries(saved).filter(([id]) => ids.has(id)));
  let changed = Object.keys(kept).length !== Object.keys(saved).length;
  for (const s of all) {
    if (kept[s.id] || s.name === "~") continue;
    const uses = (c) => Object.values(kept).filter((v) => v === c).length;
    kept[s.id] = Object.keys(MARK).reduce((best, c) => (uses(c) < uses(best) ? c : best));
    changed = true;
  }
  if (changed) setShared("space.colors", kept);
  return kept;
}

export function spaceAvatar(icon, name, fill) {
  if (icon) return image(icon).w(18).h(18).flex_none().rounded(5);
  return h_flex().size(18).flex_none().rounded(5).bg(fill()).items_center().justify_center()
    .text_size(10.5).font_bold().text_color("#ffffff").child([...(name ?? "")][0]?.toUpperCase() ?? "?");
}
