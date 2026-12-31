// _herdr: the Notifications list (herdr-dev skill, references/system.md, NOTIFICATIONS LIST). Shared "herdr-notices.list" =
// [{ terminal, tab, title, where, at, orc, blocked }], stored oldest first (shown in the order SORT picks), one item per
// terminal. Only what waits on the user goes in (waitsOnUser), and it stays until it is answered. blocked: the agent waits
// in a dialog; false = its turn ended (a question in its reply), and that row has an x. tab-namer adds and prunes items;
// herdr-notices shows them and drops one on its x. Copied into tab-namer, herdr-notices, herdr-questions,
// herdr-feedbacks and space-notes by bin/tab-namer-install.sh.
// Each helper returns the list it got when nothing changes, so callers write the shared key only on a change.

import { overseerTerminal } from "./terminal-icon.js";

export const NOTICES = "herdr-notices.list";
// Shared display order (the heading's sort menu): "space" (default: the Spaces list order the user dragged, SPACE
// ORDER), "newest" or "oldest" first.
export const SORT = "herdr-notices.sort";
export const SORTS = [["space", "Space order"], ["newest", "Newest first"], ["oldest", "Oldest first"]];
export const sortMode = (value) => (SORTS.some(([key]) => key === value) ? value : "space");
const LINE = /^(skip )?(Plan waiting|Plan approved|Answer needed|Finished): (.*)$/;
// AUTO-APPROVE PLANS: the title of a plan Herdr approved (a macOS notification only).
export const APPROVED = "Plan approved";
// The kinds the list holds: "Plan approved" and "Finished" are macOS notifications only.
const WAITING = new Set(["Plan waiting", "Answer needed"]);
export const waitsOnUser = (notice) => WAITING.has(notice?.title);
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
// address, in data/tab-namer/plans-off (any other name is ignored).
export const PLAN_OFF_ADDRESS = /^t[0-9a-z]{1,16}$/;

export function noticeList(value) {
  return Array.isArray(value) ? value.filter((n) => typeof n?.terminal === "string") : [];
}

// bin/agent-notify.py prints "<title>: <where>" when it sent a notification, "skip <title>: <where>" when it sent none
// (the terminal is on screen, or --quiet).
export function parseNotice(stdout) {
  const m = LINE.exec(String(stdout ?? "").trim());
  return m ? { title: m[2], where: m[3], sent: !m[1] } : null;
}

// The item goes in by its time: a dialog found when tab-namer starts can be older than the last item.
export function addNotice(list, item) {
  return [...list.filter((n) => n.terminal !== item.terminal), item].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

export function dropNotices(list, gone) {
  const next = list.filter((n) => !gone(n));
  return next.length === list.length ? list : next;
}

export const dropNotice = (list, terminal) => dropNotices(list, (n) => n.terminal === terminal);

// The list as shown (Cmd+Shift+N walks it, nextNotice): "oldest" = the stored order; "newest" = reversed; "space" =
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

// Cmd+Shift+N: the first shown item it has not opened yet (`opened`, a Set kept by the caller), never the terminal the user
// is on (`here`) while there is another one; after the last one it starts over. Items stay in the list, so a press must
// remember them; a new question of a terminal has its own time and counts as not opened.
export function nextNotice(shown, opened, here) {
  const key = (n) => `${n.terminal}|${n.at}`;
  const others = shown.filter((n) => n.terminal !== here);
  let next = others.find((n) => !opened.has(key(n)));
  if (!next) {
    opened.clear();
    next = others[0] ?? shown[0];
  }
  if (next) opened.add(key(next));
  return next ?? null;
}

// A click on an item (or Cmd+Shift+N): show its terminal's pane, else the agent (a sub-agent without a pane).
// The Spaces list then shows that terminal's row (a folded space stays folded, the keys go on from it: herdr-spaces "reveal").
export function openNotice(run, paneList, item) {
  if (item.terminal === overseerTerminal()) { run("herdr-tabs.show-overseer"); return; } // shown only in the Notes view
  const pane = paneList.find((p) => p.terminal === item.terminal);
  if (!pane) { run("agent.focus", { terminal: item.terminal }); return; }
  run("pane.focus", { pane: pane.pane });
  run("herdr-spaces.reveal");
}
