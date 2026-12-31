const assert = require("node:assert/strict");
const { integration, nodes: tree, find: pick, squares } = require("./integration-fixture.cjs");
const { execFile, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { performance } = require("node:perf_hooks");

function workspace(count) {
  const file = path.join(__dirname, "herdr-tabs/check-tabs.cjs");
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
  for (const s of m.spaces) m.spacesList.spaceOpens[s.id] = { name: s.name, seen: Date.now() }; // every row listed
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

const orchestratorSearch = (app) => {
  const context = vm.createContext({ ...app, ...integration("/w/_herdr") });
  const source = ["terminal-icon.js", "hover-summary.js"].map((file) => fs.readFileSync(path.join(__dirname, file), "utf8")
    .replace(/^import .*;.*$/gm, "").replace(/export /g, "")).join("\n");
  vm.runInContext(source + "\nglobalThis.snapshot = sidebarSnapshot; globalThis.lookup = orchestratorsOf;", context);
  return context;
};

test("snapshot reads each source once and reuses connection results", () => {
  const counts = { spaces: 0, panes: 0, terminals: 0 };
  const m = workspace(1000);
  const context = orchestratorSearch({
    spaces: () => { counts.spaces++; return m.spaces; },
    panes: () => { counts.panes++; return m.panes; },
    terminals: () => { counts.terminals++; return m.terminals; },
  });
  const snapshot = context.snapshot();
  for (const space of m.spaces) { context.lookup(space.id, snapshot); context.lookup(space.id, snapshot); }
  assert.deepEqual(counts, { spaces: 1, panes: 1, terminals: 1 });
  assert.ok(snapshot.orcOf.size > 90);
});

test("each terminal of a space votes for the first Orchestrator outside it, also past one of its own terminals", () => {
  const parents = { one: null, two: null, y: "one", x1: "y", x2: "y", z1: "two", z2: "two", lost: "away1" };
  const space = (id, ...tabs) => ({ id, name: id, tabs: tabs.map((t) => ({ id: `tab-${t}`, name: t })) });
  const context = orchestratorSearch({
    spaces: () => [space("others", "two", "one"), space("task", "lost", "y", "x1", "x2", "z1", "z2")],
    panes: () => Object.keys(parents).map((t) => ({ pane: `pane-${t}`, tab: `tab-${t}`, terminal: t, program: { name: "Codex", agent: true } })),
    terminals: () => Object.entries({ ...parents, away1: "away2", away2: "away1" }).map(([address, parent]) => ({ address, parent, state: "live" })),
  });
  assert.deepEqual(Array.from(context.lookup("task"), (c) => c.terminal), ["one"]);
});

test("equal votes: the Orchestrator listed first; a terminal of another machine is none", () => {
  const parents = { "box/far": null, first: null, second: null, a: "box/far", b: "second", c: "first" };
  const tabs = (...names) => names.map((t) => ({ id: `tab-${t}`, name: t }));
  const context = orchestratorSearch({
    spaces: () => [{ id: "others", name: "others", tabs: tabs("box/far", "first", "second") }, { id: "task", name: "task", tabs: tabs("a", "b", "c") }],
    panes: () => Object.keys(parents).map((t) => ({ pane: `pane-${t}`, tab: `tab-${t}`, terminal: t, program: { name: "Codex", agent: true } })),
    terminals: () => Object.entries(parents).map(([address, parent]) => ({ address, parent, state: "live" })),
  });
  assert.deepEqual(Array.from(context.lookup("task"), (c) => c.terminal), ["first"]);
});

test("space-less terminals are one linear pass, with no parent walk", () => {
  const m = workspace(0);
  const count = 1000;
  const terminals = Array.from({ length: count }, (_, i) => ({ address: `deep-${i}`, state: "live", parent: i ? `deep-${i - 1}` : "a" }));
  const rows = m.spacesList.loose({ terminals, byTerminal: new Map(), byAddress: new Map(terminals.map((t) => [t.address, t])) });
  assert.equal(rows.length, count);
});

// _herdr RESPONSIVE MODES (references/responsive.md): the Spaces list in phone mode and in a narrow list.
const words = (node) => tree(node).flatMap((n) => (n.items ?? []).filter((x) => typeof x === "string"));
const cx = { stop_propagation() {}, notify() {} };
const fresh = () => { const m = workspace(0); m.spacesList.follow.viewport = 10000; return m; };
const phone = (m, region = "sidebar") => { m.shared["herdr.responsive"] = { mode: "phone", short: false, region, width: 390, height: 844 }; };
const plainRuns = (m) => JSON.parse(JSON.stringify(m.runs));

test("a space with a home Orchestrator tab of its own, also with a shell in it, has no alias row and lists that tab first", () => {
  const m = fresh();
  m.spaces[1].tabs.push({ id: "own", name: "own" });
  m.panes.push({ pane: "own-shell", tab: "own", terminal: "sh", cwd: "/w/server-10" }, { ...m.panes[0], pane: "own-pane", tab: "own", terminal: "o" });
  m.terminals.push({ address: "sh", state: "live" }, { address: "o", state: "live" });
  const rows = () => { m.spacesList.render(); return Array.from(m.spacesList.kidsOf(m.spaces[1]), (k) => [k.address, k.alias]); };
  assert.deepEqual(rows(), [["sh", false], ["o", false], ["app", false], ["w", false]]);
  m.panes.pop();
  assert.deepEqual(rows(), [["a", true], ["app", false], ["w", false], ["sh", false]]);
});

test("a terminal in two panes has one row, a pane without a terminal none; an unknown status leaves its mark empty", () => {
  const m = fresh();
  m.spaces[1].tabs.push({ id: "more", name: "more" });
  m.panes.push({ pane: "again", tab: "more", terminal: "w" }, { pane: "none", tab: "more", terminal: null }, { pane: "p", tab: "more", terminal: "odd", status: "odd" });
  m.terminals.push({ address: "odd", state: "live", status: "odd" });
  const list = m.spacesList.render();
  assert.deepEqual(Array.from(m.spacesList.kidsOf(m.spaces[1]), (k) => k.address), ["a", "app", "w", "odd"]);
  const mark = pick(list, "st-task-odd").items.at(-1);
  assert.deepEqual([mark.style.size, mark.style.mx, mark.items], [[7], [3], []]);
});

test("an agent's card shows a name badge only for a name", () => {
  const badges = (name) => Array.from(fresh().spacesList.summaries.badges({}, "card", name, null), (badge) => badge.key);
  assert.deepEqual([badges("robin"), badges(""), badges(null)], [["agent-name-card"], [], []]);
});

test("a dragged space: the drop line follows the pointer on the space's own side of the divider and machine; the drop moves it", () => {
  const m = fresh();
  m.spaces.push({ id: "free", name: "free", tabs: [] }, { id: "far", name: "far", machine: "m1", tabs: [] });
  for (const id of ["free", "far"]) m.spacesList.shown.add(id);
  m.shared["herdr-spaces.pinned"] = { home: "orchestrator" };
  let redraws = 0;
  const seen = { ...cx, notify() { redraws++; } };
  const on = (id, event, e = {}) => { redraws = 0; pick(m.spacesList.render(), `space-${id}`).handlers[event](e, seen); return redraws; };
  const line = () => m.spaces.map((s) => s.id).filter((id) => pick(m.spacesList.render(), `space-${id}`).items.length > 1);
  on("free", "on_mouse_down:left");
  assert.deepEqual([on("free", "on_mouse_move"), line()], [0, []]);
  assert.deepEqual([on("task", "on_mouse_move"), line()], [1, ["task"]]);
  assert.deepEqual([on("task", "on_mouse_move"), line()], [0, ["task"]]);
  assert.deepEqual([on("home", "on_mouse_move"), line()], [1, []]);
  assert.deepEqual([on("far", "on_mouse_move"), line()], [0, []]);
  on("far", "on_mouse_up:left");
  on("free", "on_mouse_down:left");
  on("task", "on_mouse_move");
  on("task", "on_mouse_up:left");
  assert.deepEqual(plainRuns(m).filter((r) => r[0] === "space.move"), [["space.move", { id: "free", index: 2 }]]);
  assert.deepEqual([on("home", "on_mouse_move"), line()], [0, []]);
  m.shared["herdr-spaces.pinned"].task = "[acme10] release conflicts";
  on("home", "on_mouse_down:left");
  assert.deepEqual([on("task", "on_mouse_move"), line()], [1, ["task"]], "also for the first space");
});

test("while the alias view shows, a key step goes on from the alias row, also when the focus names the Orchestrator's own pane", () => {
  const m = fresh();
  m.shared["herdr-tabs.alias"] = { space: "task", id: "orc-a", terminal: "a", returnTab: "apps" };
  m.focus = { space: "home", tab: "orc-a", pane: "orc-pane-a", terminal: "a" };
  m.spacesList.render();
  m.spacesList.step(1);
  assert.deepEqual(plainRuns(m).at(-1), ["pane.focus", { pane: "app-pane" }]);
});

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

test("badge squeeze (phone only): a list under 260 px drops the plan badge; needs you stays", () => {
  const m = fresh();
  phone(m);
  const plan = { w: { model: "claude-opus-5-5", model_name: "Opus 5.5", effort: "high", mode: "plan" } };
  m.spacesList.efforts = plan;
  const badge = () => words(pick(m.spacesList.render(), "mode-st-task-w"));
  const size = (width) => pick(m.spacesList.render(), "space-list-body").handlers.on_size_change({ width, height: 500 }, cx);
  assert.deepEqual(badge(), ["plan"]);
  size(268); // wide enough: unchanged
  assert.deepEqual(badge(), ["plan"]);
  size(250);
  assert.deepEqual(badge(), []);
  m.spacesList.efforts = { w: { ...plan.w, mode: null, needs_input: true } };
  assert.deepEqual(badge(), ["needs you"], "the needs-you badge stays");
  m.spacesList.efforts = plan;
  size(400);
  assert.deepEqual(badge(), ["plan"]);
  size(200);
  size(undefined); // no size: the last one counts
  assert.deepEqual(badge(), []);
  delete m.shared["herdr.responsive"];
  assert.deepEqual(badge(), ["plan"], "a desktop sidebar dragged narrow keeps it");
});

// TASK MARKS (references/sidebar.md): `ready` / `done` where `needs you` shows, one badge per row.
const mark = (m, address, value) => { m.terminals.find((t) => t.address === address).labels = value ? { "herdr.mark": value, "herdr.mark-at": "5" } : {}; };
const tip = (node) => node?.style.tooltip?.[0];

test("task marks: the Orchestrator's row and its alias row show ready or done, after needs you and before plan", () => {
  const m = fresh();
  m.spacesList.spaceOpens.home = { name: "orchestrator", seen: Date.now() };
  const badge = (row) => pick(m.spacesList.render(), `mode-st-${row}`);
  mark(m, "a", "ready");
  for (const row of ["task-a", "home-a"]) assert.deepEqual([words(badge(row)), tip(badge(row))], [["ready"], "Ready for review or merge"], row);
  assert.equal(badge("task-w"), null, "a worker's row gets none");
  m.spacesList.efforts = { a: { mode: "plan" } };
  assert.deepEqual(words(badge("task-a")), ["ready"]);
  mark(m, "a", "done");
  assert.deepEqual([words(badge("task-a")), tip(badge("task-a"))], [["done"], "Task closed"]);
  m.spacesList.efforts = { a: { mode: "plan", needs_input: true } };
  assert.deepEqual(words(badge("task-a")), ["needs you"]);
  m.spacesList.efforts = { a: { mode: "plan" } };
  for (const other of [null, "odd"]) {
    mark(m, "a", other);
    assert.deepEqual(words(badge("task-a")), ["plan"]);
  }
});

test("task marks: a folded space shows needs you, else ready, else done; an open one none; a narrow phone list keeps them", () => {
  const m = fresh();
  const list = m.spacesList;
  const row = () => tree(pick(list.render(), "space-task")).filter((n) => /^(mark|needs)-space-task$/.test(n.key ?? "")).map((n) => [...words(n), tip(n)]);
  mark(m, "a", "ready");
  assert.deepEqual(row(), []);
  delete list.spaceOpens.task;
  list.spaceFolds.task = Date.now();
  assert.deepEqual(row(), [["ready", "1 task ready for review or merge"]]);
  mark(m, "w", "done");
  assert.deepEqual(row(), [["ready", "1 task ready for review or merge"]]);
  mark(m, "a", "done");
  assert.deepEqual(row(), [["done", "2 tasks closed"]]);
  list.efforts = { w: { needs_input: true } };
  assert.deepEqual(row(), [["needs you", "1 agent needs you"]]);
  list.efforts = {};
  phone(m);
  pick(list.render(), "space-list-body").handlers.on_size_change({ width: 200, height: 500 }, cx);
  assert.deepEqual(row(), [["done", "2 tasks closed"]]);
  delete list.spaceFolds.task;
  list.spaceOpens.task = { name: m.spaces.find((s) => s.id === "task").name, seen: Date.now() };
  assert.deepEqual(words(pick(list.render(), "mode-st-task-a")), ["done"]);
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

const NO_REPO = "fatal: not a git repository (or any of the parent directories): .git";
const realGit = (cmd, args, { cwd }) => new Promise((done) =>
  execFile(cmd, args, { cwd }, (e, stdout, stderr) => done({ code: e ? 128 : 0, stdout, stderr })));
const fakeGit = (places) => async (_cmd, args, { cwd }) => {
  const place = places[cwd];
  if (!place) throw new Error("no answer");
  if (typeof place === "string") return { code: 128, stdout: "", stderr: place };
  const answers = { "--show-toplevel": place.top, "--git-common-dir": `${place.main}/.git` };
  return { code: 0, stdout: `${args.map((a) => answers[a]).filter(Boolean).join("\n")}\n`, stderr: "" };
};

function gitList(folders, git) {
  const m = fresh(), list = m.spacesList;
  const g = { m, list, active: false, runs: [], redraws: 0, watches: [] };
  const cx = { notify() { g.redraws++; }, spawn(fn) { fn(cx); } };
  const add = (id, folder) => m.spaces.push({ id, name: id, folder, tabs: [{ id: `tab-${id}` }] });
  Object.assign(m, { spaces: [], panes: [], terminals: [] });
  for (const [id, folder] of Object.entries(folders)) add(id, folder);
  Object.assign(list.render.constructor("return globalThis")(), {
    exec: (cmd, args, options) => { g.runs.push(options.cwd); return git(cmd, args, options); },
    window: () => ({ active: g.active }),
    watchFolder: (folder) => new Promise((resolve, reject) => { g.watches.push({ folder, resolve, reject }); }),
  });
  Object.assign(list, { git: {}, busy: {}, ready: {}, at: {}, checked: {}, looks: 0, queueFavicons() {} });
  const settled = async () => { do await new Promise(setImmediate); while (list.refreshing); return [...new Set(g.runs)]; };
  const begin = () => { g.runs = []; g.redraws = 0; };
  g.add = add;
  g.leave = (id) => m.spaces.splice(m.spaces.findIndex((s) => s.id === id), 1);
  g.look = () => { begin(); list.checkNew(cx); return settled(); };
  g.fallback = async () => { for (const key in list.checked) list.checked[key] = 0; g.active = true; const asked = await g.look(); g.active = false; return asked; };
  g.touch = () => { begin(); g.watches.pop().resolve(); return settled(); };
  g.order = () => Array.from(list.ordered(), (r) => (r.tree ? `${r.w.id} ${r.tree}` : r.w.id));
  return g;
}

test("worktree rows: a linked worktree sits under the first row of its main checkout; other folders stay in place", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-worktrees-")));
  const at = (name) => path.join(root, name);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: at("main"), stdio: "ignore" });
  try {
    for (const name of ["plain", "main/sub"]) fs.mkdirSync(at(name), { recursive: true });
    git("init");
    git("commit", "--allow-empty", "-m", "init");
    for (const name of ["tree", "second"]) git("worktree", "add", at(name));
    const g = gitList({ tree: at("tree"), plain: at("plain"), sub: at("main/sub"), main: at("main"), second: at("second") }, realGit);
    await g.look();
    assert.deepEqual(g.order(), ["plain", "sub", "tree ├─", "second └─", "main"]);
    const drawn = tree(g.list.render()).filter((n) => /^space-(tree|plain|sub|main|second)$/.test(n.key));
    assert.deepEqual(drawn.map((n) => n.key), ["space-plain", "space-sub", "space-tree", "space-second", "space-main"]);
    assert.deepEqual(drawn.map((n) => tree(n).some((x) => x.asset === "mods/workspace-chrome/branch.svg")), [false, false, true, true, false]);
    assert.deepEqual(drawn.map((n) => squares(n).length), [1, 1, 0, 0, 1]);
    g.leave("sub");
    assert.deepEqual(g.order(), ["plain", "main", "tree ├─", "second └─"]);
    g.leave("main");
    assert.deepEqual(g.order(), ["tree", "plain", "second"], "no main checkout listed: rows of their own");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("git's own no is remembered; any other failure is asked again by the fallback and keeps the last answer", async () => {
  const places = { "/w/plain": NO_REPO, "/w/odd": "fatal: detected dubious ownership in repository at '/w/odd'",
    "/w/tree": { top: "/w/tree", main: "/w/main" }, "/w/main": { top: "/w/main", main: "/w/main" } };
  const g = gitList({ plain: "/w/plain", odd: "/w/odd", tree: "/w/tree", main: "/w/main", away: "/w/away" }, fakeGit(places));
  assert.deepEqual(g.order(), [], "a new space waits for its git");
  assert.deepEqual(await g.look(), ["/w/plain", "/w/odd", "/w/tree", "/w/main", "/w/away"]);
  assert.deepEqual(g.order(), ["plain", "odd", "main", "tree └─", "away"]);
  assert.deepEqual(await g.look(), []);
  const answer = places["/w/tree"];
  delete places["/w/tree"];
  assert.deepEqual(await g.fallback(), ["/w/odd", "/w/tree", "/w/main", "/w/away"], "plain is no repo");
  assert.deepEqual(g.order(), ["plain", "odd", "main", "tree └─", "away"], "no answer: the last one stays");
  Object.assign(places, { "/w/tree": answer, "/w/odd": { top: "/w/odd", main: "/w/main" }, "/w/away": NO_REPO });
  assert.deepEqual(await g.fallback(), ["/w/odd", "/w/tree", "/w/main", "/w/away"]);
  assert.deepEqual(g.order(), ["plain", "main", "odd ├─", "tree └─", "away"]);
  assert.deepEqual(await g.fallback(), ["/w/odd", "/w/tree", "/w/main"], "away is no repo now");
});

test("a command that ended asks every place of its repo; a change in a repo's git folder too", async () => {
  const places = { "/w/tree": { top: "/w/tree", main: "/w/main" }, "/w/main": { top: "/w/main", main: "/w/main" }, "/w/other": { top: "/w/other", main: "/w/other" } };
  const g = gitList({ main: "/w/main", tree: "/w/tree", other: "/w/other" }, fakeGit(places));
  const pane = { pane: "p", tab: "tab-tree", terminal: "t", cwd: "/w/tree", program: { name: "git" } };
  g.m.panes.push(pane);
  await g.look();
  assert.deepEqual(g.watches.map((w) => w.folder), ["/w/main/.git", "/w/other/.git"]);
  assert.deepEqual(await g.look(), []);
  pane.program = { shell: true };
  assert.deepEqual(await g.look(), ["/w/tree", "/w/main"]);
  assert.deepEqual(await g.touch(), ["/w/other"]);
  assert.deepEqual(g.watches.map((w) => w.folder), ["/w/main/.git", "/w/other/.git"], "watched again");
  g.watches.pop().reject(new Error("gone"));
  await g.fallback();
  assert.deepEqual(g.watches.map((w) => w.folder), ["/w/main/.git", "/w/other/.git"], "a watch that failed starts again with the next answer");
});

test("one git run per place in use; only an answer that changed redraws the list", async () => {
  const places = { "/w/main": { top: "/w/main", main: "/w/main" }, "/w/tree": { top: "/w/tree", main: "/w/main" }, "/w/plain": NO_REPO };
  const g = gitList({ main: "/w/main", same: "/w/main", tree: "/w/tree", plain: "/w/plain", away: "/w/away" }, fakeGit(places));
  await g.look();
  assert.deepEqual(g.runs, ["/w/main", "/w/tree", "/w/plain", "/w/away"]);
  assert.deepEqual(g.order(), ["main", "tree └─", "same", "plain", "away"]);
  await g.fallback();
  assert.deepEqual([g.runs, g.redraws], [["/w/main", "/w/tree", "/w/away"], 0]);
  await g.touch();
  assert.deepEqual([g.runs, g.redraws], [["/w/main", "/w/tree"], 0]);
  places["/w/tree"] = NO_REPO;
  await g.touch();
  assert.deepEqual([g.order(), g.redraws], [["main", "same", "tree", "plain", "away"], 1]);
});

test("a place no space is in is not asked and its repo's watch ends; back again, it is asked and watched once", async () => {
  const g = gitList({ one: "/w/one", two: "/w/two" }, fakeGit({ "/w/one": { top: "/w/one", main: "/w/one" }, "/w/two": { top: "/w/two", main: "/w/two" } }));
  const watched = () => g.watches.map((w) => w.folder);
  await g.look();
  g.leave("two");
  assert.deepEqual(await g.look(), []);
  assert.deepEqual(await g.touch(), []);
  assert.deepEqual([watched(), Array.from(g.list.watching)], [["/w/one/.git"], ["/w/one/.git"]]);
  g.add("two", "/w/two");
  await g.look();
  assert.deepEqual([g.runs, watched()], [["/w/two"], ["/w/one/.git", "/w/two/.git"]]);
  await g.fallback();
  assert.deepEqual([g.runs, watched()], [["/w/one", "/w/two"], ["/w/one/.git", "/w/two/.git"]]);
});

test("a space that moves to a place in use asks that place again; a repo on another machine is asked, not watched", async () => {
  const places = Object.fromEntries(["/w/one", "/w/two", "/w/far"].map((folder) => [folder, { top: folder, main: folder }]));
  const g = gitList({ one: "/w/one", two: "/w/two" }, fakeGit(places));
  await g.look();
  g.m.spaces[1].folder = "/w/one";
  assert.deepEqual(await g.look(), ["/w/one"]);
  assert.deepEqual(await g.look(), []);
  g.add("far", "/w/far");
  g.m.spaces[2].machine = "box";
  assert.deepEqual(await g.look(), ["/w/far"]);
  assert.deepEqual(g.watches.map((w) => w.folder), ["/w/one/.git", "/w/two/.git"]);
});

test("a look does not ask again while the first answer is on its way", async () => {
  const g = gitList({ one: "/w/one" }, fakeGit({ "/w/one": { top: "/w/one", main: "/w/one" } }));
  await Promise.all([g.look(), g.look()]);
  assert.deepEqual(g.runs, []);
  assert.deepEqual(g.order(), ["one"]);
});

function badgeList() {
  const m = fresh(), list = m.spacesList;
  const g = { list, visible: true, agents: ["t1", "t2", "far/t9"], answer: {}, runs: [], folders: [], redraws: 0 };
  const cx = { notify() { g.redraws++; }, spawn(fn) { fn(cx); } };
  Object.assign(m, { spaces: [], terminals: [{ address: "t2", state: "live", program: { name: "claude" } }, { address: "sh", state: "live" }],
    panes: ["t1", "t2", "sh"].map((id) => ({ pane: id, tab: "t", terminal: id, cwd: `/w/${id}` })) });
  Object.assign(list.render.constructor("return globalThis")(), {
    agents: () => g.agents.map((address) => ({ address })), window: () => g.visible === null ? null : { visible: g.visible },
    exec: async (_cmd, args) => { g.runs.push(args.slice(1).join(" ")); await g.wait; return { code: 0, stdout: JSON.stringify(g.answer) }; },
  });
  Object.assign(list, { git: {}, busy: {}, ready: {}, at: {}, checked: {}, looks: 0, queueFavicons() {}, efforts: {}, dirty: { want: (folders) => g.folders.push([...folders].join(" ")) } });
  const after = async (call) => { Object.assign(g, { runs: [], folders: [], redraws: 0 }); call(); await new Promise(setImmediate); return [...g.runs]; };
  g.beat = () => after(() => list.readEfforts(cx));
  g.look = () => after(() => list.checkNew(cx));
  g.shared = () => JSON.parse(JSON.stringify(m.shared["hover.agent-info"] ?? {}));
  return g;
}

test("badge check: one run for this machine's agents, screens every sixth; only a changed answer redraws and is shared", async () => {
  const g = badgeList();
  g.answer = { t1: { model: "m1", effort: "high", mode: "exec" } };
  assert.deepEqual(await g.beat(), ["--screens t1 t2"]);
  assert.deepEqual([g.folders, g.redraws, g.shared()], [["/w/t1 /w/t2"], 1, { t1: { model: "m1", effort: "high" } }]);
  g.answer.t1.mode = null;
  const runs = [];
  for (let i = 2; i <= 7; i++) { runs.push(...await g.beat()); assert.equal(g.redraws, 0, "a hidden footer keeps the known mode"); }
  assert.deepEqual(runs, ["t1 t2", "t1 t2", "t1 t2", "t1 t2", "t1 t2", "--screens t1 t2"]);
  let answer;
  g.wait = new Promise((resolve) => { answer = resolve; });
  assert.deepEqual(await g.beat(), ["t1 t2"]);
  assert.deepEqual([await g.beat(), g.folders], [[], ["/w/t1 /w/t2"]], "no second run beside a running one");
  g.answer.t1.effort = "low";
  answer();
  await new Promise(setImmediate);
  assert.deepEqual([g.redraws, g.shared().t1.effort], [1, "low"]);
  g.agents = [];
  g.list.render.constructor("return globalThis")().terminals = () => [];
  assert.deepEqual([await g.beat(), g.redraws, g.shared()], [[], 1, {}], "no agent: no run, no badge");
});

test("badge check: rests while the window is hidden; one run at once, with screens, when it shows again", async () => {
  const g = badgeList();
  g.visible = null;
  assert.deepEqual(await g.beat(), ["--screens t1 t2"], "no window to ask: it runs");
  g.visible = true;
  assert.deepEqual([await g.beat(), await g.look()], [["t1 t2"], []]);
  g.visible = false;
  for (let i = 0; i < 3; i++) assert.deepEqual([await g.look(), await g.beat(), g.folders], [[], [], []]);
  g.visible = true;
  assert.deepEqual([await g.look(), g.folders], [["--screens t1 t2"], ["/w/t1 /w/t2"]]);
  assert.deepEqual([await g.look(), await g.beat()], [[], ["t1 t2"]]);
});
