// Tab switcher (_herdr): Ctrl+Tab, as in an editor.
//   Quick Ctrl+Tab (Ctrl up within 500 ms): back to the last active tab, in any space.
//   Ctrl held 500 ms: a list of the tabs, most recent first (all spaces). Each further Tab moves one
//   row deeper, Shift+Tab / Up one back, Down one on; Ctrl up opens the highlighted tab; Enter or a
//   click opens a row; Esc closes with no switch.
// Opened by tab-namer (key ctrl-tab -> "tab-namer.last-tab") with run("mod.open", { name: "tab-switcher" }),
// as the popup of mod.json. The app keymap gets Ctrl+Tab / Ctrl+Shift+Tab before this popup does, so
// tab-namer forwards them as shared "tab-switcher.step" { dir, at }. The tab history (ids, most recent
// first) comes from shared "tab-namer.history". Shared "tab-switcher.closed" = when it last closed.
// No API reads the held modifiers: Ctrl counts as held once an event shows it (a Tab key up or repeat
// with Ctrl, a forwarded step); with none by 500 ms the press was a quick tap.
// Source: _herdr/herdr-mods/tab-switcher, installed by bin/tab-namer-install.sh.
import { terminalIcon, isOrchestratorTerminal, displayProgram, isAgentPane } from "./terminal-icon.js";
import { View, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spinner, SpinPool, beginSpinners } from "./spinner.js"; // _herdr: stepped spinner views (spinner.js)
import { spaces, panes, run, theme, props, closeOverlay, shared, setShared } from "herdr";
import { spaceIcon } from "./space-icon.js";
import { viewport } from "./responsive.js"; // RESPONSIVE MODES

const HOLD_MS = 500;
const ROW = 34, MAX_ROWS = 12;
// RESPONSIVE MODES: the overlay is 0.96 of the window (mod.json); the card is 520 px at most, centered, so a 360-480 px
// window still fits it. A press beside the card closes the switcher with no switch.
const CARD = 520, SHARE = 0.96;
function cardWidth() {
  const v = viewport();
  return v ? Math.min(CARD, Math.floor(v.width * SHARE)) : CARD;
}
const STEP = "tab-switcher.step", CLOSED = "tab-switcher.closed", HISTORY = "tab-namer.history";

// Space letter colors: the same as the picker (shared "space.colors"; a new space gets a theme color).
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
function spaceColor(t, p) {
  if (p.name === "~") return t.dim;
  const c = (shared("space.colors") ?? {})[p.id] ?? "ansi6";
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
}

export default class TabSwitcher extends View {
  init(_props, cx) {
    this.spin = new SpinPool(cx); // _herdr: stepped spinners
    this.opened = Date.now();
    this.rows = this.build();
    this.at = Math.min(1, this.rows.length - 1);
    this.held = false;
    this.shown = false;
    this.done = false;
    this.local = 0; // when a key here last moved the selection
    this.step = shared(STEP)?.at ?? 0; // steps sent before it opened are old
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(30, () => this.handle.focus());
    cx.timer.after(HOLD_MS, (cx) => {
      if (this.done) return;
      if (!this.held) return this.go(this.at);
      this.shown = true;
      cx.notify();
    });
    // Forwarded steps (the app keymap took the key).
    cx.timer.every(40, (cx) => {
      const s = shared(STEP);
      if (this.done || !s || !(s.at > this.step)) return;
      this.step = s.at;
      this.held = true;
      if (s.at - this.local > 80) this.move(s.dir);
      cx.notify();
    });
  }

  // Rows: the history tabs that still exist, then the others in space order. Row 0 = the shown tab.
  build() {
    const all = [];
    for (const space of spaces()) for (const tab of space.tabs) all.push({ tab, space });
    const byId = new Map(all.map((r) => [r.tab.id, r]));
    const cur = spaces().find((s) => s.active)?.tabs.find((t) => t.active)?.id;
    const ids = [...new Set([cur, ...(shared(HISTORY) ?? [])])].filter((id) => byId.has(id));
    const seen = new Set(ids);
    return [...ids.map((id) => byId.get(id)), ...all.filter((r) => !seen.has(r.tab.id))];
  }

  move(dir) {
    const n = this.rows.length;
    if (n) this.at = (this.at + dir + n) % n;
  }

  dismiss() {
    if (this.done) return;
    this.done = true;
    setShared(CLOSED, Date.now());
    closeOverlay(props().overlay);
  }

  // View cleanup hook: also when the popup closes another way (a click beside it), so tab-namer
  // stops forwarding steps.
  async close() {
    this.done = true;
    setShared(CLOSED, Date.now());
  }

  go(i) {
    const r = this.rows[i];
    this.dismiss();
    if (!r || r.tab.active && r.space.active) return;
    try {
      if (!r.space.active) run("space.select", { id: r.space.id });
      run("tab.select", { id: r.tab.id });
    } catch (e) { console.log(`tab-switcher: switch failed: ${e}`); }
  }

  glyph(t, st) {
    if (st === "working") return spinner("tab-switcher", 12, t.working);
    return div().w(12).flex_none().text_color(t[st] ?? t.dim).child(st === "blocked" || st === "done" ? "●" : "");
  }

  name(tab) {
    if (!/^tb\d+$/.test(tab.name ?? "")) return tab.name;
    const p = panes().find((x) => x.tab === tab.id && isAgentPane(x)) ?? panes().find((x) => x.tab === tab.id);
    return displayProgram(p).name || "Terminal";
  }

  render() {
    beginSpinners(this.spin); // _herdr
    const t = theme();
    const root = v_flex().id("tab-switcher").track_focus(this.handle).size_full().items_center()
      .on_modifiers_changed((e, cx) => {
        if (e.modifiers.control) { this.held = true; return; }
        if (!this.done) this.go(this.at);
        cx.notify();
      })
      .on_key_up((e) => { if (e.modifiers.control) this.held = true; })
      .on_key_down((e, cx) => {
        if (e.modifiers.control) this.held = true;
        const k = e.key;
        if (k === "escape") this.dismiss();
        else if (k === "enter") this.go(this.at);
        else if (k === "tab") { this.move(e.modifiers.shift ? -1 : 1); this.local = Date.now(); }
        else if (k === "up") { this.move(-1); this.local = Date.now(); }
        else if (k === "down") { this.move(1); this.local = Date.now(); }
        else return;
        cx.stop_propagation();
        cx.notify();
      });
    if (!this.shown) return root;

    const ps = panes();
    const iconPanes = new Map();
    const tabPanes = new Map();
    for (const pane of ps) {
      if (!iconPanes.has(pane.tab) || (!isAgentPane(iconPanes.get(pane.tab)) && isAgentPane(pane))) iconPanes.set(pane.tab, pane);
      if (!tabPanes.has(pane.tab)) tabPanes.set(pane.tab, []);
      tabPanes.get(pane.tab).push(pane);
    }
    const avatar = (w) => {
      const icon = spaceIcon(w, ps);
      if (icon) return image(icon).w(18).h(18).flex_none().rounded(5);
      return h_flex().size(18).flex_none().rounded(5).bg(spaceColor(t, w)).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child([...(w.name ?? "")][0]?.toUpperCase() ?? "?");
    };
    // The visible window of rows keeps the selection in view.
    const n = this.rows.length, shown = Math.min(n, MAX_ROWS);
    const first = Math.max(0, Math.min(this.at - Math.floor(shown / 2), n - shown));
    const row = ({ tab, space }, i) => {
      const on = i === this.at, here = tab.active && space.active;
      const pane = iconPanes.get(tab.id);
      // The crown for a tab with any Orchestrator pane (ORCHESTRATOR BY CHILDREN), drawn with that pane's icon.
      const orcPane = isOrchestratorTerminal(pane, tab) ? pane : (tabPanes.get(tab.id) ?? []).find((p) => isOrchestratorTerminal(p, tab));
      const crown = orcPane ? terminalIcon(displayProgram(orcPane), 14, t.foreground, true) : null;
      return h_flex().id(`ts-${tab.id}`).h(ROW).flex_none().mx(4).px(10).gap(10).rounded(7).items_center().cursor_pointer()
        .bg(on ? t.selected : t.popover).hover((s) => s.bg(on ? t.selected : t.hover))
        .on_click(() => this.go(i))
        .child(avatar(space))
        .when(Boolean(crown), el => el.child(crown))
        .child(div().flex_1().truncate().text_color(t.foreground).when(on, (d) => d.font_semibold()).child(this.name(tab)))
        .when(here, (el) => el.child(div().text_size(11).text_color(t.dim).child("here")))
        .child(div().max_w(150).truncate().text_size(11).text_color(t.dim).child(space.name))
        .child(this.glyph(t, tab.status));
    };
    const narrowCard = cardWidth() < CARD;
    return root.child(
      v_flex().id("tab-switcher-card").w_full().max_w(CARD).py(6).gap(2).bg(t.popover).border_1().border_color(t.border).rounded_lg().shadow_lg().overflow_hidden().text_size(13)
        .on_mouse_down_out(() => this.dismiss())
        .child(h_flex().px(14).pt(4).pb(6).items_center()
          .child(div().flex_1().text_size(11).font_semibold().text_color(t.dim).child("Recent tabs"))
          // A narrow card keeps the key hint on one line (it truncates).
          .child(div().text_size(11).text_color(t.dim).when(narrowCard, (d) => d.min_w(0).truncate()).child("⌃ Tab / ⇧ Tab · release ⌃ to open · Esc")))
        .children(this.rows.slice(first, first + shown).map((r, j) => row(r, first + j))));
  }
}
