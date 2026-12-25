// Modified from Herdr's `help` mod (Apache-2.0); see NOTICE.
// _herdr clone of the shipped "help" (the Keybinds sheet), opened by Cmd+/ (keys.json "mod.open:herdr-help", bound by
// bin/tab-namer-install.sh) and by Cmd+P "See shortcuts". Reads keys.json through keys(), like the shipped sheet, but
// names every _herdr command in plain words (LABELS), groups them by area, shows keys as macOS glyphs (⌘⇧T) and folds
// Cmd+1..9 / Ctrl+1..9 into one row each. Type to filter (keys, glyphs or names), Esc to leave. A new _herdr key needs
// its LABELS entry: node --test herdr-mods/herdr-help/check-help.cjs.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { keys, props, closeOverlay, theme } from "herdr";
import { viewport } from "./responsive.js"; // RESPONSIVE MODES

const LABELS = {
  // _herdr
  "mod.open:herdr-picker": "Go to… (search tabs, spaces, agents)",
  "mod.open:herdr-help": "Shortcuts",
  "herdr-spaces.prev": "Previous Spaces row",
  "herdr-spaces.next": "Next Spaces row",
  "herdr-tabs.prev": "Previous tab of the space",
  "herdr-tabs.next": "Next tab of the space",
  "tab-namer.last-tab": "Last tab · hold: tab switcher",
  "tab-namer.prev-tab": "Tab switcher: one back",
  "tab-namer.close-tab": "Close tab",
  "tab-namer.close-pane": "Close pane",
  "tab-namer.reopen-closed": "Reopen closed tab, pane or space",
  "tab-namer.orc-tab": "New Orchestrator",
  "tab-namer.next-notice": "Open top notification",
  "tab-namer.freeze-mark": "Freeze mark (lag log)",
  "tab-namer.review": "Review the shown space",
  "tab-namer.questions": "Questions (answer pending)",
  "tab-namer.feedbacks": "Feedbacks (Orchestrator warnings)",
  "herdr-tabs.toggle-review": "Review the shown space",
  "herdr-tabs.toggle-questions": "Questions (answer pending)",
  "herdr-tabs.toggle-feedbacks": "Feedbacks (Orchestrator warnings)",
  "herdr-tabs.toggle-overseer": "Overseer / Notes",
  "herdr-tabs.palette": "Actions (Review: Push)",
  "herdr-responsive.toggle-sidebar": "Show or hide the sidebar",
  // shipped
  "app.quit": "Quit",
  "app.hide": "Hide Herdr",
  "app.hide_others": "Hide others",
  "app.palette": "Command palette",
  "app.settings": "Settings",
  "app.help": "Keybinds (shipped sheet)",
  "app.zoom_in": "Zoom in",
  "app.zoom_out": "Zoom out",
  "app.zoom_reset": "Reset zoom",
  "tab.new": "New shell tab",
  "tab.next": "Next tab",
  "tab.prev": "Previous tab",
  "tab.close": "Close tab",
  "tab.rename": "Rename tab",
  "space.new": "New space",
  "space.next": "Next space",
  "space.prev": "Previous space",
  "space.rename": "Rename space",
  "agent.next": "Next agent",
  "agent.prev": "Previous agent",
  "layout.switch": "Switch layout",
  "pane.split:right": "Split right",
  "pane.split:down": "Split down",
  "pane.zoom": "Zoom pane",
  "pane.close": "Close pane",
  "terminal.copy": "Copy",
  "terminal.paste": "Paste",
  "terminal.paste_image": "Paste image",
  "send:\u001bb": "Word left",
  "send:\u001bf": "Word right",
  "send:\u0017": "Delete word",
  "send:\u0001": "Line start",
  "send:\u0005": "Line end",
  "send:\u0015": "Delete line",
};
// Numbered and directional commands, named from their argument.
const PATTERNS = [
  [/^herdr-tabs\.tab-(\d)$/, (n) => `Strip item ${n}`],
  [/^space\.select:(\d)$/, (n) => `Space ${n}`],
  [/^pane\.go:(\w+)$/, (d) => `Focus pane ${d}`],
  [/^pane\.swap:(\w+)$/, (d) => `Swap pane ${d}`],
];
// Cmd+1..9 / Ctrl+1..9: one row each (RANGES[i][1] = the row's name).
const RANGES = [
  [/^herdr-tabs\.tab-\d$/, "Strip item 1–9"],
  [/^space\.select:\d$/, "Space 1–9"],
];
// First match wins; the order is the order shown.
const GROUPS = [
  ["navigation", /^mod\.open:herdr-picker$|^herdr-(spaces|tabs)\.(prev|next)$|^tab-namer\.(last|prev)-tab$|^app\.palette$|^herdr-tabs\.palette$/],
  ["tabs", /^tab\.|^tab-namer\.(close-tab|reopen-closed)$|^herdr-tabs\.(?!toggle-)/],
  ["spaces", /^space\./],
  ["panes", /^pane\.|^tab-namer\.close-pane$/],
  ["agents", /^agent\.|^tab-namer\.(orc-tab|next-notice)$/],
  ["terminal", /^terminal\.|^send:/],
  ["panels and tools", /^tab-namer\.|^herdr-tabs\.toggle-|^mod\.open:/],
  ["window", /./],
];

// The shipped sheet's name for a command, the fallback.
function shippedLabel(action) {
  if (action.startsWith("send:")) return "type " + JSON.stringify(action.slice(5));
  const [name, arg] = action.split(":");
  const words = name.replace(/[._]/g, " ");
  return arg ? `${words} ${arg}` : words;
}

function label(action) {
  if (LABELS[action]) return LABELS[action];
  for (const [re, name] of PATTERNS) {
    const m = action.match(re);
    if (m) return name(m[1]);
  }
  return shippedLabel(action);
}

const MODS = { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘" };
const NAMED = { up: "↑", down: "↓", left: "←", right: "→", enter: "↩", tab: "⇥", backspace: "⌫", delete: "⌦", escape: "⎋", esc: "⎋", space: "Space", pageup: "⇞", pagedown: "⇟", home: "↖", end: "↘" };
// "cmd-shift-t" -> "⌘⇧T", "cmd--" -> "⌘-"; modifiers in the macOS order (⌃⌥⇧⌘).
function glyphs(combo) {
  let rest = combo;
  const held = new Set();
  for (let m = rest.match(/^(ctrl|alt|shift|cmd)-(.+)$/); m; m = rest.match(/^(ctrl|alt|shift|cmd)-(.+)$/)) {
    held.add(m[1]);
    rest = m[2];
  }
  const key = NAMED[rest] ?? (rest.length === 1 ? rest.toUpperCase() : rest.replace(/^f(\d+)$/, "F$1"));
  return Object.keys(MODS).filter((m) => held.has(m)).map((m) => MODS[m]).join("") + key;
}

// The rows to show: { section, keys, glyph, action, name }, ranges folded into one row at the first member's place.
function sheet(bindings) {
  const out = [];
  const folded = new Map();
  for (const k of bindings) {
    const range = RANGES.find(([re]) => re.test(k.action));
    const row = { ...k, glyph: glyphs(k.keys), name: label(k.action) };
    if (!range) { out.push(row); continue; }
    const id = `${k.section} ${range[1]}`;
    const at = folded.get(id);
    if (!at) {
      const first = { ...row, name: range[1], members: [row] };
      folded.set(id, first);
      out.push(first);
    } else at.members.push(row);
  }
  for (const r of folded.values()) {
    if (r.members.length < 2) { Object.assign(r, r.members[0]); delete r.members; continue; }
    r.members.sort((a, b) => a.keys.localeCompare(b.keys, undefined, { numeric: true }));
    r.glyph = `${r.members[0].glyph}…${r.members.at(-1).glyph}`;
    r.keys = r.members.map((m) => m.keys).join(" ");
  }
  return out;
}

// Rows matching the filter (keys, glyphs or name), grouped: [[group, rows], ...] without empty groups.
function grouped(rows, filter) {
  const f = filter.trim().toLowerCase();
  const hit = (r) => !f || r.keys.includes(f) || r.glyph.toLowerCase().includes(f) || r.name.toLowerCase().includes(f)
    || (r.members ?? []).some((m) => m.name.toLowerCase().includes(f) || m.glyph.toLowerCase().includes(f));
  const shown = rows.filter(hit);
  const seen = new Set();
  return GROUPS.map(([name, re]) => [name, shown.filter((r) => !seen.has(r) && re.test(r.action) && (seen.add(r), true))])
    .filter(([, list]) => list.length > 0);
}

// The list's height: a popup is as tall as its content, so a flex_1 list would get 0 px (the picker sizes its list too).
// Group title 18 + rows of 30 with gap 2, groups 10 apart, py 2; the empty line 30 + py 2; at most MAX_LIST, then it scrolls.
const MAX_LIST = 560;
function listHeight(groups) {
  if (!groups.length) return 34;
  const content = groups.reduce((sum, [, rows]) => sum + 18 + 32 * rows.length, 4 + 10 * (groups.length - 1));
  return Math.min(MAX_LIST, content);
}

// RESPONSIVE MODES: the overlay is 0.96 of the window with no frame (mod.json); the sheet draws its own card, 640 px at
// most (the shipped popup width), centered; a press beside it closes. Under 480 px the key column narrows to 88.
const CARD = 640, SHARE = 0.96, NARROW = 480;
function cardWidth() {
  const v = viewport();
  return v ? Math.min(CARD, Math.floor(v.width * SHARE)) : CARD;
}
const keyColumn = (width) => (width < NARROW ? 88 : 120);

export default class Help extends View {
  init(_props, cx) {
    this.filter = "";
    this.input = InputState.new({ placeholder: "Type a key or a name…" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); cx.notify(); });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
    this.rows = sheet(keys());
  }

  render() {
    const t = theme();
    const groups = grouped(this.rows, this.filter);
    const keyW = keyColumn(cardWidth());
    // The card: the look of Herdr's popup frame, drawn here (mod.json frame "none").
    const card = v_flex()
      .id("herdr-help")
      .track_focus(this.handle)
      .on_key_down((e) => {
        if (e.key === "escape") return closeOverlay(props().overlay);
      })
      .on_mouse_down_out(() => closeOverlay(props().overlay))
      .w_full()
      .max_w(CARD)
      .min_h(0)
      .p(18)
      .gap(14)
      .bg(t.popover)
      .border_1()
      .border_color(t.border)
      .rounded_lg()
      .shadow_lg()
      .overflow_hidden()
      .text_size(12)
      .child(
        h_flex()
          .h(22)
          .items_center()
          .justify_between()
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child("Shortcuts"))
          .child(div().id("herdr-help-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => closeOverlay(props().overlay)).child("Esc")),
      )
      .child(Input.new(this.input).h(36).flex_none().px(10).rounded(9).border_1().border_color(t.accent).bg(t.background).text_size(12.8).text_color(t.foreground))
      .child(
        v_flex()
          .id("herdr-help-list")
          .h(listHeight(groups))
          .min_h(0)
          .overflow_y_scrollbar()
          .py(2)
          .gap(10)
          .when(groups.length === 0, (el) => el.child(div().h(30).flex_none().px(8).flex().items_center().text_color(t.dim).child("No shortcut matches.")))
          .children(
            groups.map(([name, rows]) =>
              v_flex()
                .flex_none()
                .gap(2)
                .child(div().h(18).flex_none().text_size(11.5).font_medium().text_color(t.dim).child(name))
                .children(
                  rows.map((r) =>
                    h_flex()
                      .h(30)
                      .flex_none()
                      .px(8)
                      .gap(10)
                      .rounded(7)
                      .items_center()
                      .child(div().w(keyW).flex_none().text_color(t.accent).child(r.glyph))
                      .child(div().flex_1().truncate().text_color(t.foreground).child(r.name))
                      .when(r.section !== "global", (el) => el.child(div().text_size(11).text_color(t.dim).child(`in ${r.section}`))),
                  ),
                ),
            ),
          ),
      );
    return v_flex().id("herdr-help-frame").w_full().min_h(0).items_center().child(card);
  }
}
