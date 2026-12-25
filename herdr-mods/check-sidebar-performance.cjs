const assert = require("node:assert/strict");
const { integration } = require("./integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { performance } = require("node:perf_hooks");

function workspace(count, baseline = false) {
  const root = baseline ? "/tmp/herdr-sidebar-baseline/herdr-mods" : __dirname;
  const file = path.join(root, "herdr-tabs/check-tabs.cjs");
  const source = fs.readFileSync(file, "utf8");
  const mod = { exports: {} };
  const localRequire = name => name === "node:test" ? { test() {} } : require(name.startsWith(".") ? path.join(path.dirname(file), name) : name);
  new Function("require", "module", "__dirname", source + "\nmodule.exports = fixture;")(localRequire, mod, path.dirname(file));
  const m = mod.exports();
  const program = { agent: true, name: "Agent", icon: "agent.png" };
  for (let i = 0; i < count; i++) {
    const spaceId = `scale-${Math.floor(i / 10)}`;
    let space = m.spaces.find(s => s.id === spaceId);
    if (!space) {
      space = { id: spaceId, name: `[acme${Math.floor(i / 10) + 20}] scale`, tabs: [] };
      m.spaces.push(space);
    }
    const id = `scale-${i}`;
    space.tabs.push({ id, name: `[worker] ${i}`, status: "idle" });
    m.panes.push({ pane: id, tab: id, terminal: id, cwd: `/w/repo-${i}`, program });
    m.terminals.push({ address: id, state: "live", parent: i % 2 ? "a" : "b", program });
  }
  m.loadSpaces();
  m.spacesList.follow.viewport = 300;
  return m;
}

for (const count of [100, 500, 1000]) {
  test(`${count} terminals build only the viewport and overscan`, () => {
    const m = workspace(count);
    let cards = 0, wrappers = 0;
    const summaries = m.spacesList.summaries;
    const card = summaries.card.bind(summaries), wrap = summaries.wrap.bind(summaries);
    summaries.card = (...args) => { cards++; return card(...args); };
    summaries.wrap = (...args) => { wrappers++; return wrap(...args); };
    const started = performance.now();
    m.spacesList.render();
    const elapsed = performance.now() - started;
    assert.equal(cards, 0);
    assert.ok(wrappers <= 20, `built ${wrappers} row wrappers`);
    assert.ok(m.spacesList.rows.length >= count); // every terminal row is listed (built lazily)
    console.log(`spaces ${count}: ${elapsed.toFixed(2)} ms, ${wrappers} wrappers, ${cards} cards`);
  });
}

test("virtual scrolling builds the visible range and preserves full height", () => {
  const m = workspace(0), scroll = new m.FollowScroll();
  scroll.viewport = 300;
  scroll.offset = 1500;
  scroll.pending = false;
  scroll.selected = "row-0";
  const built = [];
  const items = Array.from({ length: 1000 }, (_, i) => ({ key: `row-${i}`, extent: 30, build: () => { built.push(i); return null; } }));
  scroll.view("test", items, "row-0");
  assert.equal(scroll.total, 30000);
  assert.deepEqual(built, Array.from({ length: 14 }, (_, i) => i + 48));
});

test("snapshot reads each source once and reuses connection results", () => {
  const counts = { spaces: 0, panes: 0, terminals: 0 };
  const m = workspace(1000);
  const context = vm.createContext({
    spaces: () => { counts.spaces++; return m.spaces; },
    panes: () => { counts.panes++; return m.panes; },
    terminals: () => { counts.terminals++; return m.terminals; },
    ...integration("/w/_herdr"),
  });
  const source = ["terminal-icon.js", "hover-summary.js"].map((file) => fs.readFileSync(path.join(__dirname, file), "utf8")
    .replace(/^import .*;.*$/gm, "").replace(/export /g, "")).join("\n");
  vm.runInContext(source + "\nglobalThis.snapshot = sidebarSnapshot; globalThis.lookup = orchestratorsOf;", context);
  const snapshot = context.snapshot();
  for (const space of m.spaces) { context.lookup(space.id, snapshot); context.lookup(space.id, snapshot); }
  assert.deepEqual(counts, { spaces: 1, panes: 1, terminals: 1 });
  assert.ok(snapshot.connections.size > 90);
});

test("space-less terminals are one linear pass, with no parent walk", () => {
  const m = workspace(0);
  const count = 1000;
  const terminals = Array.from({ length: count }, (_, i) => ({ address: `deep-${i}`, state: "live", parent: i ? `deep-${i - 1}` : "a" }));
  const rows = m.spacesList.loose({ terminals, byTerminal: new Map(), byAddress: new Map(terminals.map((t) => [t.address, t])) });
  assert.equal(rows.length, count);
});

// _herdr RESPONSIVE MODES (references/responsive.md): the Spaces list in phone mode and in a narrow list.
const tree = (node) => !node || typeof node !== "object" ? [] : [node, ...(node.items ?? []).flatMap(tree)];
const pick = (root, key) => tree(root).find((n) => n.key === key) ?? null;
const words = (node) => tree(node).flatMap((n) => (n.items ?? []).filter((x) => typeof x === "string"));
const cx = { stop_propagation() {}, notify() {} };
const fresh = () => { const m = workspace(0); m.spacesList.follow.viewport = 10000; return m; };
const phone = (m, region = "sidebar") => { m.shared["herdr.responsive"] = { mode: "phone", short: false, region, width: 390, height: 844 }; };
const plainRuns = (m) => JSON.parse(JSON.stringify(m.runs));

test("phone, sidebar region: a terminal row shows its pane, then the terminal region", () => {
  const m = fresh();
  phone(m);
  pick(m.spacesList.render(), "st-task-w").handlers.on_click({ click_count: 1 }, cx);
  const runs = plainRuns(m);
  const focus = runs.findIndex((r) => r[0] === "pane.focus" && r[1].pane === "worker-pane");
  assert.ok(focus >= 0);
  assert.ok(runs.slice(focus).some((r) => r[0] === "layout.hide" && r[1].id === "sidebar"), "the sidebar region leaves");
  assert.equal(m.shared["herdr.responsive"].region, "terminal");
});

test("phone, sidebar region: an alias row and a root row go to the terminal region too", () => {
  const m = fresh();
  phone(m);
  pick(m.spacesList.render(), "st-task-a").handlers.on_click({ click_count: 1 }, cx);
  assert.equal(m.shared["herdr.responsive"].region, "terminal");
  phone(m);
  m.terminals.push({ address: "zsh", state: "live", name: "zsh" });
  pick(m.spacesList.render(), "loose-zsh").handlers.on_click({}, cx);
  assert.deepEqual(plainRuns(m).filter((r) => r[0] === "terminal.peek"), [["terminal.peek", { terminal: "zsh" }]]);
  assert.equal(m.shared["herdr.responsive"].region, "terminal");
});

test("phone: a space row click stays in the sidebar; wide and tablet clicks change no region", () => {
  const m = fresh();
  phone(m);
  const row = pick(m.spacesList.render(), "space-task");
  row.handlers["on_mouse_down:left"]({}, cx);
  row.handlers["on_mouse_up:left"]({}, cx);
  assert.equal(m.shared["herdr.responsive"].region, "sidebar");
  assert.ok(!plainRuns(m).some((r) => r[0] === "layout.hide" && r[1].id === "sidebar"));
  for (const mode of [null, "tablet", "medium"]) {
    const w = fresh();
    if (mode) w.shared["herdr.responsive"] = { mode, short: false, region: "terminal" };
    pick(w.spacesList.render(), "st-task-w").handlers.on_click({ click_count: 1 }, cx);
    assert.deepEqual(plainRuns(w).at(-1), ["pane.focus", { pane: "worker-pane" }], `${mode ?? "wide"}: only the focus`);
  }
});

test("badge squeeze (phone only): a list under 260 px drops effort and plan badges, under 220 the model too; needs you stays", () => {
  const m = fresh();
  phone(m);
  m.spacesList.efforts = { w: { model: "claude-opus-5-5", model_name: "Opus 5.5", effort: "high", mode: "plan" } };
  const badges = () => {
    const root = m.spacesList.render();
    return ["model", "ef", "mode"].filter((k) => pick(root, `${k}-st-task-w`));
  };
  assert.deepEqual(badges(), ["model", "ef", "mode"]);
  const size = (width) => pick(m.spacesList.render(), "space-list-body").handlers.on_size_change({ width, height: 500 }, cx);
  size(268); // the default sidebar: unchanged
  assert.deepEqual(badges(), ["model", "ef", "mode"]);
  size(250);
  assert.deepEqual(badges(), ["model"]);
  size(200);
  assert.deepEqual(badges(), []);
  m.spacesList.efforts = { w: { model: "claude-opus-5-5", effort: "high", needs_input: true } };
  assert.deepEqual(badges(), ["mode"], "the needs-you badge stays");
  assert.deepEqual(words(pick(m.spacesList.render(), "mode-st-task-w")), ["needs you"]);
  size(400);
  m.spacesList.efforts = { w: { model: "claude-opus-5-5", model_name: "Opus 5.5", effort: "high", mode: "plan" } };
  assert.deepEqual(badges(), ["model", "ef", "mode"]);
  size(200);
  delete m.shared["herdr.responsive"];
  assert.deepEqual(badges(), ["model", "ef", "mode"], "a desktop sidebar dragged narrow keeps every badge (EFFORT BADGE)");
});

test("the space menu popup fits the window; no window keeps 260 x 560 (row actions and priorities)", () => {
  const m = fresh();
  pick(m.spacesList.render(), "space-task").handlers["on_mouse_down:right"]({}, cx);
  assert.deepEqual([m.overlays.at(-1).width, m.overlays.at(-1).height], [260, 560]);
  // The list's own vm global: its window() gets the window size (responsive.js viewport()).
  const global = m.spacesList.render.constructor("return globalThis")();
  global.window.viewport_size = () => ({ width: 360, height: 240 });
  pick(m.spacesList.render(), "space-task").handlers["on_mouse_down:right"]({}, cx);
  assert.deepEqual([m.overlays.at(-1).width, m.overlays.at(-1).height], [260, 208]);
  delete global.window.viewport_size;
});

test("checkNew: every look finds ended commands, new places, a machine that is back and FALLBACK; new favicons every fourth", () => {
  const m = fresh(), list = m.spacesList, asked = [], favicons = [];
  const global = list.render.constructor("return globalThis")();
  const shell = { shell: true }, pane = { pane: "p1", tab: "t1", terminal: "t1", cwd: "/w/one", program: shell };
  const space = { id: "s1", name: "one", tabs: [{ id: "t1" }] };
  let layout = "ready", active = false;
  Object.assign(global, {
    spaces: () => [space], panes: () => [pane], machines: () => [{ name: "m1", layout }], window: () => ({ active }),
  });
  Object.assign(list, { git: {}, busy: {}, ready: {}, at: {}, checked: {}, looks: 0 });
  list.queueFavicons = () => favicons.push(list.looks);
  list.refreshGit = (due) => { for (const key of due) { asked.push(JSON.parse(key)[1]); list.git[key] = {}; list.checked[key] = Date.now(); } };
  const look = () => { asked.length = 0; list.checkNew(cx); return [...asked]; };

  assert.deepEqual(look(), ["/w/one"], "look 1: a new place");
  pane.program = { name: "git" };
  look();
  pane.program = shell;
  assert.deepEqual(look(), ["/w/one"], "look 3: a command that ran for one look");
  pane.cwd = "/w/two";
  assert.deepEqual(look(), ["/w/two"], "look 4: a cd");
  assert.deepEqual(look(), [], "look 5: nothing changed");
  active = true;
  for (const key in list.checked) list.checked[key] = 0;
  assert.deepEqual(look(), ["/w/two"], "look 6: the fallback");
  active = false;
  space.machine = "m1";
  layout = "connecting";
  look(); // look 7: the machine is away
  layout = "ready";
  assert.deepEqual(look(), ["/w/two"], "look 8: the machine is back");
  assert.deepEqual(favicons, [1, 5]);
});
