// RESPONSIVE MODES (herdr-dev skill, references/responsive.md): herdr-mods/responsive.js and the controller mod.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8")
  .replace(/^import [\s\S]*?;\n/gm, "").replace(/export default /g, "").replace(/^export /gm, "");

function node(id, extra = {}) { return { id, ...extra }; }

function fixture({ width = 2237, height = 1349, zoom = 1, shared = {}, visible = true } = {}) {
  const m = { runs: [], shared: { ...shared }, size: { width, height }, zoom, visible };
  m.layout = node("root", { children: [
    node("sidebar", { size: { px: 386 }, children: [node("responsive-controller")] }),
    node("work", { children: [
      node("tabs"),
      node("work-body", { children: [
        node("sheet", { children: [
          node("main", { type: "stack", children: [node("task-view")] }),
          node("panel", { size: { px: 707 }, hidden: false, children: [node("panel-body", { type: "stack", active: "graph", children: [
            node("review", { content: { mod: "git-graph", props: { role: "review" } } }), node("graph", { content: { mod: "git-graph" } }),
            node("notes", { content: { mod: "space-notes" } }), node("jobs", { content: { mod: "herdr-jobs" } })] })] }),
        ] }),
        node("sheet-right-margin", { size: { px: 8 } }),
      ] }),
      node("work-bottom", { size: { px: 8 } }),
    ] }),
  ] });
  const find = (n, id) => (n?.id === id ? n : (n?.children ?? []).map((c) => find(c, id)).find(Boolean) ?? null);
  m.node = (id) => find(m.layout, id);
  const win = () => (m.noWindow ? null : { platform: "macos", visible: m.visible });
  win.viewport_size = () => (m.noWindow ? undefined : { width: m.size.width * m.zoom, height: m.size.height * m.zoom });
  const context = {
    View: class {},
    theme: () => ({ border: "#333", background: "#111" }),
    div: () => { const el = { handlers: {}, children: [], style: {} };
      for (const k of ["id", "size_full", "flex", "flex_row", "flex_col", "justify_end", "h_full", "min_h", "overflow_hidden", "rounded", "border", "border_color", "bg", "shadow_lg", "w", "pt", "pr", "pb"]) el[k] = (...a) => { el.style[k] = a; return el; };
      el.child = (c) => { el.children.push(c); return el; };
      el.on_mouse_down = (_b, h) => { el.handlers.down = h; return el; };
      el.on_mouse_down_out = (h) => { el.handlers.out = h; return el; };
      return el; },
    openOverlay: (spec) => { m.overlays = [...(m.overlays ?? []), spec]; return `ov${m.overlays.length}`; },
    closeOverlay: (id) => { m.closed = [...(m.closed ?? []), id]; },
    window: win,
    layout: () => { m.layoutReads = (m.layoutReads ?? 0) + 1; return JSON.parse(JSON.stringify(m.layout)); },
    settings: () => ({ zoom: m.zoom }),
    shared: (key) => m.shared[key],
    setShared: (key, value) => { m.shared[key] = value; },
    checking: () => false,
    closeWithKeys: (close) => { m.keysBack = (m.keysBack ?? 0) + 1; close(); }, // notes-view.js
    props: () => m.props ?? {},
    run: (command, args) => {
      m.runs.push([command, args]);
      const n = m.node(args?.id);
      if (command === "layout.hide" && n) n.hidden = true;
      if (command === "layout.show" && n) n.hidden = false;
      if (command === "layout.resize" && n) n.size = "weight" in args ? { weight: args.weight } : { px: args.px };
      if (command === "layout.select") m.node(args.stack).active = args.child;
    },
  };
  vm.createContext(context);
  vm.runInContext(strip("../responsive.js"), context);
  vm.runInContext(strip("main.js") + "\nglobalThis.Controller = Controller; globalThis.Responsive = Responsive; globalThis.keyOnce = keyOnce;", context);
  m.context = context;
  m.get = (name) => vm.runInContext(name, context); // const exports live in the script scope, not on the global
  m.controller = new context.Controller();
  m.tick = (w, h = m.size.height) => { if (w) m.size = { width: w, height: h }; m.runs = []; return JSON.parse(JSON.stringify(m.controller.tick())); };
  m.state = () => m.shared["herdr.responsive"];
  // Shown = the node and every node above it not hidden.
  const path = (n, id, above = []) => (n?.id === id ? [...above, n] : (n?.children ?? []).map((c) => path(c, id, [...above, n])).find(Boolean) ?? null);
  m.visibleIds = () => ["sidebar", "work", "main", "panel", "sheet-right-margin", "work-bottom"].filter((id) => path(m.layout, id).every((n) => !n.hidden));
  return m;
}

test("classify: phone < 700, tablet < 1100, medium below sidebar + panel + 720, wide above", () => {
  const { context: c } = fixture();
  const at = c.wideFrom({ sidebarPx: 386, panelPx: 707 });
  assert.equal(at, 1813);
  const mode = (w, prev = "wide") => c.classify({ width: w, height: 900 }, { mode: prev }, "auto", at).mode;
  assert.deepEqual([360, 699, 700, 1099, 1100, 1812, 1813, 2400].map((w) => mode(w)), ["phone", "phone", "tablet", "tablet", "medium", "medium", "wide", "wide"]);
  assert.equal(c.wideFrom({ sidebarPx: 76, panelPx: 280 }), 1100, "never below the tablet threshold");
  assert.equal(c.wideFrom(null), 336 + 707 + 720);
});

test("classify: leaving a mode needs 40 px more (no flapping), entering does not", () => {
  const { context: c } = fixture();
  const at = 1813;
  const mode = (w, prev) => c.classify({ width: w, height: 900 }, { mode: prev }, "auto", at).mode;
  assert.equal(mode(720, "phone"), "phone");
  assert.equal(mode(740, "phone"), "tablet");
  assert.equal(mode(1120, "tablet"), "tablet");
  assert.equal(mode(1120, "phone"), "tablet");
  assert.equal(mode(1140, "tablet"), "medium");
  assert.equal(mode(1830, "medium"), "medium");
  assert.equal(mode(1853, "medium"), "wide");
  assert.equal(mode(1830, "wide"), "wide");
  assert.equal(mode(1100, "wide"), "medium");
});

test("classify: short below 560 high (leaves at 600), a forced mode wins, no window = wide", () => {
  const { context: c } = fixture();
  assert.equal(c.classify({ width: 2000, height: 559 }, { mode: "wide" }).short, true);
  assert.equal(c.classify({ width: 2000, height: 590 }, { mode: "wide", short: true }).short, true);
  assert.equal(c.classify({ width: 2000, height: 600 }, { mode: "wide", short: true }).short, false);
  assert.equal(c.classify({ width: 2400, height: 900 }, { mode: "wide" }, "phone").mode, "phone");
  assert.equal(c.classify({ width: 400, height: 900 }, { mode: "phone" }, "wide").mode, "wide");
  assert.deepEqual(JSON.parse(JSON.stringify(c.classify(null, { mode: "phone" }))), { mode: "wide", short: false });
});

test("viewport divides by zoom; zoom alone can change the mode", () => {
  const m = fixture({ width: 1600, height: 900, zoom: 2 });
  assert.deepEqual(JSON.parse(JSON.stringify(m.context.viewport())), { width: 1600, height: 900 });
  m.zoom = 1; m.size = { width: 1600, height: 900 };
  m.context.settings = () => ({ zoom: 2 });
  assert.equal(m.context.viewport().width, 800);
});

test("a wide window with nothing saved runs no command and only publishes wide", () => {
  const m = fixture();
  assert.deepEqual(m.tick(), []);
  assert.equal(m.state().mode, "wide");
  assert.equal(m.shared["herdr.responsive.desktop"], undefined);
  assert.deepEqual(m.tick(), [], "an unchanged mode does nothing");
});

test("medium hides only the panel; phone shows one region; wide restores the desktop, the panel closed (PANEL ON CLICK)", () => {
  const m = fixture();
  m.tick();
  m.tick(1500);
  assert.equal(m.state().mode, "medium");
  assert.deepEqual(JSON.parse(JSON.stringify(m.shared["herdr.responsive.desktop"])),
    { sidebarPx: 386, sidebarHidden: false, panelPx: 707, rightMargin: true, bottomMargin: true });
  assert.deepEqual(m.visibleIds(), ["sidebar", "work", "main", "sheet-right-margin", "work-bottom"]);
  m.tick(900);
  assert.equal(m.state().mode, "tablet");
  assert.deepEqual(m.node("sidebar").size, { px: 386 }, "SIDEBAR OPEN OR HIDDEN: tablet keeps the sidebar at its width");
  assert.equal(m.node("sidebar").hidden, false);
  assert.equal(m.node("panel").hidden, true);
  m.tick(390);
  assert.equal(m.state().mode, "phone");
  assert.equal(m.state().region, "terminal");
  assert.deepEqual(m.visibleIds(), ["work", "main"]);
  assert.equal(m.shared["herdr.responsive.desktop"].sidebarPx, 386, "the desktop is saved once, not overwritten while compact");
  m.tick(2237);
  assert.equal(m.state().mode, "wide");
  assert.deepEqual(m.node("sidebar").size, { px: 386 });
  assert.deepEqual(m.node("panel").size, { px: 707 });
  assert.deepEqual(m.visibleIds(), ["sidebar", "work", "main", "sheet-right-margin", "work-bottom"]);
  assert.equal(m.shared["herdr.responsive.desktop"], null);
});

test("outside phone each mode places the same parts in the same order; only wide keeps an open panel; phone shows its region", () => {
  const { context: c } = fixture();
  const commands = (mode, desktop, open = true) => JSON.parse(JSON.stringify(c.modeCommands({ mode }, desktop, open)));
  const parts = (panel, sidebar, right, bottom, [sidebarPx, panelPx]) => [[`layout.${sidebar}`, { id: "sidebar" }], ["layout.resize", { id: "sidebar", px: sidebarPx }],
    ["layout.show", { id: "work" }], ["layout.show", { id: "main" }], ["layout.resize", { id: "panel", px: panelPx }], [`layout.${panel}`, { id: "panel" }],
    [`layout.${right}`, { id: "sheet-right-margin" }], [`layout.${bottom}`, { id: "work-bottom" }]];
  const width = [c.openWidth(), vm.runInContext("DEFAULT_PANEL", c)];
  for (const [mode, panel] of [["wide", "show"], ["medium", "hide"], ["tablet", "hide"]]) {
    assert.deepEqual(commands(mode, { sidebarPx: 415, panelPx: 640, rightMargin: false }), parts(panel, "show", "hide", "show", [415, 640]), mode);
    assert.deepEqual(commands(mode, { sidebarPx: 415, sidebarHidden: true, panelPx: 640, bottomMargin: false }), parts(panel, "hide", "show", "hide", [415, 640]), mode);
    assert.deepEqual(commands(mode, undefined), parts(panel, "show", "show", "show", width), mode);
    assert.deepEqual(commands(mode, undefined, false), parts("hide", "show", "show", "show", width), mode);
  }
  for (const region of [undefined, "terminal", "sidebar", "panel"]) {
    assert.deepEqual(c.modeCommands({ mode: "phone", region }, { sidebarPx: 415 }), c.regionCommands(region ?? "terminal"), region);
  }
});

// CMD+B (references/responsive.md): the key's toggle (sidebarKey) is the button's outside phone, regions in phone.
test("Cmd+B: hides and shows the sidebar, a hide in medium holds when the window turns wide, phone switches regions", () => {
  const m = fixture();
  m.tick();
  m.context.sidebarKey();
  assert.equal(m.node("sidebar").hidden, true);
  m.context.sidebarKey();
  assert.equal(m.node("sidebar").hidden, false);
  assert.deepEqual(m.node("sidebar").size, { px: 386 });
  m.tick(1500);
  assert.equal(m.state().mode, "medium");
  m.context.sidebarKey();
  assert.equal(m.shared["herdr.responsive.desktop"].sidebarHidden, true);
  m.tick(2237);
  assert.equal(m.state().mode, "wide");
  assert.equal(m.node("sidebar").hidden, true, "the hide holds in wide");
  m.tick(390);
  assert.equal(m.state().mode, "phone");
  m.context.sidebarKey();
  assert.equal(m.state().region, "sidebar");
  assert.deepEqual(m.visibleIds(), ["sidebar"]);
  m.context.sidebarKey();
  assert.equal(m.state().region, "terminal");
  assert.deepEqual(m.visibleIds(), ["work", "main"]);
});

// CMD+B: Herdr may hand a command to one shown copy or to each; keyOnce runs it once a press either way.
test("Cmd+B: the copy that gets the key runs it, a second copy within 150 ms skips, the next press runs", () => {
  const m = fixture();
  assert.equal(m.context.keyOnce(1000), true, "the first copy runs it");
  assert.equal(m.context.keyOnce(1001), false, "another copy given the same press skips");
  assert.equal(m.context.keyOnce(1200), true, "the next press runs");
  assert.equal(m.context.keyOnce(500), true, "a clock set back does not block the key");
});

test("phone regions: sidebar fills the window by weight, panel by weight with the terminal hidden", () => {
  const m = fixture();
  m.tick(); m.tick(390);
  m.context.setRegion("sidebar");
  assert.deepEqual(m.visibleIds(), ["sidebar"]);
  assert.deepEqual(m.node("sidebar").size, { weight: 1 });
  assert.equal(m.state().region, "sidebar");
  m.context.openPanel("review");
  assert.equal(m.node("panel-body").active, "review");
  assert.deepEqual(m.visibleIds(), ["work", "panel"]);
  assert.deepEqual(m.node("panel").size, { weight: 1 });
  m.context.closePanel();
  assert.deepEqual(m.visibleIds(), ["work", "main"]);
  m.tick(2237);
  assert.deepEqual(m.node("panel").size, { px: 707 }, "the panel's weight goes back to its px");
  assert.deepEqual(m.node("sidebar").size, { px: 386 });
});

test("PANEL ON CLICK: a window that turns wide keeps an open panel open and opens none", () => {
  for (const [from, open] of [[1500, true], [1500, false], [800, true], [800, false], [390, true], [390, false]]) {
    const m = fixture();
    m.node("panel").hidden = true;
    m.tick(); m.tick(from);
    if (open) m.context.openPanel("review");
    m.tick(2237);
    assert.equal(m.state().mode, "wide");
    assert.equal(m.node("panel").hidden, !open, `${from} ${open}`);
    if (open) assert.equal(m.node("panel-body").active, "review");
    m.context.closePanel();
    assert.equal(m.node("panel").hidden, true, "closePanel hides it in wide");
    for (let i = 0; i < 3; i++) m.tick();
    assert.equal(m.node("panel").hidden, true);
  }
});

test("PANEL ON CLICK: a window dragged wide in steps keeps the panel open; one that rested on the way, or closed by the user, does not", () => {
  const drag = (widths, act) => {
    const m = fixture();
    m.node("panel").hidden = true;
    m.tick(); m.tick(widths[0]);
    m.context.openPanel("jobs");
    for (const [i, width] of widths.slice(1).entries()) { m.tick(...[width].flat()); act?.(m, i); }
    assert.equal(m.state().mode, "wide");
    return !m.node("panel").hidden;
  };
  for (const widths of [[1500, 1600, 1750, 2237], [1500, [1500, 900], 2237], [800, 1300, 2237], [390, 900, 2237], [1500, 900, 390, 900, 2237]]) assert.equal(drag(widths), true, String(widths));
  assert.equal(drag([1500, 1600, 2237], (m) => { m.shared["herdr.responsive.panel-resized"] &&= Date.now() - 2500; }), false, "the size had settled");
  assert.equal(drag([1500, 390, 2237], (m, i) => { if (!i) { m.tick(); m.shared["herdr.responsive.panel-resized"] -= 1500; m.tick(); m.shared["herdr.responsive.panel-resized"] -= 1000; } }), false, "settled in phone");
  assert.equal(drag([1500, 1600, 2237], (m, i) => { if (!i) { m.context.openPanel("jobs"); m.context.closePanel(); } }), false, "closed by the user");
  assert.equal(drag([1500, 390, 2237], (m, i) => { if (!i) { m.context.openPanel("jobs"); m.context.closePanel(); } }), false, "closed by the user in phone");
  assert.equal(drag([1500, 1600, 2237], (m, i) => { if (!i) {
    m.context.openPanel("jobs");
    m.props = { panelOverlay: true, overlay: m.shared["herdr.responsive.panel"].id };
    m.context.panelCopyClose();
  } }), false, "closed with Esc");
});

test("KEYBOARD BACK: the controller closes a panel through closeWithKeys, also when a wide window gets narrower", () => {
  for (const [width, open, back] of [[1500, true, 1], [390, true, 1], [1500, false, 0]]) {
    const m = fixture();
    m.node("panel").hidden = !open;
    m.tick(); m.tick(width);
    assert.equal(m.node("panel").hidden, true);
    assert.equal(m.keysBack ?? 0, back, `${width} ${open}`);
  }
  const m = fixture();
  m.tick(); m.tick(1500);
  m.context.openPanel("notes"); m.keysBack = 0;
  m.tick(1600);
  assert.equal(m.keysBack, 1, "the overlay a resize closes");
});

test("phone: a region changed by something else is put back on the next tick", () => {
  const m = fixture();
  m.tick(); m.tick(390);
  m.node("panel").hidden = false; // e.g. an old caller showed the panel
  const runs = m.tick();
  assert.ok(runs.length > 0);
  assert.deepEqual(m.visibleIds(), ["work", "main"]);
  assert.deepEqual(m.tick(), [], "a holding region runs nothing");
});

test("medium and tablet: the panel opens as an overlay over the terminals (PANEL OVERLAY)", () => {
  const m = fixture();
  m.tick(); m.tick(1500);
  m.context.openPanel("review");
  assert.equal(m.node("panel").hidden, true, "the layout panel stays hidden: the terminals keep their width");
  assert.equal(m.node("panel-body").active, "review", "the stack still follows the choice");
  assert.equal(m.overlays.length, 1);
  const spec = m.overlays[0];
  // A full-window dialog with no frame (Herdr dims the window); the mod draws the card (panelBox).
  assert.deepEqual({ kind: spec.kind, width: spec.width, height: spec.height, frame: spec.frame }, { kind: "dialog", width: 1, height: 1, frame: "none" });
  assert.equal(spec.mod, "git-graph");
  assert.deepEqual(JSON.parse(JSON.stringify(spec.props)), { role: "review", panelOverlay: true, panelChild: "review", panelBox: { top: 62, right: 24, bottom: 24, left: 24, width: 707 } }, "the dialog box (DIALOG MARGIN)");
  const { at, ...placed } = m.shared["herdr.responsive.panel"];
  assert.deepEqual(placed, { id: "ov1", child: "review", w: 1500, h: 1349, mode: "medium" });
  assert.ok(Number(at) > 0, "the open time (a copy made later drops it)");
  assert.equal(m.context.panelShows("review"), true);
  assert.equal(m.context.panelShows("graph"), false);
  m.context.openPanel("review");
  assert.equal(m.overlays.length, 1, "the shown child opens once");
  m.context.openPanel("graph");
  assert.deepEqual(m.closed, ["ov1"], "another child replaces it");
  assert.equal(m.overlays[1].mod, "git-graph");
  assert.deepEqual(m.tick(), [], "the same size runs nothing and keeps it");
  m.context.closePanel();
  assert.deepEqual(m.closed, ["ov1", "ov2"]);
  assert.equal(m.shared["herdr.responsive.panel"], null);
  assert.equal(m.node("panel").hidden, true);
});

test("copyShown: the overlay copy always shows, a layout copy only while the layout panel shows its child", () => {
  const m = fixture();
  const shows = () => ["review", "graph"].map((child) => m.context.copyShown(child));
  assert.deepEqual(shows(), [false, true]);
  m.tick(); m.tick(1500);
  m.context.openPanel("graph");
  assert.equal(m.context.panelShows("graph"), true);
  assert.deepEqual(shows(), [false, false], "the layout copy stays hidden under the panel overlay");
  m.props = { panelOverlay: true };
  assert.deepEqual(shows(), [true, true]);
  m.props = null;
  m.layout = node("root");
  assert.deepEqual(shows(), [false, false], "a layout with no panel");
});

test("overlayTop: a full-window dialog's card (panel overlay, expanded views) starts right below the tab bar", () => {
  const m = fixture();
  assert.equal(m.context.overlayTop(), 46, "no tabs size: 46");
  m.layout.children[1].children[0].size = { px: 52 };
  assert.equal(m.context.overlayTop(), 52);
});

test("panel overlay: tablet width is capped, wide and phone keep the layout panel", () => {
  const m = fixture();
  m.tick(); m.tick(800);
  m.context.openPanel("graph");
  assert.equal(m.overlays[0].props.panelBox.width, 800 - 120);
  m.tick(2400);
  assert.equal(m.shared["herdr.responsive.panel"], null, "a mode change closes it");
  assert.equal(m.node("panel").hidden, false, "wide shows the layout panel");
  m.context.openPanel("notes");
  assert.equal(m.overlays.length, 1, "no overlay in wide");
  m.tick(390);
  m.context.openPanel("graph");
  assert.equal(m.overlays.length, 1, "no overlay in phone: the panel region");
  assert.equal(m.state().region, "panel");
});

test("panel overlay: a new window size closes it, the same size keeps it, a restart drops a past state", () => {
  const m = fixture();
  m.tick(); m.tick(1500);
  m.context.openPanel("graph");
  m.tick();
  assert.equal(m.closed, undefined, "the size it was placed for keeps it");
  m.tick(1400);
  assert.deepEqual(m.closed, ["ov1"]);
  assert.equal(m.shared["herdr.responsive.panel"], null);
  m.context.openPanel("graph");
  // A work copy whose last input is stale (it idled while the sidebar showed) does not close an overlay of this size.
  const work = new m.context.Controller("work");
  work.started = true; work.lastInput = "stale"; work.sidebarHidden = true; work.hiddenTicks = 0;
  work.tick();
  assert.ok(m.shared["herdr.responsive.panel"], "kept");
  // A copy on a script engine made after the panel opened (an app start) drops it: a past run's state.
  const workStart = new m.context.Controller("work");
  workStart.booted = true; workStart.sidebarHidden = true; workStart.hiddenTicks = 0;
  m.shared["herdr.responsive.panel"] = { ...m.shared["herdr.responsive.panel"], at: workStart.born - 1 };
  workStart.tick();
  assert.equal(m.shared["herdr.responsive.panel"], null, "a work copy's start (sidebar hidden at launch) drops it too");
  m.context.openPanel("graph");
  const restarted = new m.context.Controller();
  m.shared["herdr.responsive.panel"] = { ...m.shared["herdr.responsive.panel"], at: restarted.born - 1 };
  restarted.tick();
  assert.equal(m.shared["herdr.responsive.panel"], null, "a start drops the state of a past run");
  m.context.openPanel("graph");
  const { at, ...noStamp } = m.shared["herdr.responsive.panel"];
  m.shared["herdr.responsive.panel"] = noStamp;
  new m.context.Controller().tick();
  assert.equal(m.shared["herdr.responsive.panel"], null, "a state with no open time (an older build) is dropped");
});

test("panel overlay: the work copy's takeover after a sidebar hide keeps a panel opened meanwhile", () => {
  const m = fixture();
  m.tick(); m.tick(1200); // still medium with the sidebar hidden
  const work = new m.context.Controller("work");
  work.tick(); // the sidebar shows: an early return, not started
  m.context.toggleSidebar();
  for (let i = 0; i < 3; i++) work.tick(); // its cached sidebarHidden is still false
  m.context.openPanel("graph");
  for (let i = 0; i < 12; i++) { work.tick(); m.controller.tick(); }
  assert.ok(m.shared["herdr.responsive.panel"], "kept");
  assert.equal(m.closed, undefined);
});

test("panel overlay: a sidebar hide that makes the window wide moves the panel into the layout column", () => {
  const m = fixture();
  m.tick(); m.tick(1500); // medium with the sidebar, wide without it
  const work = new m.context.Controller("work");
  work.tick();
  m.context.toggleSidebar();
  m.context.openPanel("graph");
  for (let i = 0; i < 12; i++) { work.tick(); m.controller.tick(); }
  assert.equal(m.state().mode, "wide");
  assert.equal(m.shared["herdr.responsive.panel"], null, "the overlay goes");
  assert.ok(m.visibleIds().includes("panel"), "the layout panel shows");
  assert.equal(m.node("panel-body").active, "graph", "with the same child");
});

test("panel overlay: the card sits right below the tab bar; a press on the dimmed margin closes it, not while its own overlay is open", () => {
  const m = fixture();
  m.tick(); m.tick(1500);
  m.context.openPanel("graph");
  m.props = { ...m.overlays[0].props, overlay: "ov1" };
  const root = m.context.panelRoot("inner");
  assert.deepEqual([...root.style.pt, ...root.style.pr, ...root.style.pb], [62, 24, 24]);
  assert.ok(root.style.justify_end, "the card at the right");
  const card = root.children[0];
  assert.deepEqual(card.children, ["inner"]);
  assert.deepEqual([...card.style.w], [707]);
  assert.ok(card.style.shadow_lg && card.style.rounded, "a card in the dialog style");
  // A menu the panel opened: tracked, so the press outside it closes only the menu.
  m.props = { role: "menu", overlay: "ov9" };
  m.context.panelCopyInit();
  assert.deepEqual([...m.shared["herdr.responsive.panel-children"]], ["ov9"]);
  card.handlers.out();
  assert.ok(m.shared["herdr.responsive.panel"], "kept while its menu is open");
  m.context.panelCopyClose();
  assert.deepEqual([...m.shared["herdr.responsive.panel-children"]], []);
  card.handlers.out();
  assert.equal(m.shared["herdr.responsive.panel"], null);
  assert.deepEqual(m.closed, ["ov1"]);
  m.props = {};
  m.context.openPanel("review");
  assert.equal(m.overlays.length, 2, "it opens again");
  m.props = { panelOverlay: true, overlay: "ov2" };
  m.context.panelCopyClose();
  assert.equal(m.shared["herdr.responsive.panel"], null, "the overlay copy's close clears the state");
  m.props = {};
  assert.equal(m.context.panelRoot("x"), "x", "layout copies are not wrapped");
});

test("MOD MEMORY GUARD: a panel card loaded again in the same overlay takes its state back, another overlay does not", () => {
  for (const framed of [false, true]) {
    const m = fixture();
    m.tick(); m.tick(1500);
    m.context.openPanel("review");
    const state = m.shared["herdr.responsive.panel"];
    m.props = { ...m.overlays[0].props, framed, overlay: "ov1" };
    m.context.panelCopyClose();
    assert.equal(m.shared["herdr.responsive.panel"], null);
    m.props = { ...m.props, overlay: "ov2" };
    m.context.panelRoot("inner");
    assert.equal(m.shared["herdr.responsive.panel"], null);
    m.props = { ...m.props, overlay: "ov1" };
    m.context.panelRoot("inner");
    assert.deepEqual({ ...m.shared["herdr.responsive.panel"], at: state.at }, { ...state });
    m.props = {};
    m.tick();
    m.context.__herdrResponsiveAt = Date.now() - 20;
    m.shared["herdr.responsive.panel"] = { ...state, at: Date.now() - 10 };
    new m.context.Controller().tick();
    assert.equal(m.closed, undefined, "a controller made later on the same engine keeps it");
    m.context.openPanel("review");
    assert.equal(m.overlays.length, 1, "no second card");
    m.tick(900);
    assert.deepEqual(m.closed, ["ov1"], "a new size closes it");
  }
});

test("panel overlay: an overlay the state no longer names (a mod reload) closes itself on a margin press", () => {
  const m = fixture();
  m.tick(); m.tick(1500);
  m.context.openPanel("graph");
  m.props = { ...m.overlays[0].props, overlay: "ov1" };
  const orphan = m.context.panelRoot("inner").children[0];
  // A reload ran the copy's close(): the state is gone, Herdr kept the overlay.
  m.context.panelCopyClose();
  assert.equal(m.shared["herdr.responsive.panel"], null);
  // Its own menu is tracked with no panel state: a press in the menu closes only the menu.
  m.props = { role: "menu", overlay: "ov9" };
  m.context.panelCopyInit();
  assert.deepEqual([...m.shared["herdr.responsive.panel-children"]], ["ov9"]);
  orphan.handlers.out();
  assert.equal(m.closed, undefined, "held while its menu is open");
  m.context.panelCopyClose();
  orphan.handlers.out();
  assert.deepEqual(m.closed, ["ov1"], "closed by its own id");
  // An orphan under a newer panel closes on the same press as it, by its own id; the newer one by the state.
  m.props = {};
  m.context.openPanel("review");
  const current = m.shared["herdr.responsive.panel"];
  m.props = { panelOverlay: true, panelChild: "graph", panelBox: {}, overlay: "ov0" };
  m.context.panelRoot("inner").children[0].handlers.out();
  assert.deepEqual(m.closed, ["ov1", "ov0"], "the orphan closes by its own id");
  assert.deepEqual(m.shared["herdr.responsive.panel"], current, "the current panel's state stays");
});

test("a restart in a wide window with a saved desktop restores it at once", () => {
  const desktop = { sidebarPx: 415, sidebarHidden: false, panelPx: 650, rightMargin: true, bottomMargin: true };
  const m = fixture({ shared: { "herdr.responsive": { mode: "phone", region: "panel" }, "herdr.responsive.desktop": desktop } });
  m.node("sidebar").hidden = true; m.node("panel").size = { weight: 1 };
  m.tick();
  assert.equal(m.state().mode, "wide");
  assert.deepEqual(m.node("sidebar").size, { px: 415 });
  assert.deepEqual(m.node("panel").size, { px: 650 });
  assert.equal(m.node("sidebar").hidden, false);
  assert.equal(m.shared["herdr.responsive.desktop"], null);
});

test("a hidden window is not checked; a forced mode applies at the next tick", () => {
  const m = fixture();
  m.tick();
  m.visible = false;
  assert.deepEqual(m.tick(390), []);
  assert.equal(m.state().mode, "wide");
  m.visible = true;
  m.size = { width: 2237, height: 1349 };
  assert.equal(m.context.responsiveCommand("responsive-phone"), true);
  m.tick();
  assert.equal(m.state().mode, "phone");
  m.context.responsiveCommand("responsive-auto");
  m.tick();
  assert.equal(m.state().mode, "wide");
  assert.equal(m.context.responsiveCommand("board"), false);
});

test("an unchanged window skips the layout read outside phone; a panel dragged wider in wide keeps wide", () => {
  const m = fixture({ width: 1900 });
  m.tick();
  m.layoutReads = 0;
  m.node("panel").size = { px: 800 }; // 386 + 800 + 720 > 1900, but the window did not change
  for (let i = 0; i < 30; i++) assert.deepEqual(m.tick(), []);
  assert.equal(m.layoutReads, 0);
  assert.equal(m.state().mode, "wide");
  m.tick(1950);
  assert.equal(m.state().mode, "wide", "a window change measures again: 1950 still has room");
  m.layoutReads = 0;
  m.tick(1000);
  assert.equal(m.state().mode, "tablet");
  assert.ok(m.layoutReads > 0);
  m.tick(390);
  m.layoutReads = 0;
  m.tick();
  assert.ok(m.layoutReads > 0, "phone checks its region every tick");
});

test("the work copy runs only while the sidebar is hidden; it starts the mode after a restart in a phone region", () => {
  const m = fixture({ width: 390, height: 844, shared: { "herdr.responsive": { mode: "phone", short: false, region: "terminal", width: 390, height: 844 },
    "herdr.responsive.desktop": { sidebarPx: 386, sidebarHidden: false, panelPx: 707, rightMargin: true, bottomMargin: true } } });
  m.node("sidebar").hidden = true; m.node("panel").hidden = true;
  const work = new m.context.Controller("work");
  m.size = { width: 2237, height: 1349 };
  work.tick();
  assert.equal(m.state().mode, "wide", "the work copy restores the desktop when the sidebar copy never started");
  assert.equal(m.node("sidebar").hidden, false);
  assert.deepEqual(m.node("sidebar").size, { px: 386 });
  assert.equal(m.shared["herdr.responsive.desktop"], null);
  m.size = { width: 390, height: 844 };
  for (let i = 0; i < 10; i++) work.tick();
  assert.equal(m.state().mode, "wide", "with the sidebar shown the work copy leaves the window to the sidebar copy");
  m.tick(390);
  assert.equal(m.state().mode, "phone");
});

test("the work copy taking over from a sidebar the user hid in medium keeps it hidden", () => {
  const m = fixture({ width: 1500 });
  const work = new m.context.Controller("work");
  m.tick();
  work.tick();
  assert.equal(m.state().mode, "medium");
  m.node("sidebar").hidden = true;
  for (let i = 0; i < 12; i++) { m.tick(); work.tick(); }
  assert.equal(m.node("sidebar").hidden, true);
  m.size = { width: 2237, height: 1349 };
  work.tick();
  assert.equal(m.state().mode, "wide", "a real change of mode still transitions");
});

test("an old rail chosen in wide becomes a hidden sidebar; a hidden sidebar takes no room in the wide threshold", () => {
  const m = fixture({ shared: { "sidebar.width": 386 } });
  m.node("sidebar").size = { px: 76 };
  m.tick();
  assert.equal(m.node("sidebar").hidden, true);
  assert.deepEqual(m.node("sidebar").size, { px: 386 });
  m.tick(1300);
  assert.equal(m.state().mode, "medium");
  assert.equal(m.shared["herdr.responsive.desktop"].sidebarHidden, true);
  assert.equal(m.shared["herdr.responsive.desktop"].sidebarPx, 386);
  m.tick(900);
  assert.equal(m.node("sidebar").hidden, true, "tablet keeps it hidden");
  m.tick(2237);
  assert.equal(m.node("sidebar").hidden, true);
  assert.deepEqual(m.node("sidebar").size, { px: 386 });
  const c = m.context;
  assert.equal(c.wideFrom({ sidebarPx: 386, sidebarHidden: true, panelPx: 707 }), 1427);
  assert.equal(c.wideFrom({ sidebarPx: 386, panelPx: 707 }), 1813);
});

test("an old rail in a saved desktop comes back hidden; a tablet rail at start opens at the saved width", () => {
  const m = fixture({ width: 900, shared: { "sidebar.width": 386, "herdr.responsive": { mode: "tablet", short: false, region: "terminal" },
    "herdr.responsive.desktop": { sidebarPx: 76, sidebarHidden: false, panelPx: 707, rightMargin: true, bottomMargin: true } } });
  m.node("sidebar").size = { px: 76 };
  m.tick();
  assert.equal(m.node("sidebar").hidden, true);
  assert.deepEqual(m.node("sidebar").size, { px: 386 });
  const n = fixture({ width: 900, shared: { "sidebar.width": 415, "herdr.responsive": { mode: "tablet", short: false, region: "terminal" } } });
  n.node("sidebar").size = { px: 76 };
  n.tick();
  assert.equal(n.node("sidebar").hidden, false);
  assert.deepEqual(n.node("sidebar").size, { px: 415 });
});

test("a visible window with no size keeps its mode and region", () => {
  const m = fixture({ width: 390, height: 844 });
  m.tick();
  m.context.setRegion("panel");
  m.noWindow = false;
  const vs = m.context.window.viewport_size;
  m.context.window.viewport_size = () => undefined;
  assert.deepEqual(m.tick(), []);
  assert.equal(m.state().mode, "phone");
  assert.equal(m.state().region, "panel");
  m.context.window.viewport_size = vs;
});

test("a layout without a panel does not re-apply the phone region on every tick", () => {
  const m = fixture({ width: 390, height: 844 });
  const sheet = m.node("sheet");
  sheet.children = sheet.children.filter((n) => n.id !== "panel");
  m.tick();
  assert.deepEqual(m.tick(), []);
});

test("a short window only publishes the flag", () => {
  const m = fixture();
  m.tick();
  assert.deepEqual(m.tick(2237, 500), []);
  assert.equal(m.state().short, true);
  assert.equal(m.state().mode, "wide");
});

test("DIALOG MARGIN: dialogBox is the dialog box; fitDialog fits a centered dialog in it", () => {
  const m = fixture({ width: 1000, height: 700 });
  const plain = (v) => JSON.parse(JSON.stringify(v));
  m.shared["herdr.responsive"] = { mode: "tablet", short: false };
  assert.deepEqual(plain(m.get("dialogBox")()), { top: 62, right: 24, bottom: 24, left: 24 }, "16 px below the 46 px tab bar, 24 px elsewhere");
  m.layout.children[1].children[0].size = { px: 52 };
  assert.equal(m.get("dialogBox")().top, 68);
  m.layout.children[1].children[0].size = undefined;
  assert.deepEqual(plain(m.get("fitDialog")(420, 190)), { width: 420, height: 190 }, "a size that fits is kept");
  assert.deepEqual(plain(m.get("fitDialog")(1200, 900)), { width: 952, height: 576 }, "sides 24 px; centered, 62 px off the top and bottom");
  assert.deepEqual(plain(m.get("fitDialog")()), { width: 952, height: 576 }, "no size: the whole box");
  assert.deepEqual(plain(m.get("fitDialog")(0.6, 0.7)), { width: 0.6, height: 0.7 }, "fractions are kept");
  m.shared["herdr.responsive"] = { mode: "medium", short: true };
  assert.deepEqual(plain(m.get("dialogBox")()), { top: 12, right: 12, bottom: 12, left: 12 }, "short: 12 px");
  m.shared["herdr.responsive"] = { mode: "phone", short: false };
  assert.deepEqual(plain(m.get("fitDialog")(1200, 900)), { width: 976, height: 676 }, "phone: 12 px");
  assert.deepEqual(plain(m.get("fitDialog")(200, 80)), { width: 200, height: 80 });
  m.noWindow = true;
  assert.deepEqual(plain(m.get("fitDialog")(640, 480)), { width: 640, height: 480 }, "no window keeps the size");
  assert.deepEqual(plain(m.get("fitDialog")()), { width: 1, height: 1 }, "no window and no size: the whole window");
});

test("fit clamps overlay sizes to the window and keeps fractions; no window keeps the size", () => {
  const m = fixture({ width: 390, height: 844 });
  assert.deepEqual(JSON.parse(JSON.stringify(m.context.fit(640, 480))), { width: 358, height: 480 });
  assert.deepEqual(JSON.parse(JSON.stringify(m.context.fit(0.9, 0.85))), { width: 0.9, height: 0.85 });
  assert.deepEqual(JSON.parse(JSON.stringify(m.context.fit(240, 92))), { width: 240, height: 92 }, "a size that fits is kept, also a small one");
  assert.equal(m.get("fitWidth")(330), 330);
  assert.equal(m.get("fitWidth")(420), 366);
  m.noWindow = true;
  assert.deepEqual(JSON.parse(JSON.stringify(m.context.fit(640, 480))), { width: 640, height: 480 });
});


test("SIDEBAR OPEN OR HIDDEN: the toggle hides the sidebar and shows it again at its width, never narrower", () => {
  const m = fixture();
  m.context.toggleSidebar();
  assert.equal(m.node("sidebar").hidden, true);
  assert.deepEqual(m.node("sidebar").size, { px: 386 });
  assert.equal(m.shared["sidebar.width"], 386);
  m.context.toggleSidebar();
  assert.equal(m.node("sidebar").hidden, false);
  assert.deepEqual(m.node("sidebar").size, { px: 386 });
  m.node("sidebar").min = 415; // the layout's min (bin/herdr-layout.py): never opened under it
  m.context.toggleSidebar();
  m.context.toggleSidebar();
  assert.deepEqual(m.node("sidebar").size, { px: 415 });
});

test("the toggle outside wide writes the choice into the saved desktop", () => {
  const m = fixture({ width: 1500 });
  m.tick();
  assert.equal(m.state().mode, "medium");
  m.context.toggleSidebar();
  assert.equal(m.shared["herdr.responsive.desktop"].sidebarHidden, true);
  m.tick(900);
  assert.equal(m.node("sidebar").hidden, true);
  m.context.toggleSidebar();
  assert.equal(m.shared["herdr.responsive.desktop"].sidebarHidden, false);
  m.tick(2237);
  assert.equal(m.node("sidebar").hidden, false);
  assert.deepEqual(m.node("sidebar").size, { px: 386 });
});

test("a width the user dragged outside wide is kept back in wide and after phone", () => {
  const m = fixture({ width: 1500 });
  m.tick();
  assert.equal(m.state().mode, "medium");
  m.node("sidebar").size = { px: 450 }; // dragged wider in medium
  m.tick(900);
  assert.equal(m.shared["herdr.responsive.desktop"].sidebarPx, 450);
  assert.deepEqual(m.node("sidebar").size, { px: 450 });
  m.tick(390);
  assert.equal(m.state().mode, "phone");
  m.tick(2237);
  assert.equal(m.state().mode, "wide");
  assert.deepEqual(m.node("sidebar").size, { px: 450 });
});

test("a width dragged in medium counts for the wide threshold, so wide does not flip back to medium", () => {
  const m = fixture({ width: 1500 });
  m.tick();
  assert.equal(m.state().mode, "medium");
  m.node("sidebar").size = { px: 450 }; // dragged wider in medium
  const wideFrom = m.get("wideFrom");
  const at = wideFrom({ sidebarPx: 386, panelPx: 707 });
  assert.ok(at + 10 < wideFrom({ sidebarPx: 450, panelPx: 707 }));
  m.tick(at + 10);
  assert.equal(m.state().mode, "medium", "the dragged 450 px needs a wider window");
  assert.equal(m.shared["herdr.responsive.desktop"].sidebarPx, 450);
  m.tick(at + 20);
  assert.equal(m.state().mode, "medium");
  m.tick(wideFrom({ sidebarPx: 450, panelPx: 707 }) + 50);
  assert.equal(m.state().mode, "wide");
  assert.deepEqual(m.node("sidebar").size, { px: 450 });
  m.tick(wideFrom({ sidebarPx: 450, panelPx: 707 }) + 60);
  assert.equal(m.state().mode, "wide", "no flip back after the restore");
});

test("SIDEBAR BLOCKS START: a start with the sidebar hidden outside phone shows it for one tick, then hides it", () => {
  const m = fixture({ shared: { "herdr.responsive": { mode: "wide", short: false, region: "terminal", width: 2237, height: 1349 } } });
  m.node("sidebar").hidden = true; m.node("panel").hidden = true;
  const work = new m.context.Controller("work");
  assert.deepEqual(JSON.parse(JSON.stringify(work.tick())), [["layout.show", { id: "sidebar" }]]);
  assert.equal(m.node("sidebar").hidden, false);
  m.tick(); // the sidebar copy starts and ticks: wide with nothing saved changes nothing
  assert.deepEqual(JSON.parse(JSON.stringify(work.tick())), [["layout.hide", { id: "sidebar" }]]);
  assert.equal(m.node("sidebar").hidden, true);
  for (let i = 0; i < 12; i++) { m.tick(); work.tick(); }
  assert.equal(m.node("sidebar").hidden, true);
  assert.equal(m.state().mode, "wide");
});

test("SIDEBAR BLOCKS START: no flash in phone, nor when the sidebar showed at start and is hidden later", () => {
  const phone = fixture({ width: 390, height: 844, shared: { "herdr.responsive": { mode: "phone", short: false, region: "terminal", width: 390, height: 844 } } });
  phone.node("sidebar").hidden = true;
  const w1 = new phone.context.Controller("work");
  w1.tick();
  assert.equal(phone.node("sidebar").hidden, true);
  const m = fixture({ width: 1500 });
  const work = new m.context.Controller("work");
  m.tick(); work.tick();
  m.node("sidebar").hidden = true;
  for (let i = 0; i < 12; i++) { m.tick(); work.tick(); }
  assert.equal(m.node("sidebar").hidden, true);
});

test("MOD MEMORY GUARD: a hidden or covered window still starts the sidebar blocks of a hidden sidebar", () => {
  const m = fixture({ visible: false, shared: { "herdr.responsive": { mode: "wide", short: false, region: "terminal", width: 2237, height: 1349 } } });
  m.node("sidebar").hidden = true;
  const work = new m.context.Controller("work");
  assert.deepEqual(JSON.parse(JSON.stringify(work.tick())), [["layout.show", { id: "sidebar" }]]);
  m.tick();
  assert.deepEqual(JSON.parse(JSON.stringify(work.tick())), [["layout.hide", { id: "sidebar" }]]);
  for (let i = 0; i < 12; i++) { m.tick(); assert.deepEqual(JSON.parse(JSON.stringify(work.tick())), []); }
  m.visible = true;
  for (let i = 0; i < 12; i++) { m.tick(); work.tick(); }
  assert.equal(m.node("sidebar").hidden, true);
  assert.equal(m.state().mode, "wide");
  assert.equal(m.shared["herdr.responsive.desktop"], null);
  assert.equal(m.node("panel").hidden, false, "PANEL ON CLICK: a new script engine leaves an open panel open");
});

test("MOD MEMORY GUARD: in phone only a replaced script engine flashes the sidebar, once, and the region comes back", () => {
  for (const visible of [true, false]) {
    const m = fixture({ width: 390, height: 844, visible, shared: { "herdr.responsive": { mode: "phone", short: false, region: "terminal", width: 390, height: 844 },
      "herdr.responsive.desktop": { sidebarPx: 386, sidebarHidden: false, panelPx: 707, rightMargin: true, bottomMargin: true } } });
    m.node("sidebar").hidden = true;
    m.node("panel").hidden = true;
    const work = new m.context.Controller("work");
    work.tick();
    m.shared["mem-guard.engine"] = { replacedAt: work.born - 1 };
    work.tick();
    assert.equal(m.node("sidebar").hidden, true, "an engine of before");
    m.shared["mem-guard.engine"] = { replacedAt: Date.now() };
    work.tick();
    assert.equal(m.node("sidebar").hidden, false);
    m.runs = [];
    for (let i = 0; i < 5; i++) work.tick();
    assert.equal(m.node("sidebar").hidden, true);
    assert.equal(m.runs.some(([command, args]) => command === "layout.show" && args.id === "sidebar"), false);
    assert.equal(m.state().mode, "phone");
    m.tick();
    const later = new m.context.Controller("work");
    m.shared["mem-guard.engine"] = { replacedAt: Date.now() };
    later.tick();
    assert.equal(m.node("sidebar").hidden, true, "the sidebar blocks already ran on this engine");
  }
});

test("SIDEBAR BLOCKS START: the flash never saves the sidebar as shown; a sidebar hidden in wide stays hidden after a medium start", () => {
  const m = fixture({ width: 1500, shared: { "herdr.responsive": { mode: "wide", short: false, region: "terminal", width: 2237, height: 1349 } } });
  m.node("sidebar").hidden = true;
  const work = new m.context.Controller("work");
  work.tick();
  m.tick(); // the sidebar copy starts during the flash
  work.tick();
  assert.equal(m.state().mode, "wide", "the wide width is measured without the flashed sidebar");
  assert.equal(m.node("sidebar").hidden, true);
  for (let i = 0; i < 3; i++) { m.tick(); work.tick(); }
  assert.equal(m.node("sidebar").hidden, true);
  m.tick(1000); work.tick();
  assert.equal(m.node("sidebar").hidden, true, "tablet keeps it hidden");
  m.tick(2237); work.tick();
  assert.equal(m.state().mode, "wide");
  assert.equal(m.node("sidebar").hidden, true, "wide keeps it hidden");
});

test("SIDEBAR BLOCKS START: a wide start with nothing saved keeps the hidden sidebar and leaves nothing saved", () => {
  const m = fixture({ shared: { "herdr.responsive": { mode: "wide", short: false, region: "terminal", width: 2237, height: 1349 } } });
  m.node("sidebar").hidden = true; m.node("panel").hidden = true;
  const work = new m.context.Controller("work");
  work.tick(); m.tick(); work.tick();
  for (let i = 0; i < 3; i++) { m.tick(); work.tick(); }
  assert.equal(m.state().mode, "wide");
  assert.equal(m.node("sidebar").hidden, true);
  assert.equal(m.node("panel").hidden, true, "PANEL ON CLICK");
  assert.equal(m.shared["herdr.responsive.desktop"], null);
});

test("SIDEBAR BLOCKS START: a start after a phone run flashes only when the saved desktop has the sidebar hidden", () => {
  const phoneState = { "herdr.responsive": { mode: "phone", short: false, region: "terminal", width: 390, height: 844 } };
  const hid = fixture({ shared: { ...phoneState, "herdr.responsive.desktop": { sidebarPx: 386, sidebarHidden: true, panelPx: 707, rightMargin: true, bottomMargin: true } } });
  hid.node("sidebar").hidden = true;
  const w1 = new hid.context.Controller("work");
  assert.deepEqual(JSON.parse(JSON.stringify(w1.tick())), [["layout.show", { id: "sidebar" }]]);
  hid.tick(); w1.tick();
  for (let i = 0; i < 3; i++) { hid.tick(); w1.tick(); }
  assert.equal(hid.state().mode, "wide");
  assert.equal(hid.node("sidebar").hidden, true);
  const shown = fixture({ shared: { ...phoneState, "herdr.responsive.desktop": { sidebarPx: 386, sidebarHidden: false, panelPx: 707, rightMargin: true, bottomMargin: true } } });
  shown.node("sidebar").hidden = true;
  const w2 = new shown.context.Controller("work");
  const first = JSON.parse(JSON.stringify(w2.tick()));
  assert.ok(first.length > 1, "no flash: the work copy restores the desktop, which shows the sidebar");
  assert.equal(shown.node("sidebar").hidden, false);
});

test("panel overlay view state: only the overlay copy saves and loads, per panel child", () => {
  const m = fixture();
  const save = m.get("panelViewSave"), load = m.get("panelViewLoad");
  m.props = {};
  save({ url: "x" });
  assert.equal(m.shared["herdr.responsive.panel-views"], undefined, "the layout panel copy saves nothing");
  m.props = { panelOverlay: true, panelChild: "review" };
  save({ url: "x" });
  m.props = { panelOverlay: true, panelChild: "graph" };
  save({ selected: "abc" });
  assert.deepEqual(JSON.parse(JSON.stringify(load())), { selected: "abc" });
  m.props = { panelOverlay: true, panelChild: "review" };
  assert.deepEqual(JSON.parse(JSON.stringify(load())), { url: "x" });
  m.props = { overlay: "ov3" };
  assert.equal(load(), null, "a menu or dialog copy loads nothing");
});
