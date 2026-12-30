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

const newest = (open, most) => Array.from({ length: Math.min(open, most) }, (_, i) => ({ number: open - i }));
async function repoList(open) {
  const { createGh } = await import(pathToFileURL(path.join(__dirname, "gh.js")).href);
  const calls = [];
  const gh = createGh(async (command, args) => {
    calls.push([command, ...args]);
    return { code: 0, stderr: "", stdout: JSON.stringify(newest(open, Number(args[args.indexOf("--limit") + 1]))) };
  });
  return { prs: await gh.repoPrs("o/r"), calls };
}

test("the list of a repo holds its newest open PRs, 100 at most, with every field", async () => {
  for (const open of [0, 3, 19, 20, 21, 100, 130]) {
    const { prs, calls } = await repoList(open);
    assert.deepEqual(prs, newest(open, 100), `${open} open`);
    for (const call of calls) {
      assert.deepEqual(call.slice(0, 7), ["gh", "pr", "list", "-R", "o/r", "--state", "open"]);
      assert.match(call.at(-1), /^number,title,body,.*,statusCheckRollup,.*,author,assignees$/);
    }
  }
});

test("GitHub is asked for 20 PRs of a repo, and for 100 only when 20 come back", async () => {
  for (const [open, limits] of [[0, ["20"]], [19, ["20"]], [20, ["20", "100"]], [130, ["20", "100"]]]) {
    assert.deepEqual((await repoList(open)).calls.map((c) => c[c.indexOf("--limit") + 1]), limits, `${open} open`);
  }
});

test("a repo whose list of 100 fails brings none of its PRs", async () => {
  const { createGh } = await import(pathToFileURL(path.join(__dirname, "gh.js")).href);
  const gh = createGh(async (command, args) => args.includes("100") ? { code: 1, stderr: "rate limit", stdout: "" }
    : { code: 0, stderr: "", stdout: JSON.stringify(args.includes("20") ? Array.from({ length: 20 }, (_, i) => ({ number: i })) : { hosts: {} }) });
  await assert.rejects(gh.repoPrs("o/r"), /rate limit/);
});

test("the logged-in GitHub logins: the active one first, asked for once; none when gh does not run or answers nonsense", async () => {
  const { createGh } = await import(pathToFileURL(path.join(__dirname, "gh.js")).href);
  const logins = async (answer) => {
    let asked = 0;
    const gh = createGh(async () => { asked++; return answer(); });
    return [await gh.logins(), await gh.logins(), asked];
  };
  const hosts = [["b", false, "success"], ["a", true, "success"], ["out", false, "error"]].map(([login, active, state]) => ({ login, active, state }));
  assert.deepEqual(await logins(() => ({ code: 0, stdout: JSON.stringify({ hosts: { "github.com": hosts } }) })), [["a", "b"], ["a", "b"], 1]);
  for (const answer of [() => { throw new Error("timed out"); }, () => ({ code: 0, stdout: "{oops" }), () => ({ code: 1, stdout: "{}" })]) {
    assert.deepEqual((await logins(answer)).slice(0, 2), [[], []]);
  }
});

test("your open PRs: each login searches for its own, a login that fails is left out, and new owners are remembered", async () => {
  const { createGh, memoryAccounts } = await import(pathToFileURL(path.join(__dirname, "gh.js")).href);
  const hosts = ["a", "b", "c", "d"].map((login) => ({ login, active: login === "a", state: "success" }));
  const found = { a: ["https://github.com/One/x/pull/1", "https://github.com/two/y/pull/2"], b: ["https://github.com/Two/y/pull/3"] };
  const accounts = memoryAccounts();
  accounts.set("one", "z");
  const gh = createGh(async (command, args) => {
    if (args[0] === "auth") return { code: 0, stdout: JSON.stringify({ hosts: { "github.com": hosts } }) };
    const login = args[3];
    assert.deepEqual([command, ...args.slice(4)], ["sh", "search", "prs", "--author", login, "--state", "open", "--limit", "100", "--json", "url"]);
    if (login === "c") throw new Error("timed out");
    return login === "d" ? { code: 1, stdout: "", stderr: "no" } : { code: 0, stdout: JSON.stringify(found[login].map((url) => ({ url }))) };
  }, accounts);
  assert.deepEqual(await gh.mine(), [...found.a, ...found.b]);
  assert.deepEqual([accounts.get("one"), accounts.get("two")], ["z", "a"]);
});

test("rows fill in after every four refreshes, also when a redraw fails", async () => {
  const { createTracker } = await import(pathToFileURL(path.join(__dirname, "tracker.js")).href);
  const urls = Array.from({ length: 9 }, (_, i) => `https://github.com/o/r/pull/${i + 1}`), seen = [];
  let saved = 0;
  const tracker = createTracker({
    gh: { mine: async () => [], fetchPr: async (url) => pr({ url, number: Number(url.split("/").pop()) }), fetchThreads: async () => ({ threads: [], issues: [] }) },
    remoteOf: async () => null, settings: { pollMs: 30_000, ciWaitMs: 120_000, aiChecks: [] },
    store: { load: () => ({}), save() {}, saveLive: () => { saved++; } },
    onProgress: () => { seen.push(tracker.cards().filter((c) => c.pr).length); throw new Error("closed view"); },
  });
  for (const url of urls) tracker.track(url);
  await tracker.tick([]);
  assert.deepEqual([seen, saved], [[4, 8, 9], 3]);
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
const { element, nodes, find } = require("../integration-fixture.cjs");

function viewer(mode = "wide", over = {}, files = []) {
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
    closeOverlay: (id) => { m.closed = [...(m.closed ?? []), id]; }, openOverlay: () => null, sharedAccounts: { get: () => null, set() {} }, ...over,
  });
  for (const file of ["../responsive.js", "../diff-view.js", ...files, "main.js"]) vm.runInContext(source(file), context);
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
  assert.equal(find(wide.header(0, {}), "panel-close"), null);
  const { m, view } = viewer("tablet");
  view.mineSwitch = () => element();
  const close = find(view.header(0, {}), "panel-close");
  assert.deepEqual(close.style.size, [26]);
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
  assert.ok(find(view.viewerBody({}), "diff-resize"));
  view.split.total = 400;
  let body = view.viewerBody({});
  assert.equal(find(body, "diff-resize"), null);
  const bar = find(body, "diff-files-bar");
  assert.ok(nodes(body).some((n) => n.items.includes("Files ▾")));
  bar.handlers.on_click({}, { notify() {} });
  body = view.viewerBody({});
  nodes(body).find((n) => n.handlers.on_item_click).handlers.on_item_click("1:src/b.ts", { notify() {} });
  assert.equal(view.file, 1);
  assert.equal(view.split.listOpen, false);
});

const { execFile, execFileSync } = require("node:child_process");
const os = require("node:os");

function panel(over = {}) {
  const app = { cards: [], spaces: [], panes: [], reads: { spaces: 0, panes: 0 }, execs: [], runs: [] };
  const { m, view } = viewer("wide", {
    props: () => ({}), theme: () => ({}), refreshSettings() {}, agents: () => [], home: () => "/home", readTextFile: async () => null,
    nextCommand: () => new Promise(() => {}), WORKSPACE: "", ORCHESTRATOR_DIR: "", ORC_SPACES: [],
    spaces: () => { app.reads.spaces++; return app.spaces; }, panes: () => { app.reads.panes++; return app.panes; },
    Input: { new: element }, Switch: { new: element }, TextView: { markdown: element },
    InputState: { new: () => ({ on() {}, value: () => "", set_value() {}, focus() {} }) },
    exec: async (command, args, options) => { app.execs.push([command, ...args]); return app.exec ? app.exec(command, args, options) : { code: 1, stdout: "", stderr: "" }; },
    createTracker: (options) => { app.options = options; return { cards: () => app.cards, tick: async () => {}, lastError: () => "" }; },
    ...over,
  }, ["text.js", "i18n.js", "status.js", "flow.js", "fuzzy.js", "present.js", "gh.js"]);
  app.runs = m.runs;
  return { app, view };
}
const card = (number, over = {}, branch = "none") => ({ key: `u${number}`, url: `u${number}`, repo: "Owner/Repo", number, agent: null, threads: [], issues: [], flow: null,
  status: { name: "ready", review: "none", comments: 0, ci: { kind: "none", checks: [], ai: [], failed: [], total: 0 } },
  pr: { ...pr({ number, headRefName: branch, baseRefName: "main", createdAt: "2026-11-13T10:00:00Z" }) }, ...over });
const words = (node) => nodes(node).flatMap((n) => n.items.filter((x) => typeof x === "string")).join(" ");
const chip = (root, key) => { const node = find(root, `space-${key}`); return node && words(node); };

test("a PR shows the space of its agent, else the space of a live local pane on its branch in a folder of its repo", () => {
  const { app, view } = panel();
  const agent = (space) => ({ address: "a1", app: "Claude", name: "worker", status: "idle", space });
  app.spaces = [{ id: "s1", name: "one", tabs: [{ id: "t1" }] }, { id: "s2", name: "two", tabs: [{ id: "t2" }, { id: "t3" }] }, { id: "s3", name: "three" }];
  app.panes = [
    { pane: "p0", tab: "t1", terminal: null, cwd: null, branch: null },
    { pane: "p1", tab: "t1", terminal: "box/t9", cwd: "/w/Repo", branch: "far" },
    { pane: "p2", tab: "t1", terminal: "t8", cwd: "/w/other", branch: "elsewhere" },
    { pane: "p3", tab: "t2", terminal: "t1", cwd: "/w/repo", branch: "same" },
    { pane: "p4", tab: "t3", terminal: "t2", cwd: "/w/REPO-12/", branch: "copy" },
    { pane: "p5", tab: "gone", terminal: "t3", cwd: "/w/Repo", branch: "orphan" },
  ];
  const cases = [
    [card(1, { agent: agent("s1") }, "same"), "one · Claude"], [card(2, { agent: agent("gone") }, "same"), "two"], [card(3, { agent: agent("gone") }), null],
    [card(4, {}, "same"), "two"], [card(5, {}, "copy"), "two"], [card(6, {}, "far"), null], [card(7, {}, "elsewhere"), null], [card(8, {}, "orphan"), null],
    [card(9, { pr: null }), null],
  ];
  app.cards = cases.map(([c]) => c);
  const list = view.list({});
  cases.forEach(([c, space], i) => assert.equal(chip(list, i), space, `row of #${c.number}`));
  assert.match(words(find(list, "pr-2")), /Claude · worker/, "an agent whose space is gone keeps its own line");
  for (const [c, space] of cases) {
    if (c.pr) assert.equal(chip(view.detail(c, {}), "detail"), space, `details of #${c.number}`);
    app.runs.length = 0;
    view.goToSpace(view.spaceFor(c));
    assert.equal(app.runs[0]?.[1].id, space ? (space.startsWith("one") ? "s1" : "s2") : undefined, `key s on #${c.number}`);
  }
});

test("a row and the details name the author of a PR and who is assigned to it", () => {
  const { app, view } = panel();
  app.cards = [card(1), card(2)];
  Object.assign(app.cards[1].pr, { author: { login: "ann" }, assignees: [{ login: "bob" }, { login: "ann" }] });
  const list = view.list({});
  assert.doesNotMatch(words(find(list, "pr-0")), /@/);
  for (const node of [find(list, "pr-1"), view.detail(app.cards[1], {})]) assert.match(words(node), /@ann → @bob/);
});

test("the list and the details read the spaces and the panes once per drawing", () => {
  const { app, view } = panel();
  app.cards = Array.from({ length: 12 }, (_, i) => card(i + 1, {}, "none"));
  for (const draw of [() => view.list({}), () => view.detail(app.cards[0], {})]) {
    app.reads = { spaces: 0, panes: 0 };
    draw();
    assert.deepEqual(app.reads, { spaces: 1, panes: 1 });
  }
});

test("the workspace folders give their GitHub repos and, for the viewer's VS Code icon, the folder of each repo", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr-folders-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = (name, url) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    if (url !== undefined) execFileSync("git", ["init", "-q", dir]);
    if (url) execFileSync("git", ["-C", dir, "remote", "add", "origin", url]);
    return dir;
  };
  const clone = folder("a clone", "git@github.com:Some-Org/Api.git");
  folder("b", "https://github.com/some-org/web");
  const other = folder("c-2", "https://github.com/Some-Org/Api.git/");
  folder("d", "https://gitlab.com/some-org/api.git");
  folder("e", null);
  folder("f");
  const tabbed = folder("g\ttab", "https://user@github.com/some-org/tab.git");
  fs.writeFileSync(path.join(root, "file"), "");
  const { app, view } = panel({ WORKSPACE: root });
  app.exec = (command, args, options = {}) => new Promise((resolve) => {
    execFile(command, args, { cwd: options.cwd }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr }));
  });
  const repos = await app.options.workspaceRepos();
  assert.deepEqual([...repos], ["Some-Org/Api", "some-org/web", "some-org/tab"], "each once, in folder order, with the letters of its origin");
  assert.equal(await view.localFolder({ repo: "some-org/api" }), clone, "the first folder of the repo");
  assert.equal(await view.localFolder({ repo: "SOME-ORG/API", pr: { headRefName: "x" } }), clone);
  app.panes = [{ pane: "p1", terminal: "t1", cwd: other, branch: "x" }, { pane: "p2", terminal: "box/t2", cwd: "/far", branch: "x" }];
  assert.equal(fs.realpathSync(await view.localFolder({ repo: "Some-Org/Api", pr: { headRefName: "x" } })), fs.realpathSync(other), "a live pane on the branch comes first");
  assert.equal(await view.localFolder({ repo: "some-org/api", pr: { headRefName: "y" } }), clone);
  assert.equal(await view.localFolder({ repo: "none/here" }), null);
  assert.equal(await view.localFolder({ repo: "some-org/tab" }), tabbed);
  const late = folder("h", "https://github.com/some-org/late");
  assert.equal(await view.localFolder({ repo: "some-org/late" }), late, "an unknown repo is looked for again");
});

test("the panel looks through the workspace folders once per scan, not a second time at its start", async () => {
  const { app } = panel({ WORKSPACE: "/w" });
  await app.options.workspaceRepos();
  assert.equal(app.execs.filter((call) => call.includes("/w")).length, 1);
  const none = panel().app;
  assert.deepEqual([...await none.options.workspaceRepos()], []);
  assert.equal(none.execs.filter(([command, , script]) => command === "sh" && script.startsWith("for ")).length, 0, "no workspace folder: nothing to look through");
});
