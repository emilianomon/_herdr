const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "notices.js"), "utf8").replace(/^export /gm, "");
const n = vm.runInNewContext(`${source.replace(/^import .*;$/gm, "")}\nconst overseerTerminal = () => "t99";\n({ noticeList, parseNotice, APPROVED, AUTO_PLANS, AUTO_PLANS_OFF, planOffSet, planOffRequests, addNotice, dropNotices, dropNotice, seenNotice, shownNotices, noticePlace, sortMode, openNotice })`);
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
  assert.deepEqual(Array.from(n.planOffRequests("t1\n.tmp12-t2\nt3b5\n../x\nt1\n\nT4\n")), ["t1", "t3b5"]);
  for (const bad of [undefined, null, ""]) assert.equal(n.planOffRequests(bad).length, 0);
});

test("agent-notify lines parse; skip, cleared and other text do not", () => {
  assert.deepEqual({ ...n.parseNotice("Plan waiting: _herdr / [prj] x\n") }, { title: "Plan waiting", where: "_herdr / [prj] x" });
  assert.deepEqual({ ...n.parseNotice("Answer needed: a: b / c") }, { title: "Answer needed", where: "a: b / c" });
  assert.equal(n.parseNotice("Finished: t1").title, "Finished");
  assert.deepEqual({ ...n.parseNotice("Plan approved: s / t") }, { title: n.APPROVED, where: "s / t" });
  for (const text of ["skip: the terminal is on screen", "cleared", "", undefined, "Other: x"]) assert.equal(n.parseNotice(text), null);
});

test("a new event goes last and replaces its terminal's older item", () => {
  let list = n.addNotice([], item("t1"));
  list = n.addNotice(list, item("t2"));
  list = n.addNotice(list, item("t1", "tab-t1", "Answer needed"));
  assert.deepEqual(ids(list), ["t2", "t1"]);
  assert.equal(list[1].title, "Answer needed");
});

test("drop and seen return the same list when nothing changes", () => {
  const list = [item("t1"), item("t2")];
  assert.equal(n.dropNotices(list, () => false), list);
  assert.equal(n.seenNotice(list, { terminal: "t9", tab: "tab-t9" }), list);
  assert.equal(n.seenNotice(list, { terminal: null, tab: null }), list);
});

test("a click or Cmd+Shift+N drops only that terminal's item", () => {
  const list = [item("t1", "a"), item("t2", "a")];
  assert.deepEqual(ids(n.dropNotice(list, "t1")), ["t2"]);
  assert.equal(n.dropNotice(list, "t9"), list);
});

test("focus on a terminal or on its tab marks its items seen", () => {
  const list = [item("t1", "a"), item("t2", "a"), item("t3", "b")];
  assert.deepEqual(ids(n.seenNotice(list, { terminal: "t3", tab: "x" })), ["t1", "t2"]);
  assert.deepEqual(ids(n.seenNotice(list, { terminal: null, tab: "a" })), ["t3"]);
  const moved = { t1: "b" };
  assert.deepEqual(ids(n.seenNotice(list, { terminal: null, tab: "b" }, (x) => moved[x.terminal] ?? x.tab)), ["t2"]);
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

test("open shows the terminal's pane, else the agent", () => {
  const runs = [];
  const run = (command, args) => runs.push([command, { ...args }]);
  n.openNotice(run, [{ terminal: "t1", pane: "p1" }], item("t1"));
  n.openNotice(run, [{ terminal: "t1", pane: "p1" }], item("t2"));
  assert.deepEqual(runs, [["pane.focus", { pane: "p1" }], ["agent.focus", { terminal: "t2" }]]);
});

test("open asks the Spaces list to show the terminal's row", () => {
  const runs = [], shared = {};
  const run = (command, args) => runs.push([command, args ? { ...args } : null]);
  n.openNotice(run, [{ terminal: "t1", pane: "p1", tab: "tb" }], item("t1"), [{ id: "sp", tabs: [{ id: "tb" }] }], (k, v) => { shared[k] = v; });
  assert.deepEqual(runs, [["pane.focus", { pane: "p1" }], ["herdr-spaces.reveal", null]]);
  assert.deepEqual(JSON.parse(JSON.stringify(shared)), { "herdr-spaces.reveal": { space: "sp" } });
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

test("an item of the permanent Orchestrator opens the Notes view, never a tab", () => {
  const runs = [];
  n.openNotice((...args) => runs.push(args), [], item("t99"));
  assert.deepEqual(runs, [["herdr-tabs.show-overseer"]]);
});
