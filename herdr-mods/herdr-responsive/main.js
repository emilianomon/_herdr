// RESPONSIVE MODES controller (herdr-dev skill, references/responsive.md). A 1 px block in the sidebar column
// (`responsive-controller`, bin/herdr-layout.py): its copy lives while the block is in the layout, also hidden.
// It is the only writer of the mode (shared "herdr.responsive"): every 500 ms, while the window is visible (SIDEBAR
// BLOCKS START excepted), it reads the window's drawable area (globalThis.window.viewport_size() / zoom) and the forced
// mode (Cmd+P Layout actions); only a change of mode runs layout commands and publishes the new state. Leaving wide
// saves the desktop sizes (sidebar, panel, margins) once; coming back restores them, with the side panel closed unless
// one was open at that moment (PANEL ON CLICK). In phone mode it also puts back
// the region's visibility when something else changed it (a restored layout, an old caller that shows the panel).
// Cmd+B: key command "herdr-responsive.toggle-sidebar" (cmd-b, bound by bin/tab-namer-install.sh) runs sidebarKey
// (./responsive.js) once per press, in whichever shown copy gets it (keyOnce; CMD+B in references/responsive.md).

import { View, div } from "gpui-kit";
import { layout, props, setShared, shared, window, checking, nextCommand } from "herdr";
import {
  STATE, FORCE, DESKTOP, RAIL, DEFAULT_PANEL, classify, find, openWidth, sidebarMin, regionCommands, runAll, viewport, state, wideFrom,
  panelOverlay, closePanelOverlay, reviewPanelBusy, sidebarKey, PANEL_RESIZED,
} from "./responsive.js";
import { closeWithKeys } from "./notes-view.js";

const TICK_MS = 500;
const RESIZE_SETTLE_MS = 2000; // a window that keeps its size this long is no longer being resized
const ENGINE = "mem-guard.engine";
const SIDEBAR_RAN = "__herdrSidebarRan";
const ENGINE_AT = "__herdrResponsiveAt";
const IDLE_CHECK = 10;

function hidden(root, id) {
  return !!find(root, id)?.hidden;
}

// The desktop sizes and visibility to restore when the window is wide again.
// SIDEBAR OPEN OR HIDDEN: an old rail (under RAIL px) or a weight size saves the width the sidebar opens at.
export function snapshot(root = layout()) {
  const sidebar = find(root, "sidebar");
  const panel = find(root, "panel");
  const px = sidebar?.size?.px;
  return {
    sidebarPx: px >= RAIL ? px : openWidth(),
    sidebarHidden: !!sidebar?.hidden,
    panelPx: panel?.size?.px ?? DEFAULT_PANEL,
    rightMargin: !hidden(root, "sheet-right-margin"),
    bottomMargin: !hidden(root, "work-bottom"),
  };
}

const show = (id, on = true) => [on ? "layout.show" : "layout.hide", { id }];

// The commands that put the layout in a mode (phone: in the region of `next`). `open`: a side panel is open; wide keeps it.
export function modeCommands(next, desktop, open = false) {
  if (next.mode === "phone") return regionCommands(next.region ?? "terminal");
  const d = desktop ?? {};
  // SIDEBAR OPEN OR HIDDEN: outside phone the sidebar is open at its width or hidden, as the user's button left it.
  // A rail saved before (under RAIL px) was the user's choice in wide (a tablet fold was never saved): hidden now.
  const oldRail = Number(d.sidebarPx) > 0 && d.sidebarPx < RAIL;
  const sidebarPx = d.sidebarPx >= RAIL ? Math.max(d.sidebarPx, sidebarMin()) : openWidth();
  const sidebarOff = !!d.sidebarHidden || oldRail;
  return [
    show("sidebar", !sidebarOff),
    ["layout.resize", { id: "sidebar", px: sidebarPx }],
    show("work"), show("main"),
    ["layout.resize", { id: "panel", px: d.panelPx ?? DEFAULT_PANEL }],
    show("panel", open && next.mode === "wide"), // PANEL ON CLICK; medium and tablet: over the terminals (PANEL OVERLAY)
    show("sheet-right-margin", d.rightMargin !== false),
    show("work-bottom", d.bottomMargin !== false),
  ];
}

// Does the layout still show the phone region it should? A node the layout lacks counts as right (no endless re-apply).
export function regionHolds(root, target) {
  const on = (id) => !find(root, id)?.hidden;
  const off = (id) => !find(root, id) || hidden(root, id);
  if (target === "sidebar") return on("sidebar") && off("work");
  if (target === "panel") return off("sidebar") && on("work") && off("main") && on("panel");
  return off("sidebar") && on("work") && on("main") && off("panel");
}

export class Controller {
  // host "sidebar" (block responsive-controller) runs always once started; host "work" (responsive-controller-work)
  // runs only while the sidebar is hidden, because a copy starts only when its block first shows: after a restart in the
  // phone terminal or panel region (or with a hidden sidebar) the sidebar copy never starts.
  constructor(host = "sidebar") {
    this.host = host;
    this.booted = false;
    this.reHide = false;
    this.flashedAgain = false;
    this.sidebarHidden = null;
    this.hiddenTicks = 0;
    this.started = false;
    this.lastKey = "";
    this.lastInput = "";
    this.born = globalThis[ENGINE_AT] ??= Date.now(); // PANEL OVERLAY: a panel opened before this script engine existed belongs to a past run
  }

  // One check. Returns the commands it ran (for the checks).
  tick() {
    const visible = window()?.visible !== false;
    if (this.host !== "work") globalThis[SIDEBAR_RAN] = true;
    if (!visible && this.host !== "work") return [];
    const size = viewport();
    const force = shared(FORCE) ?? "auto";
    // A visible window that reports no size for a moment (a display change) keeps its mode: no wide restore and back.
    if (!size && force === "auto" && this.started) return [];
    const prev = state();
    if (this.host === "work") {
      // SIDEBAR BLOCKS START: an app start with the sidebar hidden outside phone (in phone: a replaced script engine)
      // never starts the 1 px blocks of the sidebar column (tab-namer, the jobs controller, the sidebar copy of this
      // mod), because a copy starts only when its block first shows. This copy's first tick shows the sidebar for one
      // tick, the next hides it again.
      if (this.reHide) {
        this.reHide = false;
        this.sidebarHidden = true;
        const commands = [show("sidebar", false)];
        runAll(commands);
        return commands;
      }
      const replaced = this.engineReplaced(prev);
      if (replaced || (!this.booted && (visible || size))) {
        this.booted = true;
        // The mode this window gets now (the published one may be a past run's phone); after phone the sidebar was
        // hidden by its region, so it flashes only when the saved desktop also has it hidden, or when the script engine
        // was replaced.
        const saved = shared(DESKTOP) ?? null;
        const coming = classify(size, prev, force, wideFrom(saved ?? snapshot())).mode;
        const userHid = prev.mode !== "phone" || !!saved?.sidebarHidden;
        if ((replaced || (coming !== "phone" && userHid)) && find(layout(), "sidebar")?.hidden) {
          // The sidebar copy's first transition must not take the flashed sidebar for the user's choice: with nothing
          // saved, the sizes are saved now, while it is still hidden (wide restores them as they are and clears them).
          if (!shared(DESKTOP)) setShared(DESKTOP, snapshot());
          this.reHide = true;
          const commands = [show("sidebar")];
          runAll(commands);
          return commands;
        }
      }
      if (!visible) return [];
      if (!this.sidebarIsHidden(prev)) return [];
      // Taking over from the sidebar copy (the user hid the sidebar): adopt the published mode instead of a first
      // tick, which would re-apply the mode and show the sidebar again. A real change of mode still transitions.
      if (!this.started && shared(STATE)?.mode) {
        this.started = true;
        this.lastKey = `${prev.mode}|${prev.short}|${force}`;
      }
    }
    // PANEL OVERLAY: the panel card is placed for one window size and mode. Another size or mode closes it (the next open
    // uses the new place). PANEL ON CLICK: until the size settles that panel counts as open, so a window dragged wide in
    // steps shows it as the layout panel. A panel opened before this script engine was made (a past run) is dropped; one
    // opened later stays, also through the work copy's takeover after a sidebar hide. A moment with no window size (a
    // display change) keeps it.
    const open = panelOverlay();
    const resized = size && open?.w && (open.w !== Math.round(size.width) || open.h !== Math.round(size.height));
    const stale = open && !(Number(open.at) >= this.born);
    // PANEL VIEWS: a Push running in the contained Review keeps the card until it ends (closing it would stop the push).
    if (stale) closePanelOverlay();
    else if (open && (open.mode !== prev.mode || resized) && !reviewPanelBusy()) {
      closeWithKeys(closePanelOverlay);
      setShared(PANEL_RESIZED, Date.now());
    }
    const resizing = Date.now() - (Number(shared(PANEL_RESIZED)) || 0) < RESIZE_SETTLE_MS;
    // Same window size, forced mode and published state as the last tick: nothing to do outside phone (whose region
    // the layout may lose). The wide threshold is measured only when the window changes, so dragging the panel or the
    // sidebar wider in a wide window never hides the panel.
    const input = `${size?.width}|${size?.height}|${force}|${prev.mode}|${prev.region}`;
    if (this.started && input === this.lastInput && prev.mode !== "phone") return [];
    if (resizing && input !== this.lastInput) setShared(PANEL_RESIZED, Date.now());
    this.lastInput = input;
    // Wide needs the desktop sidebar + panel + the terminal's minimum: from the saved sizes, else the layout's own.
    // A width dragged outside wide counts at once (keepDragged), so a wide restore does not flip back to medium.
    let saved = shared(DESKTOP) ?? null;
    if (saved && prev.mode !== "phone") saved = this.keepDragged(saved);
    const next = { ...classify(size, prev, force, wideFrom(saved ?? snapshot())) };
    next.region = next.mode === "phone" ? (prev.mode === "phone" ? prev.region ?? "terminal" : "terminal") : "terminal";
    const key = `${next.mode}|${next.short}|${force}`;
    const first = !this.started;
    this.started = true;
    if (!first && key === this.lastKey) {
      if (next.mode === "phone" && size && !regionHolds(layout(), prev.region ?? "terminal")) {
        const commands = modeCommands(prev, null);
        runAll(commands);
        return commands;
      }
      return [];
    }
    this.lastKey = key;
    // A first tick in wide (a mod reload, a new script engine) finds the layout panel as the user left it.
    const wasOpen = prev.mode === "wide" ? !hidden(layout(), "panel")
      : !first && (resizing || (prev.mode === "phone" ? prev.region === "panel" : Boolean(open && !stale)));
    if (next.mode === "wide") setShared(PANEL_RESIZED, null);
    else if (wasOpen && prev.mode === "phone" && next.mode !== "phone") setShared(PANEL_RESIZED, Date.now());
    return this.transition(prev, next, size, first, wasOpen);
  }

  engineReplaced(prev) {
    if (this.flashedAgain || globalThis[SIDEBAR_RAN] || prev.mode !== "phone" || !(shared(ENGINE)?.replacedAt >= this.born)) return false;
    this.flashedAgain = true;
    return true;
  }

  transition(prev, next, size, first, panelOpen = false) {
    let desktop = shared(DESKTOP) ?? null;
    // SIDEBAR OPEN OR HIDDEN: a rail left by the old toggle in a wide window (nothing saved) becomes a hidden sidebar.
    if (first && next.mode === "wide" && !desktop) this.migrateRail();
    if (next.mode !== "wide" && !desktop) {
      // Leaving wide (or starting compact with nothing saved): the sizes to come back to.
      desktop = snapshot();
      setShared(DESKTOP, desktop);
    }
    // SIDEBAR OPEN OR HIDDEN: a width the user dragged outside wide (open, px) is the one to restore, not the older save.
    if (desktop && prev.mode !== "phone") desktop = this.keepDragged(desktop);
    const unchanged = prev.mode === next.mode && prev.short === next.short;
    let commands = [];
    // A short flag alone changes no layout; a first tick in wide with nothing saved leaves the desktop alone.
    if (!(unchanged && !first) && !(next.mode === "wide" && !desktop)) {
      commands = modeCommands(next, desktop, panelOpen);
      if (panelOpen && next.mode !== "wide" && next.region !== "panel") closeWithKeys(() => runAll(commands)); // the panel closes
      else runAll(commands);
    }
    if (next.mode === "wide" && desktop) setShared(DESKTOP, null);
    const published = { ...next, width: Math.round(size?.width ?? 0), height: Math.round(size?.height ?? 0) };
    const current = shared(STATE);
    if (JSON.stringify(current) !== JSON.stringify(published)) setShared(STATE, published);
    return commands;
  }

  keepDragged(desktop) {
    const sidebar = find(layout(), "sidebar");
    const px = sidebar?.size?.px;
    if (!sidebar || sidebar.hidden || !(px >= RAIL) || px === desktop.sidebarPx) return desktop;
    const kept = { ...desktop, sidebarPx: px };
    setShared(DESKTOP, kept);
    return kept;
  }

  migrateRail() {
    const sidebar = find(layout(), "sidebar");
    if (!sidebar || sidebar.hidden || !(sidebar.size?.px < RAIL)) return;
    runAll([["layout.hide", { id: "sidebar" }], ["layout.resize", { id: "sidebar", px: openWidth() }]]);
    setShared("sidebar.collapsed", true);
  }

  // Phone: the region says it (only the sidebar region shows the sidebar); else the layout, read every 10th tick.
  sidebarIsHidden(prev) {
    if (prev.mode === "phone") return prev.region !== "sidebar";
    if (this.sidebarHidden === null || ++this.hiddenTicks >= IDLE_CHECK) {
      this.hiddenTicks = 0;
      this.sidebarHidden = !!find(layout(), "sidebar")?.hidden;
    }
    return this.sidebarHidden;
  }
}

// CMD+B (key herdr-responsive.toggle-sidebar, references/responsive.md): a mod command reaches only shown copies; one
// of the two copies shows in every mode and region, and both may show. Herdr may hand the command to one shown copy or
// to each, so the copy that gets it runs it unless another copy ran it within KEY_GAP_MS (shared stamp): once a press.
const KEY_AT = "herdr.responsive.key-at";
const KEY_GAP_MS = 150;
export function keyOnce(now = Date.now()) {
  const gap = now - (Number(shared(KEY_AT)) || 0);
  if (gap >= 0 && gap < KEY_GAP_MS) return false;
  setShared(KEY_AT, now);
  return true;
}

export default class Responsive extends View {
  init(_props, cx) {
    this.controller = new Controller(props()?.host === "work" ? "work" : "sidebar");
    if (checking()) return;
    this.controller.tick();
    cx.timer.every(TICK_MS, () => this.controller.tick());
    cx.spawn(async () => {
      for (;;) {
        const command = await nextCommand();
        if (command === "toggle-sidebar" && keyOnce()) sidebarKey();
      }
    });
  }

  render() {
    return div();
  }
}
