// What the Questions and the Feedbacks panel share (_herdr; mods herdr-questions and herdr-feedbacks; spec: herdr-dev
// skill, references/panels.md): the frame, the groups per space, PRIORITY FILTER, the cursor keys, SENDING LAYER, FREE
// TEXT AREA and the dialog's open flag. A mod's `feed` holds its names, shared keys and texts; the mod itself gives its
// items (`list`, `content`), draws a `card`, keeps the typed text (`edited`, `keepTyped`), sets the filter and Later
// (`setFilter`, `sendToEnd`) and says what a card's own keys (`itemKey`) and a typed text (`confirm`) do; `stepFn`, how
// the cursor steps, and `scanError`, the text of a failed read, are optional.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Textarea, TextareaState, ScrollHandle } from "gpui-base";
import { spaces, panes, run, theme, shared, setShared, props, closeOverlay } from "herdr";
import { spacePriorities } from "./tab-pins.js";
import { openNotice } from "./notices.js";
import { OwnWrites } from "./own-writes.js";
import { spaceIcon, spaceColor, spaceAvatar } from "./space-icon.js";
import { spinner, SpinPool, beginSpinners } from "./spinner.js"; // SENDING LAYER: the stepped spinner (spinner.js)
import { copyShown, panelRoot, panelCopyClose, panelCloseButton, closePanel, wantsFocus, focusLater } from "./responsive.js"; // PANEL VIEWS
import { groupItems, moveCursor, jumpItem, edgeLine, textBeforeEnter, spaceOf, PRIORITY_KEYS, normFilter, priorityCounts, filterGroups, normLater } from "./questions.js";

const SENDING_DIM = "#0000008c"; // SENDING LAYER: about the dim Herdr draws behind a dialog (core does not expose it)
export const parse = (text) => { try { return JSON.parse(text ?? "null"); } catch { return null; } };

export class FeedView extends View {
  init(_props, cx) {
    this.cx = cx;
    this.inPanel = props()?.view === "panel"; // PANEL VIEWS: the contained copy
    this.overlay = props()?.overlay ?? null;
    this.handle = cx.focus_handle();
    this.spin = new SpinPool(cx, 2); // SENDING LAYER: one spinner a card being sent
    this.scroll = ScrollHandle.new();
    this.own = new OwnWrites();
    this.order = []; // the item ids on screen, in order
    this.head = null; // FIRST STAYS FIRST: the item kept first, or null
    this.picked = null; // FIRST STAYS FIRST: the item the user put the cursor on (keys, click) or an answer moved it to; the default cursor never counts
    this.cursor = null;
    this.busy = {}; // item id -> true while its command runs
    this.editing = null; // set while the free text field has the keyboard
    if (!this.inPanel) {
      this.handle.focus();
      cx.timer.after(30, () => this.handle.focus());
    }
    // FREE TEXT AREA: several lines; Shift+Enter breaks the line, Enter confirms.
    this.input = TextareaState.new({ placeholder: `${this.feed.prompt} · Enter sends · Shift+Enter new line · Esc leaves` });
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
    this.input.on("blur", (_e, cx) => this.leaveField(cx));
  }

  close() {
    this.closed = true;
    try { this.spin?.stop(); } catch {}
    try { this.scroll?.release(); } catch {}
    try { this.input?.release(); } catch {}
    if (this.inPanel) { if (props()?.panelOverlay) panelCopyClose(); return; } // PANEL OVERLAY
    if (shared(this.feed.open)?.overlay === this.overlay) setShared(this.feed.open, null);
  }

  closeSelf() {
    if (this.closed || this.inPanel) return; // PANEL VIEWS: the contained copy stays (the panel's × hides it)
    if (shared(this.feed.open)?.overlay === this.overlay) setShared(this.feed.open, null);
    if (this.overlay) closeOverlay(this.overlay);
  }

  beat() { setShared(this.feed.open, { overlay: this.overlay, seen: Date.now() }); }

  // The groups of the feed (questions.js groupItems). A card whose space is closed keeps its group by the saved name.
  groups(head = this.head) {
    const all = spaces(), tabSpace = new Map(), paneOf = new Map(), byName = new Map();
    for (const s of all) for (const c of s.tabs ?? []) tabSpace.set(c.id, s.id);
    this.allPanes = panes();
    for (const p of this.allPanes) if (p.terminal && !paneOf.has(p.terminal)) paneOf.set(p.terminal, p);
    // A terminal no pane shows (parked, in the background): its space by the name in its `where`, when one space has it.
    for (const s of all) if (!s.machine) byName.set(s.name, byName.has(s.name) ? null : s.id);
    this.paneOf = paneOf;
    this.spaceById = new Map(all.map((s) => [s.id, s]));
    const spaceIdOf = (i) => tabSpace.get(paneOf.get(i.terminal)?.tab) ?? (this.spaceById.has(i.space) ? i.space : null) ?? byName.get(spaceOf(i)) ?? null;
    const groups = groupItems(this.list(), spaceIdOf, spacePriorities(all), head, normLater(this.own.get(this.feed.later)));
    this.counts = priorityCounts(groups);
    this.whole = groups; // with the ones the filter hides
    return filterGroups(groups, this.filter()); // PRIORITY FILTER: the shown groups only
  }

  filter() { return normFilter(this.own.get(this.feed.filter)); }

  // The layout of a render: the error line, then each group's header and items.
  layoutOf(groups) { return [...(this.scanError ? ["error"] : []), ...groups.flatMap((g) => [`group:${g.key}`, ...g.items.map((i) => i.id)])]; }

  scrollToCursor() {
    const at = this.layout?.indexOf(this.cursor?.item) ?? -1;
    if (at >= 0) this.scroll.scroll_to_item(at);
  }

  // Focus leaving the field (a click elsewhere, Esc) keeps what was typed in the draft.
  leaveField() {
    this.keepTyped();
    this.editing = null;
  }

  stopEditing() {
    if (!this.editing) return;
    this.leaveField();
    this.handle.focus();
  }

  // FREE TEXT AREA: the typed text confirmed (Enter); `fromArea`: the text area put a new line for it first.
  confirmTyped(cx, fromArea) {
    const item = this.edited(), at = this.editing;
    if (!item) return;
    this.enterAt = Date.now();
    const value = String(this.input.value() ?? "");
    const text = fromArea ? textBeforeEnter(this.prevText ?? "", value, this.input.selected_range()?.start ?? value.length) : value;
    this.editing = null;
    this.handle.focus();
    this.confirm(item, text, cx, at);
    cx.notify();
  }

  showTerminal(item) {
    if (item.gone) return;
    this.closeSelf();
    if (this.inPanel && props()?.panelOverlay) closePanel(); // PANEL OVERLAY: the card goes with the terminal shown
    openNotice(run, panes(), { terminal: item.terminal });
  }

  keyDown(e, cx, flat) {
    const m = e.modifiers ?? {}, k = e.key;
    // FREE TEXT AREA: an Enter the text area passed on after its submit confirmed the text never acts again.
    if (k === "enter" && !m.shift && Date.now() - (this.enterAt ?? 0) < 150) { cx.stop_propagation(); return; }
    if (this.editing) {
      if (k === "escape") this.stopEditing();
      else if (k === "enter") {
        if (m.shift) return; // FREE TEXT AREA: the text area puts the new line
        // Seen before the text area's own Enter action: its submit confirms (and takes its new line out). A build whose
        // text area emits no submit: confirm the text as it was at this key, once no submit came.
        const before = String(this.input.value() ?? ""), at = Date.now();
        cx.timer.after(60, (cx) => { if (this.editing && (this.enterAt ?? 0) < at) { this.input.set_value(before); this.confirmTyped(cx, false); } });
        return;
      } else if (k === "tab" || ((k === "up" || k === "down") && edgeLine(this.input.value(), this.input.selected_range()?.start, k === "up" ? -1 : 1))) {
        this.stopEditing();
        this.keyDown(e, cx, flat);
        return;
      } else return;
      this.picked = this.cursor?.item ?? null;
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (m.control || m.alt) return;
    const item = flat.find((i) => i.id === this.cursor?.item);
    if (m.meta || m.platform) {
      if (k !== "o") return;
      if (item) this.showTerminal(item);
    } else if (k === "escape") { if (this.inPanel) return; this.closeSelf(); }
    else if (k === "up" || k === "down") this.cursor = moveCursor(flat, this.cursor, k === "up" ? -1 : 1, this.stepFn?.());
    else if (k === "tab") this.cursor = jumpItem(flat, this.cursor, m.shift ? -1 : 1, this.stepFn?.());
    else if (!item || this.busy[item.id]) return;
    else if (k === "l" && !m.shift) { cx.stop_propagation(); this.sendToEnd(item, cx); this.scrollToCursor(); return; } // LATER
    else if (!this.itemKey(item, k, cx)) return;
    this.picked = this.cursor?.item ?? null;
    cx.stop_propagation();
    this.scrollToCursor();
    cx.notify();
  }

  render() {
    const t = theme(), panel = this.inPanel, { child, title, keys, none, filtered } = this.feed;
    beginSpinners(this.spin);
    // PANEL VIEWS: a hidden contained copy draws nothing; one that shows takes the keyboard when a key or button opened it.
    if (panel) {
      if (!copyShown(child)) return div().id(`herdr-${child}`).size_full();
      const at = wantsFocus(child, this.focusAt);
      if (at) { this.focusAt = at; focusLater(this.cx, () => { if (copyShown(child)) this.handle.focus(); }); } // never in render
    }
    const { groups, flat, ready, reading } = this.content(), total = this.counts.all;
    this.layout = this.layoutOf(groups);
    const empty = ([head, text]) => v_flex().flex_1().items_center().justify_center().py(40).gap(6)
      .child(div().text_size(13).text_color(t.muted).child(head))
      .child(div().text_size(11.5).text_color(t.dim).child(text));
    const view = v_flex().id(`herdr-${child}`).track_focus(this.handle).size_full().min_h(0).min_w(0).bg(panel ? t.background : t.popover)
      .text_color(t.foreground).text_size(12.5)
      .on_key_down((e, cx) => this.keyDown(e, cx, flat))
      .when(!panel, (el) => el.on_mouse_down_out((_e, cx) => { cx.stop_propagation(); this.closeSelf(); }))
      .child(h_flex().flex_none().h(panel ? 42 : 40).px(panel ? 14 : 16).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(panel ? 12.5 : 13.5).when(!panel, (d) => d.font_semibold()).child(title))
        .when(total > 0, (el) => el.child(div().px(6).rounded(8).bg(t.hover).text_size(11).text_color(t.muted).child(String(total))))
        .child(div().flex_1())
        .when(reading, (el) => el.child(div().text_size(11).text_color(t.dim).child("reading…")))
        // PANEL VIEWS: no expand button (both show only contained; a phone's full-window copy has no collapse either).
        .children([panel ? panelCloseButton(t) : null].filter(Boolean)))
      .when(ready, (el) => el.child(this.filterBar(t)))
      .child(v_flex().id(`${child}-body`).flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).px(14).py(10).gap(10)
        .when(ready && !flat.length, (el) => el.child(empty(total ? filtered : none)))
        .when(Boolean(this.scanError), (el) => el.child(div().text_size(11.5).text_color(t.ansi1).child(this.scanError)))
        .children(groups.flatMap((g) => [this.groupHeader(t, g), ...g.items.map((item) => this.card(t, item))])))
      .child(h_flex().flex_none().h(30).px(16).gap(14).items_center().border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
        .child(div().min_w(0).truncate().child(panel ? keys : `${keys} · Esc close`)));
    return panel ? panelRoot(view) : view; // PANEL OVERLAY: the overlay copy as the panel card
  }

  filterBar(t) {
    const f = this.filter(), c = this.counts, { child, id } = this.feed;
    const chip = (key, label, n, on) => h_flex().id(`${id}filter-${key}`).flex_none().h(24).px(8).gap(5).items_center().rounded(12)
      .cursor_pointer().border(1).border_color(on ? t.accent : t.border)
      .bg(on ? t.selected : t.chrome).hover((el) => el.bg(on ? t.selected : t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); this.setFilter(key, cx); })
      .child(div().text_size(11.5).text_color(on ? t.foreground : n ? t.muted : t.dim).when(on, (d) => d.font_semibold()).child(label))
      .child(div().text_size(11).text_color(t.dim).child(String(n)));
    return h_flex().id(`${child}-filter`).flex_none().flex_wrap().px(14).py(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(chip("all", "All", c.all, !f.length))
      .children(PRIORITY_KEYS.map((p) => chip(p, p <= 5 ? `P${p}` : "No priority", c[p], f.includes(p))));
  }

  // As the space's row in the Spaces list: its project favicon (else its color square with the first letter), then its
  // live name (the item's `where` text when the space is not known here).
  groupHeader(t, g) {
    const s = (g.space && this.spaceById.get(g.space)) || null;
    const name = s?.name || g.name;
    return h_flex().id(`${this.feed.id}group-${g.key}`).flex_none().gap(8).pt(4).items_center()
      .child(spaceAvatar(spaceIcon(s, this.allPanes), name, () => spaceColor(t, s)))
      .child(div().min_w(0).truncate().text_size(13).text_color(t.foreground).child(name))
      .when(g.priority <= 5, (el) => el.child(div().flex_none().px(5).rounded(4).border(1).border_color(t.border).text_size(10).text_color(t.muted).child(`P${g.priority}`)))
      .child(div().flex_1().h(1).bg(t.border));
  }

  // SENDING LAYER: a dim layer over the whole card with a spinner in its middle; it takes the presses meant for the
  // rows under it.
  sending(item) {
    return v_flex().id(`${this.feed.id}sending-${item.id}`).absolute().inset_0().rounded(8).bg(SENDING_DIM)
      .items_center().justify_center().cursor_default()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => cx.stop_propagation())
      .child(spinner(`herdr-${this.feed.child}`, 18, "#ffffff"));
  }

  textRow(t, line, typing, text, hint) {
    line.child(div().flex_none().w(18).text_size(11).text_color(t.dim).child("✎"));
    if (typing) return line.child(Textarea.new(this.input).flex_1().min_w(0).text_size(12.5));
    return line.child(v_flex().flex_1().min_w(0).text_size(12.5).text_color(text ? t.foreground : t.dim)
      .children((text || hint).split("\n").map((l) => div().min_w(0).whitespace_normal().child(l || " "))));
  }
}
