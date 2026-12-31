// QUESTIONS FEED (_herdr; spec: herdr-dev skill, references/panels.md): the pure parts of the
// Questions dialog (mod herdr-questions): the open flag, the task groups and their order, the keyboard rows of a widget
// and the answer it sends. No "herdr" import: bin/../herdr-mods/check-questions.cjs runs it as is. Copied into
// herdr-questions and herdr-tabs by bin/tab-namer-install.sh.

export const OPEN = "herdr-questions.open"; // { overlay, seen }: the dialog refreshes it every BEAT_MS while open
export const BEAT_MS = 15000, FRESH_MS = 45000;
export const questionsOpen = (flag, now = Date.now()) => (flag && typeof flag.seen === "number" && now - flag.seen < FRESH_MS ? flag : null);

// The Questions dialog (herdr-tabs, PANEL VIEWS: Cmd+Shift+E, the Questions button, Cmd+Shift+P): open it, or close it when it is open. `api`: { shared, setShared, openOverlay,
// closeOverlay, box } (box: the overlay size, fitDialog() or the phone's full window).
export function toggleQuestions(api, key = OPEN, mod = "herdr-questions") {
  const flag = questionsOpen(api.shared(key));
  if (flag) {
    api.setShared(key, null);
    if (flag.overlay) api.closeOverlay(flag.overlay);
    return false;
  }
  const overlay = api.openOverlay({ mod, kind: "dialog", modal: true, ...api.box });
  api.setShared(key, { overlay: overlay ?? null, seen: Date.now() }); // open at once: a quick second press closes it
  return true;
}

// Widget order inside a group: questions first, then question sets (QUESTION SETS: an Orchestrator's relayed questions
// beyond its question tool), permissions, plans, other dialogs, unread screens. No reply widget: a question asked only
// in reply text is no proposed question (QUESTIONS ONLY IN THE QUESTION TOOL).
export const KINDS = ["question", "set", "permission", "plan", "dialog", "fallback"];
export const KIND_LABEL = { question: "Question", set: "Question set", permission: "Permission", plan: "Plan", dialog: "Dialog", fallback: "Waiting" };

// The header chip of a question: "<agent> · <header>" for a set's question that names its agent, else its header.
export const questionChip = (q) => [q?.agent, q?.header].filter(Boolean).join(" · ");
const kindRank = (k) => (KINDS.includes(k) ? KINDS.indexOf(k) : KINDS.length);

export const spaceOf = (item) => String(item?.where ?? "").split(" / ")[0] || String(item?.terminal ?? "");
export const tabOf = (item) => String(item?.where ?? "").split(" / ").slice(1).join(" / ");

// The groups of the feed, one per task space: [{ key, name, space (id or null), orc, priority, items }].
// `spaceIdOf(item)`: the id of the space that holds the item's terminal (null when unknown); `priorities`: Map space id ->
// 1..5 (SPACE PRIORITIES). Order (prioritized tasks before unprioritized ones): P1 ... P5, then
// no priority; inside a priority the groups with an Orchestrator item first, then the oldest waiting item first, then
// the name. Inside a group: Orchestrator items first, then KINDS, then the oldest. `head` (FIRST STAYS FIRST, keepHead):
// that item, when there, goes first with its group; everything else keeps this order below it. A list of ids: the last is
// that item, the ones before it stay above it in this order; one of another space goes there without its group (a group
// of its own, key `held:<id>`), so nothing new of that space comes above the last. `later` (LATER, normLater):
// the items sent to the end of the queue leave their group and come after every group, in the order they were sent
// back (`at`), each run of one space as a group of its own (key `later:<n>:<key>`, `later: true`, its space's priority);
// a sent-back head is no head.
export function groupItems(items, spaceIdOf = () => null, priorities = new Map(), head = null, later = {}) {
  const groups = new Map(), back = [];
  const at = (i) => (Number.isFinite(i.at) && i.at > 0 ? i.at : Infinity);
  const meta = (g) => {
    g.orc = g.items.some((i) => i.orc);
    g.priority = (g.space && priorities.get(g.space)) || 6;
    g.oldest = Math.min(...g.items.map(at));
    return g;
  };
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.id !== "string") continue;
    const space = spaceIdOf(item) ?? null, name = spaceOf(item);
    const key = space ?? `name:${name}`;
    const lt = later?.[item.id];
    if (lt && Number.isFinite(lt.at)) { back.push({ item, key, name, space, at: lt.at }); continue; }
    if (!groups.has(key)) groups.set(key, { key, name, space, items: [] });
    groups.get(key).items.push(item);
  }
  const out = [...groups.values()].map((g) => {
    g.items.sort((a, b) => Number(Boolean(b.orc)) - Number(Boolean(a.orc)) || kindRank(a.kind) - kindRank(b.kind) || at(a) - at(b));
    return meta(g);
  });
  out.sort((a, b) => a.priority - b.priority || Number(b.orc) - Number(a.orc) || a.oldest - b.oldest || a.name.localeCompare(b.name));
  let top = null, from = null; // the first group so far, and the group its items are from
  for (const id of [head ?? []].flat().reverse()) {
    const g = out.find((x) => x.items.some((i) => i.id === id));
    if (!g) continue;
    const [item] = g.items.splice(g.items.findIndex((i) => i.id === id), 1);
    if (g === from) { top.items.unshift(item); continue; }
    if (top) { top = { ...g, key: `held:${id}`, items: [item] }; out.unshift(top); }
    else { top = g; g.items.unshift(item); out.unshift(...out.splice(out.indexOf(g), 1)); }
    from = g;
  }
  for (let k = out.length - 1; k >= 0; k--) if (!out[k].items.length) out.splice(k, 1);
  back.sort((a, b) => a.at - b.at || a.item.id.localeCompare(b.item.id));
  let last = null;
  for (const b of back) {
    if (last?.base === b.key) { last.items.push(b.item); continue; }
    last = { key: `later:${out.length}:${b.key}`, base: b.key, name: b.name, space: b.space, later: true, items: [b.item] };
    out.push(last);
  }
  for (const g of out) if (g.later) { meta(g); delete g.base; }
  return out;
}

// FIRST STAYS FIRST (it stays first until it leaves the feed, and the new questions keep the normal order below it).
// The feed head after a scan: `head` while it is still in `flat` (the normal order, no head); else the first item of
// the previous order when the cursor sits on it, it is still there and the normal order puts a new item above it; else
// none. `sending` (Set of ids): items whose answer is being sent; an item with only such ones above it is a first one
// too, and takes over from a head being sent.
// `placed` (Set of ids): items whose space is known only now, which count as new.
export function keepHead(head, flat, cursor, oldOrder = [], sending = new Set(), placed = new Set()) {
  const ids = (flat ?? []).map((i) => i.id);
  const held = head && ids.includes(head) ? head : null;
  if (held && !sending.has(held)) return held;
  const first = cursor?.item, at = oldOrder.indexOf(first);
  if (at < 0 || !ids.includes(first) || oldOrder.slice(0, at).some((id) => !sending.has(id))) return held;
  return ids.slice(0, ids.indexOf(first)).some((id) => placed.has(id) || !oldOrder.includes(id)) ? first : held; // a new item above it
}

export const flatItems = (groups) => groups.flatMap((g) => g.items);

// PRIORITY FILTER: the badges All, P1 ... P5, No priority over the feed. Shared FILTER = the
// picked priorities (1..5, 6 = no priority, as groupItems gives a group without one); empty = All. Several at once
// (the user's choice); picking every one is All.
export const FILTER = "herdr-questions.filter";
export const PRIORITY_KEYS = [1, 2, 3, 4, 5, 6];
export const normFilter = (v) => (Array.isArray(v)
  ? [...new Set(v.filter((p) => Number.isInteger(p) && p >= 1 && p <= 6))].sort((a, b) => a - b) : []);
export function toggleFilter(filter, p) {
  if (p === "all") return [];
  const now = normFilter(filter);
  const next = now.includes(p) ? now.filter((x) => x !== p) : normFilter([...now, p]);
  return next.length === PRIORITY_KEYS.length ? [] : next;
}
// Items per priority over the whole feed: { all, 1: n, ..., 6: n }.
export function priorityCounts(groups) {
  const out = { all: 0 };
  for (const p of PRIORITY_KEYS) out[p] = 0;
  for (const g of groups ?? []) {
    const n = (g.items ?? []).length, p = PRIORITY_KEYS.includes(g.priority) ? g.priority : 6;
    out[p] += n;
    out.all += n;
  }
  return out;
}
export function filterGroups(groups, filter) {
  const f = normFilter(filter);
  return f.length ? (groups ?? []).filter((g) => f.includes(PRIORITY_KEYS.includes(g.priority) ? g.priority : 6)) : (groups ?? []);
}

// The keyboard rows of one question: its options, then "other" (free text) when it takes one, then "next" (a
// multi-select's confirm row), then "back" (ONE QUESTION AT A TIME: "Previous") when it is not the item's first
// question (`qi` > 0). A question with no options and free text (a reply) has the "other" row only.
export function rowsOf(q, qi = 0) {
  const rows = (q?.options ?? []).map((_, i) => ({ kind: "option", index: i }));
  if (q?.other) rows.push({ kind: "other" });
  if (q?.multi) rows.push({ kind: "next" });
  if (qi > 0) rows.push({ kind: "back" });
  return rows;
}

// ONE QUESTION AT A TIME: a card shows one question. The shown one: the cursor's
// question when the cursor is on the item, else its first unanswered question, else its last.
export function stepOf(item, draft, cur) {
  const n = item?.questions?.length ?? 0;
  if (n <= 1) return 0;
  if (cur && cur.item === item.id && Number.isInteger(cur.q)) return Math.max(0, Math.min(cur.q, n - 1));
  for (let k = 0; k < n; k++) if (!answered(draft?.[k])) return k;
  return n - 1;
}

// UNSENT ANSWERS KEPT: the drafts of every widget live in shared DRAFTS (saved on disk with the shared state, read by
// every copy: panel and dialog) = { [slot]: { terminal, kind, id, questions, draft, at } }, one slot per terminal and
// kind group (draftSlot: an Orchestrator shows its question set and a dialog at once). Only a question set with another
// id (a re-published set) takes the answers of its questions with the same id, text and labels (carryDraft); a dialog
// keeps its answers only for its own id (plans, permissions and AskUserQuestion share headings and labels: a carry
// could send an old answer). Dropped when sent, when the terminal is gone, or after DRAFT_KEEP_MS.
export const DRAFTS = "herdr-questions.drafts";
export const DRAFT_KEEP_MS = 7 * 86400000;
const cleanAnswer = (a) => ({ pick: Array.isArray(a?.pick) ? a.pick.filter(Number.isInteger) : [], text: String(a?.text ?? "") });
const shapeOf = (q) => ({ id: q?.id ?? null, text: String(q?.text ?? ""), multi: Boolean(q?.multi),
  options: (q?.options ?? []).map((o) => ({ label: String(o?.label ?? "") })) });
export const draftSlot = (item) => `${item?.terminal ?? ""}|${item?.kind === "set" ? "set" : "dialog"}`;
export function loadDraft(store, item) {
  const e = store && typeof store === "object" ? store[draftSlot(item)] : null;
  const n = item?.questions?.length ?? 0;
  if (!e || !Array.isArray(e.draft)) return emptyDraft(item);
  if (e.id === item.id && e.draft.length === n) return e.draft.map(cleanAnswer);
  if (item.kind !== "set" || e.kind !== "set") return emptyDraft(item);
  return carryDraft(Array.isArray(e.questions) ? e.questions : [], e.draft.map(cleanAnswer), item.questions);
}
// A new store with the item's draft saved (an item with no answer left removes its entry).
export function saveDraft(store, item, draft, now = Date.now()) {
  const out = { ...(store && typeof store === "object" ? store : {}) };
  if (!item?.terminal) return out;
  const slot = draftSlot(item);
  if (!(draft ?? []).some((a) => answered(a) || String(a?.text ?? "") !== "")) { delete out[slot]; return out; }
  out[slot] = { terminal: item.terminal, kind: item.kind ?? "", id: item.id, questions: (item.questions ?? []).map(shapeOf),
    draft: draft.map(cleanAnswer), at: now };
  return out;
}
export function dropDraft(store, item) {
  const out = { ...(store && typeof store === "object" ? store : {}) };
  delete out[draftSlot(item)];
  return out;
}
// The store without entries of terminals that are gone (`live`: Set of live addresses; empty = unknown, nothing
// dropped for it) or older than DRAFT_KEEP_MS; the same object when nothing changed (no write).
export function pruneDrafts(store, live, now = Date.now()) {
  if (!store || typeof store !== "object") return {};
  let changed = false;
  const out = {};
  for (const [k, e] of Object.entries(store)) {
    const old = !e || !Number.isFinite(e.at) || now - e.at > DRAFT_KEEP_MS;
    const terminal = e?.terminal ?? String(k).split("|")[0];
    if (old || (live && live.size && !live.has(terminal))) { changed = true; continue; }
    out[k] = e;
  }
  return changed ? out : store;
}

// A question set's draft carried to its replacement (a re-published set, or the same set back after a scan that missed
// it): each answer goes to the new question with the same id, text and option labels; the others start empty.
export function carryDraft(oldQuestions, oldDraft, newQuestions) {
  const key = (q) => JSON.stringify([q?.id, q?.text, (q?.options ?? []).map((o) => o.label), Boolean(q?.multi)]);
  const was = new Map((oldQuestions ?? []).map((q, i) => [key(q), oldDraft?.[i]]));
  return (newQuestions ?? []).map((q) => {
    const a = was.get(key(q));
    return a ? { pick: [...(a.pick ?? [])], text: a.text ?? "" } : { pick: [], text: "" };
  });
}

// LATER (the end of the whole feed): shared LATER = { <item id>: { terminal, at, gone? } }, `at` the time it was sent
// back (groupItems puts those items last in that order). An entry goes when its item is sent from the feed (dropLater)
// or once its id is missing from the scans for LATER_GONE_MS (`gone`: the first scan that missed it; cleared when it is
// back), or after DRAFT_KEEP_MS (as the drafts: for entries no open copy pruned).
export const LATER = "herdr-questions.later";
export const LATER_GONE_MS = 60000;
export function normLater(v) {
  const out = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [id, e] of Object.entries(v)) if (e && typeof e === "object" && Number.isFinite(e.at)) out[id] = e;
  return out;
}
export function sendLater(store, item, now = Date.now()) {
  const out = normLater(store);
  if (typeof item?.id === "string") out[item.id] = { terminal: String(item.terminal ?? ""), at: now };
  return out;
}
export function dropLater(store, id) {
  const out = normLater(store);
  delete out[id];
  return out;
}
// The store after a scan with these item ids (Set); the same object when nothing changed (no write).
export function pruneLater(store, ids, now = Date.now()) {
  if (!store || typeof store !== "object") return {};
  let changed = false;
  const out = {};
  for (const [id, e] of Object.entries(store)) {
    if (!e || typeof e !== "object" || !Number.isFinite(e.at) || now - e.at > DRAFT_KEEP_MS) { changed = true; continue; }
    if (ids.has(id)) {
      if (e.gone != null) { const { gone, ...rest } = e; out[id] = rest; changed = true; } else out[id] = e;
    } else if (!Number.isFinite(e.gone)) { out[id] = { ...e, gone: now }; changed = true; }
    else if (now - e.gone > LATER_GONE_MS) changed = true;
    else out[id] = e;
  }
  return changed ? out : store;
}

// The draft of an item: one { pick: [...], text } per question.
export const emptyDraft = (item) => (item?.questions ?? []).map(() => ({ pick: [], text: "" }));
export const answered = (a) => Boolean(a && ((a.pick ?? []).length || String(a.text ?? "").trim()));

// The cursor: { item: id, q: question index, row: row index } over the flat item list. Up / down move one row through
// the shown question (ONE QUESTION AT A TIME) and go on into the next or previous item at its shown question (`step`:
// item -> its shown question index when the cursor arrives, stepOf with its draft); Tab / Shift+Tab jump items.
const noStep = () => 0;
export function moveCursor(items, cur, dir, step = noStep) {
  if (!items.length) return null;
  let ii = items.findIndex((i) => i.id === cur?.item);
  const at = (k) => Math.max(0, Math.min(step(items[k]) ?? 0, items[k].questions.length - 1));
  if (ii < 0) return { item: items[0].id, q: at(0), row: 0 };
  let q = Math.max(0, Math.min(cur.q ?? 0, items[ii].questions.length - 1)), row = (cur.row ?? 0) + dir;
  for (;;) {
    const n = rowsOf(items[ii].questions[q], q).length;
    if (row >= 0 && row < n) return { item: items[ii].id, q, row };
    if (row >= n) {
      if (ii + 1 < items.length) { ii += 1; q = at(ii); row = 0; continue; }
      return { item: items[ii].id, q, row: Math.max(0, n - 1) };
    }
    if (ii > 0) { ii -= 1; q = at(ii); row = rowsOf(items[ii].questions[q], q).length - 1; continue; }
    return { item: items[ii].id, q, row: 0 };
  }
}

export function jumpItem(items, cur, dir, step = noStep) {
  if (!items.length) return null;
  const ii = items.findIndex((i) => i.id === cur?.item);
  const next = ii < 0 ? 0 : (ii + dir + items.length) % items.length;
  return { item: items[next].id, q: Math.max(0, Math.min(step(items[next]) ?? 0, items[next].questions.length - 1)), row: 0 };
}

// A cursor still on the feed after a rescan: the same item when it is there (its row clamped), else the item that took
// its place in the order, else the first. A moved cursor sits on no row (row -1): an Enter or digit meant for the gone
// item must not answer the one that took its place (the first key only puts the cursor on a row).
export function keepCursor(items, cur, oldOrder = [], step = noStep) {
  if (!items.length) return null;
  const item = items.find((i) => i.id === cur?.item);
  if (item) {
    const q = Math.max(0, Math.min(cur.q ?? 0, item.questions.length - 1));
    return { item: item.id, q, row: Math.min(cur.row ?? 0, Math.max(0, rowsOf(item.questions[q], q).length - 1)) };
  }
  const was = oldOrder.indexOf(cur?.item);
  const next = was >= 0 ? items[Math.min(was, items.length - 1)] : items[0];
  return { item: next.id, q: Math.max(0, Math.min(step(next) ?? 0, next.questions.length - 1)), row: -1 };
}

// Enter (or a digit, or Space on a multi-select option) on a row. Returns { draft, cursor, submit, edit }:
// submit = the item is complete and goes now; edit = focus the free text input of that question.
// Single select: Enter picks and goes on. Multi select: Enter / Space toggle; Enter on "next" goes on (it needs a pick
// or text). "other": Enter starts typing; the input's own Enter calls `confirmText`. "back": the previous question, on
// its picked option (else its first row); nothing is sent.
export function pressRow(item, draft, cur, toggleOnly = false) {
  const d = draft.map((a) => ({ pick: [...(a.pick ?? [])], text: a.text ?? "" }));
  const q = item.questions[cur.q], row = rowsOf(q, cur.q)[cur.row];
  if (!row) return { draft: d, cursor: cur, submit: false };
  if (row.kind === "back") {
    if (toggleOnly) return { draft: d, cursor: cur, submit: false };
    const p = cur.q - 1, picked = d[p]?.pick?.[0];
    return { draft: d, cursor: { item: item.id, q: p, row: Number.isInteger(picked) ? picked : 0 }, submit: false };
  }
  if (row.kind === "other") return { draft: d, cursor: cur, submit: false, edit: true };
  if (row.kind === "option" && q.multi) {
    const p = d[cur.q].pick, at = p.indexOf(row.index);
    if (at >= 0) p.splice(at, 1); else p.push(row.index);
    p.sort((a, b) => a - b);
    return { draft: d, cursor: cur, submit: false };
  }
  if (toggleOnly) return { draft: d, cursor: cur, submit: false };
  if (row.kind === "option") d[cur.q] = { pick: [row.index], text: "" };
  if (!answered(d[cur.q])) return { draft: d, cursor: cur, submit: false };
  return advance(item, d, cur);
}

// The free text of a question confirmed (its input's Enter): kept in the draft, then on as pressRow does.
export function confirmText(item, draft, cur, text) {
  const d = draft.map((a) => ({ pick: [...(a.pick ?? [])], text: a.text ?? "" }));
  d[cur.q].text = String(text ?? "");
  if (!item.questions[cur.q].multi) d[cur.q].pick = [];
  if (!answered(d[cur.q])) return { draft: d, cursor: cur, submit: false };
  return advance(item, d, cur);
}

// The free text area (several lines): whether the cursor at UTF-16 offset `at` is on its first line (dir < 0) or its last
// line (dir > 0), so Up / Down leave the field there and move inside the text elsewhere.
export function edgeLine(text, at, dir) {
  const s = String(text ?? ""), i = Math.max(0, Math.min(Number(at) || 0, s.length));
  return dir < 0 ? !s.slice(0, i).includes("\n") : !s.slice(i).includes("\n");
}

// The text as it was before the text area's Enter: `prev` is the value before its last change (that Enter's new line,
// which also replaced a selection). When `cur` is `prev` with one span turned into the new line at the cursor, `prev`
// comes back whole (a selected word is not lost); otherwise only that new line (and the indent after it) is taken out.
export function textBeforeEnter(prev, cur, at) {
  const p = String(prev ?? ""), s = String(cur ?? ""), i = Math.max(0, Math.min(Number(at) || 0, s.length));
  const m = /\n[ \t]*$/.exec(s.slice(0, i));
  if (!m) return s;
  const head = s.slice(0, m.index), tail = s.slice(i);
  return p.length >= head.length + tail.length && p.startsWith(head) && p.endsWith(tail) ? p : head + tail;
}

// After a question got its answer: the next unanswered question, else submit when every question has one.
function advance(item, d, cur) {
  const n = item.questions.length;
  for (let k = 1; k <= n; k++) {
    const q = (cur.q + k) % n;
    if (!answered(d[q])) return { draft: d, cursor: { item: item.id, q, row: 0 }, submit: false };
  }
  return { draft: d, cursor: cur, submit: true };
}

// The JSON the answer command takes (bin/questions.py answer --answer).
export const answerJson = (draft) => JSON.stringify({ answers: draft.map((a) => (String(a.text ?? "").trim()
  ? { pick: a.pick ?? [], text: String(a.text).trim() } : { pick: a.pick ?? [] })) });

// The age of an item: "now", "4m", "2h", "3d".
export function age(at, now = Date.now()) {
  if (!Number.isFinite(at) || at <= 0) return "";
  const m = Math.max(0, Math.round((now - at) / 60000));
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}
