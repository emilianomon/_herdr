// Pinned tabs and every UI close (_herdr). Copied into herdr-tabs, tab-namer, herdr-spaces, app-link, herdr-picker and
// herdr-menu by bin/tab-namer-install.sh.
// A pinned tab stays at the start of its space's tab list, shows a pin in place of its close X,
// and asks before it closes (X, the tab menu's Close, Cmd+W on its last pane via tab-namer.close-tab).
// State: shared "herdr-tabs.pinned" = { "<tab id>": "<space id>" } (kept in shared.json).
// Every local space: pinned tabs first (tab-namer keeps them there); the other tabs keep the order the user (or
// bin/tab-order.py) gave them.
// TAB CLOSE FOCUS: closing the shown tab shows the last active tab (any space; tab-namer's
// tab history, most recent first) instead of core's next tab; tab-namer's track() covers the other closes.
// CLOSED TERMINALS: every close from the UI (closeTab, closePane, closeSpace) hands the
// terminals it closes to bin/closed.py, which parks them (their panes go, the programs keep running), records their
// sessions and screens, closes what is left, ends their whole process trees and lets Cmd+Shift+T
// (tab-namer.reopen-closed) reopen them. A mod's own terminal.park ends the terminal when its tab goes with it, so the
// park runs in the script (herdr-app do waits for the core).
// ORCHESTRATOR CLOSE CONFIRM: a UI close of a tab, pane or space that holds an Orchestrator (a crowned terminal,
// isOrchestratorTerminal) asks first in the shipped "confirm" dialog (Enter confirms, Esc cancels). Scripted closes
// never come through here, so they never ask.
import { shared, setShared, run, openOverlay, spaces, panes, exec, hc } from "herdr";
import { HERDR_DIR } from "./config.js";
import { isOrchestratorTerminal } from "./terminal-icon.js";
import { refreshSettings } from "./settings.js"; // INTEGRATION CONTRACT: the Orchestrator folder isOrchestratorTerminal reads
import { fitDialog } from "./responsive.js"; // RESPONSIVE MODES + DIALOG MARGIN: the confirm dialogs fit the window in the dialog margin

export const KEY = "herdr-tabs.pinned";
export const pins = () => shared(KEY) ?? {};
export const isPinned = (id) => id in pins();
export const pinCount = (space) => (space?.tabs ?? []).filter((c) => isPinned(c.id)).length;

// SPACE PINS (ONLY PINNED ON TOP): only the pinned spaces come first in the
// Spaces list, above its divider, "_" spaces included only when pinned (the user pins them in herdr-spaces; tab-namer
// keeps the order). State: shared "herdr-spaces.pinned" = { "<space id>": "<space name>" }; the name finds the space
// again after a restore gives it a new id (respacePins re-keys it).
export const SPACE_KEY = "herdr-spaces.pinned";
const spacePinMap = () => shared(SPACE_KEY) ?? {};
// The ids of the pinned spaces among `all`: by id, else by the name of a pin whose id is gone.
export function spacePins(all = spaces()) {
  const map = spacePinMap();
  const ids = new Set(all.map((s) => s.id));
  const names = new Set(Object.entries(map).filter(([id]) => !ids.has(id)).map(([, name]) => name));
  return new Set(all.filter((s) => s.id in map || (s.name && names.has(s.name))).map((s) => s.id));
}
export function setSpacePin(space, on) {
  const map = { ...spacePinMap() };
  for (const [id, name] of Object.entries(map)) if (id === space.id || (!on && name === space.name)) delete map[id];
  if (on) map[space.id] = space.name ?? "";
  setShared(SPACE_KEY, map);
}
// The pin map with each pinned space under its current id and name (null: nothing to change). A pin whose space is
// not open stays (a restore brings it back).
export function respacePins(all = spaces()) {
  const map = spacePinMap();
  const pinned = spacePins(all);
  const next = {};
  for (const s of all) if (pinned.has(s.id)) next[s.id] = s.name ?? "";
  const open = new Set(Object.values(next));
  for (const [id, name] of Object.entries(map)) if (!(id in next) && !all.some((s) => s.id === id) && !open.has(name)) next[id] = name;
  // Same pins in another key order: nothing to write (a write redraws every mod).
  const same = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
  return same(next, map) ? null : next;
}

// SPACE PRIORITIES: a right-click on a space row sets its priority, P1 to P5 (herdr-menu);
// below the pinned spaces the Spaces list groups the spaces P1, P2, ... P5, then the ones with no priority (herdr-spaces
// draws a header per group; tab-namer keeps the order). A drag into another group gives the space that group's priority
// ("No priority" clears it). State: shared "herdr-spaces.priority" = { "<space id>": { name, p } }, p 1..5; the name
// finds the space again after a restore gives it a new id (respacePriorities re-keys it).
export const PRIORITY_KEY = "herdr-spaces.priority";
export const PRIORITIES = [1, 2, 3, 4, 5];
export const NO_PRIORITY = 6; // the group after P5
const validPriority = (p) => Number.isInteger(p) && p >= 1 && p <= 5;
const priorityMap = () => {
  const value = shared(PRIORITY_KEY);
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, e]) => e && typeof e.name === "string" && validPriority(e.p)));
};
// The priority (1..5) of each open space that has one: by id, else by the name of an entry whose id is gone.
export function spacePriorities(all = spaces()) {
  const map = priorityMap();
  const ids = new Set(all.map((s) => s.id));
  const byName = new Map();
  for (const [id, e] of Object.entries(map)) if (!ids.has(id) && e.name && !byName.has(e.name)) byName.set(e.name, e.p);
  const out = new Map();
  for (const s of all) {
    if (s.id in map) out.set(s.id, map[s.id].p);
    else if (s.name && byName.has(s.name)) out.set(s.id, byName.get(s.name));
  }
  return out;
}
// Set (p 1..5) or clear (p null) the priority of a space; entries of the same name go too (a restore's old id).
export function setSpacePriority(space, p, all = spaces()) {
  const map = { ...priorityMap() };
  // The same name drops only an entry whose space is not open (an old id from before a restore), never another open
  // space's own entry.
  const open = new Set(all.map((s) => s.id));
  for (const [id, e] of Object.entries(map)) if (id === space.id || (e.name === space.name && !open.has(id))) delete map[id];
  if (validPriority(p)) map[space.id] = { name: space.name ?? "", p };
  setShared(PRIORITY_KEY, map);
}
// The priority map with each open space under its current id and name (null: nothing to change). An entry whose space
// is not open stays (a restore brings it back).
export function respacePriorities(all = spaces()) {
  const map = priorityMap();
  const prio = spacePriorities(all);
  const next = {};
  for (const s of all) if (prio.has(s.id)) next[s.id] = { name: s.name ?? "", p: prio.get(s.id) };
  const open = new Set(Object.values(next).map((e) => e.name));
  for (const [id, e] of Object.entries(map)) if (!(id in next) && !all.some((s) => s.id === id) && !open.has(e.name)) next[id] = e;
  const key = (m) => JSON.stringify(Object.entries(m).map(([id, e]) => [id, e.name, e.p]).sort());
  const raw = shared(PRIORITY_KEY);
  const rawCount = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw).length : raw == null ? 0 : -1;
  // Same entries, nothing invalid stored: nothing to write (a write redraws every mod).
  return key(next) === key(map) && rawCount === Object.keys(map).length ? null : next;
}
// The list group of a space: 0 pinned (above the divider), 1..5 its priority, NO_PRIORITY none.
export const spaceGroup = (s, pinned, prio) => (pinned.has(s.id) ? 0 : prio.get(s.id) ?? NO_PRIORITY);

// SPACE ACTIVITY ORDER: inside each group below the pin divider (P1 ... P5, no priority) the
// spaces with an agent loading now (`working`) come first, the latest loading start first ("active loading supersedes
// the last stop"); then the spaces by their latest "loading stop" (an agent of the space leaving `working`), newest
// first; spaces with no stop follow in the dragged order (SPACE ORDER). tab-namer records the stops (alerts; a space with
// no entry yet takes the time its agents last changed state, AgentInfo.since) and keeps the order. State: shared
// "herdr-spaces.activity" = { "<space id>": { name, at, seen } } (ms; seen: last time the space was open, refreshed at
// most daily); the name finds the space again after a restore gives it a new id (respaceActivity re-keys it); an entry
// whose space has been gone 30 days is dropped. Local spaces only: a remote space (`machine`) never takes an entry.
export const ACTIVITY_KEY = "herdr-spaces.activity";
const ACTIVITY_KEEP_MS = 30 * 86400000;
const activityMap = () => {
  const value = shared(ACTIVITY_KEY);
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, e]) => e && typeof e.name === "string" && Number.isFinite(e.at) && e.at > 0));
};
// The latest stop (ms) of each open local space that has one: by id, else by the name of an entry whose id is gone.
export function spaceActivity(all = spaces()) {
  all = all.filter((s) => !s.machine);
  const map = activityMap();
  const ids = new Set(all.map((s) => s.id));
  const byName = new Map();
  for (const [id, e] of Object.entries(map)) if (!ids.has(id) && e.name && e.at > (byName.get(e.name) ?? 0)) byName.set(e.name, e.at);
  const out = new Map();
  for (const s of all) {
    if (s.id in map) out.set(s.id, map[s.id].at);
    else if (s.name && byName.has(s.name)) out.set(s.id, byName.get(s.name));
  }
  return out;
}
// Record stops: `stops` = Map space id -> stop time (ms), one shared write; same-name entries of closed ids go.
export function markSpaceStops(stops, all = spaces(), now = Date.now()) {
  const byId = new Map(all.map((s) => [s.id, s]));
  const stopped = [...stops].map(([id, at]) => [byId.get(id), Number.isFinite(at) && at > 0 ? at : now]).filter(([s]) => s && !s.machine);
  if (!stopped.length) return;
  const map = { ...activityMap() };
  for (const [s, at] of stopped) {
    for (const [id, e] of Object.entries(map)) if (id !== s.id && s.name && e.name === s.name && !byId.has(id)) delete map[id];
    map[s.id] = { name: s.name ?? "", at: Math.max(at, map[s.id]?.at ?? 0), seen: now }; // never back in time
  }
  setShared(ACTIVITY_KEY, map);
}
// The spaces with an agent loading now: Map space id -> its latest loading start (AgentInfo.since; 0 when unknown).
// `list`: the agents to count (tab-namer passes its Claude / Codex agents).
export function loadingSpaces(list) {
  const out = new Map();
  for (const a of list) if (a?.status === "working" && a.space) out.set(a.space, Math.max(out.get(a.space) ?? 0, Number(a.since) || 0));
  return out;
}
// The activity map with each open local space under its current id and name, `seen` refreshed (at most daily), entries
// whose space has been gone 30 days dropped (null: nothing to change, so no shared write and no redraw).
export function respaceActivity(all = spaces(), now = Date.now()) {
  const local = all.filter((s) => !s.machine);
  const map = activityMap();
  const at = spaceActivity(local);
  const seenOf = (e) => (Number.isFinite(e?.seen) ? e.seen : e?.at ?? 0);
  const next = {};
  for (const s of local) {
    if (!at.has(s.id)) continue;
    const seen = s.id in map ? seenOf(map[s.id]) : 0;
    next[s.id] = { name: s.name ?? "", at: at.get(s.id), seen: now - seen < SEEN_STEP_MS ? seen : now };
  }
  const open = new Set(Object.values(next).map((e) => e.name));
  const ids = new Set(all.map((s) => s.id));
  for (const [id, e] of Object.entries(map)) if (!(id in next) && !ids.has(id) && !open.has(e.name) && now - seenOf(e) < ACTIVITY_KEEP_MS) next[id] = e;
  const key = (m) => JSON.stringify(Object.entries(m).map(([id, e]) => [id, e.name, e.at, e.seen ?? null]).sort());
  const raw = shared(ACTIVITY_KEY);
  const rawCount = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw).length : raw == null ? 0 : -1;
  return key(next) === key(map) && rawCount === Object.keys(map).length ? null : next;
}

// SPACE ORDER: the Spaces list follows the order the user drags (herdr-spaces), inside its two
// groups (the pinned spaces above the divider, then the rest); tab-namer keeps it. State: shared
// "herdr-spaces.order" = [{ id, name, seen }] in list order (shared.json, on disk); the name finds a space again after a
// restore gives it a new id; an entry whose space has been gone for 30 days is dropped. A space with no entry (a new one)
// goes to the bottom of its group. bin/session.py saves the names in its snapshot and hands them back on a restore
// (data/tab-namer/space-order.json, adoptSpaceOrder).
export const ORDER_KEY = "herdr-spaces.order";
const ORDER_KEEP_MS = 30 * 86400000; // an entry whose space has been gone this long is dropped
const SEEN_STEP_MS = 86400000; // `seen` of an open space is written at most this often (once a day)
export const spaceOrderList = (value = shared(ORDER_KEY)) =>
  Array.isArray(value) ? value.filter((e) => typeof e?.id === "string" && typeof e?.name === "string") : [];
// Above the Spaces list divider: only the pinned spaces (`pinned`: spacePins()), "_" ones included only when pinned.
export const isTopSpace = (s, pinned) => pinned.has(s.id);

// The rank (entry index) of each open space with an entry: by id, else by the name of an entry whose id is gone.
export function spaceRanks(all = spaces(), list = spaceOrderList()) {
  const ids = new Set(all.map((s) => s.id));
  const ranks = new Map();
  const byName = new Map();
  list.forEach((e, i) => {
    if (ids.has(e.id)) { if (!ranks.has(e.id)) ranks.set(e.id, i); }
    else if (e.name && !byName.has(e.name)) byName.set(e.name, i);
  });
  for (const s of all) if (!ranks.has(s.id) && s.name && byName.has(s.name)) ranks.set(s.id, byName.get(s.name));
  return ranks;
}

// A drag's result: `ids` (open spaces, in their new order) first, then the entries of spaces that are not open.
export function setSpaceOrder(ids, all = spaces(), now = Date.now()) {
  const byId = new Map(all.map((s) => [s.id, s]));
  const open = ids.filter((id) => byId.has(id)).map((id) => ({ id, name: byId.get(id).name ?? "", seen: now }));
  const names = new Set(open.map((e) => e.name));
  const gone = spaceOrderList().filter((e) => !byId.has(e.id) && !names.has(e.name));
  setShared(ORDER_KEY, [...open, ...gone]);
}

// The order list with each open space under its current id and name, `seen` refreshed (at most daily), duplicates and
// entries gone for 30 days dropped (null: nothing to change, so no shared write and no redraw).
export function respaceOrder(all = spaces(), now = Date.now(), list = spaceOrderList()) {
  if (!list.length) return null;
  const ranks = spaceRanks(all, list);
  const slots = new Map();
  for (const s of all) if (ranks.has(s.id)) slots.set(ranks.get(s.id), [...(slots.get(ranks.get(s.id)) ?? []), s]);
  const openNames = new Set(all.map((s) => s.name).filter(Boolean));
  const openIds = new Set(all.map((s) => s.id));
  const next = [];
  list.forEach((e, i) => {
    const open = slots.get(i);
    const seen = Number(e.seen) || 0;
    if (open) for (const s of open) next.push({ id: s.id, name: s.name ?? "", seen: s.id === e.id && now - seen < SEEN_STEP_MS ? seen : now });
    else if (!openIds.has(e.id) && !openNames.has(e.name) && now - seen < ORDER_KEEP_MS) next.push(e);
  });
  return JSON.stringify(next) === JSON.stringify(list) ? null : next;
}

// A restore's handoff (bin/session.py): the saved order by name, used only when the shared order is empty (a fresh
// install or a reset shared.json). Returns the new list, or null when the shared order is kept.
export function adoptSpaceOrder(names, all = spaces(), now = Date.now(), list = spaceOrderList()) {
  if (list.length || !Array.isArray(names)) return null;
  const seenNames = new Set();
  const next = [];
  for (const name of names) {
    if (typeof name !== "string" || !name || seenNames.has(name)) continue;
    seenNames.add(name);
    next.push({ id: all.find((s) => s.name === name)?.id ?? "", name, seen: now });
  }
  return next.length ? next : null;
}

// Pin or unpin a tab and move it to the edge of the pinned group:
// pin -> the last pinned spot, unpin -> the first spot after the pinned tabs.
export function setPin(space, tabId, on) {
  const map = { ...pins() };
  const before = pinCount(space);
  if (on) map[tabId] = space.id;
  else delete map[tabId];
  setShared(KEY, map);
  run("tab.move", { id: tabId, index: on ? before + 1 : Math.max(1, before) });
}

const nameOf = (tabId) => {
  for (const s of spaces()) {
    const c = s.tabs.find((x) => x.id === tabId);
    if (c) return c.named ? `"${c.name}"` : `Tab ${c.index ?? c.name}`;
  }
  return "This tab";
};

// Show a tab: its space first when that is not the shown one.
export function focusTab(tabId, all = spaces()) {
  const space = all.find((s) => s.tabs.some((c) => c.id === tabId));
  if (!space) return false;
  try {
    if (!space.active) run("space.select", { id: space.id });
    run("tab.select", { id: tabId });
    return true;
  } catch (e) {
    console.log(`tab-pins: focus tab failed: ${e}`);
    return false;
  }
}

// The tab to show when tab `tabId` closes: the most recent other tab of `history` that still exists, only when
// `tabId` is the shown tab (closing a tab in the background moves no focus) and no Orchestrator alias view is shown
// there; null: core's pick stays.
export function closeTarget(tabId, history, all) {
  const space = all.find((s) => s.active);
  if (!space?.tabs.some((c) => c.id === tabId && c.active) || shared("herdr-tabs.alias")?.space === space.id) return null;
  const ids = new Set(all.flatMap((s) => s.tabs.map((c) => c.id)));
  return (history ?? []).find((id) => id !== tabId && ids.has(id)) ?? null;
}

// Is `tabId` the shown tab (herdr-tabs closes it through tab-namer, which holds the tab history)?
export const isShownTab = (tabId) => spaces().find((s) => s.active)?.tabs.find((c) => c.active)?.id === tabId;

// What a close ends: the space and, per tab, its terminals (mod panes have none). null: nothing to record (no
// terminal, or a space on another machine).
function closedEntry(kind, space, tabs, ps = panes()) {
  if (!space || space.machine) return null;
  const list = tabs.map((c) => ({
    id: c.id, name: c.name ?? "", named: !!c.named, index: c.index ?? null, pinned: isPinned(c.id),
    terminals: ps.filter((p) => p.tab === c.id && p.terminal).map((p) => p.terminal),
  })).filter((c) => c.terminals.length);
  return list.length ? { kind, space: { id: space.id, name: space.name ?? "", folder: space.folder ?? null }, tabs: list } : null;
}

// Terminals handed to bin/closed.py in the last seconds: a second close before their panes go sends nothing again.
const closing = new Map();
const CLOSING_MS = 10000;

// Start bin/closed.py record for the entry's terminals not already closing; if it fails (or cannot start), they end at
// once (hc kill: core closes their panes), so a close never leaves the tab open.
function recordClose(entry) {
  const now = Date.now();
  for (const [t, at] of closing) if (now - at > CLOSING_MS) closing.delete(t);
  entry.tabs = entry.tabs.map((c) => ({ ...c, terminals: c.terminals.filter((t) => !closing.has(t)) })).filter((c) => c.terminals.length);
  if (!entry.tabs.length) return;
  const addrs = entry.tabs.flatMap((c) => c.terminals);
  for (const t of addrs) closing.set(t, now);
  const kill = () => addrs.forEach((t) => hc(["kill", t]).catch(() => {}));
  exec("sh", ["-c", 'nohup sh -c \'python3 -B "$1" record "$2" || { h=$(command -v hc || echo "$HOME/.local/bin/hc"); shift 2; for t; do "$h" kill "$t"; done; }\' sh "$@" >/dev/null 2>&1 &',
    "sh", `${HERDR_DIR}/bin/closed.py`, JSON.stringify(entry), ...addrs])
    .then((r) => { if (r.code !== 0) kill(); })
    .catch(kill);
}

// Close a tab now (no pinned or Orchestrator ask). Terminals: bin/closed.py parks them and closes what is left of the tab (mod panes);
// no terminal: tab.close at once. With `history` (tab-namer), the shown tab's close shows the last active tab in the
// same UI turn (no blink). LAST TAB CLOSES ITS SPACE WITHOUT ASKING: `confirmed` skips core's
// "close space?" ask (closed.py sends it too).
export function closeTabNow(tabId, history = null) {
  const all = spaces();
  const target = history && closeTarget(tabId, history, all);
  const space = all.find((s) => s.tabs.some((c) => c.id === tabId));
  const entry = closedEntry("tab", space, space?.tabs.filter((c) => c.id === tabId) ?? []);
  if (entry) recordClose(entry);
  else run("tab.close", { id: tabId, confirmed: true });
  if (target) focusTab(target, all);
}

// ORCHESTRATOR CLOSE CONFIRM: does a pane of these tabs hold an Orchestrator?
function orcIn(tabIds, ps = panes()) {
  refreshSettings();
  return ps.some((p) => tabIds.has(p.tab) && isOrchestratorTerminal(p));
}

// Ask before a close in the shipped "confirm" dialog (Enter runs `command`, Esc cancels).
function confirmClose(title, detail, command) {
  openOverlay({ mod: "confirm", kind: "dialog", ...fitDialog(400, 170), props: { title, detail, command: { name: command } } });
}

// Close a tab; one that holds an Orchestrator asks first, a pinned one too unless `askPinned` is off (picker Ctrl+D).
// The confirm's OK runs tab-namer.close-pinned-<id> (closeTabNow).
export function closeTab(tabId, history = null, { askPinned = true } = {}) {
  const orc = orcIn(new Set([tabId]));
  if (!orc && !(askPinned && isPinned(tabId))) return closeTabNow(tabId, history);
  confirmClose(orc ? "Close Orchestrator?" : "Close pinned tab?",
    `${nameOf(tabId)} ${orc ? "holds an Orchestrator" : "is pinned"}. Closing it ends its terminals (Cmd+Shift+T reopens them).`,
    `tab-namer.close-pinned-${tabId}`);
}

// The tab of `pane` when that pane is the last one of its space (one tab, one pane), else null.
function lastPaneTab(pane, all = spaces(), ps = panes()) {
  const tabId = ps.find((p) => p.pane === pane)?.tab;
  const space = all.find((s) => s.tabs.some((c) => c.id === tabId));
  return space?.tabs.length === 1 && space.tabs[0].panes <= 1 ? space.tabs[0] : null;
}

// Close a pane (Cmd+W in a split tab, pane header X, Cmd+Shift+W, the pane menu). Core's pane.close asks before it
// closes a space, so a space's last pane closes its tab through closeTab instead (LAST TAB CLOSES ITS SPACE WITHOUT
// ASKING; there a pinned or Orchestrator tab still asks). An Orchestrator pane asks first (its OK runs
// tab-namer.close-orc-pane-<pane id>, closePaneNow); any other pane closes at once.
export function closePane(pane, history = null) {
  const tab = lastPaneTab(pane);
  if (tab) return closeTab(tab.id, history);
  const p = panes().find((x) => x.pane === pane);
  if (p && orcIn(new Set([p.tab]), [p])) {
    return confirmClose("Close Orchestrator?", "This pane is an Orchestrator. Closing it ends its terminal (Cmd+Shift+T reopens it).",
      `tab-namer.close-orc-pane-${pane}`);
  }
  closePaneNow(pane, history);
}

// Close a pane now (no ask). A terminal pane goes to bin/closed.py (parked, recorded); a mod pane closes. A space's
// last pane (a split may have closed while a confirm was open) closes its tab through closeTabNow.
export function closePaneNow(pane, history = null) {
  const tab = lastPaneTab(pane);
  if (tab) return closeTabNow(tab.id, history);
  const ps = panes();
  const p = ps.find((x) => x.pane === pane);
  const space = p && spaces().find((s) => s.tabs.some((c) => c.id === p.tab));
  const entry = space && p.terminal && closedEntry("pane", space, space.tabs.filter((c) => c.id === p.tab), [p]);
  if (entry) recordClose(entry);
  else run("pane.close", { pane });
}

// Close a space (its menu's Close): asks first (shipped "confirm" dialog, whose OK runs tab-namer.close-space-<id>).
export function closeSpace(spaceId) {
  const space = spaces().find((s) => s.id === spaceId);
  if (!space) return;
  const orc = orcIn(new Set(space.tabs.map((c) => c.id)));
  confirmClose("Close space?",
    `"${space.name}" and its ${space.tabs.length} tab(s) close${orc ? ", its Orchestrator too" : ""}; their terminals end (Cmd+Shift+T reopens them).`,
    `tab-namer.close-space-${spaceId}`);
}

// Close a space now: all its terminals as one entry (one Cmd+Shift+T brings the space back); bin/closed.py closes
// what is left of it.
export function closeSpaceNow(spaceId) {
  const space = spaces().find((s) => s.id === spaceId);
  if (!space) return;
  const entry = closedEntry("space", space, space.tabs);
  if (entry) recordClose(entry);
  else run("space.close", { id: spaceId, confirmed: true });
}

// A drag target index (1 = first) kept inside the dragged tab's group.
export function clampIndex(space, tabId, index) {
  const k = pinCount(space);
  return isPinned(tabId) ? Math.min(index, Math.max(1, k)) : Math.max(index, k + 1);
}

// The moves that put the pinned tabs (in their current order) at 1..k: [{ id, index }].
export function order(space) {
  const tabs = space?.tabs ?? [];
  const pinned = tabs.filter((c) => isPinned(c.id));
  if (pinned.every((c, i) => tabs[i]?.id === c.id)) return [];
  return pinned.map((c, i) => ({ id: c.id, index: i + 1 }));
}

// The map without tabs that are in no space any more (null: nothing to drop).
export function pruned() {
  const all = spaces();
  if (!all.length) return null;
  const ids = new Set(all.flatMap((s) => s.tabs.map((c) => c.id)));
  const map = pins();
  const kept = Object.fromEntries(Object.entries(map).filter(([id]) => ids.has(id)));
  return Object.keys(kept).length === Object.keys(map).length ? null : kept;
}
