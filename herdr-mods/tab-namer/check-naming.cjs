const assert = require("node:assert/strict");
const { integration } = require("../integration-fixture.cjs");
const fs = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");

function fixture(app = "codex") {
  const state = { runs: [], jobs: [], fail: false };
  state.tab = { id: "tab", name: "orchestrator", named: true, index: 1 };
  state.space = { id: "space", name: "orchestrator", tabs: [state.tab] };
  state.pane = { tab: "tab", terminal: "t1", app, cwd: "/work/orchestrator", title: "orchestrator" };
  state.terminal = { address: "t1", state: "live", status: { app }, created_ms: 100, foreground: { pid: 42 } };
  state.record = { terminal: "t1", app, created_ms: 100, pid: 42, session: "root", title: "tab naming fix" };
  const context = {
    View: class {}, console: { log() {} }, ...integration("/work/herdr", {}, "/work/orchestrator"), PINS: "pins",
    panes: () => [state.pane, ...(state.extra ?? [])], spaces: () => [state.space],
    pruned: () => null, setShared() {},
    exec: (command, args) => {
      if (command === "hc") return Promise.resolve({ code: 0, stdout: JSON.stringify(state.terminal) });
      state.jobs.push({ command, args });
      return new Promise((resolve) => { state.resolve = resolve; });
    },
    run: (command, args) => {
      if (state.fail) throw new Error("rename failed");
      state.runs.push({ command, ...args });
      if (command === "tab.rename" && !state.lazy) Object.assign(state.tab, { name: args.name, named: true });
    },
  };
  const strip = (file) => fs.readFileSync(file, "utf8").replace(/^import .*;.*$/gm, "").replace(/^export /gm, "");
  const source = [strip(`${__dirname}/../terminal-icon.js`), strip(`${__dirname}/../notices.js`), strip(`${__dirname}/../responsive.js`), fs.readFileSync(`${__dirname}/main.js`, "utf8")].join("\n")
    .replace(/^import .*;.*$/gm, "").replace("export function nameFor", "function nameFor")
    .replace("export default class TabNamer", "class TabNamer");
  vm.createContext(context);
  vm.runInContext(`${source}; globalThis.Mod = TabNamer;`, context);
  const mod = new context.Mod();
  Object.assign(mod, { asked: {}, collectOffset: 0, collecting: false, keepPins() {}, keepSpaceOrder() {}, repin() {}, adoptOrder() {} });
  state.mod = mod;
  state.context = context;
  state.finish = async (record = state.record) => {
    state.resolve({ code: 0, stdout: JSON.stringify({ t1: record }) });
    await new Promise(setImmediate);
  };
  return state;
}

for (const app of ["codex", "claude-code"]) {
  test(`${app} generic tab uses first-prompt collector`, async () => {
    const state = fixture(app);
    state.mod.scan();
    assert.ok(state.jobs[0].args.includes("--collect"));
    assert.ok(state.jobs[0].args.includes("t1"));
    assert.equal(state.runs.length, 0);
    await state.finish();
    assert.equal(state.tab.name, "tab naming fix");
    state.pane.title = "a later task";
    state.mod.scan();
    assert.equal(state.jobs.length, 1);
    assert.equal(state.runs.length, 1);
  });
}

for (const name of ["1", "orchestrator", "herdr", "[orc] herdr", "Codex", "[x] claude code"]) {
  test(`recovers placeholder ${name}`, async () => {
    const state = fixture();
    state.tab.name = name;
    state.mod.scan();
    await state.finish();
    assert.equal(state.tab.name, "tab naming fix");
  });
}

test("specific names survive scans and mod reloads exactly", () => {
  for (let i = 0; i < 2; i++) {
    const state = fixture();
    state.tab.name = "[acme8 api] Keep My Entire Custom Title";
    state.mod.scan();
    assert.equal(state.runs.length, 0);
    assert.equal(state.jobs.length, 0);
    assert.equal(state.tab.name, "[acme8 api] Keep My Entire Custom Title");
  }
});

test("ignores native task titles until first-prompt result exists", async () => {
  const state = fixture();
  state.pane.title = "later task | orchestrator";
  state.mod.scan();
  await state.finish(null);
  assert.equal(state.runs.length, 0);
  state.mod.scan();
  assert.equal(state.jobs.length, 2);
});

test("manual rename while collection runs wins", async () => {
  const state = fixture();
  state.mod.scan();
  state.tab.name = "[orc] manual title";
  await state.finish();
  assert.equal(state.runs.length, 0);
});

for (const field of ["pid", "created_ms", "terminal", "app", "session"]) {
  test(`rejects invalid record ${field}`, async () => {
    const state = fixture();
    state.mod.scan();
    await state.finish({ ...state.record, [field]: null });
    assert.equal(state.runs.length, 0);
  });
}

test("rejects a reused address or replaced process", async () => {
  for (const replace of [(state) => { state.terminal.created_ms = 200; }, (state) => { state.terminal.foreground.pid = 99; }]) {
    const state = fixture();
    state.mod.scan();
    replace(state);
    await state.finish();
    assert.equal(state.runs.length, 0);
  }
});

test("retries a failed rename", async () => {
  const state = fixture();
  state.fail = true;
  state.mod.scan();
  await state.finish();
  state.fail = false;
  state.mod.scan();
  await state.finish();
  assert.equal(state.runs.length, 1);
});

test("a worker tab gets the plain title: no prefix, whatever its folder", async () => {
  for (const folder of ["acme-api-3", "acme-web", "notes"]) {
    const state = fixture();
    state.pane.cwd = `/work/${folder}`;
    state.tab.name = folder;
    state.mod.scan();
    await state.finish();
    assert.equal(state.tab.name, "tab naming fix");
  }
});

test("a numbered folder name is a placeholder too; an old prefix is dropped on initial naming", async () => {
  for (const name of ["acme-api", "[acme3] herdr"]) {
    const state = fixture();
    state.pane.cwd = "/work/acme-api-3";
    state.tab.name = name;
    state.mod.scan();
    await state.finish();
    assert.equal(state.tab.name, "tab naming fix");
  }
});

test("remote tabs and app terminals are excluded", () => {
  const remote = fixture();
  remote.space.machine = "remote";
  remote.mod.scan();
  assert.equal(remote.jobs.length, 0);
  const app = fixture(null);
  app.mod.scan();
  assert.equal(app.jobs.length, 0);
});

for (const [app, blocks] of [["claude-code", true], [null, false]]) {
  test(`a first-prompt name ${blocks ? "duplicating a live agent tab title waits" : "matching an app tab title is set"} (unique agent tab titles)`, async () => {
    const state = fixture();
    state.space.tabs.push({ id: "other", name: "[api] tab naming fix", named: true, index: 2 });
    state.extra = [{ tab: "other", terminal: "t2", app, cwd: "/work/acme-api-1" }];
    state.mod.scan();
    await state.finish();
    assert.equal(state.tab.name, blocks ? "orchestrator" : "tab naming fix");
    if (!blocks) return;
    state.mod.scan();
    assert.equal(state.jobs.length, 1);
    state.extra = [];
    state.mod.scan();
    assert.equal(state.jobs.length, 2);
  });
}

test("two generic tabs with one first-prompt title in a batch: only one is named (unique agent tab titles)", async () => {
  const state = fixture();
  const second = { id: "tab2", name: "herdr", named: true, index: 2 };
  state.space.tabs.push(second);
  state.lazy = true; // Herdr shows a rename only after its next data change
  state.extra = [{ tab: "tab2", terminal: "t3", app: "codex", cwd: "/work/orchestrator", title: "orchestrator" }];
  state.mod.scan();
  state.resolve({ code: 0, stdout: JSON.stringify({ t1: state.record, t3: { ...state.record, terminal: "t3" } }) });
  await new Promise(setImmediate);
  assert.equal(state.runs.filter((r) => r.command === "tab.rename" && r.name === "tab naming fix").length, 1);
});

// SPACE PRIORITIES (references/sidebar.md): the kept order is the pinned spaces, then P1 ... P5, then the spaces with no
// priority; inside each group the dragged order, then A-Z.
test("keepSpaceOrder: pinned, then P1 ... P5, then no priority", () => {
  const store = { "herdr-spaces.pinned": { pin: "pinned" }, "herdr-spaces.priority": { a: { name: "a", p: 3 }, b: { name: "b", p: 1 }, z: { name: "z", p: 3 } } };
  let all = [["none", "[acme1] y"], ["a", "a"], ["pin", "pinned"], ["z", "z"], ["b", "b"]].map(([id, name], i) => ({ id, name, index: i + 1, tabs: [] }));
  const context = {
    View: class {}, console: { log() {} }, ...integration("/work/herdr", {}, "/work/orchestrator"), spaces: () => all, panes: () => [], agents: () => [],
    shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; }, exec: async () => ({ code: 1 }),
    run: (command, args) => {
      if (command !== "space.move") return;
      const s = all.find((x) => x.id === args.id);
      all = all.filter((x) => x !== s);
      all.splice(args.index - 1, 0, s);
      all.forEach((x, i) => { x.index = i + 1; });
    },
  };
  const strip = (file) => fs.readFileSync(file, "utf8").replace(/^import .*;.*$/gm, "").replace(/^export (default )?/gm, "");
  const source = [`${__dirname}/../terminal-icon.js`, `${__dirname}/../notices.js`, `${__dirname}/../responsive.js`, `${__dirname}/../tab-pins.js`, `${__dirname}/main.js`]
    .map(strip).join("\n").replace("export function nameFor", "function nameFor");
  vm.createContext(context);
  vm.runInContext(`${source}; globalThis.Mod = TabNamer;`, context);
  const mod = Object.create(context.Mod.prototype);
  mod.keepSpaceOrder();
  assert.deepEqual(all.map((s) => s.id), ["pin", "b", "a", "z", "none"]);
  assert.deepEqual(JSON.parse(JSON.stringify(store["herdr-spaces.priority"])), { a: { name: "a", p: 3 }, b: { name: "b", p: 1 }, z: { name: "z", p: 3 } });
});

// SPACE ACTIVITY ORDER (references/sidebar.md): inside each group below the pin divider the latest loading stop first,
// then the spaces with no stop in the dragged order / A-Z; the pinned group keeps its dragged order.
function orderFixture(store, list) {
  let all = list.map(([id, name], i) => ({ id, name, index: i + 1, tabs: [] }));
  const context = {
    View: class {}, console: { log() {} }, ...integration("/work/herdr", {}, "/work/orchestrator"), spaces: () => all, panes: () => [], agents: () => context.agentList, focused: () => null,
    shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; }, exec: async () => ({ code: 1 }), agentList: [],
    // import aliases of main.js (imports are stripped here)
    SPACE_ACTIVITY: "herdr-spaces.activity", SPACE_PRIORITY: "herdr-spaces.priority", SPACE_ORDER: "herdr-spaces.order", SPACE_PINS: "herdr-spaces.pinned",
    run: (command, args) => {
      if (command !== "space.move") return;
      const s = all.find((x) => x.id === args.id);
      all = all.filter((x) => x !== s);
      all.splice(args.index - 1, 0, s);
      all.forEach((x, i) => { x.index = i + 1; });
    },
  };
  const strip = (file) => fs.readFileSync(file, "utf8").replace(/^import .*;.*$/gm, "").replace(/^export (default )?/gm, "");
  const source = [`${__dirname}/../terminal-icon.js`, `${__dirname}/../notices.js`, `${__dirname}/../responsive.js`, `${__dirname}/../tab-pins.js`, `${__dirname}/main.js`]
    .map(strip).join("\n").replace("export function nameFor", "function nameFor");
  vm.createContext(context);
  vm.runInContext(`${source}; globalThis.Mod = TabNamer;`, context);
  return { mod: Object.create(context.Mod.prototype), ids: () => all.map((s) => s.id), context };
}

test("keepSpaceOrder: latest stop first inside each group below the pin divider", () => {
  const store = {
    "herdr-spaces.pinned": { p1: "p1", p2: "p2" },
    "herdr-spaces.priority": { a: { name: "a", p: 3 }, b: { name: "b", p: 3 }, c: { name: "c", p: 3 } },
    "herdr-spaces.order": [{ id: "p1", name: "p1", seen: Date.now() }, { id: "p2", name: "p2", seen: Date.now() }, { id: "a", name: "a", seen: Date.now() }, { id: "b", name: "b", seen: Date.now() }, { id: "c", name: "c", seen: Date.now() }],
    "herdr-spaces.activity": { p2: { name: "p2", at: 900 }, b: { name: "b", at: 100 }, c: { name: "c", at: 200 }, y: { name: "y", at: 50 } },
  };
  const f = orderFixture(store, [["x", "x"], ["y", "y"], ["a", "a"], ["b", "b"], ["c", "c"], ["p1", "p1"], ["p2", "p2"]]);
  f.mod.keepSpaceOrder();
  // pinned: dragged order (p2's stop ignored); P3: c (200), b (100), then a (no stop); no priority: y (stop), then x.
  assert.deepEqual(f.ids(), ["p1", "p2", "c", "b", "a", "y", "x"]);
});

test("keepSpaceOrder: a space loading now comes before the latest stop; pinned ones ignore it", () => {
  const store = {
    "herdr-spaces.pinned": { p1: "p1", p2: "p2" },
    "herdr-spaces.priority": { a: { name: "a", p: 3 }, b: { name: "b", p: 3 }, c: { name: "c", p: 3 } },
    "herdr-spaces.activity": { b: { name: "b", at: 100, seen: Date.now() }, c: { name: "c", at: 200, seen: Date.now() } },
  };
  const f = orderFixture(store, [["p1", "p1"], ["p2", "p2"], ["c", "c"], ["b", "b"], ["a", "a"], ["x", "x"], ["y", "y"]]);
  f.context.agentList = [
    { address: "t1", space: "a", status: "working", since: 50, app: "claude-code" }, // older start than c's stop: still first
    { address: "t2", space: "y", status: "working", since: 60, app: "codex" },
    { address: "t3", space: "p2", status: "working", since: 70, app: "claude-code" },
    { address: "t4", space: "x", status: "working", since: 80, app: "zsh" }, // not an agent app
  ];
  f.mod.keepSpaceOrder();
  assert.deepEqual(f.ids(), ["p1", "p2", "a", "c", "b", "y", "x"]);
});

test("alerts: an agent leaving working records a stop for its space; other changes do not", () => {
  const store = {};
  const f = orderFixture(store, [["s1", "one"], ["s2", "two"]]);
  const mod = f.mod;
  Object.assign(mod, {
    agentStatus: new Map([["t1", "working"], ["t2", "idle"]]), posted: new Set(), approvedNote: new Map(), plansOff: new Set(),
    autoPlans: false, approveRetry: new Set(), agentNotify() {}, notices() {}, pruneNotices() {}, prunePlansOff() {}, approveWaiting() {},
  });
  f.context.agentList = [
    { address: "t1", status: "done", app: "claude-code", space: "s1", space_name: "one", tab_name: "x" },
    { address: "t2", status: "working", app: "codex", space: "s2", space_name: "two", tab_name: "y" },
  ];
  mod.alerts();
  const map = JSON.parse(JSON.stringify(store["herdr-spaces.activity"]));
  assert.deepEqual(Object.keys(map), ["s1"]);
  assert.equal(map.s1.name, "one");
  assert.ok(map.s1.at > 0);
});

test("alerts: a space with no entry takes its agents' last state change once; a known space keeps its entry", () => {
  const store = { "herdr-spaces.activity": { s2: { name: "two", at: 500, seen: Date.now() } } };
  const f = orderFixture(store, [["s1", "one"], ["s2", "two"], ["s3", "three"]]);
  Object.assign(f.mod, {
    agentStatus: new Map(), posted: new Set(), approvedNote: new Map(), plansOff: new Set(),
    autoPlans: false, approveRetry: new Set(), agentNotify() {}, notices() {}, pruneNotices() {}, prunePlansOff() {}, approveWaiting() {},
  });
  f.context.agentList = [
    { address: "a1", status: "done", since: 300, app: "claude-code", space: "s1" },
    { address: "a2", status: "blocked", since: 400, app: "claude-code", space: "s1" },
    { address: "a3", status: "idle", since: 900, app: "codex", space: "s2" },
    { address: "a4", status: "working", since: 950, app: "codex", space: "s3" },
  ];
  f.mod.alerts();
  const map = JSON.parse(JSON.stringify(store["herdr-spaces.activity"]));
  assert.equal(map.s1.at, 400);
  assert.equal(map.s2.at, 500);
  assert.equal(map.s3, undefined);
  f.context.agentList[0].since = 1000; // seen agents are not seeded again
  delete store["herdr-spaces.activity"].s1;
  f.mod.alerts();
  assert.equal(store["herdr-spaces.activity"].s1, undefined);
});

// AUTO-APPROVE PLANS (references/system.md, TRIGGER): a block that follows another one between two ticks (its `since`
// changed) is a new block with its own check; the same block is checked once.
function blockFixture({ auto = true, off = [] } = {}) {
  const store = { "herdr-plans.auto": auto, "herdr-plans.off": off };
  const f = orderFixture(store, [["s1", "one"]]);
  const calls = [];
  Object.assign(f.mod, {
    agentStatus: new Map([["t1", "working"]]), posted: new Set(), approvedNote: new Set(), plansOff: new Set(off),
    autoPlans: auto, approveRetry: new Set(), agentNotify(address, args) { calls.push(args); }, notices() {}, pruneNotices() {}, prunePlansOff() {}, approveWaiting() {},
  });
  const tick = (status, since) => {
    f.context.agentList = [{ address: "t1", status, since, app: "claude-code", space: "s1", space_name: "one", tab_name: "x" }];
    f.mod.alerts();
  };
  return { ...f, calls, tick };
}

test("alerts: a second block between two ticks gets its own auto-approve check; an unchanged block does not", () => {
  const f = blockFixture();
  f.tick("blocked", 100);
  f.tick("blocked", 100);
  assert.equal(f.calls.length, 1);
  f.tick("blocked", 900);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls[1].includes("--auto-approve"));
  f.tick("blocked", 900);
  assert.equal(f.calls.length, 2);
});

test("alerts: a second block of a terminal in the off list, or with the switch off, is not auto-approved", () => {
  for (const f of [blockFixture({ off: ["t1"] }), blockFixture({ auto: false })]) {
    f.tick("blocked", 100);
    f.tick("blocked", 900);
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls.every((args) => !args.includes("--auto-approve")));
  }
});

test("alerts: blocks with no known time are one block", () => {
  const f = blockFixture();
  f.tick("blocked", null);
  f.tick("blocked", null);
  f.tick("blocked", 900);
  assert.equal(f.calls.length, 1);
});

test("agentNotify: a second block's call is dropped when that block is over by its turn", async () => {
  for (const [now, runs] of [[{ status: "blocked", since: 900 }, 2], [{ status: "working", since: 950 }, 1], [{ status: "blocked", since: 990 }, 1]]) {
    const f = blockFixture();
    delete f.mod.agentNotify; // the real one
    f.mod.alerting = new Map();
    f.mod.seenFocus = "";
    const jobs = [];
    f.context.exec = (command, args) => new Promise((resolve) => { jobs.push({ args, done: () => resolve({ code: 0, stdout: "", stderr: "" }) }); });
    f.tick("blocked", 100);
    await new Promise(setImmediate);
    f.tick("blocked", 900); // queued behind the first call
    await new Promise(setImmediate);
    assert.equal(jobs.length, 1);
    Object.assign(f.context.agentList[0], now);
    jobs[0].done();
    await new Promise(setImmediate);
    assert.equal(jobs.length, runs);
    jobs[1]?.done();
    await new Promise(setImmediate);
    assert.equal(f.mod.alerting.size, 0);
  }
});

test("agentNotify: auto-approve turned off while a call is queued: the call runs without --auto-approve", async () => {
  for (const change of [{ "herdr-plans.off": ["t1"] }, { "herdr-plans.auto": false }]) {
    const f = blockFixture();
    delete f.mod.agentNotify; // the real one
    f.mod.alerting = new Map();
    const jobs = [];
    f.context.exec = (command, args) => new Promise((resolve) => { jobs.push({ args, done: () => resolve({ code: 0, stdout: "", stderr: "" }) }); });
    f.tick("blocked", 100);
    await new Promise(setImmediate);
    f.tick("blocked", 900);
    for (const [key, value] of Object.entries(change)) f.context.setShared(key, value);
    jobs[0].done();
    await new Promise(setImmediate);
    assert.ok(jobs[0].args.includes("--auto-approve"));
    assert.equal(jobs.length, 2);
    assert.ok(!jobs[1].args.includes("--auto-approve"));
  }
});

// REVIEW DIALOG / QUESTIONS FEED / PANEL VIEWS (references/panels.md): the older commands of Cmd+Shift+R / E / F (PANEL KEYS) run herdr-tabs toggle-review /
// toggle-questions / toggle-feedbacks, which open the item in its view (contained or the dialog) and close it again (check-tabs.cjs).
test("PANEL KEYS: the older review / questions / feedbacks commands still go to herdr-tabs", () => {
  const main = fs.readFileSync(`${__dirname}/main.js`, "utf8");
  assert.match(main, /if \(c === "questions"\) run\("herdr-tabs\.toggle-questions"\);/);
  assert.match(main, /if \(c === "review"\) run\("herdr-tabs\.toggle-review"\);/);
  assert.match(main, /if \(c === "feedbacks"\) run\("herdr-tabs\.toggle-feedbacks"\);/);
  assert.doesNotMatch(main, /openReview|toggleQuestions/);
});

// QUESTION OWNERS (references/system.md, HELD CHILD NOTES): an agent whose parent is gone reports to its owner.
function adoptedFixture() {
  const f = orderFixture({}, [["s1", "[acme1] one"]]);
  const agent = { agent: true }, calls = [];
  f.context.checking = () => false;
  f.context.exec = async (_cmd, args) => { calls.push(args[1]); return f.answer ?? { code: 0, stdout: "sent" }; };
  const tick = async (...records) => {
    f.context.panes = () => records.map((r) => ({ pane: `p-${r.address}`, tab: "tab", terminal: r.address, cwd: r.cwd, program: agent }));
    f.context.spaces = () => [{ id: "s1", name: "[acme1] one", tabs: [{ id: "tab" }] }];
    f.context.terminals = () => records.map((r) => ({ state: "live", program: agent, ...r }));
    calls.length = 0;
    f.mod.adoptedStops(f.context.terminals());
    await new Promise(setImmediate);
    return [...calls];
  };
  return Object.assign(f, { tick });
}
const orc = { address: "o", status: "idle", cwd: "/work/orchestrator" };
const worker = (status, parent = "gone") => ({ address: "w", status, parent, cwd: "/work/repo" });

test("adoptedStops: the owner is told of a stop once; a live parent hears it from hc", async () => {
  const f = adoptedFixture();
  assert.deepEqual(await f.tick(orc, worker("working")), []);
  assert.deepEqual(await f.tick(orc, worker("done")), ["w"]);
  assert.deepEqual(await f.tick(orc, worker("done")), []);
  assert.deepEqual(await f.tick(orc, worker("idle")), []); // read, not a new stop
  const mine = adoptedFixture();
  await mine.tick(orc, worker("working", undefined));
  assert.deepEqual(await mine.tick(orc, { ...worker("done"), parent: undefined }), []); // the user's own agent
  const own = adoptedFixture();
  await own.tick(orc, worker("working", "o"));
  assert.deepEqual(await own.tick(orc, worker("done", "o")), []);
});

test("adoptedStops: a waiting agent is told to each new owner, also at the first tick; a run during a shutdown is tried again", async () => {
  const f = adoptedFixture();
  assert.deepEqual(await f.tick(worker("blocked")), []); // nobody: its question shows in the panel
  assert.deepEqual(await f.tick(orc, worker("blocked")), ["w"]);
  assert.deepEqual(await f.tick(orc, worker("blocked")), []);
  const g = adoptedFixture();
  g.answer = { code: 0, stdout: "skip: shutdown or restore" };
  assert.deepEqual(await g.tick(orc, worker("blocked")), ["w"]);
  assert.deepEqual(await g.tick(orc, worker("blocked")), []);
  g.mod.adoptedAgain.set("w", 1);
  assert.deepEqual(await g.tick(orc, worker("blocked")), ["w"]);
  const h = adoptedFixture();
  h.answer = { code: 1, stderr: "timeout" };
  await h.tick(orc, worker("working"));
  assert.deepEqual(await h.tick(orc, worker("done")), ["w"]);
  h.mod.adoptedAgain.set("w", 1);
  h.answer = { code: 0, stdout: "sent" };
  assert.deepEqual(await h.tick(orc, worker("done")), ["w"]); // a finished one too
  assert.deepEqual(await h.tick(orc, worker("done")), []);
});

// PERMANENT ORCHESTRATOR: agents() has no row for it (no pane); it tells the user only that it waits.
test("alerts: the permanent Orchestrator's dialog is told, its finished turns are not", () => {
  const f = blockFixture();
  const record = (status, since) => { f.context.terminals = () => [{ address: "t9", state: "live", status, status_ms: since, labels: { "herdr.overseer": "1" }, program: { name: "Claude Code", agent: true } }]; };
  record("working", 1); f.tick("working", 1);
  record("done", 2); f.tick("working", 1);
  assert.equal(f.calls.length, 0);
  record("blocked", 3); f.tick("working", 1);
  assert.equal(f.calls.length, 1);
  assert.deepEqual([f.calls[0][1], f.calls[0].includes("--orc"), f.calls[0].includes("--overseer")], ["t9", true, true]);
  assert.equal(f.calls[0][f.calls[0].indexOf("--where") + 1], "overseer");
});

test("Cmd+W: the permanent Orchestrator is in front with the keyboard, or while the Notes with it cover the tabs", () => {
  const store = {}, f = orderFixture(store, [["s1", "one"]]);
  let focus = "t1";
  f.context.focused = () => ({ space: "s1", terminal: focus });
  f.context.terminals = () => [];
  f.context.layout = () => null;
  assert.equal(f.mod.overseerInFront(), false); // none runs
  f.context.terminals = () => [{ address: "t9", state: "live", labels: { "herdr.overseer": "1" }, program: { name: "Claude Code", agent: true } }];
  assert.equal(f.mod.overseerInFront(), false);
  store["space-notes.dialog"] = { overlay: "o1", terminal: "t9" };
  assert.equal(f.mod.overseerInFront(), true);
  store["space-notes.dialog"] = null;
  store["herdr.responsive.panel"] = { id: "o2", child: "notes", terminal: "t9" };
  assert.equal(f.mod.overseerInFront(), true);
  store["herdr.responsive.panel"] = { id: "o3", child: "pr" };
  assert.equal(f.mod.overseerInFront(), false);
  focus = "t9";
  assert.equal(f.mod.overseerInFront(), false); // the Notes closed: Herdr may still name it as the focus
  f.context.layout = () => ({ id: "panel", children: [{ id: "panel-body", active: "notes", children: [] }] });
  assert.equal(f.mod.overseerInFront(), true);
});

// STALL PROBE (references/system.md): ticks of the 100 ms timer; each number is how late a tick comes. A write is one
// process; its lines are given without their time and the fields after the numbers.
function probeFixture() {
  const { mod, context } = fixture(), writes = [];
  let now = Date.parse("2026-11-13T12:00:00Z"), visible = true;
  Object.assign(context, {
    Date: class extends Date { constructor(at = now) { super(at); } static now() { return now; } },
    window: () => ({ visible }), focused: () => ({ terminal: "t1" }), agents: () => [{ status: "working" }], layout: () => null, home: () => "/h",
    exec: async (_command, args) => { writes.push(args[3].split("\n")); return { code: 0 }; },
  });
  Object.assign(mod, { quietOpen: [], tickAt: now, lagHidden: false, load: null, lateRun: null });
  return {
    mod, show: (value) => { visible = value; },
    tick: (...lates) => { for (const late of lates) { now += 100 + late; mod.probe(); } },
    raw: () => writes.splice(0),
    writes: () => writes.splice(0).map((lines) => lines.map((line) => /^\S+Z (.*) focus=t1 working=1 panel=/.exec(line)[1])),
  };
}
const times = (n, ...lates) => Array.from({ length: n }, () => lates).flat();

test("stall probe: a stall is one line, written after the second on-time tick; a short run goes to the file together", () => {
  const f = probeFixture();
  f.tick(0, 250, 0);
  assert.deepEqual(f.writes(), []);
  f.tick(0);
  assert.deepEqual(f.writes(), [["late=250"]]);
  f.tick(...times(20, 5));
  assert.deepEqual(f.writes(), []);
  f.tick(...times(9, 120), 0, 0);
  const [lines, ...more] = f.raw();
  assert.deepEqual(more, []);
  assert.equal(lines.length, 9);
  assert.equal(Date.parse(lines[8].split(" ")[0]) - Date.parse(lines[0].split(" ")[0]), 8 * 220, "each line keeps its own time");
});

test("stall probe: ten late ticks or more are slowed timers: one slow line at the end, no stall and no load lines", () => {
  const f = probeFixture();
  f.tick(...times(40, 300, 0, 400));
  assert.deepEqual(f.writes(), []);
  f.tick(0, 0);
  assert.deepEqual(f.writes(), [["slow held=28000 ticks=80 max=400"]]);
  f.tick(150, 0, 0);
  assert.deepEqual(f.writes(), [["late=150"]], "the next stall counts again");
});

test("stall probe: a freeze mark is written at once, after the lines that wait", () => {
  const f = probeFixture();
  f.mod.freezeMark();
  assert.deepEqual(f.writes(), [["mark"]]);
  f.tick(600, 200);
  f.mod.freezeMark();
  assert.deepEqual(f.writes(), [["late=600", "late=200", "mark"]]);
  f.tick(...times(12, 200));
  f.mod.freezeMark();
  assert.deepEqual(f.writes(), [["mark", "slow held=2400 ticks=12 max=200"]]);
  f.tick(0, 0, 0);
  assert.deepEqual(f.writes(), []);
});

test("stall probe: late ticks of a window that is not shown and the first one after it are dropped", () => {
  const f = probeFixture();
  f.tick(300);
  f.show(false);
  f.tick(...times(20, 900));
  assert.deepEqual(f.writes(), [["late=300"]], "a stall before it stays");
  f.show(true);
  f.tick(900, 0, 0);
  assert.deepEqual(f.writes(), []);
});

test("stall probe: short holds of a 10 s span that add up to 0.5 s are one load line", () => {
  const f = probeFixture();
  f.tick(...times(80, 30));
  assert.deepEqual(f.writes(), [["load held=2340 ticks=78 max=30"]]);
  f.tick(...times(100, 5));
  assert.deepEqual(f.writes(), []);
});
