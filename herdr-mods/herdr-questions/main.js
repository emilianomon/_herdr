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
// click) or the one the panel selects after an answer counts, never the default cursor. After an answer the next widget
// takes over the first place, also against questions that already wait below; the answered one stays above it until it is
// sent. ONE QUESTION AT A TIME: a widget shows one question ("k of N", a Previous
// row), the next comes after its answer, all go together after the last; UNSENT ANSWERS KEPT: drafts live in shared
// herdr-questions.drafts (on disk, every copy), dropped once sent or when the terminal is gone. PRIORITY FILTER: badges
// All, P1 ... P5, No priority under the header, with counts; several at once, kept in shared herdr-questions.filter for
// every copy; keys and FIRST STAYS FIRST work on the shown items only. LATER: a widget's Later button (or L) sends it
// to the end of the whole feed, in the order sent back; kept in shared herdr-questions.later for every copy until it is
// sent or leaves the feed (questions.js). CARD SUMMARIES: under its head row each card shows its terminal's hover-card
// summary (hover-summary.js), written without a hover for the cards shown. What it shares with the Feedbacks panel:
// feed-view.js. Source: _herdr/herdr-mods/herdr-questions, installed by bin/tab-namer-install.sh.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { terminals, shared, exec, window } from "herdr";
import { HERDR_DIR } from "./config.js";
import { terminalIcon, displayProgram } from "./terminal-icon.js";
import { FeedView, parse } from "./feed-view.js";
import { HoverSummaries } from "./hover-summary.js"; // CARD SUMMARIES
import { copyShown } from "./responsive.js"; // PANEL VIEWS
import { OPEN, BEAT_MS, questionsOpen, KIND_LABEL, questionChip, keepHead, flatItems, rowsOf, answered, jumpItem, keepCursor, pressRow, confirmText,
  answerJson, age, tabOf, FILTER, toggleFilter, stepOf, DRAFTS, draftSlot, loadDraft, saveDraft, dropDraft, pruneDrafts, LATER, sendLater, dropLater,
  pruneLater } from "./questions.js";

const SCAN_MS = 4000, PANEL_IDLE_SCAN_MS = 12000; // PANEL VIEWS: the contained copy without the keyboard scans slower
const ERROR_MS = 20000; // a refusal stays on its terminal's widget this long, also when its item id changed
const SCRIPT = `${HERDR_DIR}/bin/questions.py`;
const DETAIL_LINES = 14; // plan text and screens: the lines shown before "Show all"
const FEED = { child: "questions", id: "q", title: "Questions", open: OPEN, later: LATER, filter: FILTER, prompt: "Type the answer",
  keys: "↑↓ move · ⏎ answer · Space toggle · 1-9 pick · Tab next · L later · ⌘O terminal",
  none: ["Nothing waits on you", "Questions, permissions and plans of every terminal show here"],
  filtered: ["No questions with these priorities", "Pick All to see every question"] };

export default class Questions extends FeedView {
  get feed() { return FEED; }

  init(_props, cx) {
    super.init(_props, cx);
    this.summaries = new HoverSummaries(); // CARD SUMMARIES
    this.items = null; // null until the first scan
    this.sentDrafts = {}; // draft slot -> item id: a sent item's answers are dropped and never load again for it
    this.errors = {}; // terminal -> { text, at }: the refusal of its last answer (its item id can change with it)
    this.expanded = {};
    this.over = []; // FIRST STAYS FIRST: the answered items still above the head, in order
    this.within = null; // the filter an answer made its head under, when it is not the first of the whole feed: it holds only there
    this.shown = []; // the item ids of the last render, in order
    this.unplaced = new Set(); // items whose space is not known yet: new again once it is (place)
    this.scanning = false;
    this.again = false; // a scan asked for while one ran: one more after it
    this.gen = 0; // answers started or ended: a scan that overlapped one is dropped (it may show the answered dialog)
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
    this.summaries?.close();
    super.close();
  }

  list() { return this.items ?? []; }

  groups(head = this.head) { return super.groups(head ? [...this.over, head] : null); }

  // The items whose space is not known yet, the ones the filter hides too.
  placeless() { return new Set(flatItems(this.whole.filter((g) => !g.space)).map((i) => i.id)); }

  // FIRST STAYS FIRST and PRIORITY FILTER: another filter ends a first place that held only among the shown items.
  leaveFilter() {
    if (this.within === null || this.within === String(this.filter())) return;
    this.head = this.within = null;
    this.over = [];
  }

  // FIRST STAYS FIRST: the head left the feed: the last one still above it (a refused answer) has the first place again.
  headGone() { this.head = this.over.pop() ?? null; }

  // FIRST STAYS FIRST: the head once new items are there; `before`: the order on screen without them. LATER: a sent-back
  // widget is never the head (nor keeps it).
  hold(before, placed) {
    const normal = flatItems(this.groups(null).filter((g) => !g.later));
    while (this.head && !normal.some((i) => i.id === this.head)) this.headGone();
    const keep = (head) => keepHead(head, normal, this.picked === this.cursor?.item ? this.cursor : null,
      before, new Set(Object.keys(this.busy)), placed);
    const head = keep(this.head);
    if (head !== this.head) this.over = before.slice(0, before.indexOf(head));
    if (head && keep(null) === head) this.within = null; // first by a scan too: it stays under any filter
    this.head = head;
  }

  // The shown groups. A new item's space can be known only after its scan, and its priority with it: the item then counts
  // as new again, so it does not go above the selected first widget.
  place() {
    this.leaveFilter();
    const groups = this.groups(), now = this.placeless(), placed = new Set([...this.unplaced].filter((id) => !now.has(id)));
    this.unplaced = now;
    if (!placed.size) return groups;
    this.hold(this.shown, placed);
    return this.groups();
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
    const before = this.items ? flatItems(this.place()).map((i) => i.id) : this.order;
    const busy = new Set(Object.keys(this.busy));
    // An item whose answer runs stays as it was until the answer ends (its dialog may already have changed).
    const shown = items.filter((i) => !busy.has(i.id)).concat((this.items ?? []).filter((i) => busy.has(i.id)));
    this.items = shown;
    const ids = new Set(shown.map((i) => i.id));
    // UNSENT ANSWERS KEPT: the stored drafts of terminals that are gone (or older than a week) go; the others stay,
    // also for an item this scan missed (it may come back, or a re-published set takes them by question).
    try {
      const store = this.own.get(DRAFTS);
      // Live terminals (a record with no state counts, as tab-namer), plus every terminal of this scan.
      const live = new Set((terminals() ?? []).filter((x) => x?.address && (!x.state || x.state === "live")).map((x) => x.address));
      for (const i of items) if (i?.terminal) live.add(i.terminal);
      const next = pruneDrafts(store, live);
      if (next !== store) this.own.set(DRAFTS, next);
    } catch {}
    // A sent item that left the feed: its slot takes drafts again (an identical dialog can come back later).
    for (const [slot, id] of Object.entries(this.sentDrafts)) if (!ids.has(id)) delete this.sentDrafts[slot];
    for (const [k, e] of Object.entries(this.errors)) if (Date.now() - e.at > ERROR_MS) delete this.errors[k];
    // LATER: entries of items gone from the feed for a while go.
    try {
      const later = this.own.get(LATER), next = pruneLater(later, ids);
      if (next !== later) this.own.set(LATER, next);
    } catch {}
    this.over = this.over.filter((id) => ids.has(id));
    this.hold(before);
    const flat = flatItems(this.groups());
    this.unplaced = this.placeless();
    this.cursor = keepCursor(flat, this.cursor, before, this.stepFn());
    this.order = flat.map((i) => i.id);
    if (this.editing && !ids.has(this.editing.item)) this.stopEditing();
  }

  // PRIORITY FILTER: a badge click; the cursor stays on its item when still shown, else on the one that took its place.
  setFilter(p, cx) {
    this.own.set(FILTER, toggleFilter(this.filter(), p));
    this.stopEditing();
    this.leaveFilter();
    const groups = this.groups(), flat = flatItems(groups);
    this.cursor = keepCursor(flat, this.cursor, this.order, this.stepFn());
    this.order = flat.map((i) => i.id);
    this.layout = this.layoutOf(groups);
    this.scrollToCursor();
    this.fillSummaries(cx);
    cx.notify();
  }

  // UNSENT ANSWERS KEPT: the item's draft from the shared store (every copy, kept on disk).
  draftOf(item) {
    if (this.sentDrafts[draftSlot(item)] === item.id) return loadDraft(null, item);
    return loadDraft(this.own.get(DRAFTS), item);
  }

  // LATER: the item goes to the end of the whole feed; the cursor goes to the widget that took its place, on no row (a
  // repeated Enter or digit never answers it unseen).
  sendToEnd(item, cx) {
    if (!item || this.busy[item.id]) return;
    this.stopEditing();
    const order = flatItems(this.groups()).map((i) => i.id); // the order on screen before the move
    try { this.own.set(LATER, sendLater(this.own.get(LATER), item)); } catch { return; }
    this.over = this.over.filter((id) => id !== item.id);
    if (this.head === item.id) this.headGone();
    if (this.picked === item.id) this.picked = null;
    const groups = this.groups(), flat = flatItems(groups);
    const at = Math.max(0, order.indexOf(item.id)), rest = order.filter((id) => id !== item.id);
    const next = flat.find((i) => i.id === rest[Math.min(at, rest.length - 1)]) ?? flat.find((i) => i.id !== item.id) ?? flat[0];
    if (next) this.cursor = { item: next.id, q: this.stepFn()(next), row: -1 };
    this.order = flat.map((i) => i.id);
    this.layout = this.layoutOf(groups);
    this.scrollToCursor();
    cx.notify();
  }

  setDraft(item, draft) {
    if (this.sentDrafts[draftSlot(item)] === item.id) delete this.sentDrafts[draftSlot(item)];
    try { this.own.set(DRAFTS, saveDraft(this.own.get(DRAFTS), item, draft)); } catch {}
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
      // only puts the cursor on a row (a repeated Enter or digit never answers it, as keepCursor). It counts as selected
      // and takes over the first place from the answered head or first widget (FIRST STAYS FIRST).
      const flat = flatItems(this.groups());
      const open = (items) => items.filter((i) => i.id === item.id || !this.busy[i.id]).map((i) => i.id), free = open(flat);
      const held = free.includes(this.head), first = held ? this.head : free[0]; // a head being sent or hidden holds nothing here
      let cur = this.cursor;
      for (let n = 1; n < flat.length; n++) {
        cur = jumpItem(flat, cur, 1, this.stepFn());
        if (this.busy[cur.item]) continue;
        this.cursor = { ...cur, row: -1 };
        this.picked = cur.item;
        if (first === item.id) {
          this.head = cur.item;
          this.over = flat.slice(0, flat.findIndex((i) => i.id === cur.item)).map((i) => i.id);
          if (!held) this.within = open(flatItems(this.whole))[0] === item.id ? null : String(this.filter());
        }
        break;
      }
    }
  }

  startEditing(item, q) {
    this.editing = { item: item.id, q };
    this.input.set_value(this.draftOf(item)[q]?.text ?? "");
    this.input.focus();
  }

  edited() { return this.editing && this.list().find((i) => i.id === this.editing.item); }

  keepTyped() {
    const item = this.edited();
    if (!item) return;
    const d = this.draftOf(item).map((a) => ({ ...a }));
    if (d[this.editing.q]) d[this.editing.q].text = String(this.input.value() ?? "");
    this.setDraft(item, d);
  }

  confirm(item, text, cx, { q }) {
    this.apply(item, confirmText(item, this.draftOf(item), { item: item.id, q, row: this.cursor?.row ?? 0 }, text), cx);
    this.picked = this.cursor?.item ?? null;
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
        try { this.own.set(DRAFTS, dropDraft(this.own.get(DRAFTS), item)); } catch {}
        try { const later = this.own.get(LATER); if (later[item.id]) this.own.set(LATER, dropLater(later, item.id)); } catch {} // LATER
        this.sentDrafts[draftSlot(item)] = item.id;
        this.over = this.over.filter((id) => id !== item.id);
        if (this.head === item.id) this.headGone();
        this.items = (this.items ?? []).filter((i) => i.id !== item.id);
        const flat = flatItems(this.groups()), on = this.picked === item.id && this.cursor?.item === item.id;
        this.cursor = keepCursor(flat, this.cursor, this.order, this.stepFn());
        if (on) this.picked = this.cursor?.item ?? null; // the next one counts as selected
        this.order = flat.map((i) => i.id);
      } else this.errors[item.terminal] = { text: out.error ?? "not sent", at: Date.now() };
      if (!this.closed) { cx.notify(); this.scan(cx); }
    });
    return true;
  }

  itemKey(item, k, cx) {
    const digit = /^[1-9]$/.test(k) ? Number(k) : 0, n = (item.questions[this.cursor.q]?.options ?? []).length;
    if (!digit && k !== "enter" && k !== "space") return false;
    if (this.cursor.row < 0) { this.cursor = { ...this.cursor, row: digit && digit <= n ? digit - 1 : 0 }; return true; }
    if (digit > n) return false;
    if (digit) this.cursor = { ...this.cursor, row: digit - 1 };
    this.apply(item, pressRow(item, this.draftOf(item), this.cursor, k === "space"), cx);
    return true;
  }

  content() {
    const groups = this.place(), flat = flatItems(groups);
    this.shown = flat.map((i) => i.id);
    // PRIORITY FILTER: a cursor on an item the filter hides (changed in another copy, a space priority change) goes to
    // the shown item that took its place on no row (keepCursor), so a key meant for the hidden one never answers it.
    if (!flat.length) {} // nothing shown: the cursor waits for its item
    else if (!this.cursor) this.cursor = { item: flat[0].id, q: this.stepFn()(flat[0]), row: 0 };
    else if (!flat.some((i) => i.id === this.cursor.item)) { this.cursor = keepCursor(flat, this.cursor, this.order, this.stepFn()); this.order = flat.map((i) => i.id); }
    return { groups, flat, ready: this.items !== null, reading: this.scanning || this.items === null };
  }

  card(t, item) {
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
    if (busy) box.relative().child(this.sending(item).gap(6).child(div().text_size(11.5).text_color("#ffffff").child("Sending…"))); // SENDING LAYER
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
        this.textRow(t, line, this.editing?.item === item.id && this.editing.q === qi, a?.text, q.options.length ? "Something else…" : "Type a reply…");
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
