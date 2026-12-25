// herdr-questions (_herdr, QUESTIONS FEED; spec: herdr-dev skill, references/panels.md): one
// dialog with every agent terminal that waits on the user, grouped by task space (prioritized spaces first, then the
// Orchestrators' questions first), each as a widget the keyboard answers. Each group header mirrors its Spaces list row:
// the project favicon (else the space's color square with its first letter), then the live space name. Opened and closed by Cmd+Shift+E (herdr-tabs.toggle-questions) and the Cmd+P action
// "Answer questions"; Esc or a press outside closes it.
// Data: bin/questions.py scan (every SCAN_MS while open; read-only): the meta models it reads (Claude AskUserQuestion,
// Codex request_user_input, plan approvals, tool permissions, other option dialogs, an unread screen as the fallback,
// an Orchestrator's question set: QUESTION SETS, answered as a whole and sent back to that Orchestrator; never a
// question asked only in reply text: QUESTIONS ONLY IN THE QUESTION TOOL) and who is shown (questions only of agents with
// no owner: QUESTION OWNERS, bin/owners.py). An answer: bin/questions.py answer, which reads the
// dialog again and refuses a changed one.
// Keys: Up / Down: rows (options, free text, a multi-select's Next) through every question and widget; Enter: pick and
// go on (the last answer sends the widget); Space: toggle a multi-select option; 1-9: pick that option; Tab /
// Shift+Tab: next / previous widget; Enter on the free text row: type in a text area (FREE TEXT AREA: Shift+Enter breaks
// the line, Up / Down leave it only from its first / last line), Enter sends, Esc leaves the field; Cmd+O: show
// the widget's terminal; L: send the widget to the end of the queue (LATER); Esc: close.
// PANEL VIEWS: a second copy lives in the side panel (panel-body child "questions",
// props.view "panel"; the PANEL OVERLAY card in medium and tablet): the same feed contained, scanned only while it shows
// (at once when it shows), no open flag, no Esc or outside close. Questions shows only contained: no expand button; the
// dialog stays for a phone and a layout with no panel child. The Questions button in the tab bar (herdr-tabs) opens it.
// FIRST STAYS FIRST (keepHead in questions.js): when a scan brings a question that would go above the selected first
// widget, that widget stays first (with its group) until it leaves the feed; only a widget the user selected (keys,
// click) counts, never the default cursor. ONE QUESTION AT A TIME: a widget shows one question ("k of N", a Previous
// row), the next comes after its answer, all go together after the last; UNSENT ANSWERS KEPT: drafts live in shared
// herdr-questions.drafts (on disk, every copy), dropped once sent or when the terminal is gone. PRIORITY FILTER: badges
// All, P1 ... P5, No priority under the header, with counts; several at once, kept in shared herdr-questions.filter for
// every copy; keys and FIRST STAYS FIRST work on the shown items only. LATER: a widget's Later button (or L) sends it
// to the end of the whole feed, in the order sent back; kept in shared herdr-questions.later for every copy until it is
// sent or leaves the feed (questions.js). CARD SUMMARIES: under its head row each card shows its terminal's hover-card
// summary (hover-summary.js), written without a hover for the cards shown. Source: _herdr/herdr-mods/herdr-questions,
// installed by bin/tab-namer-install.sh.
import { View, div, image } from "gpui-kit";
import { v_flex, h_flex, Textarea, TextareaState, ScrollHandle } from "gpui-base";
import { spaces, panes, terminals, run, theme, shared, setShared, exec, props, closeOverlay, window } from "herdr";
import { HERDR_DIR } from "./config.js";
import { terminalIcon, displayProgram } from "./terminal-icon.js";
import { spacePriorities } from "./tab-pins.js";
import { openNotice } from "./notices.js";
import { spaceIcon } from "./space-icon.js";
import { HoverSummaries } from "./hover-summary.js"; // CARD SUMMARIES
import { spinner, SpinPool, beginSpinners } from "./spinner.js"; // SENDING LAYER: the stepped spinner (spinner.js)
// PANEL VIEWS (responsive.js)
import { copyShown, panelRoot, panelCopyClose, panelCloseButton, closePanel, wantsFocus, focusLater } from "./responsive.js";
import { OPEN, BEAT_MS, questionsOpen, KIND_LABEL, questionChip, groupItems, keepHead, flatItems, rowsOf, answered, moveCursor, jumpItem,
  keepCursor, pressRow, confirmText, edgeLine, textBeforeEnter, answerJson, age, tabOf, spaceOf, FILTER, PRIORITY_KEYS, normFilter, toggleFilter, priorityCounts,
  filterGroups, stepOf, DRAFTS, draftSlot, loadDraft, saveDraft, dropDraft, pruneDrafts, LATER, normLater, sendLater, dropLater,
  pruneLater } from "./questions.js";

const SCAN_MS = 4000, PANEL_IDLE_SCAN_MS = 12000; // PANEL VIEWS: the contained copy without the keyboard scans slower
const ERROR_MS = 20000; // a refusal stays on its terminal's widget this long, also when its item id changed
const SCRIPT = `${HERDR_DIR}/bin/questions.py`;
const DETAIL_LINES = 14; // plan text and screens: the lines shown before "Show all"
const MOD = "herdr-questions";
const SENDING_DIM = "#0000008c"; // SENDING LAYER: about the dim Herdr draws behind a dialog (core does not expose it)
const parse = (text) => { try { return JSON.parse(text ?? "null"); } catch { return null; } };
// The space colors of the Spaces list (herdr-spaces MARK, shared `space.colors`, default ansi6): the letter avatar.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const spaceColor = (t, s) => {
  const c = (shared("space.colors") ?? {})[s?.id] ?? "ansi6";
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
};

export default class Questions extends View {
  init(_props, cx) {
    this.cx = cx;
    this.inPanel = props()?.view === "panel"; // PANEL VIEWS: the contained copy
    this.overlay = props()?.overlay ?? null;
    this.handle = cx.focus_handle();
    this.spin = new SpinPool(cx, 2); // SENDING LAYER: one spinner a widget being sent
    this.summaries = new HoverSummaries(); // CARD SUMMARIES
    if (!this.inPanel) {
      this.handle.focus();
      cx.timer.after(30, () => this.handle.focus());
    }
    // FREE TEXT AREA: several lines; Shift+Enter breaks the line, Enter confirms.
    this.input = TextareaState.new({ placeholder: "Type the answer · Enter sends · Shift+Enter new line · Esc leaves" });
    this.input.set_soft_wrap(true);
    this.input.set_auto_grow(1, 8);
    // Enter and Shift+Enter are the text area's own keys (its Enter action puts a new line and emits submit, before the
    // view's on_key_down): Enter without Shift confirms here, Shift+Enter keeps the new line.
    this.input.on("submit", (e, cx) => { if (!e?.shift) this.confirmTyped(cx, true); });
    // The value before the last change: the text as it was before the text area's Enter (textBeforeEnter).
    this.input.on("change", (_e, cx) => {
      this.prevText = this.lastText;
      this.lastText = String(this.input.value() ?? "");
      // UNSENT ANSWERS KEPT: the typed text goes to the store 600 ms after the last change (not on every key).
      const at = (this.typedAt = Date.now());
      cx.timer.after(600, () => { if (this.typedAt === at && this.editing && !this.closed) this.keepTyped(); });
    });
    // Focus leaving the field (a click elsewhere, Esc) keeps what was typed in the draft.
    this.input.on("blur", () => { this.keepTyped(); this.editing = null; });
    this.scroll = ScrollHandle.new();
    this.items = null; // null until the first scan
    this.order = [];
    this.head = null; // FIRST STAYS FIRST: the item kept first, or null
    this.picked = null; // FIRST STAYS FIRST: the item the user put the cursor on (keys, click); the default cursor never counts
    this.cursor = null;
    this.sentDrafts = {}; // draft slot -> item id: a sent item's answers are dropped and never load again for it
    this.pending = {}; // shared key (DRAFTS, LATER) -> { value, base, at }: this copy's last write until the shared state reads it back
    this.busy = {}; // item id -> true while its answer runs
    this.errors = {}; // terminal -> { text, at }: the refusal of its last answer (its item id can change with it)
    this.expanded = {};
    this.editing = null; // { item, q } while the free text field has the keyboard
    this.scanning = false;
    this.again = false; // a scan asked for while one ran: one more after it
    this.gen = 0; // answers started or ended: a scan that overlapped one is dropped (it may show the answered dialog)
    this.beat = () => setShared(OPEN, { overlay: this.overlay, seen: Date.now() });
    if (this.inPanel) {
      // PANEL VIEWS: scans only while this copy shows, the first at once when it shows.
      this.wasOn = false;
      const watch = (cx) => {
        const on = copyShown("questions");
        if (on && !this.wasOn) this.scan(cx);
        this.wasOn = on;
      };
      watch(cx);
      cx.timer.every(500, watch);
      cx.timer.every(SCAN_MS, (cx) => {
        // Only while shown and the window is seen; without the keyboard every PANEL_IDLE_SCAN_MS (a panel stays open for hours).
        if (!this.wasOn || window()?.visible === false) return;
        if (!this.handle?.is_focused?.() && Date.now() - (this.scannedAt ?? 0) < PANEL_IDLE_SCAN_MS - 500) return;
        this.scan(cx);
      });
      return;
    }
    if (!this.overlay) return; // not opened as the dialog (herdr-app check): no flag, no scans
    this.beat();
    cx.timer.every(BEAT_MS, () => { if (!this.closed) this.beat(); });
    cx.timer.every(SCAN_MS, (cx) => this.scan(cx));
    this.scan(cx);
  }

  close() {
    this.closed = true;
    try { this.spin?.stop(); } catch {}
    this.summaries?.close();
    try { this.scroll?.release(); } catch {}
    try { this.input?.release(); } catch {}
    if (this.inPanel) { if (props()?.panelOverlay) panelCopyClose(); return; } // PANEL OVERLAY
    if (shared(OPEN)?.overlay === this.overlay) setShared(OPEN, null);
  }

  closeSelf() {
    if (this.closed || this.inPanel) return; // PANEL VIEWS: the contained copy stays (the panel's × hides it)
    if (shared(OPEN)?.overlay === this.overlay) setShared(OPEN, null);
    if (this.overlay) closeOverlay(this.overlay);
  }

  scan(cx) {
    if (this.closed) return;
    if (this.scanning) { this.again = true; return; }
    // Another copy owns the flag (Cmd+Shift+E opened a new one, this one was left behind): this one goes.
    const flag = questionsOpen(shared(OPEN));
    if (!this.inPanel && flag && flag.overlay !== this.overlay) { this.closeSelf(); return; }
    this.scanning = true;
    this.scannedAt = Date.now();
    const gen = this.gen;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", [SCRIPT, "scan", "--json"]);
        const data = r?.code === 0 ? parse(r.stdout) : null;
        if (gen !== this.gen) this.again = true;
        else if (data && Array.isArray(data.items)) this.update(data.items);
        else this.scanError = data?.error ?? `scan failed (${r?.code ?? "no answer"})`;
      } catch (e) {
        this.scanError = String(e);
      } finally {
        this.scanning = false;
      }
      if (this.closed) return;
      cx.notify();
      this.fillSummaries(cx);
      if (this.again) { this.again = false; this.scan(cx); }
    });
  }

  // CARD SUMMARIES: the shown cards' summaries (the filter's, in feed order), after a scan, a filter change and each run;
  // only while this copy shows and the window is seen.
  fillSummaries(cx) {
    if (this.closed || !this.items || (this.inPanel && !copyShown("questions")) || window()?.visible === false) return;
    this.summaries.fill(flatItems(this.groups()).map((i) => i.terminal), cx, (cx) => this.fillSummaries(cx));
  }

  // A new scan: items kept in their order, drafts and errors of gone items dropped, the cursor kept on its item.
  update(items) {
    this.scanError = null;
    // The order on screen before this scan (render re-sorts on a priority or pane change between scans).
    const before = this.items ? flatItems(this.groups()).map((i) => i.id) : this.order;
    const busy = new Set(Object.keys(this.busy));
    // An item whose answer runs stays as it was until the answer ends (its dialog may already have changed).
    const shown = items.filter((i) => !busy.has(i.id)).concat((this.items ?? []).filter((i) => busy.has(i.id)));
    this.items = shown;
    const ids = new Set(shown.map((i) => i.id));
    // UNSENT ANSWERS KEPT: the stored drafts of terminals that are gone (or older than a week) go; the others stay,
    // also for an item this scan missed (it may come back, or a re-published set takes them by question).
    try {
      const store = this.store();
      // Live terminals (a record with no state counts, as tab-namer), plus every terminal of this scan.
      const live = new Set((terminals() ?? []).filter((x) => x?.address && (!x.state || x.state === "live")).map((x) => x.address));
      for (const i of items) if (i?.terminal) live.add(i.terminal);
      const next = pruneDrafts(store, live);
      if (next !== store) this.writeStore(next);
    } catch {}
    // A sent item that left the feed: its slot takes drafts again (an identical dialog can come back later).
    for (const [slot, id] of Object.entries(this.sentDrafts)) if (!ids.has(id)) delete this.sentDrafts[slot];
    for (const [k, e] of Object.entries(this.errors)) if (Date.now() - e.at > ERROR_MS) delete this.errors[k];
    // LATER: entries of items gone from the feed for a while go.
    try {
      const later = this.store(LATER), next = pruneLater(later, ids);
      if (next !== later) this.writeStore(next, LATER);
    } catch {}
    // LATER: a sent-back widget is never the head (nor keeps it).
    this.head = keepHead(this.head, flatItems(this.groups(null).filter((g) => !g.later)), this.picked === this.cursor?.item ? this.cursor : null, before);
    const flat = flatItems(this.groups());
    this.cursor = keepCursor(flat, this.cursor, before, this.stepFn());
    this.order = flat.map((i) => i.id);
    if (this.editing && !ids.has(this.editing.item)) this.stopEditing();
  }

  groups(head = this.head) {
    const all = spaces(), tabSpace = new Map();
    for (const s of all) for (const c of s.tabs ?? []) tabSpace.set(c.id, s.id);
    const ps = panes(), paneOf = new Map();
    for (const p of ps) if (p.terminal && !paneOf.has(p.terminal)) paneOf.set(p.terminal, p);
    this.paneOf = paneOf;
    this.allPanes = ps;
    this.spaceById = new Map(all.map((s) => [s.id, s]));
    // A terminal no pane shows (parked, in the background): its space by the name in its `where`, when one space has it.
    const byName = new Map();
    for (const s of all) if (!s.machine) byName.set(s.name, byName.has(s.name) ? null : s.id);
    const spaceIdOf = (i) => tabSpace.get(paneOf.get(i.terminal)?.tab) ?? byName.get(spaceOf(i)) ?? null;
    const groups = groupItems(this.items ?? [], spaceIdOf, spacePriorities(all), head, normLater(this.store(LATER)));
    this.counts = priorityCounts(groups);
    return filterGroups(groups, this.filter()); // PRIORITY FILTER: the shown groups only
  }

  // The shared filter; right after a click this copy's own value until the shared state reads it back (at most 2 s, so
  // a lost write never keeps this copy apart from the others).
  filter() {
    const f = normFilter(shared(FILTER)), p = this.pendingFilter;
    if (p && Date.now() - p.at < 2000 && JSON.stringify(f) !== JSON.stringify(p.value)) return p.value;
    this.pendingFilter = null;
    return f;
  }

  // PRIORITY FILTER: a badge click; the cursor stays on its item when still shown, else on the one that took its place.
  setFilter(p, cx) {
    const next = toggleFilter(this.filter(), p);
    this.pendingFilter = { value: next, at: Date.now() };
    setShared(FILTER, next);
    if (this.editing) { this.keepTyped(); this.stopEditing(); }
    const flat = flatItems(this.groups());
    this.cursor = keepCursor(flat, this.cursor, this.order, this.stepFn());
    this.order = flat.map((i) => i.id);
    this.scrollToCursor();
    this.fillSummaries(cx);
    cx.notify();
  }

  scrollToCursor() {
    if (!this.cursor) return;
    // The layout of the next render: the error line, then each group's header and items.
    const layout = [];
    if (this.scanError) layout.push("error");
    for (const g of this.groups()) { layout.push(`group:${g.key}`); for (const i of g.items) layout.push(i.id); }
    const at = layout.indexOf(this.cursor.item);
    if (at >= 0) this.scroll.scroll_to_item(at);
  }

  filterBar(t) {
    const f = this.filter(), c = this.counts ?? priorityCounts([]);
    const chip = (key, label, n, on) => h_flex().id(`qfilter-${key}`).flex_none().h(24).px(8).gap(5).items_center().rounded(12)
      .cursor_pointer().border(1).border_color(on ? t.accent : t.border)
      .bg(on ? t.selected : t.chrome).hover((el) => el.bg(on ? t.selected : t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); this.setFilter(key, cx); })
      .child(div().text_size(11.5).text_color(on ? t.foreground : n ? t.muted : t.dim).when(on, (d) => d.font_semibold()).child(label))
      .child(div().text_size(11).text_color(t.dim).child(String(n)));
    return h_flex().id("questions-filter").flex_none().flex_wrap().px(14).py(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(chip("all", "All", c.all, !f.length))
      .children(PRIORITY_KEYS.map((p) => chip(p, p <= 5 ? `P${p}` : "No priority", c[p], f.includes(p))));
  }

  // UNSENT ANSWERS KEPT: the item's draft from the shared store (every copy, kept on disk).
  draftOf(item) {
    if (this.sentDrafts[draftSlot(item)] === item.id) return loadDraft(null, item);
    return loadDraft(this.store(), item);
  }

  // A shared store (DRAFTS, LATER); right after a write this copy's own value until the shared state reads it back (at
  // most 2 s, as the filter), so a quick next pick never rebuilds from an older draft. Only while the shared value is
  // still the one before that write: any other value is another copy's write, taken as it is.
  store(key = DRAFTS) {
    const s = shared(key) ?? {}, p = this.pending[key];
    if (p && Date.now() - p.at < 2000 && JSON.stringify(s) === p.base) return p.value;
    delete this.pending[key];
    return s;
  }

  writeStore(value, key = DRAFTS) {
    this.pending[key] = { value, base: JSON.stringify(shared(key) ?? {}), at: Date.now() };
    setShared(key, value);
  }

  // LATER: the item goes to the end of the whole feed; the cursor goes to the widget that took its place, on no row (a
  // repeated Enter or digit never answers it unseen).
  sendToEnd(item, cx) {
    if (!item || this.busy[item.id]) return;
    if (this.editing) { this.keepTyped(); this.stopEditing(); }
    const order = flatItems(this.groups()).map((i) => i.id); // the order on screen before the move
    try { this.writeStore(sendLater(this.store(LATER), item), LATER); } catch { return; }
    if (this.head === item.id) this.head = null;
    if (this.picked === item.id) this.picked = null;
    const flat = flatItems(this.groups());
    const at = Math.max(0, order.indexOf(item.id)), rest = order.filter((id) => id !== item.id);
    const next = flat.find((i) => i.id === rest[Math.min(at, rest.length - 1)]) ?? flat.find((i) => i.id !== item.id) ?? flat[0];
    if (next) this.cursor = { item: next.id, q: this.stepFn()(next), row: -1 };
    this.order = flat.map((i) => i.id);
    this.scrollToCursor();
    cx.notify();
  }

  setDraft(item, draft) {
    if (this.sentDrafts[draftSlot(item)] === item.id) delete this.sentDrafts[draftSlot(item)];
    try { this.writeStore(saveDraft(this.store(), item, draft)); } catch {}
  }

  // ONE QUESTION AT A TIME: item -> its shown question when the cursor arrives there.
  stepFn() { return (i) => stepOf(i, this.draftOf(i), null); }
  shownStep(item) { return stepOf(item, this.draftOf(item), this.cursor); }

  apply(item, r, cx) {
    this.setDraft(item, r.draft);
    this.cursor = r.cursor;
    if (r.edit) this.startEditing(item, r.cursor.q);
    if (r.submit && this.send(item, r.draft, cx)) {
      // SENDING LAYER: the keyboard goes on to the next widget that is not being sent, on no row: the first key there
      // only puts the cursor on a row (a repeated Enter or digit never answers it, as keepCursor).
      const flat = flatItems(this.groups());
      let cur = this.cursor;
      for (let n = 1; n < flat.length; n++) {
        cur = jumpItem(flat, cur, 1, this.stepFn());
        if (!this.busy[cur.item]) { this.cursor = { ...cur, row: -1 }; break; }
      }
    }
  }

  startEditing(item, q) {
    this.editing = { item: item.id, q };
    this.input.set_value(this.draftOf(item)[q]?.text ?? "");
    this.input.focus();
  }

  keepTyped() {
    const item = this.editing && (this.items ?? []).find((i) => i.id === this.editing.item);
    if (!item) return;
    const d = this.draftOf(item).map((a) => ({ ...a }));
    if (d[this.editing.q]) d[this.editing.q].text = String(this.input.value() ?? "");
    this.setDraft(item, d);
  }

  // FREE TEXT AREA: the typed text confirmed (Enter); `fromArea`: the text area put a new line for it first.
  confirmTyped(cx, fromArea) {
    const item = this.editing && (this.items ?? []).find((i) => i.id === this.editing.item);
    if (!item) return;
    this.enterAt = Date.now();
    const value = String(this.input.value() ?? "");
    const text = fromArea ? textBeforeEnter(this.prevText ?? "", value, this.input.selected_range()?.start ?? value.length) : value;
    const cur = { item: item.id, q: this.editing.q, row: this.cursor?.row ?? 0 };
    const r = confirmText(item, this.draftOf(item), cur, text);
    this.stopEditing();
    this.apply(item, r, cx);
    this.picked = this.cursor?.item ?? null;
    cx.notify();
  }

  stopEditing() {
    this.editing = null;
    this.handle.focus();
  }

  send(item, draft, cx) {
    if (this.busy[item.id] || !draft.every(answered)) return false;
    this.busy[item.id] = true;
    this.setDraft(item, draft); // UNSENT ANSWERS KEPT: a refused send keeps every answer
    this.gen += 1;
    delete this.errors[item.terminal];
    cx.spawn(async (cx) => {
      let out = null;
      try {
        const r = await exec("python3", [SCRIPT, "answer", "--terminal", item.terminal, "--id", item.id, "--answer", answerJson(draft), "--json"]);
        out = parse(r?.stdout) ?? { ok: false, error: `answer failed (${r?.code ?? "no answer"})` };
      } catch (e) {
        out = { ok: false, error: String(e) };
      }
      delete this.busy[item.id];
      this.gen += 1;
      if (out.ok) {
        // A sent item's answers go (never carried to a later item of the same terminal).
        try { this.writeStore(dropDraft(this.store(), item)); } catch {}
        try { const later = this.store(LATER); if (later[item.id]) this.writeStore(dropLater(later, item.id), LATER); } catch {} // LATER
        this.sentDrafts[draftSlot(item)] = item.id;
        if (this.head === item.id) this.head = null;
        this.items = (this.items ?? []).filter((i) => i.id !== item.id);
        const flat = flatItems(this.groups());
        this.cursor = keepCursor(flat, this.cursor, this.order, this.stepFn());
        this.order = flat.map((i) => i.id);
      } else this.errors[item.terminal] = { text: out.error ?? "not sent", at: Date.now() };
      if (!this.closed) { cx.notify(); this.scan(cx); }
    });
    return true;
  }

  showTerminal(item) {
    this.closeSelf();
    if (this.inPanel && props()?.panelOverlay) closePanel(); // PANEL OVERLAY: the card goes with the terminal shown
    openNotice(run, panes(), { terminal: item.terminal }, spaces(), setShared);
  }

  keyDown(e, cx, flat) {
    const m = e.modifiers ?? {}, k = e.key;
    // FREE TEXT AREA: an Enter the text area passed on after its submit confirmed the text never acts again.
    if (k === "enter" && !m.shift && Date.now() - (this.enterAt ?? 0) < 150) { cx.stop_propagation(); return; }
    if (this.editing) {
      const item = flat.find((i) => i.id === this.editing.item);
      if (k === "escape") { this.keepTyped(); this.stopEditing(); }
      else if (k === "enter" && m.shift) return; // FREE TEXT AREA: the text area puts the new line
      else if ((k === "up" || k === "down") && !edgeLine(this.input.value(), this.input.selected_range()?.start, k === "up" ? -1 : 1)) return;
      else if (k === "enter") {
        // Seen before the text area's own Enter action: its submit confirms (and takes its new line out). A build whose
        // text area emits no submit: confirm the text as it was at this key, once no submit came.
        const before = String(this.input.value() ?? ""), at = Date.now();
        cx.timer.after(60, (cx) => { if (this.editing && (this.enterAt ?? 0) < at) { this.input.set_value(before); this.confirmTyped(cx, false); } });
        return;
      } else if ((k === "up" || k === "down" || k === "tab") && item) {
        const d = this.draftOf(item).map((a) => ({ ...a }));
        d[this.editing.q].text = this.input.value();
        this.setDraft(item, d);
        this.stopEditing();
        return this.keyDown(e, cx, flat);
      } else return;
      this.picked = this.cursor?.item ?? null;
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (m.control || m.alt) return;
    const item = flat.find((i) => i.id === this.cursor?.item);
    if ((m.meta || m.platform) && k === "o") { if (item) this.showTerminal(item); }
    else if (m.meta || m.platform) return;
    else if (k === "escape") { if (this.inPanel) return; this.closeSelf(); }
    else if (k === "up" || k === "down") this.cursor = moveCursor(flat, this.cursor, k === "up" ? -1 : 1, this.stepFn());
    else if (k === "tab") this.cursor = jumpItem(flat, this.cursor, m.shift ? -1 : 1, this.stepFn());
    else if (!item || this.busy[item.id]) return;
    else if (k === "l" && !m.shift) { this.sendToEnd(item, cx); cx.stop_propagation(); return; } // LATER
    else if (this.cursor.row < 0 && (k === "enter" || k === "space" || /^[1-9]$/.test(k))) {
      const n = (item.questions[this.cursor.q]?.options ?? []).length;
      this.cursor = { ...this.cursor, row: /^[1-9]$/.test(k) && Number(k) <= n ? Number(k) - 1 : 0 };
    } else if (k === "enter") this.apply(item, pressRow(item, this.draftOf(item), this.cursor), cx);
    else if (k === "space") this.apply(item, pressRow(item, this.draftOf(item), this.cursor, true), cx);
    else if (/^[1-9]$/.test(k)) {
      const q = item.questions[this.cursor.q], i = Number(k) - 1;
      if (i >= (q?.options ?? []).length) return;
      this.cursor = { ...this.cursor, row: i };
      this.apply(item, pressRow(item, this.draftOf(item), this.cursor), cx);
    } else return;
    this.picked = this.cursor?.item ?? null;
    cx.stop_propagation();
    if (this.cursor) {
      const at = this.layout?.indexOf(this.cursor.item) ?? -1;
      if (at >= 0) this.scroll.scroll_to_item(at);
    }
    cx.notify();
  }

  render() {
    const t = theme(), panel = this.inPanel;
    beginSpinners(this.spin);
    // PANEL VIEWS: a hidden contained copy draws nothing; one that shows takes the keyboard when a key or button opened it.
    if (panel) {
      if (!copyShown("questions")) return div().id("herdr-questions").size_full();
      const at = wantsFocus("questions", this.focusAt);
      if (at) { this.focusAt = at; focusLater(this.cx, () => { if (copyShown("questions")) this.handle.focus(); }); } // never in render
    }
    const groups = this.groups(), flat = flatItems(groups);
    // PRIORITY FILTER: a cursor on an item the filter hides (changed in another copy, a space priority change) goes to
    // the shown item that took its place on no row (keepCursor), so a key meant for the hidden one never answers it.
    if (!flat.length) {} // nothing shown: the cursor waits for its item
    else if (!this.cursor) this.cursor = { item: flat[0].id, q: this.stepFn()(flat[0]), row: 0 };
    else if (!flat.some((i) => i.id === this.cursor.item)) { this.cursor = keepCursor(flat, this.cursor, this.order, this.stepFn()); this.order = flat.map((i) => i.id); }
    const children = [], layout = [];
    if (this.scanError) { children.push(div().text_size(11.5).text_color(t.ansi1).child(this.scanError)); layout.push("error"); }
    for (const g of groups) {
      children.push(this.groupHeader(t, g));
      layout.push(`group:${g.key}`);
      for (const item of g.items) { children.push(this.widget(t, item)); layout.push(item.id); }
    }
    this.layout = layout;
    const count = flat.length, total = this.counts?.all ?? count;
    // PANEL VIEWS: no expand button (Questions shows only contained; a phone's full-window copy has no collapse either).
    const ends = [panel ? panelCloseButton(t) : null].filter(Boolean);
    const view = v_flex().id("herdr-questions").track_focus(this.handle).size_full().min_h(0).min_w(0).bg(panel ? t.background : t.popover)
      .text_color(t.foreground).text_size(12.5)
      .on_key_down((e, cx) => this.keyDown(e, cx, flat))
      .when(!panel, (el) => el.on_mouse_down_out((_e, cx) => { cx.stop_propagation(); this.closeSelf(); }))
      .child(h_flex().flex_none().h(panel ? 42 : 40).px(panel ? 14 : 16).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(panel ? 12.5 : 13.5).when(!panel, (d) => d.font_semibold()).child("Questions"))
        .when(total > 0, (el) => el.child(div().px(6).rounded(8).bg(t.hover).text_size(11).text_color(t.muted).child(String(total))))
        .child(div().flex_1())
        .when(this.scanning || this.items === null, (el) => el.child(div().text_size(11).text_color(t.dim).child("reading…")))
        .children(ends))
      .when(this.items !== null, (el) => el.child(this.filterBar(t)))
      .child(v_flex().id("questions-body").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).px(14).py(10).gap(10)
        .when(this.items !== null && count === 0 && total > 0, (el) => el.child(v_flex().flex_1().items_center().justify_center().py(40).gap(6)
          .child(div().text_size(13).text_color(t.muted).child("No questions with these priorities"))
          .child(div().text_size(11.5).text_color(t.dim).child("Pick All to see every question"))))
        .when(this.items !== null && total === 0, (el) => el.child(v_flex().flex_1().items_center().justify_center().py(40).gap(6)
          .child(div().text_size(13).text_color(t.muted).child("Nothing waits on you"))
          .child(div().text_size(11.5).text_color(t.dim).child("Questions, permissions and plans of every terminal show here"))))
        .children(children))
      .child(h_flex().flex_none().h(30).px(16).gap(14).items_center().border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
        .child(div().min_w(0).truncate().child(panel ? "↑↓ move · ⏎ answer · Space toggle · 1-9 pick · Tab next · L later · ⌘O terminal"
          : "↑↓ move · ⏎ answer · Space toggle · 1-9 pick · Tab next · L later · ⌘O terminal · Esc close")));
    return panel ? panelRoot(view) : view; // PANEL OVERLAY: the overlay copy as the panel card
  }

  // As the space's row in the Spaces list: its project favicon (else its color square with the first letter), then its
  // live name (the scan's `where` text when the space is not known here).
  groupHeader(t, g) {
    const s = (g.space && this.spaceById?.get(g.space)) || null;
    const name = s?.name || g.name;
    const icon = s ? spaceIcon(s, this.allPanes ?? panes()) : null;
    const avatar = icon ? image(icon).w(18).h(18).flex_none().rounded(5)
      : h_flex().size(18).flex_none().rounded(5).bg(spaceColor(t, s)).items_center().justify_center()
        .text_size(10.5).font_bold().text_color("#ffffff").child([...(name ?? "")][0]?.toUpperCase() ?? "?");
    return h_flex().id(`qgroup-${g.key}`).flex_none().gap(8).pt(4).items_center()
      .child(avatar)
      .child(div().min_w(0).truncate().text_size(13).text_color(t.foreground).child(name))
      .when(g.priority <= 5, (el) => el.child(div().flex_none().px(5).rounded(4).border(1).border_color(t.border).text_size(10).text_color(t.muted).child(`P${g.priority}`)))
      .child(div().flex_1().h(1).bg(t.border));
  }

  widget(t, item) {
    const selected = this.cursor?.item === item.id, pane = this.paneOf?.get(item.terminal);
    const draft = this.draftOf(item), busy = Boolean(this.busy[item.id]), error = this.errors[item.terminal]?.text;
    const step = stepOf(item, draft, this.cursor); // ONE QUESTION AT A TIME: the one question this card shows
    const icon = terminalIcon(pane ? displayProgram(pane) : null, 14, t.muted, item.orc);
    const kind = KIND_LABEL[item.kind] ?? item.kind;
    const kindColor = item.kind === "question" || item.kind === "set" ? t.ansi5 : item.kind === "permission" ? t.ansi1 : t.muted;
    const box = v_flex().id(`qitem-${item.id}`).flex_none().min_w(0).rounded(8).border(1)
      .border_color(selected ? t.accent : t.border).bg(t.background).p(12).gap(8)
      .on_click((_e, cx) => { this.picked = item.id; if (!selected) { this.cursor = { item: item.id, q: this.shownStep(item), row: 0 }; cx.notify(); } })
      .child(v_flex().min_w(0).gap(3).child(h_flex().min_w(0).gap(6).items_center()
        .when(Boolean(icon), (el) => el.child(icon))
        .child(div().flex_none().px(5).rounded(4).border(1).border_color(kindColor).text_size(10).text_color(kindColor).child(kind))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(tabOf(item) || item.terminal))
        .when(Boolean(item.answered), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`${item.answered} answered in its terminal`)))
        // ONE QUESTION AT A TIME: which question shows, and how many have an answer.
        .when(item.questions.length > 1, (el) => el.child(div().flex_none().px(5).rounded(4).bg(t.hover).text_size(10.5).text_color(t.muted)
          .child(`${step + 1} of ${item.questions.length}`)))
        .when(item.questions.length > 1, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim)
          .child(`${draft.filter(answered).length}/${item.questions.length} answered`)))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(age(item.at)))
        // LATER: to the end of the whole feed.
        .when(!busy, (el) => el.child(h_flex().id(`qlater-${item.id}`).flex_none().px(6).py(1).rounded(4).cursor_pointer().hover((s) => s.bg(t.hover))
          .text_size(10.5).text_color(t.muted).tooltip("Send to the end of the queue (L)").child("Later")
          .on_click((_e, cx) => { cx.stop_propagation(); this.sendToEnd(item, cx); })))
        .child(h_flex().id(`qopen-${item.id}`).flex_none().px(6).py(1).rounded(4).cursor_pointer().hover((s) => s.bg(t.hover))
          .text_size(10.5).text_color(t.muted).tooltip("Show its terminal (⌘O)").child("Open")
          .on_click((_e, cx) => { cx.stop_propagation(); this.showTerminal(item); })))
        .when(!item.terminal.includes("/"), (el) => el.child(this.summary(t, item)))); // local terminals, as the hover cards
    if (item.kind === "permission" && item.detail) box.child(this.code(t, item, item.detail, 3));
    if (item.kind === "set" && item.title) box.child(div().min_w(0).whitespace_normal().text_size(13).font_semibold().child(item.title));
    if ((item.kind === "plan" || item.kind === "set" || item.kind === "fallback") && item.detail) box.child(this.code(t, item, item.detail, DETAIL_LINES));
    // An unsent draft in the agent's input box (set items): a message cannot go until it is sent or cleared.
    if (item.draft) box.child(div().whitespace_normal().text_size(11).text_color(t.ansi3)
      .child(`Its input box holds an unsent draft: “${item.draft}”. Send or clear it in its terminal (Open) first.`));
    if (item.questions[step]) box.child(this.question(t, item, item.questions[step], step, draft, selected));
    // SENDING LAYER: a dim layer over the whole card with a spinner in its middle; it takes the presses meant for the
    // rows under it.
    if (busy) box.relative().child(v_flex().id(`qsending-${item.id}`).absolute().inset_0().rounded(8).bg(SENDING_DIM)
      .items_center().justify_center().gap(6).cursor_default()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => cx.stop_propagation())
      .child(spinner(MOD, 18, "#ffffff"))
      .child(div().text_size(11.5).text_color("#ffffff").child("Sending…")));
    if (error) box.child(div().whitespace_normal().text_size(11).text_color(t.ansi1).child(error));
    return box;
  }

  // CARD SUMMARIES: what the tab is for, right below the head row. Two lines are always kept, so a text that arrives
  // moves no option row under the pointer (only one longer than that does).
  summary(t, item) {
    const { text, error } = this.summaries.terminalSummary(item.terminal);
    return div().id(`qsummary-${item.id}`).min_w(0).min_h(36).whitespace_normal().text_size(11).text_color(text ? t.muted : t.dim)
      .when(Boolean(!text && error), (el) => el.tooltip(error))
      .child(text || (error ? "No summary" : "Summarizing…"));
  }

  code(t, item, text, lines) {
    const all = String(text).split("\n"), open = this.expanded[item.id], cut = !open && all.length > lines;
    return v_flex().min_w(0).rounded(5).bg(t.hover).px(8).py(6).gap(2)
      .child(div().whitespace_normal().text_size(11.5).font_family("monospace").text_color(t.foreground)
        .child((cut ? all.slice(0, lines) : all).join("\n")))
      .when(all.length > lines, (el) => el.child(div().id(`qmore-${item.id}`).cursor_pointer().text_size(10.5).text_color(t.muted)
        .child(open ? "Show less" : `Show all (${all.length} lines)`)
        .on_click((_e, cx) => { cx.stop_propagation(); this.expanded[item.id] = !open; cx.notify(); })));
  }

  question(t, item, q, qi, draft, selected) {
    const a = draft[qi], rows = rowsOf(q, qi), cur = selected && this.cursor?.q === qi ? this.cursor.row : -1;
    const el = v_flex().min_w(0).gap(4);
    const chip = questionChip(q);
    if (chip || q.text) el.child(h_flex().min_w(0).gap(6).items_start()
      .when(Boolean(chip), (h) => h.child(div().flex_none().px(5).rounded(4).bg(t.hover).text_size(10.5).text_color(t.muted).child(chip)))
      .child(div().flex_1().min_w(0).whitespace_normal().text_size(12.5).child(q.text)));
    const preview = rows[cur]?.kind === "option" ? q.options[rows[cur].index]?.preview : "";
    rows.forEach((row, ri) => {
      const on = ri === cur;
      const line = h_flex().id(`qrow-${item.id}-${qi}-${ri}`).min_w(0).gap(8).px(8).py(4).rounded(5).items_start().cursor_pointer()
        .when(on, (s) => s.bg(t.selected ?? t.hover)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.cursor = { item: item.id, q: qi, row: ri };
          this.picked = item.id;
          if (!this.busy[item.id]) this.apply(item, pressRow(item, this.draftOf(item), this.cursor), cx);
          cx.notify();
        });
      if (row.kind === "option") {
        const o = q.options[row.index], picked = (a?.pick ?? []).includes(row.index);
        line.child(div().flex_none().w(18).text_size(11).text_color(t.dim).child(q.multi ? (picked ? "[✓]" : "[ ]") : `${row.index + 1}.`))
          .child(v_flex().flex_1().min_w(0)
            .child(div().whitespace_normal().text_size(12.5).when(picked, (s) => s.font_semibold()).child(o.label))
            .when(Boolean(o.description), (s) => s.child(div().whitespace_normal().text_size(11).text_color(t.muted).child(o.description))))
          .when(picked && !q.multi, (s) => s.child(div().flex_none().text_size(11).text_color(t.ansi5).child("✓")));
      } else if (row.kind === "other") {
        const typing = this.editing && this.editing.item === item.id && this.editing.q === qi;
        line.child(div().flex_none().w(18).text_size(11).text_color(t.dim).child("✎"));
        if (typing) line.child(Textarea.new(this.input).flex_1().min_w(0).text_size(12.5));
        else line.child(v_flex().flex_1().min_w(0).text_size(12.5).text_color(a?.text ? t.foreground : t.dim)
          .children((a?.text || (q.options.length ? "Something else…" : "Type a reply…")).split("\n")
            .map((l) => div().min_w(0).whitespace_normal().child(l || " "))));
      } else if (row.kind === "back") {
        line.child(div().flex_none().w(18).text_size(11).text_color(t.dim).child("←"))
          .child(div().flex_1().text_size(12.5).text_color(t.muted).child("Previous"));
      } else {
        // "Send" when this answer completes the item (every other question has one), else "Next".
        const last = draft.every((x, k) => k === qi || answered(x));
        line.child(div().flex_none().w(18).text_size(11).text_color(t.dim).child("→"))
          .child(div().flex_1().text_size(12.5).text_color(answered(a) ? t.foreground : t.dim)
            .child(last ? "Send" : "Next"));
      }
      el.child(line);
    });
    if (preview) el.child(div().min_w(0).rounded(5).bg(t.hover).px(8).py(6).whitespace_normal().text_size(11.5).font_family("monospace").child(preview));
    return el;
  }
}
