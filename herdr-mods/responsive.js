// RESPONSIVE MODES (herdr-dev skill, references/responsive.md): the one source of the window modes and the
// sidebar toggle (SIDEBAR OPEN OR HIDDEN). Copied into every mod that adapts to the window by bin/tab-namer-install.sh.
// The controller mod herdr-responsive is the only writer of the mode; every other mod reads it here.
//   wide   the terminal keeps at least 720 px beside the sidebar and the side panel: as on the desktop (no change)
//   medium below that, down to 1100: an opened side panel covers the terminals, so the terminal keeps its room
//   tablet  700-1099: as medium, tab bar buttons as icons; the sidebar as the user left it
//   phone   < 700: one region at a time (sidebar / terminal / panel) fills the window
//   short   (flag) height < 560
// Logical px = the window's drawable area / settings().zoom. Leaving a mode needs 40 px more (no flapping).

import { div, svg } from "gpui-kit";
import { layout, run, settings, shared, setShared, props, openOverlay, closeOverlay, theme } from "herdr";

export const STATE = "herdr.responsive";          // {mode, short, region, width, height}: written by herdr-responsive
export const FORCE = "herdr.responsive.force";    // "auto" (default) | "wide" | "medium" | "tablet" | "phone": Cmd+P Layout actions
export const DESKTOP = "herdr.responsive.desktop"; // the desktop sizes saved when the window left wide
// PANEL OVERLAY (medium, tablet): the side panel opened over the dimmed terminals as a full-window dialog.
export const PANEL_OVERLAY = "herdr.responsive.panel";            // {id, child, w, h, mode, at, terminal?} of the open panel overlay, else null
const PANEL_CLOSED = "herdr.responsive.panel-closed";
export const PANEL_RESIZED = "herdr.responsive.panel-resized"; // when the controller last closed an open panel because of a resize
export const PANEL_CHILDREN = "herdr.responsive.panel-children";  // overlay ids the panel's mods opened over it (menus, dialogs)
export const PANEL_VIEWS = "herdr.responsive.panel-views";        // {<child>: plain view state}: each panel's view, kept across opens
export const TABLET = 1100; // below: tablet
export const TERMINAL_MIN = 720; // wide only while the terminal keeps this much beside the sidebar and the panel
export const PHONE = 700;
export const SHORT = 560;
export const HYSTERESIS = 40;
export const RAIL = 160; // a sidebar narrower than this is an old rail (before SIDEBAR OPEN OR HIDDEN): migrated
export const DEFAULT_SIDEBAR = 336; // the sidebar width when none was saved (and the layout's min, bin/herdr-layout.py)
export const DEFAULT_PANEL = 707;
export const REGIONS = ["sidebar", "terminal", "panel"];
export const MODES = ["wide", "medium", "tablet", "phone"];

// The width from which an opened side panel stands beside the terminals (wide): sidebar + panel + the terminal's minimum.
export function wideFrom(desktop) {
  // A hidden sidebar takes no room (the user hid it on a desktop window).
  const sidebar = desktop?.sidebarHidden ? 0 : Number(desktop?.sidebarPx) > 0 ? Number(desktop.sidebarPx) : DEFAULT_SIDEBAR;
  const panel = Number(desktop?.panelPx) > 0 ? Number(desktop.panelPx) : DEFAULT_PANEL;
  return Math.max(TABLET, sidebar + panel + TERMINAL_MIN);
}

export function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The window's drawable area in logical px, or null where no window is (herdr-app check).
export function viewport() {
  try {
    const size = globalThis.window?.viewport_size?.();
    if (!size || !(size.width > 0) || !(size.height > 0)) return null;
    const zoom = Number(settings()?.zoom) || 1;
    return { width: size.width / zoom, height: size.height / zoom };
  } catch {
    return null;
  }
}

// The mode for a size, given the previous mode (hysteresis), a forced mode and the wide threshold (wideFrom).
export function classify(size, prev = { mode: "wide", short: false }, force = "auto", wideAt = wideFrom()) {
  const short = !!size && (size.height < SHORT || (prev.short && size.height < SHORT + HYSTERESIS));
  if (MODES.includes(force)) return { mode: force, short };
  if (!size) return { mode: "wide", short: false };
  const w = size.width, from = (m) => MODES.indexOf(prev.mode) >= MODES.indexOf(m); // prev is this mode or narrower
  if (w < PHONE || (prev.mode === "phone" && w < PHONE + HYSTERESIS)) return { mode: "phone", short };
  if (w < TABLET || (from("tablet") && w < TABLET + HYSTERESIS)) return { mode: "tablet", short };
  if (w < wideAt || (from("medium") && w < wideAt + HYSTERESIS)) return { mode: "medium", short };
  return { mode: "wide", short };
}

export function state() {
  const s = shared(STATE);
  return s && typeof s === "object" ? s : { mode: "wide", short: false, region: "terminal" };
}
export const mode = () => state().mode ?? "wide";
// Tablet or phone: icons-only buttons, shorter names, fitted cards.
export const isCompact = () => ["tablet", "phone"].includes(mode());
export const isPhone = () => mode() === "phone";
// PANEL OVERLAY: in medium and tablet the panel opens over the terminals, never beside them.
export const overlayMode = () => ["medium", "tablet"].includes(mode());
export const isShort = () => !!state().short;
export const region = () => (REGIONS.includes(state().region) ? state().region : "terminal");

// SIDEBAR OPEN OR HIDDEN: the sidebar is open at its width or fully hidden, never narrower.
// The layout's sidebar min (bin/herdr-layout.py sets it to the open width); 0 when none.
export function sidebarMin() {
  const min = Number(find(layout(), "sidebar")?.min);
  return min >= RAIL ? min : 0;
}

// The width the sidebar opens at: the one it had (an old rail does not count), never under the layout's min.
export function openWidth() {
  const saved = Number(shared("sidebar.width"));
  return Math.max(saved >= RAIL ? saved : DEFAULT_SIDEBAR, sidebarMin());
}

// The sidebar toggle (header button, tab bar button): hide it, or show it again at its width.
export function toggleSidebar() {
  const node = find(layout(), "sidebar");
  const hide = !node?.hidden;
  if (hide && node?.size?.px >= RAIL) setShared("sidebar.width", node.size.px);
  // Mods edited before the toggle hid the sidebar still read the flag.
  setShared("sidebar.collapsed", hide);
  // Outside wide the controller keeps the desktop sizes to restore: the button's choice goes there too.
  const desktop = shared(DESKTOP);
  if (desktop) setShared(DESKTOP, { ...desktop, sidebarHidden: hide, sidebarPx: openWidth() });
  // Show first: a refused resize must not leave the sidebar hidden with no way back.
  if (hide) runAll([["layout.hide", { id: "sidebar" }]]);
  else runAll([["layout.show", { id: "sidebar" }], ["layout.resize", { id: "sidebar", px: openWidth() }]]);
}

// CMD+B (key herdr-responsive.toggle-sidebar): the button's toggle; in phone mode it switches between the sidebar and
// terminal regions instead, so the regions hold.
export function sidebarKey() {
  if (isPhone()) setRegion(region() === "sidebar" ? "terminal" : "sidebar");
  else toggleSidebar();
}

// An overlay px size that fits the window (margin on each side); unchanged where no window is.
export function fit(width, height, margin = 16) {
  const v = viewport();
  const clamp = (want, room) => (typeof want === "number" && want > 1 && room ? Math.min(want, Math.max(120, room - 2 * margin)) : want);
  return { width: clamp(width, v?.width), height: clamp(height, v?.height) };
}

// The width a popover or card may take next to the window edge.
export const fitWidth = (want, margin = 12) => fit(want, undefined, margin).width;

export function cardWidth(max) {
  const v = viewport();
  return v ? Math.min(max, Math.floor(v.width * 0.96)) : max;
}

// The layout commands that show one phone region. Each runs on its own: a refused one is skipped.
export function regionCommands(target) {
  const both = [["layout.hide", { id: "sheet-right-margin" }], ["layout.hide", { id: "work-bottom" }]];
  if (target === "sidebar") {
    return [["layout.show", { id: "sidebar" }], ["layout.hide", { id: "work" }],
      ["layout.resize", { id: "sidebar", weight: 1 }], ...both];
  }
  if (target === "panel") {
    return [["layout.hide", { id: "sidebar" }], ["layout.show", { id: "work" }], ["layout.hide", { id: "main" }],
      ["layout.show", { id: "panel" }], ["layout.resize", { id: "panel", weight: 1 }], ...both];
  }
  return [["layout.hide", { id: "sidebar" }], ["layout.show", { id: "work" }], ["layout.show", { id: "main" }],
    ["layout.hide", { id: "panel" }], ...both];
}

export function runAll(commands) {
  for (const [name, args] of commands) {
    try { run(name, args); } catch { /* a refused command (e.g. a field an option sets) is skipped */ }
  }
}

// Show one phone region (sidebar / terminal / panel). Outside phone mode: in medium and tablet "panel" opens the
// panel overlay over the terminals and "terminal" closes it (PANEL OVERLAY); in wide "panel" shows the layout panel.
export function setRegion(target, child) {
  if (!REGIONS.includes(target)) return;
  const s = state();
  if (s.mode === "phone") {
    if (target !== "panel" && shared(PANEL_RESIZED)) setShared(PANEL_RESIZED, null); // closed by hand
    runAll(regionCommands(target));
    setShared(STATE, { ...s, region: target });
  } else if (overlayMode()) {
    if (target === "panel") openPanelOverlay(child ?? find(layout(), "panel-body")?.active ?? "notes");
    else if (target === "terminal") { closePanelOverlay(); if (!find(layout(), "panel")?.hidden) runAll([["layout.hide", { id: "panel" }]]); }
  } else if (target === "panel") {
    runAll([["layout.show", { id: "panel" }]]);
  }
}

// NOTES VIEW: the terminal in the stack beside the note, null while it is missing.
export const notesTerminal = (node) => node?.children?.map((c) => c.content?.terminal).find(Boolean) ?? null;

// Show a side panel child; the terminal beside the note (NOTES VIEW) shows with the note only.
export function selectPanel(child) {
  const beside = find(layout(), "notes-terminal");
  runAll([["layout.select", { stack: "panel-body", child }]]);
  if (beside && Boolean(beside.hidden) === (child === "notes")) runAll([[child === "notes" ? "layout.show" : "layout.hide", { id: "notes-terminal" }]]);
}

// Open a side panel child ("notes", "jobs"): the panel callers of every mode.
export function openPanel(child) {
  if (child) selectPanel(child);
  setRegion("panel", child);
}

// The top of a full-window dialog's card (panel overlay, expanded views): right below the tab bar, shown under the dim.
export function overlayTop() {
  return Number(find(layout(), "tabs")?.size?.px) || 46;
}

// DIALOG MARGIN: one margin for every dialog, the dialog box: its top edge 16 px below the
// tab bar, 24 px from the other edges; 12 px all round in phone and short windows.
export const DIALOG_GAP = 16, DIALOG_MARGIN = 24, DIALOG_TIGHT = 12;
export function dialogBox() {
  if (isPhone() || isShort()) return { top: DIALOG_TIGHT, right: DIALOG_TIGHT, bottom: DIALOG_TIGHT, left: DIALOG_TIGHT };
  return { top: Math.round(overlayTop()) + DIALOG_GAP, right: DIALOG_MARGIN, bottom: DIALOG_MARGIN, left: DIALOG_MARGIN };
}
// A framed (centered) dialog's px size inside that box: its wanted size, at most the window minus the side margins and,
// centered, minus the top gap on both ends (it stays clear of the tab bar). No size: the whole box.
// Unchanged where no window is. Popups and popovers keep fit / fitWidth.
export function fitDialog(width, height) {
  const v = viewport(), b = dialogBox();
  const room = (size, gap) => Math.max(120, size - 2 * gap);
  const clamp = (want, size, gap) => {
    if (!size) return want ?? 1;
    if (want === undefined) return room(size, gap);
    return typeof want === "number" && want > 1 ? Math.min(want, room(size, gap)) : want;
  };
  return { width: clamp(width, v?.width, b.left), height: clamp(height, v?.height, b.top) };
}

// PANEL OVERLAY: the panel card's width (the saved panel width, at most the window minus 120 px); its place is dialogBox().
export function panelGeometry() {
  const v = viewport() ?? { width: 1100, height: 800 };
  const want = Number(shared(DESKTOP)?.panelPx) > 0 ? Number(shared(DESKTOP).panelPx) : Number(find(layout(), "panel")?.size?.px) || DEFAULT_PANEL;
  return { width: Math.round(Math.max(320, Math.min(want, v.width - 120))) };
}

export function panelOverlay() {
  const p = shared(PANEL_OVERLAY);
  return p && typeof p === "object" && p.id ? p : null;
}

// Open a panel child (the mod and props of its panel-body block) as a full-window dialog with no frame:
// Herdr dims the window, and panelRoot draws the panel as a card at the right below the tab bar (panelBox).
export function openPanelOverlay(child) {
  const root = layout(), block = (find(root, "panel-body")?.children ?? []).find((c) => c.id === child), content = block?.content;
  if (!content?.mod) return false;
  const beside = child === "notes" ? find(root, "notes-terminal") : null, terminal = notesTerminal(beside); // NOTES VIEW
  const open = panelOverlay();
  if (open?.child === child) return true;
  if (open) closePanelOverlay();
  setShared(PANEL_CHILDREN, []);
  const g = panelGeometry();
  let id = null;
  try {
    // The terminal beside the note: Herdr's own framed dialog at the card's size, since a mod cannot draw a terminal; the
    // note's copy draws no card (panelRoot, props.framed).
    if (beside) {
      const { hidden: _hidden, ...shown } = beside, { size, min } = find(root, "panel-body"), panel = find(root, "panel");
      const note = { ...block, size, min, content: { ...content, props: { ...(content.props ?? {}), panelOverlay: true, panelChild: child, framed: true } } };
      id = openOverlay({ kind: "dialog", ...fitDialog(g.width), layout: { type: panel.type, divider: panel.divider, children: [shown, note] } });
    } else id = openOverlay({ mod: content.mod, kind: "dialog", width: 1, height: 1, frame: "none",
      props: { ...(content.props ?? {}), panelOverlay: true, panelChild: child, panelBox: { ...dialogBox(), width: g.width } } });
  } catch { return false; }
  // The window it was placed for: the controller closes it once the size or the mode changes.
  const v = viewport(); // no size known (w 0): only a mode change closes it
  setShared(PANEL_OVERLAY, { id, child, w: Math.round(v?.width ?? 0), h: Math.round(v?.height ?? 0), mode: mode(), at: Date.now(), ...(terminal ? { terminal } : {}) });
  return true;
}

// Close the panel overlay.
export function closePanelOverlay() {
  if (shared(PANEL_RESIZED)) setShared(PANEL_RESIZED, null);
  const open = panelOverlay();
  if (!open) return;
  setShared(PANEL_OVERLAY, null);
  setShared(PANEL_CHILDREN, []);
  try { closeOverlay(open.id); } catch { /* already gone */ }
}

function layoutShows(child, root = layout()) {
  const panel = find(root, "panel");
  return Boolean(panel && !panel.hidden && find(root, "panel-body")?.active === child);
}

// Is a panel child shown anywhere (the layout panel, or the panel overlay)? For the tab bar buttons.
export function panelShows(child, root) {
  return layoutShows(child, root) || panelOverlay()?.child === child;
}

// Does this copy of a panel mod show? The overlay copy always; a layout copy while the layout panel shows its child.
export function copyShown(child) {
  return Boolean(props()?.panelOverlay) || layoutShows(child);
}

// A panel mod's init / close: an overlay it opens over the panel overlay (menu, dialog) is tracked, so a press in it
// does not close the panel (the top one closes first). Tracked also with no panel state: an orphan panel (ORPHAN CLOSE)
// holds for its own menus too; each panel open resets the list. The overlay copy's close clears the panel state.
export function panelCopyInit() {
  const p = props() ?? {};
  if (p.panelOverlay || !p.overlay) return;
  const ids = shared(PANEL_CHILDREN) ?? [];
  if (!ids.includes(p.overlay)) setShared(PANEL_CHILDREN, [...ids, p.overlay]);
}
export function panelCopyClose() {
  const p = props() ?? {};
  if (p.panelOverlay) {
    if (panelOverlay()?.id === p.overlay) {
      setShared(PANEL_CLOSED, panelOverlay()); setShared(PANEL_OVERLAY, null); setShared(PANEL_CHILDREN, []);
      if (shared(PANEL_RESIZED)) setShared(PANEL_RESIZED, null); // Esc: closed by hand
    }
  } else if (p.overlay) {
    const ids = shared(PANEL_CHILDREN) ?? [];
    if (ids.includes(p.overlay)) setShared(PANEL_CHILDREN, ids.filter((id) => id !== p.overlay));
  }
}

// PANEL OVERLAY view state: each open is a new mod copy, so the overlay copy saves its view (plain values only: the
// open item, selection, search text) when it closes and the next overlay copy of the same child loads it in init.
// Other copies (the wide layout panel, menus, viewers) neither load nor save.
export function panelViewLoad() {
  const p = props() ?? {};
  if (!p.panelOverlay || !p.panelChild) return null;
  const v = shared(PANEL_VIEWS)?.[p.panelChild];
  return v && typeof v === "object" ? v : null;
}
export function panelViewSave(view) {
  const p = props() ?? {};
  if (!p.panelOverlay || !p.panelChild) return;
  setShared(PANEL_VIEWS, { ...(shared(PANEL_VIEWS) ?? {}), [p.panelChild]: view ?? null });
}

// A panel mod's render root. In the overlay copy (a full-window dialog): a transparent margin (the dialog's dim shows
// through) around the panel card at the right, in the dialog box (DIALOG MARGIN); a press on the margin closes the panel unless one of
// its own overlays is open above it (DIALOGS CLOSE ON OUTSIDE CLICK: the top one first). Esc closes the dialog.
// An overlay the shared state no longer names (a mod reload cleared it while Herdr kept the overlay) closes itself by
// its own id until its next render, which takes the state back (PANEL_CLOSED): closePanelOverlay() would find no state
// and leave it open. The children hold applies to both.
// PANEL VIEWS: a Push running in the contained Review (git-graph "review-panel" busy) keeps the panel card open: its ×
// and a press beside it wait, as the Review dialog's do (closing the card would stop the push).
// PANEL VIEWS: Herdr refuses FocusHandle.focus() during render or layout (the view fails: "This view could not be
// re-rendered", or the whole window on a first render). A copy's render asks with focusLater: the call runs as a task
// right after the frame (`cx` = the copy's own, kept from init).
export function focusLater(cx, focus) {
  if (!cx?.timer?.after) return;
  cx.timer.after(0, () => { try { focus(); } catch { /* the copy went away */ } });
}
export const reviewPanelBusy = () => Boolean(shared("git-graph.review-panel")?.busy) && panelShows("review");

export function panelRoot(el) {
  const p = props(), closed = shared(PANEL_CLOSED);
  if (p?.panelOverlay && p.overlay && closed?.id === p.overlay && !panelOverlay()) {
    setShared(PANEL_CLOSED, null);
    setShared(PANEL_OVERLAY, { ...closed, at: Date.now() });
  }
  if (!p?.panelOverlay || p.framed) return el;
  const box = p.panelBox ?? {}, t = theme() ?? {}, own = p.overlay;
  const outside = () => {
    if ((shared(PANEL_CHILDREN) ?? []).length || reviewPanelBusy()) return;
    if (!own || panelOverlay()?.id === own) closePanelOverlay();
    else try { closeOverlay(own); } catch { /* already gone */ }
  };
  const card = div().id("panel-overlay-card").flex().flex_col().h_full().w(Number(box.width) || DEFAULT_PANEL).min_h(0)
    .overflow_hidden().rounded(12).border(1).border_color(t.border).bg(t.background).shadow_lg()
    .on_mouse_down_out(outside)
    .child(el);
  return div().id("panel-overlay-root").size_full().flex().flex_row().justify_end()
    .pt(Number(box.top) || 62).pr(Number(box.right) || DIALOG_MARGIN).pb(Number(box.bottom) || DIALOG_MARGIN).child(card);
}

// Mod commands "<mod>.responsive-<x>" (keys, Cmd+P, `herdr-app do`): x = a phone region (sidebar / terminal / panel)
// or a forced mode (auto / wide / tablet / phone). Handled by every always-shown copy: herdr-tabs (terminal and panel
// regions) and herdr-chrome (sidebar region), since a mod command needs a shown copy. Returns true when it was one.
export function responsiveCommand(name) {
  const m = /^responsive-(.+)$/.exec(String(name ?? ""));
  if (!m) return false;
  if (REGIONS.includes(m[1])) setRegion(m[1]);
  else if (m[1] === "auto" || MODES.includes(m[1])) setShared(FORCE, m[1]);
  else return false;
  return true;
}

// Hide the side panel (PANEL ON CLICK: its ×, its button again), in every mode.
export function closePanel() {
  if (mode() === "wide") runAll([["layout.hide", { id: "panel" }]]);
  else setRegion("terminal");
}

// PANEL VIEWS: Notes, Review, Questions and Feedbacks each show either contained (its side panel child: the layout panel in
// wide mode, the PANEL OVERLAY card in medium and tablet) or expanded (its full dialog). The view used last is
// remembered for all spaces (default contained); phone has one full-window view per item (Notes its panel region, the
// others their dialog), so no expand button there.
// The switches run in herdr-tabs (commands herdr-tabs.expand-<item> / collapse-<item>, always shown copy).
const VIEWS = "herdr-tabs.views";            // {notes, review, questions}: "panel" (contained) | "dialog" (expanded)
const VIEW_CARRY = "herdr-tabs.view-carry";  // {item, state, at}: what an expand / collapse hands to the other view
const VIEW_FOCUS = "herdr-tabs.view-focus";  // {item, at}: the item's panel copy takes the keyboard, the Notes read the note again (a key or button opened it)
const VIEW_CARRY_MS = 5000, VIEW_FOCUS_MS = 3000;

export function viewOf(item) {
  if (isPhone()) return item === "notes" ? "panel" : "dialog";
  if (item === "questions" || item === "feedbacks") return "panel"; // contained only; an old saved "dialog" is ignored
  return shared(VIEWS)?.[item] === "dialog" ? "dialog" : "panel";
}
export function setView(item, view) {
  const all = shared(VIEWS) ?? {}, v = view === "dialog" ? "dialog" : "panel";
  if (all[item] === v) return;
  setShared(VIEWS, { ...all, [item]: v });
}
export function carryView(item, state) {
  setShared(VIEW_CARRY, { item, state: state && typeof state === "object" ? state : null, at: Date.now() });
}
// The state handed over by the last switch of `item` (fresh only), taken once.
export function takeCarry(item) {
  const c = shared(VIEW_CARRY);
  if (!c || c.item !== item || !(Date.now() - c.at < VIEW_CARRY_MS)) return null;
  setShared(VIEW_CARRY, null);
  return c.state && typeof c.state === "object" ? c.state : null;
}
export function askFocus(item) {
  setShared(VIEW_FOCUS, { item, at: Date.now() });
}
// A panel copy's render: the time of a focus request for its item newer than `seen` while the copy shows, else 0. The
// copy keeps it (as `seen`) and focuses its handle.
export function wantsFocus(item, seen = 0) {
  const f = shared(VIEW_FOCUS);
  if (!f || f.item !== item || !(f.at > seen) || !(Date.now() - f.at < VIEW_FOCUS_MS) || !copyShown(item)) return 0;
  return f.at;
}
// PANEL ON CLICK: the × that hides the panel, at the right end of a panel header. `close`: how (the Notes give the
// keyboard back).
export function panelCloseButton(t = theme() ?? {}, close = closePanel) {
  return div().id("panel-close").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
    .hover((s) => s.bg(t.hover)).tooltip("Close the panel").on_click(() => { if (!reviewPanelBusy()) close(); }).child(svg("mods/pane/close.svg").size(13).text_color(t.muted));
}
// The expand (contained copy) or collapse (dialog copy) button at the top right of an item's header; none on a phone.
// `before`: runs first (the copy hands its state over with carryView).
export function viewButton(item, expanded, { t = theme() ?? {}, before = null } = {}) {
  if (isPhone()) return null;
  return div().id(`view-${expanded ? "collapse" : "expand"}-${item}`).size(26).flex_none().flex().items_center().justify_center()
    .rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(expanded ? "Contain in the side panel" : "Expand")
    .on_mouse_down("left", (_e, cx) => cx?.stop_propagation?.())
    .on_click((_e, cx) => { cx?.stop_propagation?.(); before?.(); run(`herdr-tabs.${expanded ? "collapse" : "expand"}-${item}`); })
    .child(svg(`mods/herdr-tabs/${expanded ? "minimize-2" : "maximize-2"}.svg`).size(14).text_color(t.muted));
}
