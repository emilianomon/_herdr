// Modified from Herdr's `menu` mod (Apache-2.0); see NOTICE.
// herdr-menu: _herdr clone of Herdr's shipped "menu" (context menus), the layout's terminal_menu and the Spaces list
// menu (herdr-spaces). Opened as a popup with props { tab: "pane" | "tab" | "space" | "global", target }.
// ↑/↓ move, Enter runs, Esc closes. An item is [label, command, args].
// _herdr: NO WORKTREE ITEMS: the space menu has no New / Open / Remove worktree; the tab bar's
// + menu keeps its worktree entries.
// _herdr: Close pane / Close / Close space go through ./tab-pins.js (CLOSED TERMINALS: the closed
// terminals are recorded for Cmd+Shift+T and their process trees end). Source: herdr-mods/herdr-menu, installed
// by bin/tab-namer-install.sh. Re-clone (mod.clone {name: "menu"}) and re-add the close routing if the shipped menu changes.
// _herdr: SPACE PRIORITIES: a local space's menu sets its priority, P1 to P5, or clears it
// (./tab-pins.js; the current one shows a check). herdr-spaces groups the list by it.
// _herdr: RIGHT-CLICK ACTIONS: a local space's menu starts with the actions its hover card had
// ("Go to <Orchestrator tab>", the links the Orchestrator provider gives for the space), read when the menu opens
// (./hover-summary.js rowActions).
// _herdr: REVIEW DIALOG: a local space's menu offers "Review" after those actions: the
// git-graph dialog (role "review") with one tab per project of the space, each listing what its branch adds over its target.
// PANEL VIEWS: for the shown space it runs herdr-tabs show-review (contained or the dialog, the view used
// last); another space's Review is always the dialog (the contained Review follows the shown space).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, theme, keys, terminals, spaces, panes } from "herdr";
import { closePane, closeTab, closeSpace, PRIORITIES, spacePriorities, setSpacePriority } from "./tab-pins.js";
import { rowActions, rowActionItems, rowOrc } from "./hover-summary.js"; // _herdr: RIGHT-CLICK ACTIONS
import { openReviewWithChat } from "./review-chat.js"; // REVIEW CHAT: the Review dialog with its chat (fitted in the dialog margin: RESPONSIVE MODES)

// _herdr: the close items, recorded (./tab-pins.js).
const CLOSE = {
  "pane.close": (args) => closePane(args.pane),
  "tab.close": (args) => closeTab(args.id),
  "space.close": (args) => closeSpace(args.id),
};

function items(p, actions = []) {
  p = p ?? {};
  const tg = p.target ?? {};
  switch (p.tab) {
    case "pane": {
      // A kept sub-agent can go back under its parent, still running.
      const all = terminals();
      const term = all.find((t) => t.address === tg.terminal);
      const parent = term?.parent && all.find((t) => t.address === term.parent);
      // Once they go to the program, Shift+right-click still opens this menu.
      const toProgram = term?.labels?.["herdr.right-click"] === "program";
      // A terminal shown outside a tab (a layout terminal block, a window) has
      // no pane to split, zoom or close: its pane is the block's id.
      const inTab = panes().some((pane) => pane.pane === tg.pane);
      return [
        ...(inTab
          ? [
              ["Rename", "pane.rename", { pane: tg.pane }],
              ["Split right", "pane.split", { direction: "right", pane: tg.pane }],
              ["Split down", "pane.split", { direction: "down", pane: tg.pane }],
              ["Zoom", "pane.zoom", { pane: tg.pane }],
            ]
          : []),
        ...(term
          ? [
              toProgram
                ? ["Use Herdr right-click menu", "terminal.right_click", { terminal: term.address, to: "menu" }]
                : ["Send right-clicks to pane", "terminal.right_click", { terminal: term.address, to: "program" }],
            ]
          : []),
        ...(parent ? [[`Send back to ${parent.name || parent.address}`, "terminal.park", { terminal: term.address }]] : []),
        ...(inTab ? [["Close pane", "pane.close", { pane: tg.pane }]] : []),
      ];
    }
    case "tab":
      return [
        ["Rename", "tab.rename", { id: tg.id }],
        ["New tab", "tab.new", { space: tg.space }],
        ["Close", "tab.close", { id: tg.id }],
      ];
    case "space": {
      // _herdr: SPACE PRIORITIES, local spaces only (the Spaces list groups only those).
      const all = spaces();
      const space = all.find((s) => s.id === tg.id);
      const now = space && !space.machine ? spacePriorities(all).get(space.id) ?? null : undefined;
      const priority = now === undefined ? [] : [
        ...PRIORITIES.map((p) => [`P${p}`, "priority", { id: tg.id, p, on: now === p }]),
        ...(now ? [["No priority", "priority", { id: tg.id, p: null }]] : []),
      ];
      return [
        ...actions.map((a) => [a.label, "action", { icon: a.icon, run: a.run }]), // RIGHT-CLICK ACTIONS
        ...(space && !space.machine ? [["Review", "review", { id: tg.id }]] : []), // REVIEW DIALOG
        ["Rename", "space.rename", { id: tg.id }],
        ...priority,
        ["Close", "space.close", { id: tg.id }],
      ];
    }
    default:
      return [
        ["New space", "space.new", {}],
        ["Shortcuts", "mod.open", { name: "herdr-help" }], // _herdr: the herdr-help sheet (Cmd+/), not the shipped app.help
        ["Theme: graphite", "app.theme", { name: "graphite" }],
        ["Theme: ink", "app.theme", { name: "ink" }],
        ["Theme: moss", "app.theme", { name: "moss" }],
        ["Theme: atom one dark", "app.theme", { name: "atom-one-dark" }],
      ];
  }
}

function menuIcon(command, args) {
  if (command === "action") return args.icon; // _herdr: RIGHT-CLICK ACTIONS
  if (command === "review") return "mods/workspace-chrome/git-compare.svg"; // _herdr: REVIEW DIALOG
  if (command === "priority") return `mods/workspace-chrome/${args?.on ? "check" : args?.p ? "layers" : "minus"}.svg`; // _herdr
  const name = command.endsWith(".close") ? "x" : command.endsWith(".rename") ? "square-pen" : command.endsWith(".new") ? "plus" : command === "app.help" ? "terminal" : command === "app.theme" ? "settings" : command === "pane.split" ? (args?.direction === "down" ? "panel-bottom" : "panel-right") : command === "pane.zoom" ? "square" : "terminal";
  return `mods/workspace-chrome/${name}.svg`;
}

// The key bound to a command, for the hint on the right.
function shortcut(name, args) {
  // `pane.split:right` binds pane.split with { direction: "right" }.
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return k ? k.keys : "";
}

// _herdr: REVIEW DIALOG: the space's projects in one file diff dialog (the dialog box; the whole window on a phone),
// with the space's chat beside or below the diff (REVIEW CHAT, review-chat.js).
function openReview(space) {
  if (spaces().find((s) => s.id === space)?.active) { run("herdr-tabs.show-review"); return; } // PANEL VIEWS
  openReviewWithChat(space);
}

// _herdr: RIGHT-CLICK ACTIONS: how long a menu waits for its actions before it shows without them.
const ACTIONS_WAIT_MS = 400;

export default class Menu extends View {
  init(_props, cx) {
    this.at = 0;
    this.actions = []; // _herdr: RIGHT-CLICK ACTIONS (null: still reading)
    this.handle = cx.focus_handle();
    this.handle.focus();
    const p = props();
    const space = p?.tab === "space" && spaces().find((s) => s.id === p.target?.id);
    // _herdr: RIGHT-CLICK ACTIONS, local spaces only (the hover card was local only too).
    // The menu shows "…" until they are read (at most ACTIONS_WAIT_MS), then its full list once: a later answer is
    // dropped, so no item moves under the pointer or the keyboard selection.
    if (space && !space.machine) {
      this.actions = null;
      cx.spawn(async (cx) => {
        const found = rowActionItems(await rowActions(`space:${space.id}`, space.id).catch(() => null));
        if (this.actions !== null) return;
        this.actions = found;
        cx.notify();
      });
      cx.timer?.after?.(ACTIONS_WAIT_MS, (cx) => { // too slow: the Orchestrator item alone (no reads)
        if (this.actions === null) { this.actions = rowActionItems({ orc: rowOrc(`space:${space.id}`, space.id) }); cx?.notify?.(); }
      });
    }
  }

  choose(i, cx) {
    if (this.actions === null) return; // _herdr: RIGHT-CLICK ACTIONS: still reading ("…")
    const it = items(props(), this.actions)[i];
    if (!it) return;
    closeOverlay(props()?.overlay);
    if (CLOSE[it[1]]) CLOSE[it[1]](it[2]);
    else if (it[1] === "action") it[2].run(); // _herdr: RIGHT-CLICK ACTIONS
    else if (it[1] === "review") openReview(it[2].id); // _herdr: REVIEW DIALOG
    else if (it[1] === "priority") { // _herdr: SPACE PRIORITIES
      const space = spaces().find((s) => s.id === it[2].id);
      if (space) setSpacePriority(space, it[2].p);
    }
    else run(it[1], it[2]);
  }

  render(cx) {
    const t = theme();
    const list = this.actions === null ? [] : items(props(), this.actions); // _herdr: null: still reading
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (!list.length && e.key !== "escape") return; // _herdr: still reading
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .when(this.actions === null, (el) => el.child(div().h(31).px(8).flex().items_center().text_color(t.dim).child("…")))
      .children(
        list.map((it, i) =>
          v_flex()
            .when(i > 0 && (it[1].endsWith(".close") || (it[1] === "priority" && list[i - 1][1] !== "priority") || (it[1] !== "action" && list[i - 1][1] === "action") || list[i - 1][1] === "review" || it[1] === "app.help" || it[1] === "mod.open" || (it[1] === "app.theme" && list[i - 1][1] !== "app.theme")), el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
            .child(h_flex()
            .id(`mi-${i}`)
            .h(31)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .justify_between()
            .text_color(t.foreground)
            .when(i === this.at, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.choose(i, cx))
            .child(svg(menuIcon(it[1], it[2])).size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().min_w(0).truncate().child(it[0]))
            .child(div().text_size(11).text_color(t.dim).child(shortcut(it[1], it[2])))),
        ),
      );
  }
}
