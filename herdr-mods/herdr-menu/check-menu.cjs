// node --test herdr-mods/herdr-menu/check-menu.cjs: the space menu (priorities, row actions, Review, no worktree items);
// the Review dialog fits the window (RESPONSIVE MODES, fitDialog() of responsive.js, loaded for real) with the space's
// chat (REVIEW CHAT, review-chat.js, loaded for real).
const assert = require("node:assert/strict");
const { integration, element } = require("../integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8")
  .replace(/^import .*;.*$/gm, "").replace(/^export default /gm, "").replace(/^export /gm, "");

const m = { size: null, overlays: [], closed: [], priorities: new Map(), set: [] };
const ctx = vm.createContext({
  View: class {}, div: element, svg: element, v_flex: element, h_flex: element, props: () => ({ tab: "space", target: { id: "s1" }, overlay: "ov1" }),
  closeOverlay: (id) => m.closed.push(id), openOverlay: (o) => m.overlays.push(o), run() {}, keys: () => [],
  terminals: () => m.terminals ?? [], spaces: () => [], panes: () => [], exec: async (...a) => (m.exec ? m.exec(...a) : { code: 1 }), theme: () => ({}),
  focused: () => null, ...integration("/w/_herdr"),
  closePane() {}, closeSpace() {},
  // SPACE PRIORITIES (./tab-pins.js), stubbed.
  PRIORITIES: [1, 2, 3, 4, 5], spacePriorities: () => m.priorities, setSpacePriority: (space, p) => m.set.push([space.id, p]),
  layout: () => ({ id: "root", children: [] }), settings: () => ({ zoom: 1 }), shared: (k) => m.shared?.[k] ?? null, setShared: (k, v) => { (m.shared ??= {})[k] = v; },
  window: Object.assign(() => ({ platform: "macos" }), { viewport_size: () => m.size }),
});
vm.runInContext(strip("../responsive.js"), ctx);
vm.runInContext(strip("../terminal-icon.js"), ctx);
vm.runInContext(strip("../review-chat.js"), ctx);
vm.runInContext(strip("../hover-summary.js"), ctx);
const Menu = vm.runInContext(`${strip("main.js").replace("class Menu extends View", "class Menu")}\nglobalThis.items = items;\nMenu`, ctx);

const plain = (v) => JSON.parse(JSON.stringify(v));

function open(props, actions = []) {
  ctx.props = () => ({ ...props, overlay: "ov1" });
  const menu = Object.assign(new Menu(), { at: 0, actions, handle: {} });
  const rows = menu.render({}).items.map((group) => ({ line: group.items.length > 1, row: group.items.at(-1) }));
  const label = ({ row }) => row.items[1].items[0];
  return { rows: rows.map((r) => [r.line, r.row.items[0].asset.match(/([^/]+)\.svg$/)[1], label(r), r.row.items[2].items[0]]),
    choose: (text) => rows.find((r) => label(r) === text).row.handlers.on_click({}, {}) };
}

test("the terminal menu: pane items only for a terminal in a tab, the right-click switch, Send back for a kept sub-agent", () => {
  const { panes, run, closePane, keys } = ctx, ran = [], target = { pane: "p1", terminal: "t1" };
  Object.assign(ctx, { panes: () => [{ pane: "p1" }], run: (...a) => ran.push(plain(a)), closePane: (id) => ran.push(["closePane", id]),
    keys: () => [{ section: "global", action: "pane.split:right", keys: "cmd-d" }, { section: "global", action: "pane.zoom", keys: "cmd-z" }, { section: "other", action: "pane.rename", keys: "r" }] });
  m.terminals = [{ address: "t1", parent: "t0" }, { address: "t0", name: "lead" }];
  try {
    const menu = open({ tab: "pane", target });
    assert.deepEqual(menu.rows, [[false, "square-pen", "Rename", ""], [false, "panel-right", "Split right", "cmd-d"], [false, "panel-bottom", "Split down", ""],
      [false, "square", "Zoom", "cmd-z"], [false, "terminal", "Send right-clicks to pane", ""], [false, "terminal", "Send back to lead", ""], [true, "x", "Close pane", ""]]);
    m.closed = [];
    for (const [, , text] of menu.rows) menu.choose(text);
    assert.deepEqual(ran, [["pane.rename", { pane: "p1" }], ["pane.split", { direction: "right", pane: "p1" }], ["pane.split", { direction: "down", pane: "p1" }],
      ["pane.zoom", { pane: "p1" }], ["terminal.right_click", { terminal: "t1", to: "program" }], ["terminal.park", { terminal: "t1" }], ["closePane", "p1"]]);
    assert.deepEqual(m.closed, Array(7).fill("ov1"));
    ctx.panes = () => [];
    m.terminals = [{ address: "t1", labels: { "herdr.right-click": "program" } }];
    const alone = open({ tab: "pane", target });
    assert.deepEqual(alone.rows.map((r) => r[2]), ["Use Herdr right-click menu"]);
    alone.choose("Use Herdr right-click menu");
    assert.deepEqual(ran.at(-1), ["terminal.right_click", { terminal: "t1", to: "menu" }]);
  } finally {
    Object.assign(ctx, { panes, run, closePane, keys });
    m.terminals = [];
  }
});

test("the space menu's icons, and its lines after the actions, after Review, before the priorities and before Close", () => {
  const { spaces, closeSpace } = ctx, closed = [], actions = [{ label: "Go to x", icon: "mods/herdr-tabs/crown.svg", run() {} }, { label: "Open app", icon: "mods/x/link.svg", run() {} }];
  const lines = (id, own) => open({ tab: "space", target: { id } }, own).rows.map(([line, icon, label]) => `${line ? "- " : ""}${label} (${icon})`);
  ctx.spaces = () => [{ id: "s1", name: "[acme1] x" }, { id: "r1", name: "remote", machine: "box" }];
  m.priorities = new Map([["s1", 2]]);
  try {
    assert.deepEqual(lines("s1", actions), ["Go to x (crown)", "Open app (link)", "- Review (git-compare)", "- Rename (square-pen)",
      "- P1 (layers)", "P2 (check)", "P3 (layers)", "P4 (layers)", "P5 (layers)", "No priority (minus)", "- Close (x)"]);
    assert.deepEqual(lines("r1"), ["Rename (square-pen)", "- Close (x)"]);
    ctx.closeSpace = (id) => closed.push(id);
    open({ tab: "space", target: { id: "s1" } }).choose("Close");
    assert.deepEqual(closed, ["s1"]);
  } finally {
    Object.assign(ctx, { spaces, closeSpace });
    m.priorities = new Map();
  }
});

// SPACE PRIORITIES: a local space's menu lists P1 ... P5 (the current one checked) and "No priority" once one is set.
test("a local space's menu sets and clears its priority; a remote space has no priority items", () => {
  ctx.spaces = () => [{ id: "s1", name: "[acme1] x" }, { id: "r1", name: "remote", machine: "box" }];
  m.priorities = new Map([["s1", 2]]);
  const list = ctx.items({ tab: "space", target: { id: "s1" } });
  const prio = list.filter((it) => it[1] === "priority");
  assert.deepEqual(plain(prio.map((it) => it[0])), ["P1", "P2", "P3", "P4", "P5", "No priority"]);
  assert.deepEqual(plain(prio.map((it) => Boolean(it[2].on))), [false, true, false, false, false, false]);
  assert.equal(list.at(-1)[1], "space.close");
  const menu = Object.create(Menu.prototype);
  menu.actions = [];
  ctx.props = () => ({ tab: "space", target: { id: "s1" }, overlay: "ov1" });
  menu.choose(list.findIndex((it) => it[0] === "P3"));
  menu.choose(list.findIndex((it) => it[0] === "No priority"));
  assert.deepEqual(plain(m.set), [["s1", 3], ["s1", null]]);
  m.priorities = new Map();
  assert.equal(ctx.items({ tab: "space", target: { id: "s1" } }).some((it) => it[0] === "No priority"), false);
  assert.equal(ctx.items({ tab: "space", target: { id: "r1" } }).some((it) => it[1] === "priority"), false);
});

// RIGHT-CLICK ACTIONS: the row's actions come first and run on choose.
test("the space menu lists its row actions first and runs them", () => {
  ctx.spaces = () => [{ id: "s1", name: "[acme1] x" }];
  let ran = 0;
  const actions = [{ key: "orc", label: "Go to x", icon: "mods/herdr-tabs/crown.svg", run: () => ran++ }];
  const list = ctx.items({ tab: "space", target: { id: "s1" } }, actions);
  assert.deepEqual([list[0][0], list[0][1], list[1][0], list[2][0]], ["Go to x", "action", "Review", "Rename"]);
  const menu = Object.create(Menu.prototype);
  menu.actions = actions;
  menu.choose(0);
  assert.equal(ran, 1);
});

// NO WORKTREE ITEMS: the space menu has no worktree entries, in a repo or not.
test("the space menu has no worktree items", () => {
  ctx.spaces = () => [{ id: "s1", name: "[acme1] x", folder: "/repo" }];
  const list = ctx.items({ tab: "space", target: { id: "s1" } });
  assert.equal(list.some((it) => /worktree/i.test(it[0]) || it[1] === "worktree"), false);
  assert.deepEqual(plain(list.map((it) => it[1])), ["review", "space.rename", "priority", "priority", "priority", "priority", "priority", "space.close"]);
});

// REVIEW DIALOG: a local space's menu offers Review (after its actions, before Rename); it opens the git-graph review
// dialog for that space in the dialog box (fitDialog; the whole window in phone mode). A remote space has none.
// REVIEW CHAT: the dialog is a layout: head and foot across the width, between them the Review with the space's chat
// terminal beside it (a wide dialog) or below it (a narrow one, a phone).
const blocks = (node) => (!node ? [] : node.type === "block" ? [{ ...node.content, size: node.size }] : (node.children ?? []).flatMap(blocks));
const roles = (o) => blocks(o.layout).map((c) => c.terminal ? `terminal:${c.terminal}` : c.props.role);
const chatRow = (o) => ({ terminal: "tC", state: "live", labels: { "review.chat": "s1" }, address: "tC" });
test("a local space's menu opens the review dialog; a remote space has no Review", async () => {
  m.terminals = [chatRow()];
  m.exec = async (cmd, args) => (cmd === "hc" && args[0] === "get" ? { code: 0, stdout: '{"address":"tC","state":"live"}' } : { code: 1 });
  ctx.spaces = () => [{ id: "s1", name: "[acme1] x" }, { id: "r1", name: "remote", machine: "box" }];
  ctx.props = () => ({ tab: "space", target: { id: "s1" }, overlay: "ov1" });
  const list = ctx.items({ tab: "space", target: { id: "s1" } });
  assert.deepEqual(plain(list.slice(0, 2).map((it) => it[0])), ["Review", "Rename"]);
  assert.equal(ctx.items({ tab: "space", target: { id: "r1" } }).some((it) => it[1] === "review"), false);
  const menu = Object.create(Menu.prototype);
  menu.actions = [];
  for (const [size, want, middle] of [[{ width: 1440, height: 900 }, 1392, "row"], [{ width: 900, height: 800 }, 852, "column"], [{ width: 390, height: 844 }, 342, "column"]]) {
    m.size = size;
    m.overlays = [];
    m.shared = {};
    menu.choose(0);
    await new Promise((r) => setImmediate(r));
    const o = m.overlays[0];
    assert.deepEqual(plain([o.kind, o.modal, o.layout.type, o.layout.children[1].type]), ["dialog", true, "column", middle]);
    assert.deepEqual(plain(roles(o)), ["review-head", "review", "review-divider", "terminal:tC", "review-foot"]);
    const body = blocks(o.layout)[1].props;
    assert.deepEqual(plain([body.space, body.orc, body.chat, body.parts, body.arrange]), ["s1", null, "tC", true, middle === "row" ? "beside" : "below"]);
    assert.deepEqual(plain(blocks(o.layout).map((c) => c.size?.px ?? null)), [74, null, 5, null, 48]);
    assert.equal(o.width, want);
    // CHAT DIVIDER: no divider of Herdr's own; the diff's share as kept for this arrangement, else its default.
    const arrange = middle === "row" ? "beside" : "below", mins = middle === "row" ? [480, 320] : [200, 160];
    for (const [saved, share] of [[undefined, middle === "row" ? 0.7 : 0.6], [{ [arrange]: 0.5 }, 0.5], [{ [arrange]: 1 }, middle === "row" ? 0.7 : 0.6], [{ [arrange]: "x" }, middle === "row" ? 0.7 : 0.6]]) {
      m.overlays = [];
      m.shared = { "git-graph.review-chat-split": saved };
      ctx.openReviewWithChat("s1");
      await new Promise((r) => setImmediate(r));
      const { layout } = m.overlays[0], [diff, bar, chat] = layout.children[1].children;
      assert.deepEqual(plain([layout.resizable, layout.children[1].resizable, layout.children[1].divider ?? null]), [false, false, null]);
      assert.deepEqual(plain([diff.size.weight, chat.size.weight, bar.content.props.share, bar.content.props.arrange]), [share, 1 - share, share, arrange]);
      assert.deepEqual(plain([diff.min, chat.min]), mins);
    }
  }
  m.exec = null;
  m.terminals = [];
});

// REVIEW CHAT: a space with no chat opens at once with the chat card (nothing started, no exec); a listed chat is
// confirmed by hc get first (the open flag at once), and a chat that ended meanwhile gives the card; a close
// meanwhile (flag gone) opens nothing.
test("the Review opens at once with the card; a listed chat is confirmed first", async () => {
  ctx.spaces = () => [{ id: "s1", name: "[acme1] x", active: true }];
  m.size = { width: 1440, height: 900 };
  const calls = [];
  m.overlays = [];
  m.shared = {};
  m.terminals = [];
  m.exec = async (cmd, args) => { calls.push([cmd, ...args]); return { code: 1 }; };
  ctx.openReviewWithChat("s1");
  assert.equal(m.overlays.length, 1, "at once");
  assert.deepEqual(plain(roles(m.overlays[0])), ["review-head", "review", "review-divider", "review-chat-card", "review-foot"]);
  assert.equal(calls.length, 0, "no chat started on open");
  m.terminals = [chatRow()];
  for (const [reply, want] of [[{ code: 0, stdout: '{"address":"tC","state":"live"}' }, "terminal:tC"], [{ code: 0, stdout: '{"terminal":{"address":"tC","state":"live"}}' }, "terminal:tC"],
    [{ code: 0, stdout: '{"address":"tC","state":"finished"}' }, "review-chat-card"], [{ code: 3, stdout: '{"error":{"kind":"not_found"}}' }, "review-chat-card"],
    [{ code: 0, stdout: "no json" }, "review-chat-card"], [new Error("timed out"), "review-chat-card"]]) {
    m.overlays = [];
    m.shared = {};
    m.exec = async (cmd, args) => { calls.push([cmd, ...args]); if (reply instanceof Error) throw reply; return reply; };
    ctx.openReviewWithChat("s1");
    assert.equal(m.shared["git-graph.review"].overlay, null);
    assert.equal(m.overlays.length, 0);
    await new Promise((r) => setImmediate(r));
    assert.equal(plain(roles(m.overlays[0]))[3], want);
    assert.ok(m.shared["git-graph.review"].overlay);
  }
  assert.deepEqual(plain(calls), Array(6).fill(["hc", "get", "tC", "--json"]));
  m.overlays = [];
  m.shared = {};
  let finish;
  m.exec = () => new Promise((r) => { finish = r; });
  ctx.openReviewWithChat("s1");
  m.shared["git-graph.review"] = null; // closed meanwhile
  finish({ code: 0, stdout: '{"address":"tC","state":"live"}' });
  await new Promise((r) => setImmediate(r));
  assert.equal(m.overlays.length, 0);
  m.exec = null;
  m.terminals = [];
});

// RIGHT-CLICK ACTIONS: a local space's menu shows "…" until its actions are read (or 400 ms), then its list once;
// a later answer is dropped so no item moves under the pointer.
test("the space menu waits for its actions, then drops a late answer", async () => {
  ctx.spaces = () => [{ id: "s1", name: "[acme1] x" }];
  ctx.props = () => ({ tab: "space", target: { id: "s1" }, overlay: "ov1" });
  let answer, timer, asked, wait;
  ctx.rowActions = (...args) => { asked = args; return new Promise((r) => { answer = r; }); };
  ctx.rowActionItems = (a) => (a ? [{ key: "orc", label: "Go to x", icon: "i", run() {} }] : []);
  const menu = Object.create(Menu.prototype);
  const jobs = [];
  menu.init({}, { focus_handle: () => ({ focus() {} }), spawn: (fn) => jobs.push(fn({ notify() {} })), timer: { after: (ms, fn) => { wait = ms; timer = fn; } } });
  assert.equal(menu.actions, null);
  assert.deepEqual(plain(asked.slice(0, 2)), ["space:s1", "s1"]);
  assert.equal(wait, 400);
  const closed = m.closed.length;
  menu.choose(0);
  assert.equal(m.closed.length, closed); // nothing chosen while reading
  ctx.rowOrc = () => ({ name: "x" }); // too slow: the Orchestrator item alone
  timer({ notify() {} });
  assert.deepEqual(plain(menu.actions.map((a) => a.label)), ["Go to x"]);
  ctx.rowActionItems = () => [{ key: "late", label: "Late", icon: "i", run() {} }];
  answer({ orc: {} });
  await Promise.all(jobs);
  assert.deepEqual(plain(menu.actions.map((a) => a.label)), ["Go to x"]); // the late answer is dropped
  ctx.spaces = () => [{ id: "s1", name: "remote", machine: "box" }];
  ctx.rowActions = () => assert.fail("a remote space has none");
  const remote = Object.create(Menu.prototype);
  remote.init({}, { focus_handle: () => ({ focus() {} }), spawn: (fn) => fn({ notify() {} }), timer: { after() {} } });
  assert.deepEqual(plain(remote.actions), []);
});
