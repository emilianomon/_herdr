// _herdr: the Notifications list (herdr-dev skill, references/sidebar.md, NOTIFICATIONS LIST): the agent events
// of bin/agent-notify.py that wait on the user (Plan waiting / Answer needed), in the sidebar right above Usage; in
// the order the heading's sort menu picks (shared SORT: space order (default), newest or oldest first). tab-namer adds
// and prunes the shared list (notices.js). A click on a row shows that terminal, like Cmd+Shift+N (tab-namer.next-notice)
// does for the next one; the item stays until it is answered. A question in a reply (no dialog, item.blocked false) may
// never get an answer: its row shows an x while hovered, in place of the time, that drops it. Hidden while the list is empty.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Popover } from "gpui-base";
import { panes, spaces, run, theme, shared, setShared } from "herdr";
import { FoldSection, HEAD } from "./fold-section.js";
import { terminalIcon, displayProgram } from "./terminal-icon.js";
import { NOTICES, SORT, SORTS, sortMode, noticeList, shownNotices, noticePlace, dropNotice, openNotice } from "./notices.js";
// RESPONSIVE MODES: a short window shows fewer rows.
import { isShort } from "./responsive.js";

const ROW = 26;
const PAD = 4;
const MAX_ROWS = 6;
const SHORT_ROWS = 2; // RESPONSIVE MODES: a window under 560 px high (short) shows 2 rows, the rest scroll
export const maxRows = () => (isShort() ? SHORT_ROWS : MAX_ROWS);
const clock = (at) => {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

export default class Notices extends View {
  init() {
    this.fold = new FoldSection({
      node: "notices",
      divider: true,
      open: () => {
        const n = noticeList(shared(NOTICES)).length;
        return n ? { px: HEAD + Math.min(n, maxRows()) * ROW + PAD } : null;
      },
    });
  }

  open(item) {
    try { openNotice(run, panes(), item); }
    catch (e) { console.log(`herdr-notices: open failed: ${e}`); }
  }

  dismiss(item) {
    const list = noticeList(shared(NOTICES));
    const next = dropNotice(list, item.terminal);
    if (next !== list) setShared(NOTICES, next);
  }

  // Heading sort menu: space order (the Spaces list order) / newest first / oldest first; a press on it does not fold the
  // section. Open state as t3-limits' toggle(): a press on the open trigger closes it and does not open it again.
  sorter(t, mode) {
    const label = SORTS.find(([key]) => key === mode)[1];
    const close = (cx) => {
      if (!this.sortOpen) return;
      this.sortOpen = false;
      this.sortShut = Date.now();
      cx.notify();
    };
    const trigger = div().id("notices-order").size(22).flex_none().flex().items_center().justify_center().rounded(6)
      .text_color(this.sortOpen ? t.foreground : t.dim).when(this.sortOpen, (el) => el.bg(t.hover))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .role("button").accessibility_label(`Sort: ${label}`).tooltip(`Sort: ${label}`)
      .on_click((_e, cx) => cx.stop_propagation())
      .child(svg(`mods/herdr-notices/sort-${mode}.svg`).size(14));
    const popover = Popover.new("notices-sort").anchor("top_right").open(Boolean(this.sortOpen))
      .on_open_change((open, cx) => {
        if (!open) return close(cx);
        if (Date.now() - (this.sortShut ?? 0) < 400) return;
        this.sortOpen = true;
        cx.notify();
      })
      .trigger(trigger);
    if (!this.sortOpen) return popover.content(div());
    const rows = SORTS.map(([key, text]) => h_flex().id(`notices-sort-${key}`).h(26).px(8).gap(8).items_center().rounded(5)
      .cursor_pointer().when(key === mode, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); close(cx); if (key !== mode) setShared(SORT, key); })
      .child(div().w(12).flex_none().text_size(11).text_color(t.accent).child(key === mode ? "✓" : ""))
      .child(svg(`mods/herdr-notices/sort-${key}.svg`).size(13).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(text)));
    return popover.content(v_flex().w(200).p(4).gap(1).rounded(8).bg(t.popover).border_1().border_color(t.border)
      .shadow_lg().children(rows));
  }

  row(t, item, paneOf) {
    const pane = paneOf.get(item.terminal);
    const icon = terminalIcon(displayProgram(pane), 14, t.foreground, Boolean(pane && item.orc))
      ?? div().size(7).mx(3).flex_none().rounded(4).bg(t.blocked);
    const end = this.hovered === item.terminal && !item.blocked
      ? div().id(`notice-x-${item.terminal}`).size(18).flex().items_center().justify_center().rounded(5).text_color(t.dim)
        .hover((s) => s.bg(t.selected).text_color(t.foreground)).role("button").accessibility_label("Dismiss").tooltip("Dismiss")
        .on_click((_e, cx) => { cx.stop_propagation(); this.dismiss(item); cx.notify(); })
        .child(svg("mods/pane/close.svg").size(10))
      : div().text_size(11).text_color(t.dim).child(clock(item.at));
    return h_flex().id(`notice-${item.terminal}`).h(ROW).flex_none().px(12).gap(8).items_center()
      .rounded(6).mx(4).cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(`${item.title} · ${item.where}`)
      .on_click(() => this.open(item))
      .on_hover((over, cx) => {
        const next = over ? item.terminal : this.hovered === item.terminal ? null : this.hovered;
        if (next !== this.hovered) { this.hovered = next; cx.notify(); }
      })
      .child(icon)
      .child(div().flex_none().text_size(12).font_medium().text_color(t.blocked).child(item.title))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(item.where ?? item.terminal))
      .child(h_flex().min_w(30).flex_none().justify_end().child(end));
  }

  render() {
    const t = theme();
    const list = noticeList(shared(NOTICES));
    this.fold.fit();
    if (!list.some((n) => n.terminal === this.hovered)) this.hovered = null; // its row left under the pointer: no hover end
    if (!list.length) { this.sortOpen = false; return div(); } // the menu does not reopen with the next item
    const mode = sortMode(shared(SORT));
    const count = div().px(6).h(16).flex().items_center().rounded(5).bg(t.blocked + "26")
      .text_size(10.5).font_semibold().text_color(t.blocked).child(String(list.length));
    if (this.fold.folded) return this.fold.view({ t, id: "notices-section", title: "Notifications", body: null, actions: [this.sorter(t, mode), count] });
    const paneOf = new Map();
    for (const p of panes()) if (p.terminal && !paneOf.has(p.terminal)) paneOf.set(p.terminal, p);
    const body = v_flex().id("notice-list").flex_1().min_h(0).pb(PAD).overflow_y_scroll()
      .children(shownNotices(list, mode, mode === "space" ? noticePlace(spaces(), [...paneOf.values()]) : undefined).map((item) => this.row(t, item, paneOf)));
    return this.fold.view({ t, id: "notices-section", title: "Notifications", body, actions: [this.sorter(t, mode), count] });
  }
}
