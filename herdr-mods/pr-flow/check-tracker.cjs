const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");

const URL1 = "https://github.com/o/r/pull/1";
const ROUND_MS = 200_000;
const pr = (over = {}) => ({ url: URL1, number: 1, state: "OPEN", title: "one", body: "", headRefOid: "abc", headRefName: "feature/x",
  updatedAt: "2026-11-13T10:00:00Z", statusCheckRollup: [], files: [], ...over });

async function setup({ workspace = "/w", mine = false } = {}) {
  const { createTracker } = await import(pathToFileURL(path.join(__dirname, "tracker.js")).href);
  const m = { now: Date.parse("2026-11-13T12:00:00Z"), pr: pr(), fails: null, saves: 0, liveSaves: 0, fetched: 0, scans: 0, asked: [], own: [], agents: [] };
  m.scan = async () => [m.pr];
  m.discover = async () => null;
  m.threads = async () => ({ 1: { threads: [], issues: [] } });
  const gh = {
    repoPrs: async () => { m.scans++; return m.scan(); }, repoThreads: async (repo, count) => { m.asked.push(count); return m.threads(); },
    mine: async () => m.own, discover: async () => m.discover(),
    fetchPr: async () => { m.fetched++; if (m.fails) throw new Error(m.fails); return m.pr; },
    fetchThreads: async () => ({ threads: [], issues: [] }),
  };
  m.tracker = createTracker({
    gh, now: () => m.now, remoteOf: async () => "o/r", workspaceRepos: async () => ["o/r"],
    settings: { pollMs: 30_000, ciWaitMs: 120_000, aiChecks: [], mine, workspace },
    store: { load: () => ({}), save: () => { m.saves++; }, loadLive: () => ({}), saveLive: () => { m.liveSaves++; } },
  });
  m.round = async () => { m.now += ROUND_MS; await m.tracker.tick([]); };
  // As in the panel: a tick every 30 s.
  m.run = async (seconds) => { for (let t = 0; t < seconds; t += 30) { m.now += 30_000; await m.tracker.tick(m.agents); } };
  return m;
}

test("a scanned PR with no agent gets no refresh of its own; the scan brings its changes every 3 minutes", async () => {
  const m = await setup();
  await m.run(30);
  assert.deepEqual([m.scans, m.fetched], [1, 0]);
  m.pr = pr({ title: "two" });
  await m.run(150);
  assert.equal(m.tracker.cards()[0].pr.title, "one");
  await m.run(30);
  assert.equal(m.tracker.cards()[0].pr.title, "two");
  await m.run(1800);
  assert.deepEqual([m.scans, m.fetched], [12, 0]);
});

test("a PR with an agent and your own PR keep their refreshes; one outside the workspace too", async () => {
  const agent = await setup();
  agent.agents = [{ address: "t1", cwd: "/w/r", branch: "feature/x", status: "idle" }];
  await agent.run(330);
  assert.equal(agent.fetched, 9, "every 30 s, but for the two ticks with a scan");
  const own = await setup({ mine: true });
  own.own = [URL1];
  await own.run(330);
  assert.deepEqual([own.scans, own.fetched], [2, 2], "2 minutes after each scan");
  own.own = []; // gh.mine() leaves out an account whose search failed
  await own.run(360);
  assert.deepEqual([own.scans, own.fetched], [4, 4], "still yours");
  const outside = await setup({ workspace: null });
  outside.tracker.track(URL1);
  await outside.run(270);
  assert.equal(outside.fetched, 3, "at once, then every 2 minutes");
});

test("a merged PR leaves the scan and is read at once", async () => {
  const m = await setup();
  await m.run(30);
  m.scan = async () => [];
  m.pr = pr({ state: "MERGED", mergedAt: new Date(m.now).toISOString() });
  await m.run(150);
  assert.equal(m.fetched, 0);
  await m.run(30);
  assert.equal(m.fetched, 1, "in the round of the scan that no longer brings it");
  assert.equal(m.tracker.cards()[0].pr.state, "MERGED");
});

test("a scan that fails or brings no threads leaves the PR to single refreshes every 2 minutes", async () => {
  for (const broken of ["scan", "threads"]) {
    const m = await setup();
    await m.run(30);
    m[broken] = async () => { throw new Error("down"); };
    await m.run(180);
    assert.equal(m.fetched, 1, `${broken}: in the round of the scan`);
    await m.run(120);
    assert.equal(m.fetched, 2, `${broken}: 2 minutes later`);
  }
});

test("a PR with more checks than a list holds keeps its single refreshes, which bring all of them", async () => {
  const m = await setup();
  const checks = Array.from({ length: 101 }, (_, i) => ({ __typename: "CheckRun", name: `check ${i}`, status: "COMPLETED", conclusion: i < 100 ? "SUCCESS" : "FAILURE" }));
  m.scan = async () => [pr({ statusCheckRollup: checks.slice(0, 100) })];
  m.pr = pr({ statusCheckRollup: checks });
  await m.run(150);
  assert.equal(m.fetched, 1);
  assert.equal(m.tracker.cards()[0].pr.statusCheckRollup.length, 101);
});

test("a scan asks for the threads of the PRs its list holds, and for none in a repo without open PRs", async () => {
  const m = await setup();
  m.scan = async () => [];
  await m.run(30);
  assert.deepEqual([m.scans, m.asked], [1, []]);
  m.scan = async () => [pr(), pr({ url: "https://github.com/o/r/pull/2", number: 2 })];
  m.threads = async () => ({ 1: { threads: [], issues: [] }, 2: { threads: [], issues: [] } });
  await m.run(180);
  assert.deepEqual([m.asked, m.fetched], [[2], 0]);
});

test("the thread call of a repo gives the count to GitHub as a number", async () => {
  const { createGh } = await import(pathToFileURL(path.join(__dirname, "gh.js")).href);
  const calls = [];
  const gh = createGh(async (command, args) => {
    calls.push(args);
    return { code: 0, stderr: "", stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }) };
  });
  assert.deepEqual(await gh.repoThreads("o/r", 7), {});
  const [call] = calls;
  assert.ok(call.includes("count=7") && call[call.indexOf("count=7") - 1] === "-F");
  assert.match(call.find((arg) => arg.startsWith("query=")), /\$count:Int!.*first:\$count/s);
});

test("a scan that works clears an earlier error", async () => {
  const m = await setup();
  m.agents = [{ address: "t1", cwd: "/w/r", branch: "no-pr", status: "idle" }];
  m.discover = async () => { throw new Error("offline"); };
  await m.run(30);
  assert.equal(m.tracker.lastError(), "offline");
  m.discover = async () => null;
  await m.run(180);
  assert.equal(m.tracker.lastError(), "");
});

test("a failed single refresh of a scanned PR is tried again after 2 minutes", async () => {
  const m = await setup();
  await m.run(30);
  m.fails = "rate limit";
  await m.tracker.refresh(URL1);
  await m.run(90);
  assert.equal(m.fetched, 1);
  await m.run(30);
  assert.equal(m.fetched, 2);
});

test("workspace scans write the stores after a change only", async () => {
  const m = await setup();
  await m.round();
  assert.equal(m.tracker.cards().length, 1);
  assert.deepEqual([m.saves, m.liveSaves], [1, 1], "the new PR is saved once");
  await m.round();
  await m.round();
  assert.deepEqual([m.saves, m.liveSaves], [1, 1], "the same data again: nothing written");
  m.pr = pr({ title: "two", updatedAt: "2026-11-13T12:10:00Z" });
  await m.round();
  assert.deepEqual([m.saves, m.liveSaves], [1, 2], "a changed PR: its data is saved, the tracked list is not");
  m.pr = pr({ title: "two", updatedAt: "2026-11-13T12:10:00Z", headRefOid: "def" });
  await m.round();
  assert.deepEqual([m.saves, m.liveSaves], [2, 3], "a new head commit: both are saved");
});

test("single refreshes write the stores after a change only, a failed one too", async () => {
  const m = await setup({ workspace: null });
  m.tracker.track(URL1);
  await m.round();
  assert.equal(m.fetched, 1);
  assert.deepEqual([m.saves, m.liveSaves], [1, 1], "the tracked PR and its data are saved");
  await m.round();
  assert.equal(m.fetched, 2);
  assert.deepEqual([m.saves, m.liveSaves], [1, 1], "the same data again: nothing written");
  m.fails = "rate limit";
  await m.round();
  assert.equal(m.tracker.cards()[0].pr.title, "one", "a failed refresh keeps the last data");
  assert.deepEqual([m.saves, m.liveSaves], [1, 2], "the error is saved once");
  await m.round();
  assert.deepEqual([m.saves, m.liveSaves], [1, 2], "the same error again: nothing written");
  m.fails = null;
  m.pr = pr({ state: "CLOSED" });
  await m.round();
  assert.equal(m.tracker.cards().length, 0, "a closed PR leaves the list");
  assert.deepEqual([m.saves, m.liveSaves], [2, 3], "and both stores");
});

test("cards() builds once per change and again after a second", async () => {
  const m = await setup();
  await m.round();
  const first = m.tracker.cards();
  assert.equal(m.tracker.cards(), first, "the same list while nothing changed");
  m.now += 1000;
  assert.notEqual(m.tracker.cards(), first, "a status can change with time alone");
  const second = m.tracker.cards();
  m.pr = pr({ title: "two" });
  await m.round();
  const third = m.tracker.cards();
  assert.notEqual(third, second);
  assert.equal(third[0].pr.title, "two");
});

// RESPONSIVE MODES: the panel's × outside wide mode, the phone viewer (zoomed, terminal region) and the stacked diff.
const fs = require("node:fs");
const vm = require("node:vm");

function element() {
  const node = { children: [], handlers: {}, styles: {} };
  const proxy = new Proxy(node, { get(target, key) {
    if (key === "node") return node;
    if (key in target && key !== "children") return target[key];
    return (...args) => {
      if (key === "child") node.children.push(args[0]);
      else if (key === "children") node.children.push(...args[0]);
      else if (key === "when") { if (args[0]) args[1](proxy); }
      else if (key.startsWith("on_")) node.handlers[key] = args.at(-1);
      else node.styles[key] = args;
      return proxy;
    };
  } });
  return proxy;
}
const nodes = (el) => !el || typeof el !== "object" || !el.node ? [] : [el.node, ...el.node.children.flatMap(nodes)];
const byId = (el, id) => nodes(el).find((n) => n.styles.id?.[0] === id);

function viewer(mode = "wide") {
  const m = { shared: { "herdr.responsive": { mode, short: false, region: "panel" } }, runs: [], timers: [], panes: [] };
  const source = (file) => fs.readFileSync(path.join(__dirname, file), "utf8")
    .replace(/^import .*;.*$/gm, "").replace(/export default /g, "").replace(/export /g, "");
  const context = vm.createContext({
    div: element, svg: element, image: element, v_flex: element, h_flex: element, v_virtual_list: element, Scrollbar: { vertical: element },
    View: class {}, SpinPool: class {}, beginSpinners() {}, spinner: element, console,
    shared: (key) => m.shared[key], setShared: (key, value) => { m.shared[key] = value; },
    run: (name, args) => m.runs.push([name, args]), panes: () => m.panes, focused: () => m.focus ?? null,
    props: () => ({ screen: "viewer" }), settings: () => ({ zoom: 1 }), layout: () => null, window: () => null,
    localStorage: { getItem: () => "en", setItem() {} }, exec: async () => ({ code: 0, stdout: "en" }),
    VirtualListScrollHandle: { new: () => ({ scroll_to_item() {}, release() {} }) }, syntaxColors: () => ({}), rowSpans: () => null,
    closeOverlay: (id) => { m.closed = [...(m.closed ?? []), id]; }, openOverlay: () => null,
  });
  for (const file of ["../responsive.js", "../diff-view.js", "main.js"]) vm.runInContext(source(file), context);
  vm.runInContext("globalThis.PrFlow = PrFlow;", context);
  const view = new context.PrFlow();
  view.useLang = () => {}; view.t = String;
  m.cx = { notify() {}, focus_handle: () => ({ focus() {} }), spawn() {}, timer: { after: (ms, fn) => m.timers.push(fn), every() {} } };
  view.init(null, m.cx);
  return { m, view };
}

test("the list header ends with a × only outside wide mode; it hides the side panel", () => {
  const wide = viewer("wide").view;
  wide.mineSwitch = () => element();
  assert.equal(byId(wide.header(0, {}), "panel-close"), undefined);
  const { m, view } = viewer("tablet");
  view.mineSwitch = () => element();
  const close = byId(view.header(0, {}), "panel-close");
  assert.deepEqual(close.styles.size, [26]);
  close.handlers.on_click();
  assert.deepEqual(JSON.parse(JSON.stringify(m.runs)), [["layout.hide", { id: "panel" }]]);
});

test("PANEL OVERLAY: showing a PR's space or agent closes the dimmed panel in medium and tablet, not in wide", () => {
  for (const mode of ["medium", "tablet"]) for (const go of ["space", "agent"]) {
    const { m, view } = viewer(mode);
    m.shared["herdr.responsive.panel"] = { id: "ov9", child: "pr", at: Date.now() };
    if (go === "space") view.goToSpace({ id: "s2" }); else view.goToAgent({ agent: { address: "t9" } });
    assert.equal(m.runs[0][0], go === "space" ? "space.select" : "agent.focus");
    assert.deepEqual(m.closed, ["ov9"], `${mode} ${go}`);
    assert.equal(m.shared["herdr.responsive.panel"], null);
  }
  const { m, view } = viewer("wide");
  view.goToSpace({ id: "s2" });
  assert.deepEqual(JSON.parse(JSON.stringify(m.runs)), [["space.select", { id: "s2" }]]);
  assert.equal(m.closed, undefined);
});

test("on a phone the viewer opens in the terminal region and zooms its pane; closing unzooms and goes back to the panel", () => {
  const { m, view } = viewer("phone");
  assert.equal(m.timers.length, 1, "the viewer zooms itself once it is laid out");
  m.panes = [{ pane: "v1", mod: "pr-flow", zoomed: false }];
  m.timers[0]();
  assert.deepEqual(JSON.parse(JSON.stringify(m.runs.at(-1))), ["pane.zoom", { pane: "v1" }]);
  m.runs.length = 0;
  m.panes = [{ pane: "p1", terminal: "t1", tab: "tab" }];
  m.focus = { pane: "p1", tab: "tab" };
  view.openViewer({ kind: "diff" });
  const names = m.runs.map(([name, args]) => `${name}:${args.id ?? args.direction ?? ""}`);
  assert.equal(names[0], "pane.split:right");
  assert.ok(names.includes("layout.show:main") && names.includes("layout.hide:panel"));
  assert.equal(m.shared["herdr.responsive"].region, "terminal");
  m.runs.length = 0;
  m.panes = [{ pane: "v1", mod: "pr-flow", zoomed: true }];
  view.closeViewer();
  assert.deepEqual(m.runs.slice(0, 2).map(([name]) => name), ["pane.zoom", "pane.close"]);
  assert.equal(m.shared["herdr.responsive"].region, "panel");
});

test("a wide viewer splits beside the terminal without zoom or region changes", () => {
  const { m, view } = viewer("wide");
  assert.equal(m.timers.length, 0);
  m.panes = [{ pane: "p1", terminal: "t1", tab: "tab" }];
  m.focus = { pane: "p1", tab: "tab" };
  view.openViewer({ kind: "diff" });
  assert.deepEqual(m.runs.map(([name]) => name), ["pane.split"]);
  m.runs.length = 0;
  m.panes = [{ pane: "v1", mod: "pr-flow", zoomed: false }];
  view.closeViewer();
  assert.deepEqual(m.runs.map(([name]) => name), ["pane.close"]);
});

test("a viewer under 560 px stacks the files under a Files bar; picking a file folds the list", () => {
  const { view } = viewer("wide");
  view.target = { kind: "diff" };
  view.files = [{ path: "src/a.ts", rows: [] }, { path: "src/b.ts", rows: [] }];
  view.pickFile = (i) => { view.file = i; };
  view.split.total = 900;
  assert.ok(byId(view.viewerBody({}), "diff-resize"));
  view.split.total = 400;
  let body = view.viewerBody({});
  assert.equal(byId(body, "diff-resize"), undefined);
  const bar = byId(body, "diff-files-bar");
  assert.ok(nodes(body).some((n) => n.children.includes("Files ▾")));
  bar.handlers.on_click({}, { notify() {} });
  body = view.viewerBody({});
  nodes(body).find((n) => n.handlers.on_item_click).handlers.on_item_click("1:src/b.ts", { notify() {} });
  assert.equal(view.file, 1);
  assert.equal(view.split.listOpen, false);
});
