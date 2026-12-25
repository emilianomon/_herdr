// herdr-feedbacks (_herdr, ORCHESTRATOR FEEDBACKS; spec: herdr-dev skill, references/panels.md): the Feedbacks panel, the
// warnings Orchestrators post about decisions that looked obvious and are costly to undo (bin/feedbacks.py post). It
// looks and works as the Questions panel (herdr-questions), whose feed helpers it uses (questions.js): groups per space,
// PRIORITY FILTER, FIRST STAYS FIRST, LATER, SENDING LAYER and FREE TEXT AREA. A warning is no question: it never shows
// in the Questions feed, its count or a space's badge.
// A card: Open (the Orchestrator's terminal), Later, Dismiss, and one text field that sends the user's feedback to that
// Orchestrator. A sent feedback closes the card; one that cannot go yet is held in the card (bin/feedbacks.py deliver)
// and says why. Typed text stays in shared herdr-feedbacks.drafts until its card is gone, also when the Orchestrator has
// closed.
// Data: shared herdr-feedbacks.cards, written by the tab bar's reader (feedbacks.js FeedbackReader); this mod reads no
// file and scans nothing.
// Keys: Up / Down, Tab / Shift+Tab: cards; Enter: type (Shift+Enter breaks the line, Enter sends, Esc leaves the field);
// L: Later; Cmd+O: Open; Esc: close the dialog.
// PANEL VIEWS: contained only, as Questions (panel-body child "feedbacks", props.view "panel"); the dialog is for a phone
// and a layout with no panel child. The Feedbacks button in the tab bar (herdr-tabs) opens it. Source:
// _herdr/herdr-mods/herdr-feedbacks, installed by bin/tab-namer-install.sh.
import { View, div, image } from "gpui-kit";
import { v_flex, h_flex, Textarea, TextareaState, ScrollHandle } from "gpui-base";
import { spaces, panes, run, theme, shared, setShared, exec, props, closeOverlay } from "herdr";
import { terminalIcon, displayProgram } from "./terminal-icon.js";
import { spacePriorities } from "./tab-pins.js";
import { openNotice } from "./notices.js";
import { spaceIcon } from "./space-icon.js";
import { spinner, SpinPool, beginSpinners } from "./spinner.js";
import { copyShown, panelRoot, panelCopyClose, panelCloseButton, closePanel, wantsFocus, focusLater } from "./responsive.js";
import { BEAT_MS, questionsOpen, groupItems, keepHead, flatItems, moveCursor, jumpItem, keepCursor, edgeLine, textBeforeEnter, age, tabOf,
  spaceOf, PRIORITY_KEYS, normFilter, toggleFilter, priorityCounts, filterGroups, normLater, sendLater } from "./questions.js";
import { FEEDBACKS_OPEN, FEEDBACK_CARDS, FEEDBACK_DRAFTS, FEEDBACK_FILTER, FEEDBACK_LATER, FEEDBACK_SCRIPT, feedbackDrafts, withDraft,
  feedbackItems, feedbackState } from "./feedbacks.js";

const MOD = "herdr-feedbacks";
const PENDING_MS = 2000; // this copy's own write counts until the shared state reads it back, at most this long
const SENDING_DIM = "#0000008c";
const parse = (text) => { try { return JSON.parse(text ?? "null"); } catch { return null; } };
// The space colors of the Spaces list (herdr-spaces MARK, shared `space.colors`, default ansi6): the letter avatar.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const spaceColor = (t, s) => {
  const c = (shared("space.colors") ?? {})[s?.id] ?? "ansi6";
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
};

export default class Feedbacks extends View {
  init(_props, cx) {
    this.cx = cx;
    this.inPanel = props()?.view === "panel";
    this.overlay = props()?.overlay ?? null;
    this.handle = cx.focus_handle();
    this.spin = new SpinPool(cx, 2);
    this.scroll = ScrollHandle.new();
    this.order = []; // the card ids on screen, in order
    this.head = null; // FIRST STAYS FIRST, as in herdr-questions
    this.picked = null; // the card the user put the cursor on
    this.cursor = null;
    this.pending = {}; // shared key -> { value, base, at }
    this.busy = {}; // card id -> true while its command runs
    this.done = {}; // card id -> true: sent or dismissed here (an id is never used again)
    this.now = {}; // card id -> { feedback, at }: what its last command left, until the next scan
    this.errors = {}; // card id -> the refusal of its last command
    this.editing = null; // the card whose field has the keyboard
    this.input = TextareaState.new({ placeholder: "Type your feedback · Enter sends · Shift+Enter new line · Esc leaves" });
    this.input.set_soft_wrap(true);
    this.input.set_auto_grow(1, 8);
    // FREE TEXT AREA, as herdr-questions: the text area puts a new line for Enter before it emits submit.
    this.input.on("submit", (e, cx) => { if (!e?.shift) this.confirmTyped(cx, true); });
    this.input.on("change", (_e, cx) => {
      this.prevText = this.lastText;
      this.lastText = String(this.input.value() ?? "");
      const at = (this.typedAt = Date.now());
      cx.timer.after(600, () => { if (this.typedAt === at && this.editing && !this.closed) this.keepTyped(); });
    });
    this.input.on("blur", (_e, cx) => { this.keepTyped(); this.editing = null; cx?.notify?.(); });
    if (this.inPanel) return;
    this.handle.focus();
    cx.timer.after(30, () => this.handle.focus());
    if (!this.overlay) return; // not opened as the dialog (herdr-app check): no flag
    const beat = () => setShared(FEEDBACKS_OPEN, { overlay: this.overlay, seen: Date.now() });
    beat();
    cx.timer.every(BEAT_MS, () => {
      if (this.closed) return;
      const flag = questionsOpen(shared(FEEDBACKS_OPEN));
      if (flag && flag.overlay !== this.overlay) this.closeSelf(); // another copy owns the flag
      else beat();
    });
  }

  close() {
    this.keepTyped();
    this.editing = null;
    this.closed = true;
    try { this.spin?.stop(); } catch {}
    try { this.scroll?.release(); } catch {}
    try { this.input?.release(); } catch {}
    if (this.inPanel) { if (props()?.panelOverlay) panelCopyClose(); return; } // PANEL OVERLAY
    if (shared(FEEDBACKS_OPEN)?.overlay === this.overlay) setShared(FEEDBACKS_OPEN, null);
  }

  closeSelf() {
    if (this.closed || this.inPanel) return;
    if (shared(FEEDBACKS_OPEN)?.overlay === this.overlay) setShared(FEEDBACKS_OPEN, null);
    if (this.overlay) closeOverlay(this.overlay);
  }

  // A shared value; right after a write this copy's own value until the shared state reads it back (herdr-questions store).
  store(key) {
    const s = shared(key) ?? null, p = this.pending[key];
    if (p && Date.now() - p.at < PENDING_MS && JSON.stringify(s) === p.base) return p.value;
    delete this.pending[key];
    return s;
  }

  writeStore(key, value) {
    this.pending[key] = { value, base: JSON.stringify(shared(key) ?? null), at: Date.now() };
    setShared(key, value);
  }

  items() {
    const cards = shared(FEEDBACK_CARDS), items = (cards?.items ?? []).filter((c) => !this.done[c.id])
      .map((c) => (this.now[c.id]?.at === cards.at ? { ...c, feedback: this.now[c.id].feedback } : c));
    return feedbackItems({ items }, this.store(FEEDBACK_DRAFTS), this.editing);
  }

  draftOf(id) { return feedbackDrafts(this.store(FEEDBACK_DRAFTS))[id] ?? ""; }

  setDraft(id, text) {
    if (this.done[id] || this.draftOf(id) === String(text ?? "")) return;
    this.writeStore(FEEDBACK_DRAFTS, withDraft(this.store(FEEDBACK_DRAFTS), id, text));
  }

  // The groups of the feed (questions.js groupItems). A card whose space is closed keeps its group by the saved name.
  groups(head = this.head) {
    const all = spaces(), tabSpace = new Map(), paneOf = new Map(), byName = new Map();
    for (const s of all) for (const c of s.tabs ?? []) tabSpace.set(c.id, s.id);
    this.allPanes = panes();
    for (const p of this.allPanes) if (p.terminal && !paneOf.has(p.terminal)) paneOf.set(p.terminal, p);
    for (const s of all) if (!s.machine) byName.set(s.name, byName.has(s.name) ? null : s.id);
    this.paneOf = paneOf;
    this.spaceById = new Map(all.map((s) => [s.id, s]));
    const spaceIdOf = (c) => tabSpace.get(paneOf.get(c.terminal)?.tab) ?? (this.spaceById.has(c.space) ? c.space : null) ?? byName.get(spaceOf(c)) ?? null;
    const groups = groupItems(this.items(), spaceIdOf, spacePriorities(all), head, normLater(this.store(FEEDBACK_LATER)));
    this.counts = priorityCounts(groups);
    return filterGroups(groups, this.filter());
  }

  filter() { return normFilter(this.store(FEEDBACK_FILTER)); }

  // The shown groups with the cursor, the head and the order in step (a card came or left, the filter or a priority
  // changed: `came` false); a moved cursor sits on no row, so a key meant for a gone card never acts on the one in its place.
  settle(came = true) {
    if (came) this.head = keepHead(this.head, flatItems(this.groups(null).filter((g) => !g.later)), this.picked === this.cursor?.item ? this.cursor : null, this.order);
    const groups = this.groups(), flat = flatItems(groups);
    if (flat.length) {
      this.cursor = this.cursor ? keepCursor(flat, this.cursor, this.order) : { item: flat[0].id, q: 0, row: 0 };
      this.order = flat.map((c) => c.id);
    }
    return { groups, flat };
  }

  scrollToCursor() {
    const at = this.layout?.indexOf(this.cursor?.item) ?? -1;
    if (at >= 0) this.scroll.scroll_to_item(at);
  }

  setFilter(p, cx) {
    this.stopEditing();
    this.writeStore(FEEDBACK_FILTER, toggleFilter(this.filter(), p));
    this.settle(false);
    cx.notify();
  }

  // LATER: the card goes to the end of the feed; the cursor goes to the card that took its place.
  sendToEnd(item, cx) {
    this.stopEditing();
    const at = this.order.indexOf(item.id), rest = this.order.filter((id) => id !== item.id);
    this.writeStore(FEEDBACK_LATER, sendLater(this.store(FEEDBACK_LATER), item));
    if (this.head === item.id) this.head = null;
    if (this.picked === item.id) this.picked = null;
    const next = rest[Math.min(Math.max(0, at), rest.length - 1)] ?? item.id;
    this.cursor = { item: next, q: 0, row: -1 };
    this.settle();
    cx.notify();
  }

  // Type on a card. A held feedback is taken back into the field first, so it cannot be sent while it is changed.
  edit(item, cx) {
    if (this.busy[item.id]) return;
    if (this.editing && this.editing !== item.id) this.stopEditing();
    if (item.feedback) {
      this.handle.focus();
      this.command(item, ["unhold", "--id", item.id], cx, (out) => {
        this.hold(item.id, null);
        this.setDraft(item.id, out.text);
        // Else the user went on: to another card, or out of the panel.
        if (!this.editing && this.cursor?.item === item.id && this.handle.is_focused?.() !== false) this.startEditing(item.id);
      });
      return;
    }
    this.startEditing(item.id);
  }

  startEditing(id) {
    this.editing = id;
    this.prevText = this.lastText = this.draftOf(id);
    this.input.set_value(this.lastText);
    this.input.focus();
  }

  keepTyped() { if (this.editing) this.setDraft(this.editing, this.input.value()); }

  stopEditing() {
    if (!this.editing) return;
    this.keepTyped();
    this.editing = null;
    this.handle.focus();
  }

  // Enter in the field. `fromArea`: the text area put a new line for it first.
  confirmTyped(cx, fromArea) {
    const item = this.items().find((c) => c.id === this.editing);
    if (!item) return;
    this.enterAt = Date.now();
    const value = String(this.input.value() ?? "");
    const text = fromArea ? textBeforeEnter(this.prevText ?? "", value, this.input.selected_range()?.start ?? value.length) : value;
    this.setDraft(item.id, text);
    this.editing = null;
    this.handle.focus();
    this.send(item, cx);
    cx.notify();
  }

  send(item, cx) {
    const text = this.draftOf(item.id).trim();
    if (!text || this.busy[item.id]) return;
    this.command(item, ["send", "--id", item.id, `--text=${text}`], cx, (out) => {
      this.setDraft(item.id, ""); // the card holds the text now, or it arrived
      if (out.state === "sent") this.done[item.id] = true;
      else this.hold(item.id, { text, state: out.state, why: out.why });
    });
  }

  hold(id, feedback) { this.now[id] = { feedback, at: shared(FEEDBACK_CARDS)?.at }; }

  dismiss(item, cx) {
    if (this.busy[item.id]) return;
    if (this.editing === item.id) this.stopEditing();
    this.command(item, ["dismiss", "--id", item.id], cx, () => { this.done[item.id] = true; });
  }

  // One bin/feedbacks.py command of a card; a refusal shows on the card and keeps its text.
  command(item, args, cx, then) {
    this.busy[item.id] = true;
    delete this.errors[item.id];
    cx.notify();
    cx.spawn(async (cx) => {
      let out = null;
      try {
        const r = await exec("python3", [FEEDBACK_SCRIPT, ...args], { timeout: 120000 });
        out = parse(r?.stdout) ?? { ok: false, error: `not done (${r?.code ?? "no answer"})` };
      } catch (e) {
        out = { ok: false, error: String(e) };
      }
      delete this.busy[item.id];
      if (this.closed) { if (out.ok && args[0] === "unhold") this.setDraft(item.id, out.text); return; }
      if (out.ok) then(out);
      else this.errors[item.id] = out.error ?? "not done";
      cx.notify();
    });
  }

  showTerminal(item) {
    if (item.gone) return;
    this.closeSelf();
    if (this.inPanel && props()?.panelOverlay) closePanel(); // PANEL OVERLAY: the card goes with the terminal shown
    openNotice(run, panes(), { terminal: item.terminal }, spaces(), setShared);
  }

  keyDown(e, cx, flat) {
    const m = e.modifiers ?? {}, k = e.key;
    // FREE TEXT AREA: an Enter the text area passed on after its submit never acts again.
    if (k === "enter" && !m.shift && Date.now() - (this.enterAt ?? 0) < 150) { cx.stop_propagation(); return; }
    if (this.editing) {
      if (k === "escape") this.stopEditing();
      else if (k === "enter") {
        if (m.shift) return;
        // A build whose text area emits no submit: confirm the text as it was at this key.
        const before = String(this.input.value() ?? ""), at = Date.now();
        cx.timer.after(60, (cx) => { if (this.editing && (this.enterAt ?? 0) < at) { this.input.set_value(before); this.confirmTyped(cx, false); } });
        return;
      } else if (k === "tab" || ((k === "up" || k === "down") && edgeLine(this.input.value(), this.input.selected_range()?.start, k === "up" ? -1 : 1))) {
        this.stopEditing();
        this.keyDown(e, cx, flat);
        return;
      } else return;
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (m.control || m.alt) return;
    const item = flat.find((c) => c.id === this.cursor?.item);
    if (m.meta || m.platform) {
      if (k !== "o" || !item) return;
      this.showTerminal(item);
    } else if (k === "escape") { if (this.inPanel) return; this.closeSelf(); }
    else if (k === "up" || k === "down") this.cursor = moveCursor(flat, this.cursor, k === "up" ? -1 : 1);
    else if (k === "tab") this.cursor = jumpItem(flat, this.cursor, m.shift ? -1 : 1);
    else if (!item || this.busy[item.id]) return;
    else if (k === "l" && !m.shift) { cx.stop_propagation(); this.sendToEnd(item, cx); this.scrollToCursor(); return; }
    else if (k === "enter") {
      if (this.cursor.row < 0) this.cursor = { ...this.cursor, row: 0 };
      else this.edit(item, cx);
    } else return;
    this.picked = this.cursor?.item ?? null;
    cx.stop_propagation();
    this.scrollToCursor();
    cx.notify();
  }

  render() {
    const t = theme(), panel = this.inPanel;
    beginSpinners(this.spin);
    if (panel) {
      if (!copyShown("feedbacks")) return div().id("herdr-feedbacks").size_full();
      const at = wantsFocus("feedbacks", this.focusAt);
      if (at) { this.focusAt = at; focusLater(this.cx, () => { if (copyShown("feedbacks")) this.handle.focus(); }); } // never in render
    }
    const { groups, flat } = this.settle();
    const left = this.editing; // its card left the feed or the filter: the field goes, its text stays
    if (left && !flat.some((c) => c.id === left)) focusLater(this.cx, () => { if (this.editing === left && !this.closed) this.stopEditing(); });
    const children = [];
    this.layout = [];
    for (const g of groups) {
      children.push(this.groupHeader(t, g));
      this.layout.push(`group:${g.key}`);
      for (const item of g.items) { children.push(this.card(t, item)); this.layout.push(item.id); }
    }
    const total = this.counts.all, ready = Boolean(shared(FEEDBACK_CARDS));
    const empty = (title, text) => v_flex().flex_1().items_center().justify_center().py(40).gap(6)
      .child(div().text_size(13).text_color(t.muted).child(title))
      .child(div().text_size(11.5).text_color(t.dim).child(text));
    const view = v_flex().id("herdr-feedbacks").track_focus(this.handle).size_full().min_h(0).min_w(0).bg(panel ? t.background : t.popover)
      .text_color(t.foreground).text_size(12.5)
      .on_key_down((e, cx) => this.keyDown(e, cx, flat))
      .when(!panel, (el) => el.on_mouse_down_out((_e, cx) => { cx.stop_propagation(); this.closeSelf(); }))
      .child(h_flex().flex_none().h(panel ? 42 : 40).px(panel ? 14 : 16).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(panel ? 12.5 : 13.5).when(!panel, (d) => d.font_semibold()).child("Feedbacks"))
        .when(total > 0, (el) => el.child(div().px(6).rounded(8).bg(t.hover).text_size(11).text_color(t.muted).child(String(total))))
        .child(div().flex_1())
        .when(!ready, (el) => el.child(div().text_size(11).text_color(t.dim).child("reading…")))
        .children([panel ? panelCloseButton(t) : null].filter(Boolean)))
      .when(ready, (el) => el.child(this.filterBar(t)))
      .child(v_flex().id("feedbacks-body").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).px(14).py(10).gap(10)
        .when(ready && !flat.length && total > 0, (el) => el.child(empty("No feedbacks with these priorities", "Pick All to see every one")))
        .when(ready && total === 0, (el) => el.child(empty("No warnings", "Decisions an Orchestrator took that are costly to undo show here")))
        .children(children))
      .child(h_flex().flex_none().h(30).px(16).gap(14).items_center().border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
        .child(div().min_w(0).truncate().child(`↑↓ move · ⏎ type · Tab next · L later · ⌘O terminal${panel ? "" : " · Esc close"}`)));
    return panel ? panelRoot(view) : view; // PANEL OVERLAY: the overlay copy as the panel card
  }

  filterBar(t) {
    const f = this.filter(), c = this.counts;
    const chip = (key, label, n, on) => h_flex().id(`ffilter-${key}`).flex_none().h(24).px(8).gap(5).items_center().rounded(12)
      .cursor_pointer().border(1).border_color(on ? t.accent : t.border)
      .bg(on ? t.selected : t.chrome).hover((el) => el.bg(on ? t.selected : t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); this.setFilter(key, cx); })
      .child(div().text_size(11.5).text_color(on ? t.foreground : n ? t.muted : t.dim).when(on, (d) => d.font_semibold()).child(label))
      .child(div().text_size(11).text_color(t.dim).child(String(n)));
    return h_flex().id("feedbacks-filter").flex_none().flex_wrap().px(14).py(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(chip("all", "All", c.all, !f.length))
      .children(PRIORITY_KEYS.map((p) => chip(p, p <= 5 ? `P${p}` : "No priority", c[p], f.includes(p))));
  }

  groupHeader(t, g) {
    const s = (g.space && this.spaceById.get(g.space)) || null;
    const name = s?.name || g.name;
    const icon = s ? spaceIcon(s, this.allPanes) : null;
    const avatar = icon ? image(icon).w(18).h(18).flex_none().rounded(5)
      : h_flex().size(18).flex_none().rounded(5).bg(spaceColor(t, s)).items_center().justify_center()
        .text_size(10.5).font_bold().text_color("#ffffff").child([...(name ?? "")][0]?.toUpperCase() ?? "?");
    return h_flex().id(`fgroup-${g.key}`).flex_none().gap(8).pt(4).items_center()
      .child(avatar)
      .child(div().min_w(0).truncate().text_size(13).text_color(t.foreground).child(name))
      .when(g.priority <= 5, (el) => el.child(div().flex_none().px(5).rounded(4).border(1).border_color(t.border).text_size(10).text_color(t.muted).child(`P${g.priority}`)))
      .child(div().flex_1().h(1).bg(t.border));
  }

  card(t, item) {
    const selected = this.cursor?.item === item.id, pane = this.paneOf.get(item.terminal), busy = Boolean(this.busy[item.id]);
    const small = (id, label, tip, on) => div().id(id).flex_none().px(6).py(1).rounded(4).text_size(10.5).text_color(on ? t.muted : t.dim).tooltip(tip)
      .when(Boolean(on), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); on(cx); }))
      .child(label);
    const part = (label, text) => v_flex().min_w(0).gap(1)
      .child(div().text_size(11).text_color(t.dim).child(label))
      .children(text.split("\n").map((l) => div().min_w(0).whitespace_normal().text_size(12).text_color(t.muted).child(l || " ")));
    const box = v_flex().id(`fitem-${item.id}`).flex_none().min_w(0).rounded(8).border(1)
      .border_color(selected ? t.accent : t.border).bg(t.background).p(12).gap(8)
      .on_click((_e, cx) => { this.picked = item.id; if (!selected) { this.cursor = { item: item.id, q: 0, row: 0 }; cx.notify(); } })
      .child(h_flex().min_w(0).gap(6).items_center()
        .child(terminalIcon(pane ? displayProgram(pane) : null, 14, t.muted, true))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(tabOf(item) || item.terminal))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(age(item.at)))
        .child(small(`flater-${item.id}`, "Later", "Send to the end of the feed (L)", (cx) => this.sendToEnd(item, cx)))
        .child(small(`fopen-${item.id}`, "Open", item.gone ? "The Orchestrator has closed" : "Show its terminal (⌘O)", item.gone ? null : () => this.showTerminal(item)))
        .child(small(`fdismiss-${item.id}`, "Dismiss", "Remove this card", (cx) => this.dismiss(item, cx))))
      .when(Boolean(item.agent), (el) => el.child(h_flex().min_w(0).child(div().min_w(0).truncate().px(5).rounded(4).bg(t.hover).text_size(10.5).text_color(t.muted).child(item.agent))))
      .child(div().min_w(0).whitespace_normal().text_size(13).font_semibold().child(item.decision))
      .child(part("Looked obvious because", item.why))
      .child(part("To undo", item.undo))
      .when(item.links.length > 0, (el) => el.child(h_flex().min_w(0).flex_wrap().gap(8).children(item.links.map((link, i) =>
        div().id(`flink-${item.id}-${i}`).min_w(0).truncate().cursor_pointer().text_size(11.5).text_color(t.accent).hover((s) => s.underline())
          .tooltip(link.url).on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(link.url); }).child(link.label || link.url)))))
      .children(feedbackState(item).map((s) => div().min_w(0).whitespace_normal().text_size(11).text_color(s.warn ? t.ansi3 : t.muted).child(s.text)))
      .child(this.field(t, item, selected));
    // SENDING LAYER: it takes the presses meant for the card under it.
    if (busy || item.feedback?.state === "sending") box.relative().child(v_flex().id(`fsending-${item.id}`).absolute().inset_0().rounded(8).bg(SENDING_DIM)
      .items_center().justify_center().cursor_default()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => cx.stop_propagation())
      .child(spinner(MOD, 18, "#ffffff")));
    if (this.errors[item.id]) box.child(div().whitespace_normal().text_size(11).text_color(t.ansi1).child(this.errors[item.id]));
    return box;
  }

  // The text field: the text area while typing, else the typed text (Send) or the held one (Edit).
  field(t, item, selected) {
    const held = item.feedback?.text ?? "", draft = this.draftOf(item.id), text = held || draft;
    const line = h_flex().id(`ffield-${item.id}`).min_w(0).gap(8).px(8).py(4).rounded(5).items_start().cursor_pointer()
      .when(selected && this.cursor.row === 0, (s) => s.bg(t.selected ?? t.hover)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.cursor = { item: item.id, q: 0, row: 0 };
        this.picked = item.id;
        if (this.editing !== item.id) this.edit(item, cx);
        cx.notify();
      })
      .child(div().flex_none().w(18).text_size(11).text_color(t.dim).child("✎"));
    if (this.editing === item.id) return line.child(Textarea.new(this.input).flex_1().min_w(0).text_size(12.5));
    line.child(v_flex().flex_1().min_w(0).text_size(12.5).text_color(text ? t.foreground : t.dim)
      .children((text || "Send feedback about this…").split("\n").map((l) => div().min_w(0).whitespace_normal().child(l || " "))));
    if (held) line.child(div().flex_none().text_size(11).text_color(t.muted).child("Edit"));
    else if (draft) line.child(div().id(`fsend-${item.id}`).flex_none().px(6).rounded(4).text_size(11).text_color(t.foreground).hover((s) => s.bg(t.selected ?? t.hover))
      .tooltip("Send to the Orchestrator").on_click((_e, cx) => { cx.stop_propagation(); this.send(item, cx); }).child("Send"));
    return line;
  }
}
