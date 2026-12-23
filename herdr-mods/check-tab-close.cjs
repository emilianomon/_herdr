// TAB CLOSE FOCUS: closing the shown tab shows the last active tab (any space).
// closeTab / closeTarget / focusTab / closePane (tab-pins.js), tab-namer's track() fallback and lastTab().
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { integration, unregistered } = require("./integration-fixture.cjs");

const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import .*;.*$/gm, "").replace(/^export (default )?/gm, "");

// Spaces: { id: [tab ids] }; the first tab of `shown` space is active unless `tab` says otherwise.
function world({ spaces, shown, tab, pinned = {}, alias = null }) {
  const m = { runs: [], args: [], shared: { "tab-namer.history": [], "herdr-tabs.pinned": pinned, "herdr-tabs.alias": alias }, overlays: [] };
  m.spaces = Object.entries(spaces).map(([id, tabs]) => ({ id, active: id === shown, tabs: tabs.map((t) => ({ id: t, active: false })) }));
  const select = (tabId) => {
    for (const s of m.spaces) if (s.tabs.some((t) => t.id === tabId)) {
      for (const space of m.spaces) space.active = space === s;
      for (const t of s.tabs) t.active = t.id === tabId;
    }
  };
  select(tab ?? spaces[shown][0]);
  m.close = (tabId) => {
    for (const s of m.spaces) s.tabs = s.tabs.filter((t) => t.id !== tabId);
    m.spaces = m.spaces.filter((s) => s.tabs.length);
  };
  m.focused = () => {
    const s = m.spaces.find((x) => x.active) ?? m.spaces[0];
    const t = s?.tabs.find((x) => x.active) ?? s?.tabs[0];
    return s ? { space: s.id, tab: t?.id } : null;
  };
  m.context = {
    ...integration("/h"),
    console: { log() {} },
    spaces: () => m.spaces,
    panes: () => [],
    focused: () => m.focused(),
    shared: (key) => m.shared[key] ?? null,
    setShared: (key, value) => { m.shared[key] = value; },
    openOverlay: (o) => m.overlays.push(o),
    // RESPONSIVE MODES (responsive.js, loaded for real): no window size unless a test sets m.viewport.
    layout: () => ({ id: "root", children: [] }),
    settings: () => ({ zoom: 1 }),
    window: Object.assign(() => ({ platform: "macos" }), { viewport_size: () => m.viewport ?? null }),
    run: (command, args) => {
      m.runs.push([command, args?.id]);
      m.args.push([command, { ...args }]);
      if (command === "tab.close") m.close(args.id);
      if (command === "space.select") for (const s of m.spaces) s.active = s.id === args.id;
      if (command === "tab.select") select(args.id);
    },
  };
  return m;
}

function pins(m) {
  vm.createContext(m.context);
  return vm.runInContext(`${strip("responsive.js")}\n${strip("terminal-icon.js")}\n${strip("tab-pins.js")}\n({ closeTab, closeTabNow, closeTarget, closePane, closePaneNow, closeSpace, closeSpaceNow })`, m.context);
}

// tab-namer's track() and lastTab() on the same world (other tick work stubbed).
function namer(m, history) {
  vm.createContext(m.context);
  const source = [strip("responsive.js"), strip("terminal-icon.js"), strip("notices.js"), strip("tab-pins.js"), strip("tab-namer/main.js")].join("\n")
    .replace("class TabNamer extends View", "class TabNamer");
  const Mod = vm.runInContext(`${source}\nglobalThis.closeTab = closeTab;\nTabNamer`, m.context);
  const mod = Object.create(Mod.prototype);
  Object.assign(mod, { history: [...history], lookAt: "", seenFocus: "", look: () => ({ key: "" }), notices() {} });
  return mod;
}

const shown = (m) => m.focused().tab;

// CLOSED TERMINALS: terminal panes { pane, tab, terminal }; exec / hc calls are recorded (bin/closed.py parks the
// terminals and closes the rest itself).
function withTerminals(m, list) {
  m.panes = list.map((p) => ({ ...p }));
  m.execs = [];
  m.kills = [];
  m.context.panes = () => m.panes;
  m.context.exec = (cmd, args) => { m.execs.push([cmd, ...args]); return Promise.resolve({ code: 0 }); };
  m.context.hc = (args) => { m.kills.push(args); return Promise.resolve({ code: 0 }); };
  m.context.HERDR_DIR = "/h";
  for (const s of m.spaces) for (const t of s.tabs) { t.name = `tab ${t.id}`; t.named = true; t.index = s.tabs.indexOf(t) + 1; t.panes = m.panes.filter((p) => p.tab === t.id).length; }
  return m;
}
const recorded = (m) => m.execs.map((e) => JSON.parse(e[5]));

test("closing the shown tab shows the last active tab, not the next one", () => {
  const m = world({ spaces: { s1: ["a", "b", "c"] }, shown: "s1", tab: "b" });
  pins(m).closeTab("b", ["b", "a", "c"]);
  assert.deepEqual(m.runs, [["tab.close", "b"], ["tab.select", "a"]]);
  assert.equal(shown(m), "a");
});

test("the last active tab in another space selects that space first", () => {
  const m = world({ spaces: { s1: ["a"], s2: ["x", "y"] }, shown: "s2", tab: "y" });
  pins(m).closeTab("y", ["y", "a", "x"]);
  assert.deepEqual(m.runs, [["tab.close", "y"], ["space.select", "s1"], ["tab.select", "a"]]);
  assert.equal(shown(m), "a");
});

test("closing a background tab moves no focus", () => {
  const m = world({ spaces: { s1: ["a", "b", "c"] }, shown: "s1", tab: "a" });
  pins(m).closeTab("c", ["a", "c", "b"]);
  assert.deepEqual(m.runs, [["tab.close", "c"]]);
  assert.equal(shown(m), "a");
});

test("no history (or none left) keeps core's pick; gone ids are skipped", () => {
  const m = world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "b" });
  const p = pins(m);
  assert.equal(p.closeTarget("b", ["b", "gone"], m.spaces), null);
  assert.equal(p.closeTarget("b", null, m.spaces), null);
  p.closeTab("b");
  assert.deepEqual(m.runs, [["tab.close", "b"]]);
});

test("an Orchestrator alias view in the shown space keeps core's pick", () => {
  const m = world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "b", alias: { space: "s1" } });
  pins(m).closeTab("b", ["b", "a"]);
  assert.deepEqual(m.runs, [["tab.close", "b"]]);
});

test("a pinned tab still asks first; its OK closes it through tab-namer (recorded)", () => {
  const m = world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "b", pinned: { b: "s1" } });
  pins(m).closeTab("b", ["b", "a"]);
  assert.equal(m.runs.length, 0);
  assert.equal(m.overlays[0].props.command.name, "tab-namer.close-pinned-b");
  assert.deepEqual([m.overlays[0].width, m.overlays[0].height], [400, 170]);
});

test("RESPONSIVE MODES: the pinned-tab and space confirms fit a narrow window (fitDialog(), DIALOG MARGIN: 24 px each side)", () => {
  const m = world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "b", pinned: { b: "s1" } });
  m.viewport = { width: 360, height: 640 };
  const p = pins(m);
  p.closeTab("b", ["b", "a"]);
  p.closeSpace("s1");
  assert.deepEqual(m.overlays.map((o) => [o.width, o.height]), [[312, 170], [312, 170]]);
  m.viewport = { width: 1440, height: 900 };
  p.closeSpace("s1");
  assert.deepEqual([m.overlays[2].width, m.overlays[2].height], [400, 170]);
});

test("a space's last unpinned tab closes it without core's confirm; a pinned one asks once (pinned)", () => {
  const m = world({ spaces: { s1: ["a"], s2: ["x"] }, shown: "s2", tab: "x" });
  pins(m).closeTab("x", ["x", "a"]);
  assert.deepEqual(m.args[0], ["tab.close", { id: "x", confirmed: true }]);
  const p = world({ spaces: { s1: ["a"] }, shown: "s1", tab: "a", pinned: { a: "s1" } });
  const pp = pins(p);
  pp.closeTab("a", ["a"]);
  assert.equal(p.overlays.length, 1);
  assert.equal(p.overlays[0].props.command.name, "tab-namer.close-pinned-a");
  pp.closeTabNow("a", ["a"]);
  assert.deepEqual(p.args[0], ["tab.close", { id: "a", confirmed: true }]);
});

test("closePane: a space's last pane closes its tab confirmed; any other pane runs pane.close", () => {
  const m = world({ spaces: { s1: ["a"], s2: ["x", "y"] }, shown: "s1", tab: "a" });
  for (const s of m.spaces) for (const t of s.tabs) t.panes = 1;
  m.context.panes = () => [{ pane: "pa", tab: "a" }, { pane: "px", tab: "x" }];
  const p = pins(m);
  p.closePane("px");
  assert.deepEqual(m.args[0], ["pane.close", { pane: "px" }]);
  m.spaces[0].tabs[0].panes = 2;
  p.closePane("pa");
  assert.deepEqual(m.args[1], ["pane.close", { pane: "pa" }]);
  m.spaces[0].tabs[0].panes = 1;
  p.closePane("pa");
  assert.deepEqual(m.args[2], ["tab.close", { id: "a", confirmed: true }]);
});

test("track(): any other close of the shown tab shows the last active tab within a tick", () => {
  const m = world({ spaces: { s1: ["a"], s2: ["x", "y", "z"] }, shown: "s2", tab: "y" });
  const mod = namer(m, ["y", "a", "x"]);
  m.close("y"); // core's pick: the next tab
  for (const t of m.spaces[1].tabs) t.active = t.id === "z";
  mod.track();
  assert.deepEqual(m.runs, [["space.select", "s1"], ["tab.select", "a"]]);
  assert.deepEqual(Array.from(mod.history), ["a", "x"]);
  mod.track();
  assert.equal(m.runs.length, 2);
});

test("track(): after closeTab already showed the target, no second switch", () => {
  const m = world({ spaces: { s1: ["a", "b", "c"] }, shown: "s1", tab: "b" });
  const mod = namer(m, ["b", "a", "c"]);
  m.context.closeTab("b", mod.history); // the same closeTab tab-namer's Cmd+W runs
  m.runs.length = 0;
  mod.track();
  assert.equal(m.runs.length, 0);
  assert.deepEqual(Array.from(mod.history), ["a", "c"]);
});

test("track(): a plain focus change only records the history (no shared write)", () => {
  const m = world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "a" });
  const mod = namer(m, []);
  mod.track();
  for (const t of m.spaces[0].tabs) t.active = t.id === "b";
  mod.track();
  assert.equal(m.runs.length, 0);
  assert.deepEqual(Array.from(mod.history), ["b", "a"]);
  assert.deepEqual(m.shared["tab-namer.history"], []);
});

test("track(): an Orchestrator alias view in the shown space is left alone", () => {
  const m = world({ spaces: { s1: ["a", "b", "c"] }, shown: "s1", tab: "b", alias: { space: "s1" } });
  const mod = namer(m, ["b", "a"]);
  m.close("b");
  for (const t of m.spaces[0].tabs) t.active = t.id === "c";
  mod.track();
  assert.equal(m.runs.length, 0);
  assert.deepEqual(Array.from(mod.history), ["c", "a"]);
});

test("lastTab() still goes back to the previous tab in any space", () => {
  const m = world({ spaces: { s1: ["a"], s2: ["x"] }, shown: "s2", tab: "x" });
  const mod = namer(m, ["x", "a"]);
  mod.lastTab();
  assert.deepEqual(m.runs, [["space.select", "s1"], ["tab.select", "a"]]);
  assert.deepEqual(Array.from(mod.history), ["a", "x"]);
});

test("closing a tab with terminals hands them to bin/closed.py and still shows the last active tab at once", () => {
  const m = withTerminals(world({ spaces: { s1: ["a", "b", "c"] }, shown: "s1", tab: "b" }), [
    { pane: "p1", tab: "b", terminal: "t1" }, { pane: "p2", tab: "b", terminal: "t2" }, { pane: "p3", tab: "a", terminal: "t3" }]);
  m.spaces[0].folder = "/w";
  m.spaces[0].name = "space one";
  pins(m).closeTab("b", ["b", "a", "c"]);
  assert.deepEqual(m.runs, [["tab.select", "a"]]);
  assert.equal(m.execs[0][0], "sh");
  assert.equal(m.execs[0][4], "/h/bin/closed.py");
  assert.deepEqual(m.execs[0].slice(6), ["t1", "t2"]); // the fallback hc kill list when closed.py fails
  assert.deepEqual(recorded(m)[0], { kind: "tab", space: { id: "s1", name: "space one", folder: "/w" },
    tabs: [{ id: "b", name: "tab b", named: true, index: 2, pinned: false, terminals: ["t1", "t2"] }] });
  assert.equal(shown(m), "a");
});

test("a second close before the panes go sends nothing again (no core close that would end them)", () => {
  const m = withTerminals(world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "a" }), [{ pane: "p1", tab: "b", terminal: "t1" }]);
  const p = pins(m);
  p.closeTab("b");
  p.closeTab("b");
  assert.equal(m.execs.length, 1);
  assert.equal(m.runs.length, 0);
});

test("a tab with mod panes only closes as before, with no record", () => {
  const m = withTerminals(world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "a" }), [{ pane: "p1", tab: "b", terminal: null }]);
  pins(m).closeTab("b");
  assert.deepEqual(m.args, [["tab.close", { id: "b", confirmed: true }]]);
  assert.equal(m.execs.length, 0);
});

test("a tab with terminals and a mod pane: only the terminals are recorded (closed.py closes the rest)", () => {
  const m = withTerminals(world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "a" }), [
    { pane: "p1", tab: "b", terminal: "t1" }, { pane: "p2", tab: "b", terminal: null }]);
  pins(m).closeTab("b");
  assert.equal(m.runs.length, 0);
  assert.deepEqual(recorded(m)[0].tabs[0].terminals, ["t1"]);
});

test("closePane in a split tab records only that terminal (kind pane); a mod pane runs pane.close", () => {
  const m = withTerminals(world({ spaces: { s1: ["a"], s2: ["x"] }, shown: "s1", tab: "a" }), [
    { pane: "p1", tab: "a", terminal: "t1" }, { pane: "p2", tab: "a", terminal: "t2" }, { pane: "p3", tab: "a", terminal: null },
    { pane: "p4", tab: "x", terminal: "t4" }]);
  const p = pins(m);
  p.closePane("p2");
  assert.equal(m.runs.length, 0);
  assert.equal(recorded(m)[0].kind, "pane");
  assert.deepEqual(recorded(m)[0].tabs[0].terminals, ["t2"]);
  p.closePane("p3");
  assert.deepEqual(m.args.at(-1), ["pane.close", { pane: "p3" }]);
  assert.equal(m.execs.length, 1);
});

test("closeSpace asks first; closeSpaceNow records every tab of the space as one entry", () => {
  const m = withTerminals(world({ spaces: { s1: ["a", "b"], s2: ["x"] }, shown: "s2", tab: "x" }), [
    { pane: "p1", tab: "a", terminal: "t1" }, { pane: "p2", tab: "b", terminal: "t2" }, { pane: "p3", tab: "x", terminal: "t3" }]);
  m.spaces[0].name = "[acme3] work";
  const p = pins(m);
  p.closeSpace("s1");
  assert.equal(m.overlays[0].props.command.name, "tab-namer.close-space-s1");
  assert.equal(m.runs.length, 0);
  p.closeSpaceNow("s1");
  assert.equal(m.runs.length, 0);
  const e = recorded(m)[0];
  assert.equal(e.kind, "space");
  assert.equal(e.space.name, "[acme3] work");
  assert.deepEqual(e.tabs.map((t) => t.terminals), [["t1"], ["t2"]]);
});

test("a space on another machine is not recorded", () => {
  const m = withTerminals(world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "a" }), [{ pane: "p1", tab: "b", terminal: "t1" }]);
  m.spaces[0].machine = "box";
  pins(m).closeTab("b");
  assert.deepEqual(m.args, [["tab.close", { id: "b", confirmed: true }]]);
  assert.equal(m.execs.length, 0);
});

test("a record that cannot start ends the terminals", async () => {
  const m = withTerminals(world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "a" }), [{ pane: "p1", tab: "b", terminal: "t1" }]);
  m.context.exec = () => Promise.reject(new Error("no sh"));
  pins(m).closeTab("b");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(JSON.parse(JSON.stringify(m.kills)), [["kill", "t1"]]);
});

// ORCHESTRATOR CLOSE CONFIRM: a UI close of an Orchestrator (an agent in the Orchestrator folder, the fixture's "/h",
// or a local terminal with a live hc child) asks first in the shipped "confirm" dialog (Enter confirms, Esc cancels).
const orcAgent = { program: { agent: true }, cwd: "/h/sub" };
const asked = (m) => m.overlays.map((o) => [o.mod, o.kind, o.props.title, o.props.command.name]);

test("an unpinned tab holding an Orchestrator agent asks first; its OK is the recorded tab close", () => {
  const m = withTerminals(world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "a" }), [
    { pane: "p1", tab: "b", terminal: "t1", ...orcAgent }, { pane: "p2", tab: "a", terminal: "t2" }]);
  const p = pins(m);
  p.closeTab("b");
  assert.deepEqual(asked(m), [["confirm", "dialog", "Close Orchestrator?", "tab-namer.close-pinned-b"]]);
  assert.match(m.overlays[0].props.detail, /^"tab b" holds an Orchestrator\./);
  assert.equal(m.runs.length + m.execs.length, 0);
  p.closeTabNow("b");
  assert.deepEqual(recorded(m)[0].tabs[0].terminals, ["t1"]);
  p.closeTab("a");
  assert.equal(m.overlays.length, 1);
});

test("a shell with a live hc child is an Orchestrator too; a pinned Orchestrator tab asks once, as an Orchestrator", () => {
  const m = withTerminals(world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "a", pinned: { b: "s1" } }), [
    { pane: "p1", tab: "b", terminal: "t1" }, { pane: "p2", tab: "a", terminal: "t2" }]);
  m.context.terminals = () => [{ state: "live", parent: "t2" }];
  const p = pins(m);
  p.closeTab("a");
  p.closeTab("b");
  assert.deepEqual(asked(m).map((x) => x[2]), ["Close Orchestrator?", "Close pinned tab?"]);
  m.panes[0] = { ...m.panes[0], ...orcAgent };
  p.closeTab("b");
  assert.deepEqual(asked(m)[2], ["confirm", "dialog", "Close Orchestrator?", "tab-namer.close-pinned-b"]);
});

test("askPinned off (picker Ctrl+D): a pinned tab closes at once, an Orchestrator tab still asks", () => {
  const m = withTerminals(world({ spaces: { s1: ["a", "b", "c"] }, shown: "s1", tab: "a", pinned: { b: "s1", c: "s1" } }), [
    { pane: "p1", tab: "b", terminal: "t1" }, { pane: "p2", tab: "c", terminal: "t2", ...orcAgent }]);
  const p = pins(m);
  p.closeTab("b", null, { askPinned: false });
  assert.equal(m.overlays.length, 0);
  assert.deepEqual(recorded(m)[0].tabs[0].terminals, ["t1"]);
  p.closeTab("c", null, { askPinned: false });
  assert.deepEqual(asked(m), [["confirm", "dialog", "Close Orchestrator?", "tab-namer.close-pinned-c"]]);
  assert.equal(m.execs.length, 1);
});

test("closePane: an Orchestrator pane in a split asks; closePaneNow records it; other panes close at once", () => {
  const m = withTerminals(world({ spaces: { s1: ["a"], s2: ["x"] }, shown: "s1", tab: "a" }), [
    { pane: "p1", tab: "a", terminal: "t1", ...orcAgent }, { pane: "p2", tab: "a", terminal: "t2" }, { pane: "p4", tab: "x", terminal: "t4" }]);
  const p = pins(m);
  p.closePane("p1");
  assert.deepEqual(asked(m), [["confirm", "dialog", "Close Orchestrator?", "tab-namer.close-orc-pane-p1"]]);
  assert.equal(m.runs.length + m.execs.length, 0);
  p.closePaneNow("p1");
  assert.equal(recorded(m)[0].kind, "pane");
  assert.deepEqual(recorded(m)[0].tabs[0].terminals, ["t1"]);
  p.closePane("p2");
  assert.equal(m.overlays.length, 1);
  assert.deepEqual(recorded(m)[1].tabs[0].terminals, ["t2"]);
});

test("closePane on a space's last pane that is an Orchestrator asks once (the tab confirm); closePaneNow then closes the tab", () => {
  const m = withTerminals(world({ spaces: { s1: ["a"], s2: ["x"] }, shown: "s2", tab: "x" }), [
    { pane: "p1", tab: "a", terminal: "t1", ...orcAgent }, { pane: "p4", tab: "x", terminal: "t4" }]);
  const p = pins(m);
  p.closePane("p1");
  assert.deepEqual(asked(m), [["confirm", "dialog", "Close Orchestrator?", "tab-namer.close-pinned-a"]]);
  p.closePaneNow("p1");
  assert.equal(recorded(m)[0].kind, "tab");
  assert.equal(m.overlays.length, 1);
});

test("closeSpace names the Orchestrator it holds", () => {
  const m = withTerminals(world({ spaces: { s1: ["a", "b"], s2: ["x"] }, shown: "s2", tab: "x" }), [
    { pane: "p1", tab: "a", terminal: "t1" }, { pane: "p2", tab: "b", terminal: "t2", ...orcAgent }, { pane: "p3", tab: "x", terminal: "t3" }]);
  m.spaces[0].name = "work";
  m.spaces[1].name = "other";
  const p = pins(m);
  p.closeSpace("s1");
  p.closeSpace("s2");
  assert.deepEqual(asked(m).map((x) => x[3]), ["tab-namer.close-space-s1", "tab-namer.close-space-s2"]);
  assert.equal(m.overlays[0].props.detail, '"work" and its 2 tab(s) close, its Orchestrator too; their terminals end (Cmd+Shift+T reopens them).');
  assert.equal(m.overlays[1].props.detail, '"other" and its 1 tab(s) close; their terminals end (Cmd+Shift+T reopens them).');
});

test("HERDR IS PUBLIC: no Orchestrator folder and no hc children, nothing asks; a remote terminal never asks", () => {
  const m = world({ spaces: { s1: ["a", "b", "c"] }, shown: "s1", tab: "a" });
  Object.assign(m.context, unregistered("/h"));
  withTerminals(m, [{ pane: "p1", tab: "b", terminal: "t1", ...orcAgent }, { pane: "p2", tab: "a", terminal: "t2" }]);
  pins(m).closeTab("b");
  assert.equal(m.overlays.length, 0);
  assert.equal(m.execs.length, 1);
  const r = withTerminals(world({ spaces: { s1: ["a", "b"] }, shown: "s1", tab: "a" }), [{ pane: "p1", tab: "b", terminal: "box/t1", ...orcAgent }]);
  r.context.terminals = () => [{ state: "live", parent: "box/t1" }];
  pins(r).closeTab("b");
  assert.equal(r.overlays.length, 0);
});
