// herdr-feedbacks (_herdr, ORCHESTRATOR FEEDBACKS; spec: herdr-dev skill, references/panels.md): the Feedbacks panel, the
// warnings Orchestrators post about decisions that looked obvious and are costly to undo (bin/feedbacks.py post). It
// looks and works as the Questions panel (herdr-questions), whose view (feed-view.js) and feed helpers (questions.js) it
// shares: groups per space, PRIORITY FILTER, FIRST STAYS FIRST, LATER, SENDING LAYER and FREE TEXT AREA. A warning is no
// question: it never shows in the Questions feed, its count or a space's badge.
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
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { shared, exec } from "herdr";
import { terminalIcon, displayProgram } from "./terminal-icon.js";
import { FeedView, parse } from "./feed-view.js";
import { focusLater } from "./responsive.js";
import { BEAT_MS, questionsOpen, keepHead, flatItems, keepCursor, age, tabOf, toggleFilter, sendLater } from "./questions.js";
import { FEEDBACKS_OPEN, FEEDBACK_CARDS, FEEDBACK_DRAFTS, FEEDBACK_FILTER, FEEDBACK_LATER, FEEDBACK_SCRIPT, feedbackDrafts, withDraft,
  feedbackItems, feedbackState } from "./feedbacks.js";

const FEED = { child: "feedbacks", id: "f", title: "Feedbacks", open: FEEDBACKS_OPEN, later: FEEDBACK_LATER, filter: FEEDBACK_FILTER, prompt: "Type your feedback",
  keys: "↑↓ move · ⏎ type · Tab next · L later · ⌘O terminal",
  none: ["No warnings", "Decisions an Orchestrator took that are costly to undo show here"],
  filtered: ["No feedbacks with these priorities", "Pick All to see every one"] };

export default class Feedbacks extends FeedView {
  get feed() { return FEED; }

  init(_props, cx) {
    super.init(_props, cx);
    this.done = {}; // card id -> true: sent or dismissed here (an id is never used again)
    this.now = {}; // card id -> { feedback, at }: what its last command left, until the next scan
    this.errors = {}; // card id -> the refusal of its last command
    if (this.inPanel || !this.overlay) return; // not opened as the dialog (herdr-app check): no flag
    this.beat();
    cx.timer.every(BEAT_MS, () => {
      if (this.closed) return;
      const flag = questionsOpen(shared(FEEDBACKS_OPEN));
      if (flag && flag.overlay !== this.overlay) this.closeSelf(); // another copy owns the flag
      else this.beat();
    });
  }

  close() {
    this.leaveField();
    super.close();
  }

  list() {
    const cards = shared(FEEDBACK_CARDS), items = (cards?.items ?? []).filter((c) => !this.done[c.id])
      .map((c) => (this.now[c.id]?.at === cards.at ? { ...c, feedback: this.now[c.id].feedback } : c));
    return feedbackItems({ items }, this.own.get(FEEDBACK_DRAFTS), this.editing);
  }

  draftOf(id) { return feedbackDrafts(this.own.get(FEEDBACK_DRAFTS))[id] ?? ""; }

  setDraft(id, text) {
    if (this.done[id] || this.draftOf(id) === String(text ?? "")) return;
    this.own.set(FEEDBACK_DRAFTS, withDraft(this.own.get(FEEDBACK_DRAFTS), id, text));
  }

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

  setFilter(p, cx) {
    this.stopEditing();
    this.own.set(FEEDBACK_FILTER, toggleFilter(this.filter(), p));
    this.settle(false);
    cx.notify();
  }

  // LATER: the card goes to the end of the feed; the cursor goes to the card that took its place.
  sendToEnd(item, cx) {
    this.stopEditing();
    const at = this.order.indexOf(item.id), rest = this.order.filter((id) => id !== item.id);
    this.own.set(FEEDBACK_LATER, sendLater(this.own.get(FEEDBACK_LATER), item));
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

  leaveField(cx) {
    super.leaveField();
    cx?.notify?.();
  }

  edited() { return this.list().find((c) => c.id === this.editing); }

  confirm(item, text, cx) {
    this.setDraft(item.id, text);
    this.send(item, cx);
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

  itemKey(item, k, cx) {
    if (k !== "enter") return false;
    if (this.cursor.row < 0) this.cursor = { ...this.cursor, row: 0 };
    else this.edit(item, cx);
    return true;
  }

  content() {
    const shown = this.settle(), ready = Boolean(shared(FEEDBACK_CARDS));
    const left = this.editing; // its card left the feed or the filter: the field goes, its text stays
    if (left && !shown.flat.some((c) => c.id === left)) focusLater(this.cx, () => { if (this.editing === left && !this.closed) this.stopEditing(); });
    return { ...shown, ready, reading: !ready };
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
    if (busy || item.feedback?.state === "sending") box.relative().child(this.sending(item)); // SENDING LAYER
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
      });
    this.textRow(t, line, this.editing === item.id, text, "Send feedback about this…");
    if (this.editing === item.id) return line;
    if (held) line.child(div().flex_none().text_size(11).text_color(t.muted).child("Edit"));
    else if (draft) line.child(div().id(`fsend-${item.id}`).flex_none().px(6).rounded(4).text_size(11).text_color(t.foreground).hover((s) => s.bg(t.selected ?? t.hover))
      .tooltip("Send to the Orchestrator").on_click((_e, cx) => { cx.stop_propagation(); this.send(item, cx); }).child("Send"));
    return line;
  }
}
