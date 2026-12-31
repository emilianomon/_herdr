const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "notices.js"), "utf8").replace(/^export /gm, "");
const n = vm.runInNewContext(`${source.replace(/^import .*;$/gm, "")}\nconst overseerTerminal = () => "t99";\n({ noticeList, parseNotice, waitsOnUser, APPROVED, AUTO_PLANS, AUTO_PLANS_OFF, planOffSet, PLAN_OFF_ADDRESS, addNotice, dropNotices, dropNotice, nextNotice, shownNotices, noticePlace, sortMode, openNotice })`);
const item = (terminal, tab = `tab-${terminal}`, title = "Finished") => ({ terminal, tab, title, where: `s / ${terminal}`, at: 1 });
const ids = (list) => Array.from(list, (x) => x.terminal);

test("only arrays of items with a terminal count as the list", () => {
  assert.equal(n.noticeList(null).length, 0);
  assert.equal(n.noticeList({}).length, 0);
  assert.deepEqual(ids(n.noticeList([item("t1"), null, { title: "x" }, item("t2")])), ["t1", "t2"]);
});

test("the Spaces heading switch writes the key tab-namer reads (AUTO-APPROVE PLANS)", () => {
  const spaces = fs.readFileSync(path.join(__dirname, "herdr-spaces/main.js"), "utf8");
  assert.match(spaces, new RegExp(`const AUTO_PLANS = "${n.AUTO_PLANS.replace(".", "\\.")}"`));
});

test("the pane header button writes the opt-out key tab-namer reads; the list keeps only addresses", () => {
  const link = fs.readFileSync(path.join(__dirname, "app-link/main.js"), "utf8");
  assert.match(link, new RegExp(`const AUTO_PLANS = "${n.AUTO_PLANS.replace(".", "\\.")}"`));
  assert.match(link, new RegExp(`const AUTO_PLANS_OFF = "${n.AUTO_PLANS_OFF.replace(".", "\\.")}"`));
  for (const bad of [undefined, null, "t1", {}, 3]) assert.equal(n.planOffSet(bad).size, 0);
  assert.deepEqual([...n.planOffSet(["t1", "", null, 4, "t2", "t1"])], ["t1", "t2"]);
  assert.deepEqual(["t1", ".tmp12-t2", "t3b5", "../x", "", "T4"].filter((name) => n.PLAN_OFF_ADDRESS.test(name)), ["t1", "t3b5"]);
});

test("agent-notify lines parse, a skip line with its kind too; cleared and other text do not", () => {
  assert.deepEqual({ ...n.parseNotice("Plan waiting: _herdr / [prj] x\n") }, { title: "Plan waiting", where: "_herdr / [prj] x", sent: true });
  assert.deepEqual({ ...n.parseNotice("Answer needed: a: b / c") }, { title: "Answer needed", where: "a: b / c", sent: true });
  assert.deepEqual({ ...n.parseNotice("skip Answer needed: s / t") }, { title: "Answer needed", where: "s / t", sent: false });
  assert.equal(n.parseNotice("Finished: t1").title, "Finished");
  assert.deepEqual({ ...n.parseNotice("Plan approved: s / t") }, { title: n.APPROVED, where: "s / t", sent: true });
  for (const text of ["skip: x", "cleared", "", undefined, "Other: x"]) assert.equal(n.parseNotice(text), null);
});

test("only plans, questions and prompts wait on the user", () => {
  for (const title of ["Plan waiting", "Answer needed"]) assert.equal(n.waitsOnUser(n.parseNotice(`${title}: s / t`)), true);
  for (const title of ["Plan approved", "Finished"]) assert.equal(n.waitsOnUser(n.parseNotice(`${title}: s / t`)), false);
  for (const none of [null, undefined, { terminal: "t1" }]) assert.equal(n.waitsOnUser(none), false);
});

test("a new event goes last and replaces its terminal's older item", () => {
  let list = n.addNotice([], item("t1"));
  list = n.addNotice(list, item("t2"));
  list = n.addNotice(list, item("t1", "tab-t1", "Answer needed"));
  assert.deepEqual(ids(list), ["t2", "t1"]);
  assert.equal(list[1].title, "Answer needed");
});

test("an older question found at the start goes in by its time", () => {
  const list = [{ ...item("t1"), at: 10 }, { ...item("t2"), at: 30 }];
  assert.deepEqual(ids(n.addNotice(list, { ...item("t3"), at: 20 })), ["t1", "t3", "t2"]);
});

test("drop returns the same list when nothing changes", () => {
  const list = [item("t1"), item("t2")];
  assert.equal(n.dropNotices(list, () => false), list);
});

test("a drop takes only that terminal's item", () => {
  const list = [item("t1", "a"), item("t2", "a")];
  assert.deepEqual(ids(n.dropNotice(list, "t1")), ["t2"]);
  assert.equal(n.dropNotice(list, "t9"), list);
});

test("Cmd+Shift+N walks the shown list, skips the terminal the user is on, and starts over after the last", () => {
  const list = [item("t1"), item("t2"), item("t3")], opened = new Set();
  const walk = (here, shown = list) => n.nextNotice(shown, opened, here)?.terminal;
  assert.deepEqual([walk("t9"), walk("t1"), walk("t2"), walk("t3"), walk("t1")], ["t1", "t2", "t3", "t1", "t2"]);
  // An item that does not take the focus (the Notes view, one that cannot be opened) does not stop the walk.
  opened.clear();
  assert.deepEqual([walk("t9"), walk("t9"), walk("t9"), walk("t9")], ["t1", "t2", "t3", "t1"]);
  // Already on the top item: the next one. A new question of an opened terminal is a new item.
  opened.clear();
  assert.equal(walk("t1"), "t2");
  assert.equal(walk("t9", [{ ...item("t2"), at: 5 }, item("t3")]), "t2");
  assert.equal(walk("t1", [item("t1")]), "t1");
  assert.equal(n.nextNotice([], opened, "t1"), null);
});

test("the sort menu: space order by default, newest and oldest; the stored list keeps its order", () => {
  const list = [item("t1"), item("t2"), item("t3")];
  for (const bad of [undefined, null, true, "x", "priority"]) assert.equal(n.sortMode(bad), "space");
  assert.equal(n.shownNotices(list, "oldest"), list);
  assert.deepEqual(ids(n.shownNotices(list, "newest")), ["t3", "t2", "t1"]);
  // space order with no known place: newest first
  assert.deepEqual(ids(n.shownNotices(list, undefined)), ["t3", "t2", "t1"]);
  assert.deepEqual(ids(list), ["t1", "t2", "t3"]);
  assert.deepEqual(ids(n.shownNotices([], "space")), []);
});

test("space order follows the Spaces list order, then the tab order, then newest; no place goes last", () => {
  const spaces = [{ id: "a", tabs: [{ id: "a1" }, { id: "a2" }] }, { id: "b", tabs: [{ id: "b1" }] }];
  const panes = [{ terminal: "t4", tab: "a1" }];
  const list = [item("t1", "a2"), item("t2", "b1"), item("t3", "gone"), item("t4", "b1"), item("t5", "a2"), item("t6", "gone")];
  const place = n.noticePlace(spaces, panes);
  // t4 lives in a1 now (its pane), not its stored b1
  assert.deepEqual(ids(n.shownNotices(list, "space", place)), ["t4", "t5", "t1", "t2", "t6", "t3"]);
  assert.deepEqual(ids(list), ["t1", "t2", "t3", "t4", "t5", "t6"]);
});

test("open shows the terminal's pane and asks the Spaces list to show its row, else the agent", () => {
  const runs = [];
  const run = (command, args) => runs.push([command, args ? { ...args } : null]);
  n.openNotice(run, [{ terminal: "t1", pane: "p1" }], item("t1"));
  n.openNotice(run, [{ terminal: "t1", pane: "p1" }], item("t2"));
  assert.deepEqual(runs, [["pane.focus", { pane: "p1" }], ["herdr-spaces.reveal", null], ["agent.focus", { terminal: "t2" }]]);
});

// RESPONSIVE MODES: a short window (under 560 px high) shows at most 2 rows; the block's height follows.
test("the block shows 6 rows at most, 2 in a short window", () => {
  const store = {}, LIST = "herdr-notices.list"; // notices.js NOTICES
  const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import .*;.*$/gm, "").replace(/^export (default )?/gm, "");
  const context = vm.createContext({
    View: class {}, localStorage: { getItem: () => null, setItem() {} }, run() {},
    shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; },
    layout: () => ({ id: "root", children: [{ id: "sidebar", size: { px: 268 } }] }), window: () => ({ platform: "macos" }), settings: () => ({ zoom: 1 }),
  });
  const Notices = vm.runInContext(["responsive.js", "fold-section.js", "notices.js", "herdr-notices/main.js"].map(strip).join("\n") + "\nNotices", context);
  const view = new Notices();
  view.init();
  store[LIST] = Array.from({ length: 9 }, (_, i) => item(`t${i}`));
  assert.equal(view.fold.open().px, 32 + 6 * 26 + 4);
  store["herdr.responsive"] = { mode: "wide", short: true };
  assert.equal(view.fold.open().px, 32 + 2 * 26 + 4);
  store[LIST] = [item("t1")];
  assert.equal(view.fold.open().px, 32 + 26 + 4);
});

// herdr-notices rows drawn with nodes that record each call.
function rowFixture(over = {}) {
  const calls = [];
  const node = () => new Proxy({}, { get: (_, key) => (...args) => { calls.push([key, args[0]]); return node(); } });
  const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import .*;.*$/gm, "").replace(/^export (default )?/gm, "");
  const context = vm.createContext({ View: class {}, div: node, h_flex: node, svg: node, terminalIcon: () => null, displayProgram: () => null, ...over });
  const Notices = vm.runInContext(`${strip("herdr-notices/main.js")}\nNotices`, context);
  return { view: new Notices(), calls, colors: { blocked: "red", muted: "grey", dim: "dim" } };
}

test("a click opens the terminal and keeps the item; only a hovered reply question has an x, which drops it", () => {
  const cx = { notify() {}, stop_propagation() { cx.stopped = true; } };
  for (const blocked of [true, false]) {
    let list = [{ ...item("t1", "a", "Answer needed"), blocked }, item("t2")];
    const opened = [];
    const { view, calls, colors } = rowFixture({
      NOTICES: "list", shared: () => list, setShared: (_key, value) => { list = value; }, noticeList: (v) => v, dropNotice: n.dropNotice,
      run() {}, panes: () => [], openNotice: (_run, _panes, x) => { opened.push(x.terminal); },
    });
    const draw = () => { calls.length = 0; view.row(colors, list[0], new Map()); return calls; };
    const clicks = () => calls.filter(([key]) => key === "on_click").map(([, fn]) => fn);
    const hasX = () => calls.some(([key, value]) => key === "id" && value === "notice-x-t1");
    draw();
    assert.equal(hasX(), false);
    clicks()[0]();
    assert.deepEqual([opened, ids(list)], [["t1"], ["t1", "t2"]]);
    calls.find(([key]) => key === "on_hover")[1](true, cx);
    draw();
    assert.equal(hasX(), !blocked);
    if (blocked) continue;
    clicks()[0]({}, cx); // built before the row's own click
    assert.deepEqual([opened, ids(list), cx.stopped], [["t1"], ["t2"], true]);
  }
});

test("a row that left under the pointer is not hovered any more", () => {
  const { view, colors } = rowFixture({ NOTICES: "list", shared: () => [], noticeList: (v) => v, theme: () => colors });
  Object.assign(view, { fold: { fit() {} }, hovered: "t1" });
  view.render();
  assert.equal(view.hovered, null);
});

test("a row shows its kind, and the dot of a terminal with no icon, in the blocked color", () => {
  const { view, calls, colors } = rowFixture();
  view.row(colors, item("t1", "a", "Plan waiting"), new Map());
  assert.deepEqual(calls.filter(([key, value]) => ["bg", "text_color"].includes(key) && value === "red").map(([key]) => key), ["bg", "text_color"]);
  assert.ok(calls.some(([key, value]) => key === "child" && value === "Plan waiting"));
});

test("an item of the permanent Orchestrator opens the Notes view, never a tab", () => {
  const runs = [];
  n.openNotice((...args) => runs.push(args), [], item("t99"));
  assert.deepEqual(runs, [["herdr-tabs.show-overseer"]]);
});
