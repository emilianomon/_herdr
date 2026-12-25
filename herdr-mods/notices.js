// _herdr: the Notifications list (herdr-dev skill, references/system.md, NOTIFICATIONS LIST). Shared "herdr-notices.list" =
// [{ terminal, tab, title, where, at, orc }], stored oldest first (shown in the order SORT picks), one item per terminal.
// tab-namer adds, drops and prunes items; herdr-notices shows them and drops a clicked one. Copied into tab-namer,
// herdr-notices, herdr-questions, herdr-feedbacks and space-notes by bin/tab-namer-install.sh.
// Each helper returns the list it got when nothing changes, so callers write the shared key only on a change.

import { overseerTerminal } from "./terminal-icon.js";

export const NOTICES = "herdr-notices.list";
// Shared display order (the heading's sort menu): "space" (default: the Spaces list order the user dragged, SPACE
// ORDER), "newest" or "oldest" first.
export const SORT = "herdr-notices.sort";
export const SORTS = [["space", "Space order"], ["newest", "Newest first"], ["oldest", "Oldest first"]];
export const sortMode = (value) => (SORTS.some(([key]) => key === value) ? value : "space");
const LINE = /^(Plan waiting|Plan approved|Answer needed|Finished): (.*)$/;
// AUTO-APPROVE PLANS: the title of a plan Herdr approved; its item stays while the agent works on.
export const APPROVED = "Plan approved";
// The sidebar switch (Spaces heading button, herdr-spaces keeps its own copy of the key): false = off, else on.
export const AUTO_PLANS = "herdr-plans.auto";
// Per-terminal opt-out (the pane header button, app-link keeps its own copy of the key): the terminal addresses whose plans
// are never approved automatically. Missing or empty = every terminal on (the default).
export const AUTO_PLANS_OFF = "herdr-plans.off";

// The opt-out list as a Set of terminal addresses (anything else in the value is ignored).
export function planOffSet(value) {
  return new Set(Array.isArray(value) ? value.filter((a) => typeof a === "string" && a) : []);
}

// REVIEW THE PLAN FIRST (AGENTS.md): bin/session.py plans-off leaves one request file per terminal, named after its
// address, in data/tab-namer/plans-off; the addresses an `ls` of that dir lists (anything else ignored).
export const PLAN_OFF_ADDRESS = /^t[0-9a-z]{1,16}$/;
export function planOffRequests(stdout) {
  return [...new Set(String(stdout ?? "").split("\n").map((n) => n.trim()).filter((n) => PLAN_OFF_ADDRESS.test(n)))];
}

export function noticeList(value) {
  return Array.isArray(value) ? value.filter((n) => typeof n?.terminal === "string") : [];
}

// bin/agent-notify.py prints "<title>: <where>" when it sent a notification.
export function parseNotice(stdout) {
  const m = LINE.exec(String(stdout ?? "").trim());
  return m ? { title: m[1], where: m[2] } : null;
}

export function addNotice(list, item) {
  return [...list.filter((n) => n.terminal !== item.terminal), item];
}

export function dropNotices(list, gone) {
  const next = list.filter((n) => !gone(n));
  return next.length === list.length ? list : next;
}

export const dropNotice = (list, terminal) => dropNotices(list, (n) => n.terminal === terminal);

export const seenNotice = (list, { terminal, tab }, tabOf = (n) => n.tab) =>
  dropNotices(list, (n) => n.terminal === terminal || Boolean(tab && tabOf(n) === tab));

// The list as shown (Cmd+Shift+N opens its first item): "oldest" = the stored order; "newest" = reversed; "space" =
// by the place of the item's terminal in the Spaces list (`place(item)` = [space index, tab index], null when unknown;
// noticePlace), then newest first; items with no place last, newest first.
export function shownNotices(list, mode, place = () => null) {
  const sort = sortMode(mode);
  if (sort === "oldest") return list;
  const newest = [...list].reverse();
  if (sort === "newest") return newest;
  const at = new Map(newest.map((n) => [n, place(n)]));
  const rank = (n) => at.get(n) ?? [Infinity, Infinity];
  const cmp = (x, y) => (x === y ? 0 : x < y ? -1 : 1);
  return newest.map((n, i) => [n, i]).sort(([a, i], [b, j]) => cmp(rank(a)[0], rank(b)[0]) || cmp(rank(a)[1], rank(b)[1]) || i - j).map(([n]) => n);
}

// `place` for shownNotices: the item's live tab (its terminal's pane), else the stored one, as [space index, tab index]
// in Herdr's order (= the Spaces list order that tab-namer keeps).
export function noticePlace(spaceList, paneList) {
  const tabAt = new Map();
  spaceList.forEach((s, i) => (s.tabs ?? []).forEach((c, j) => tabAt.set(c.id, [i, j])));
  const liveTab = new Map();
  for (const p of paneList) if (p.terminal && !liveTab.has(p.terminal)) liveTab.set(p.terminal, p.tab);
  return (n) => tabAt.get(liveTab.get(n.terminal)) ?? tabAt.get(n.tab) ?? null;
}

// A click on an item (or Cmd+Shift+N on the top): show its terminal's pane, else the agent (a sub-agent without a pane).
// With `spaceList` and `setShared`, the Spaces list then shows that terminal's row (a folded space stays folded, the keys go
// on from it: herdr-spaces "reveal").
export function openNotice(run, paneList, item, spaceList = null, setShared = null) {
  if (item.terminal === overseerTerminal()) { run("herdr-tabs.show-overseer"); return; } // shown only in the Notes view
  const pane = paneList.find((p) => p.terminal === item.terminal);
  if (!pane) { run("agent.focus", { terminal: item.terminal }); return; }
  run("pane.focus", { pane: pane.pane });
  const space = spaceList?.find((s) => (s.tabs ?? []).some((t) => t.id === pane.tab));
  if (space && setShared) {
    setShared("herdr-spaces.reveal", { space: space.id });
    run("herdr-spaces.reveal");
  }
}
