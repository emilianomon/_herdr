const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { integration } = require("../integration-fixture.cjs");

const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import .*;.*$/gm, "").replace(/^export (default )?/gm, "");
const SOURCE = new vm.Script(`${["../responsive.js", "../terminal-icon.js", "../notices.js", "../tab-pins.js", "main.js"].map(strip).join("\n")}\nglobalThis.Mod = TabNamer;`);
const plain = (value) => JSON.parse(JSON.stringify(value ?? null));
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(setImmediate); };
const until = async (done) => {
  for (let i = 0; !done(); i++) {
    assert.ok(i < 2000, "waited too long");
    await new Promise((next) => setTimeout(next, 2));
  }
};
const OFF = "herdr-plans.off", PRIORITY = "herdr-spaces.priority";

function namer(over = {}) {
  const m = { shared: {}, writes: [], runs: [], logs: [], toasts: [], panes: [], focus: null, live: ["t1", "t2"] };
  m.spaces = [{ id: "s1", name: "one", index: 1, active: true, tabs: [] }, { id: "s2", name: "two", index: 2, tabs: [] }];
  m.context = vm.createContext({
    View: class {}, ...integration("/work/herdr", {}, "/work/orchestrator"),
    PINS: "herdr-tabs.pinned", SPACE_PINS: "herdr-spaces.pinned", SPACE_ORDER: "herdr-spaces.order", SPACE_PRIORITY: PRIORITY, SPACE_ACTIVITY: "herdr-spaces.activity",
    console: { log: (text) => m.logs.push(text) },
    shared: (key) => m.shared[key] ?? null,
    setShared: (key, value) => { m.shared[key] = plain(value); m.writes.push([key, plain(value)]); },
    spaces: () => m.spaces, panes: () => m.panes, agents: () => [], focused: () => m.focus,
    terminals: () => m.live.map((address) => ({ address, state: "live" })),
    window: () => ({ visible: true }), layout: () => null, checking: () => false, notify: (toast) => m.toasts.push(plain(toast)),
    run: (command, args) => { m.runs.push([command, plain(args)]); m.onRun?.(command); },
    ...over,
  });
  SOURCE.runInContext(m.context);
  m.mod = Object.create(m.context.Mod.prototype);
  return m;
}

// The app's own file and process calls on a real folder.
function folders(t, over = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-requests-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const app = `${home}/.config/herdr-app`, data = `${app}/data/tab-namer`;
  const started = [];
  const failed = (what, file, e) => { throw new Error(`cannot ${what} \`${file}\`: ${e.code === "ENOENT" ? "No such file or directory (os error 2)" : e.code}`); };
  const m = namer({
    home: () => home,
    exec: (command, args) => new Promise((resolve) => {
      started.push(command);
      execFile(command, args, (e, stdout, stderr) => resolve({ code: e ? e.code || 1 : 0, stdout, stderr }));
    }),
    readTextFile: async (file) => {
      const text = await fs.promises.readFile(file, "utf8").catch((e) => { if (e.code === "ENOENT") return null; throw e; });
      m.onRead?.(file);
      return text;
    },
    writeTextFile: async (file, text) => { await fs.promises.writeFile(file, text, { flag: "wx" }); return null; },
    readdir: (folder) => fs.promises.readdir(folder).catch((e) => failed("list", folder, e)),
    unlink: (file) => fs.promises.unlink(file).catch((e) => failed("remove", file, e)),
    ...over,
  });
  const ask = (kind, name, text = "", minutes = 0) => {
    const file = path.join(data, kind, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    if (minutes) fs.utimesSync(file, new Date(Date.now() - minutes * 60000), new Date(Date.now() - minutes * 60000));
  };
  const left = (kind) => { try { return fs.readdirSync(path.join(data, kind)).sort(); } catch { return []; } };
  const save = () => { fs.mkdirSync(app, { recursive: true }); fs.writeFileSync(`${app}/shared.json`, JSON.stringify(m.shared)); };
  const answer = (id) => { try { return fs.readFileSync(`${data}/quiet/${id}.out.json`, "utf8"); } catch { return ""; } };
  return Object.assign(m, { home, data, started, ask, left, save, answer });
}

test("plans-off: the terminal goes into the list at once, its request only once shared.json holds it", async (t) => {
  const f = folders(t);
  f.shared[OFF] = ["t2"];
  f.save();
  f.ask("plans-off", "t1", "off\n");
  await f.mod.adoptPlans();
  assert.deepEqual(f.writes, [[OFF, ["t2", "t1"]]]);
  assert.deepEqual(f.left("plans-off"), ["t1"]);
  await f.mod.adoptPlans();
  assert.deepEqual(f.left("plans-off"), ["t1"]);
  f.save();
  await f.mod.adoptPlans();
  assert.deepEqual(f.left("plans-off"), []);
  assert.equal(f.writes.length, 1);
});

test("plans-off: a request waits a minute for its terminal; one of a live terminal is never dropped", async (t) => {
  const f = folders(t);
  f.ask("plans-off", "t8");
  f.ask("plans-off", "t9", "", 2);
  f.ask("plans-off", "t1", "", 2);
  await f.mod.adoptPlans();
  assert.deepEqual(f.left("plans-off"), ["t1", "t8"]);
  assert.deepEqual(f.shared[OFF], ["t1"]);
  f.live.push("t8");
  await f.mod.adoptPlans();
  assert.deepEqual(f.shared[OFF], ["t1", "t8"]);
});

test("plans-on: the terminal leaves the list and its request goes in the same look", async (t) => {
  const f = folders(t);
  f.shared[OFF] = ["t1", "t2"];
  f.ask("plans-on", "t1", "on\n");
  await f.mod.adoptPlans();
  assert.deepEqual(f.writes, [[OFF, ["t2"]]]);
  assert.deepEqual(f.left("plans-on"), []);
  f.ask("plans-on", "t1", "on\n");
  await f.mod.adoptPlans();
  assert.equal(f.writes.length, 1, "already on: nothing to write");
  assert.deepEqual(f.left("plans-on"), []);
});

test("plans-on: a request without its terminal goes after a minute", async (t) => {
  const f = folders(t);
  f.ask("plans-on", "t8");
  f.ask("plans-on", "t9", "", 2);
  await f.mod.adoptPlans();
  assert.deepEqual(f.left("plans-on"), ["t8"]);
  assert.deepEqual(f.writes, []);
  f.ask("plans-off", "t8");
  await f.mod.adoptPlans();
  assert.deepEqual([f.left("plans-off"), f.left("plans-on")], [["t8"], []], "a plans-off for it waits: gone at once");
});

test("plans-off and plans-on for one terminal: off while it is not saved, on once it is", async (t) => {
  const f = folders(t);
  f.ask("plans-off", "t1");
  f.ask("plans-on", "t1");
  await f.mod.adoptPlans();
  assert.deepEqual(f.shared[OFF], ["t1"]);
  assert.deepEqual([f.left("plans-off"), f.left("plans-on")], [["t1"], []]);
  f.save();
  f.ask("plans-on", "t1");
  await f.mod.adoptPlans();
  assert.deepEqual(f.shared[OFF], []);
  assert.deepEqual([f.left("plans-off"), f.left("plans-on")], [[], []]);
});

test("off comes before on, and a second look waits for the first", async (t) => {
  const f = folders(t);
  f.shared[OFF] = ["t2"];
  f.ask("plans-off", "t1");
  f.ask("plans-on", "t2");
  await Promise.all([f.mod.adoptPlans(), f.mod.adoptPlans(), f.mod.adoptPlans()]);
  assert.deepEqual(f.writes, [[OFF, ["t2", "t1"]], [OFF, ["t1"]]]);
  await f.mod.adoptPlans();
  assert.equal(f.writes.length, 2);
});

test("no terminal is listed yet, or Herdr cannot answer: every plan request waits", async (t) => {
  for (const change of [(f) => { f.live = []; }, (f) => { f.context.terminals = () => { throw new Error("not ready"); }; }]) {
    const f = folders(t);
    f.shared[OFF] = ["t2"];
    f.ask("plans-off", "t1", "", 5);
    f.ask("plans-on", "t2", "", 5);
    change(f);
    await f.mod.adoptPlans();
    assert.deepEqual(f.writes, []);
    assert.deepEqual([f.left("plans-off"), f.left("plans-on")], [["t1"], ["t2"]]);
  }
});

test("only terminal addresses count as plan requests; other files stay", async (t) => {
  const f = folders(t);
  for (const name of [".tmp12-t1", "T4", "t1 x", "x"]) {
    f.ask("plans-off", name, "", 5);
    f.ask("plans-on", name, "", 5);
  }
  await f.mod.adoptPlans();
  assert.deepEqual(f.writes, []);
  assert.equal(f.left("plans-off").length + f.left("plans-on").length, 8);
});

test("space-priority: 1 to 5 and none are applied and their requests go; any other text goes without effect", async (t) => {
  const f = folders(t);
  f.shared[PRIORITY] = { s2: { name: "two", p: 4 } };
  f.ask("space-priority", "s1", "3\n");
  f.ask("space-priority", "s2", "none\n");
  await f.mod.adoptSpacePriorities();
  assert.deepEqual(f.shared[PRIORITY], { s1: { name: "one", p: 3 } });
  assert.deepEqual(f.left("space-priority"), []);
  assert.deepEqual(f.logs.splice(0), ["tab-namer: space one priority P3 (space-priority.py)", "tab-namer: space two priority cleared (space-priority.py)"]);
  f.ask("space-priority", "s1", "9\n");
  f.ask("space-priority", "s2", "1\n");
  await f.mod.adoptSpacePriorities();
  assert.deepEqual(f.shared[PRIORITY], { s1: { name: "one", p: 3 }, s2: { name: "two", p: 1 } });
  assert.deepEqual([f.left("space-priority"), f.logs], [[], ["tab-namer: space two priority P1 (space-priority.py)"]]);
});

test("space-priority: a request waits a minute for its space; a space of another machine is none", async (t) => {
  const f = folders(t);
  f.spaces.push({ id: "s3", name: "far", index: 3, machine: "m1", tabs: [] });
  f.ask("space-priority", "s-8", "1");
  f.ask("space-priority", "s-9", "1", 2);
  f.ask("space-priority", "s3", "1", 2);
  f.ask("space-priority", ".tmp1-s1", "1", 2);
  await f.mod.adoptSpacePriorities();
  assert.deepEqual(f.left("space-priority"), [".tmp1-s1", "s-8"]);
  assert.deepEqual(f.writes, []);
});

test("space-priority: a newer request written meanwhile is kept for the next look", async (t) => {
  const f = folders(t);
  f.ask("space-priority", "s1", "2");
  f.onRead = () => { f.onRead = null; f.ask("space-priority", "s1", "5"); };
  await Promise.all([f.mod.adoptSpacePriorities(), f.mod.adoptSpacePriorities()]);
  assert.deepEqual(f.shared[PRIORITY], { s1: { name: "one", p: 2 } });
  assert.deepEqual(f.left("space-priority"), ["s1"]);
  await f.mod.adoptSpacePriorities();
  assert.deepEqual(f.shared[PRIORITY], { s1: { name: "one", p: 5 } });
  assert.deepEqual(f.left("space-priority"), []);
});

test("space-priority: a request that cannot be read waits, the others are applied", async (t) => {
  const f = folders(t);
  f.ask("space-priority", "s1", "1");
  f.ask("space-priority", "s2", "2");
  const read = f.context.readTextFile;
  f.context.readTextFile = (file) => (file.endsWith("/s1") ? Promise.reject(new Error("no rights")) : read(file));
  await f.mod.adoptSpacePriorities();
  assert.deepEqual(f.shared[PRIORITY], { s2: { name: "two", p: 2 } });
  assert.deepEqual(f.left("space-priority"), ["s1"]);
});

test("no request folder yet: no write, no log, no error", async (t) => {
  const f = folders(t);
  await f.mod.adoptPlans();
  await f.mod.adoptSpacePriorities();
  await f.mod.quiet();
  assert.deepEqual([f.writes, f.logs], [[], []]);
});

test("a restore's pins and space order are taken once; a broken file goes too", async (t) => {
  const f = folders(t);
  f.spaces[0].tabs = [{ id: "tab1" }];
  f.shared["herdr-tabs.pinned"] = { tab0: "s1" };
  f.ask("", "repin.json", JSON.stringify({ tab1: "s1", gone: "s2" }));
  f.ask("", "space-order.json", JSON.stringify({ names: ["two", "one"] }));
  f.mod.repin();
  f.mod.adoptOrder();
  await until(() => !f.left("").length);
  assert.deepEqual(f.shared["herdr-tabs.pinned"], { tab0: "s1", tab1: "s1" });
  assert.deepEqual(f.shared["herdr-spaces.order"].map((e) => e.name), ["two", "one"]);
  assert.deepEqual([...f.logs].sort(), ["tab-namer: re-pinned 1 tab(s) after a restore", "tab-namer: space order taken from the restore (2)"]);
  const writes = f.writes.length;
  f.ask("", "repin.json", "{");
  f.ask("", "space-order.json", "{");
  await settle();
  f.mod.repin();
  f.mod.adoptOrder();
  await until(() => !f.left("").length);
  assert.equal(f.writes.length, writes);
  assert.deepEqual(f.logs.slice(2).sort(), ["tab-namer: re-pinned 0 tab(s) after a restore", "tab-namer: space order kept"]);
});

test("the plans-off list loses the terminals that ended, never while the list of terminals is empty", () => {
  const m = namer(), live = new Set(["t1"]);
  const all = [{ address: "t1", state: "live" }, { address: "t2" }, { address: "t3", state: "ended" }, {}, null];
  const prune = (...args) => { m.mod.prunePlansOff(...args); return m.writes.splice(0); };
  assert.deepEqual(prune(live, new Set(["t1", "t2", "t3", "t4"]), all), [[OFF, ["t1", "t2"]]]);
  assert.deepEqual(prune(live, new Set(["t1", "t2"]), all), []);
  assert.deepEqual([prune(live, new Set(["t4"]), []), prune(live, new Set(["t4"]), null), prune(new Set(), new Set(["t4"]), all)], [[], [], []]);
});

test("a scan looks at every request folder, moves a pin to the new id of its space and drops the pins of closed tabs", async (t) => {
  const f = folders(t);
  f.spaces.push({ id: "s3", name: "UP", index: 3, tabs: [] });
  f.shared["herdr-spaces.pinned"] = { old: "one", s2: "two" };
  f.spaces[0].tabs = [{ id: "tab1", name: "a tab", named: true, index: 1 }];
  f.shared["herdr-tabs.pinned"] = { tab1: "s1", gone: "s1" };
  f.ask("plans-off", "t1");
  f.ask("space-priority", "s2", "2");
  f.ask("", "repin.json", "{}");
  f.ask("", "space-order.json", "{}");
  Object.assign(f.mod, { asked: {}, moved: {}, spaceOrder: "" });
  f.mod.scan();
  await until(() => !f.left("space-priority").length && f.shared[OFF] && f.left("").length === 2);
  assert.deepEqual(f.shared["herdr-tabs.pinned"], { tab1: "s1" });
  assert.deepEqual(f.shared["herdr-spaces.pinned"], { s1: "one", s2: "two" });
  assert.deepEqual([f.runs, f.logs[0]], [[["space.rename", { id: "s3", name: "up" }]], "tab-namer: UP -> up"]);
  assert.deepEqual(f.shared[OFF], ["t1"]);
  assert.deepEqual(f.shared[PRIORITY], { s2: { name: "two", p: 2 } });
});

test("a scan starts no process, also for requests it can answer, and reads the spaces twice", async (t) => {
  const f = folders(t);
  let reads = 0;
  f.context.spaces = () => { reads++; return f.spaces; };
  Object.assign(f.mod, { asked: {}, moved: {}, spaceOrder: "s1,s2" });
  for (const made of [false, true]) {
    if (made) for (const kind of ["plans-off", "plans-on", "space-priority"]) fs.mkdirSync(path.join(f.data, kind), { recursive: true });
    reads = 0;
    f.mod.scan();
    await until(() => !f.mod.running.size);
    assert.deepEqual([reads, f.started, f.logs], [2, [], []]);
  }
  f.ask("plans-on", "t1");
  f.ask("space-priority", "s1", "3");
  await f.mod.adoptPlans();
  await f.mod.adoptSpacePriorities();
  assert.deepEqual([f.left("plans-on"), f.left("space-priority"), f.started], [[], [], []]);
});

const REFUSED = {
  "linked to a place outside the home": (file) => { throw new TypeError(`\`${file}\` is outside every granted read root; add its directory to capabilities.fs.read in the manifest`); },
  "the app cannot open": async (file) => { throw new Error(`cannot list \`${file}\`: Too many open files (os error 24)`); },
};
for (const [what, refused] of Object.entries(REFUSED)) test(`a data folder ${what}: every request still works`, async (t) => {
  const f = folders(t, { readdir: refused, unlink: refused });
  f.shared[OFF] = ["t2"];
  f.ask("plans-off", "t1");
  f.ask("plans-off", "t9", "", 2);
  f.ask("plans-on", "t1");
  f.ask("plans-on", "t2");
  f.ask("space-priority", "s1", "3");
  f.ask("", "repin.json", "{}");
  f.ask("quiet", "abc.json", JSON.stringify({ id: "abc", command: "tab.new" }));
  f.mod.quietOpen = [];
  await f.mod.adoptPlans();
  await f.mod.adoptSpacePriorities();
  await f.mod.quiet();
  f.mod.repin();
  await until(() => !f.left("").includes("repin.json") && !f.left("quiet").length);
  assert.deepEqual([f.shared[OFF], f.shared[PRIORITY], f.runs[0]], [["t1"], { s1: { name: "one", p: 3 } }, ["tab.new", {}]]);
  assert.deepEqual(["plans-off", "plans-on", "space-priority"].map(f.left), [["t1"], [], []]);
});

test("quiet open: the command runs, the focus goes back in the same step, the answer names what is new", async (t) => {
  const f = folders(t);
  f.focus = { space: "s1", tab: "tab1", pane: "p1", terminal: "t1" };
  f.spaces[0].tabs = [{ id: "tab1" }];
  f.mod.quietOpen = [];
  f.onRun = (command) => {
    if (command !== "tab.new") return;
    f.spaces[0].tabs.push({ id: "tab2" });
    f.panes.push({ pane: "p2", tab: "tab2", terminal: "t7" });
  };
  f.ask("quiet", "abc.json", JSON.stringify({ id: "abc", command: "tab.new", args: { space: "s1" } }));
  f.ask("quiet", "0.txt", "");
  f.ask("quiet", "old.out.json", "{}");
  f.ask("quiet", "bad.json", "{");
  f.ask("quiet", "no.json", JSON.stringify({ id: "no", command: "tab.close" }));
  await f.mod.quiet();
  assert.deepEqual(f.runs, [["tab.new", { space: "s1" }], ["space.select", { id: "s1" }], ["tab.select", { id: "tab1" }], ["pane.focus", { pane: "p1" }]]);
  await until(() => f.left("quiet").length === 3 && f.answer("abc"));
  assert.deepEqual(f.left("quiet"), ["0.txt", "abc.out.json", "old.out.json"]);
  assert.deepEqual(JSON.parse(f.answer("abc")), { ok: true, tab: "tab2", pane: "p2", terminal: "t7" });
});

test("quiet open: a command that fails answers with its error", async (t) => {
  const f = folders(t);
  f.mod.quietOpen = [];
  f.onRun = () => { throw new Error("no such space"); };
  f.ask("quiet", "abc.json", JSON.stringify({ id: "abc", command: "space.new" }));
  await f.mod.quiet();
  await until(() => f.answer("abc"));
  assert.deepEqual(JSON.parse(f.answer("abc")), { error: "no such space" });
  assert.deepEqual(f.mod.quietOpen, []);
});

// Key commands ("tab-namer.<command>"): what each one does, in the order they come.
const CLOSES = ["closeTab", "closeTabNow", "closePane", "closePaneNow", "closeSpaceNow"];
function keys(over = {}) {
  const waiting = [], timers = [];
  const m = namer({
    exec: (command, args, options) => {
      m.execs.push([command, ...plain(args)]);
      m.options.push([path.basename(command), plain(options)]);
      return Promise.resolve(m.answer?.(command, args)).then((answer) => answer ?? { code: 0, stdout: "", stderr: "" });
    },
    home: () => "/h", readTextFile: async () => null, readdir: async () => [], unlink: async () => {},
    nextCommand: () => new Promise((resolve) => waiting.push(resolve)),
    models: async () => m.models, orchestratorAgent: (found) => ({ launcher: found?.launcher ?? "herdr-claude" }),
    fps_monitor_visible: () => m.fps, show_fps_monitor: () => { m.fps = true; }, hide_fps_monitor: () => { m.fps = false; },
    ...over,
  });
  Object.assign(m, { execs: [], options: [], calls: [], waiting, timers, fps: false, models: { launcher: "herdr-codex" } });
  for (const name of CLOSES) m.context[name] = (...args) => { m.calls.push([name, ...plain(args)]); if (m.closeFails) throw new Error("gone"); };
  m.context.openNotice = (_run, _panes, item) => { m.calls.push(["openNotice", item.terminal]); if (m.closeFails) throw new Error("gone"); };
  m.spaces = [{ id: "s1", name: "one", index: 1, active: true, tabs: [{ id: "tab1", panes: 1 }, { id: "tab2", panes: 2, active: true }] }];
  m.panes = [{ pane: "p1", tab: "tab1", terminal: "t1" }, { pane: "p2", tab: "tab2", terminal: "t2" }];
  m.focus = { space: "s1", tab: "tab2", pane: "p2", terminal: "t2" };
  m.mod = new m.context.Mod();
  m.mod.init({}, { timer: { every: (ms, fn) => timers.push([ms, fn]) }, spawn: (fn) => { fn(); } });
  m.mod.history = ["tab2", "tab1"];
  m.send = async (command) => { waiting.shift()(command); await settle(); };
  m.took = async (command) => {
    const before = [m.calls.length, m.runs.length];
    await m.send(command);
    return [...m.calls.slice(before[0]), ...m.runs.slice(before[1])];
  };
  return m;
}
const H = ["tab2", "tab1"];

test("each command does its own work and nothing else", async () => {
  const m = keys();
  const does = (name) => () => { m.calls.push([name]); };
  Object.assign(m.mod, { closed: does("closed"), quiet: async () => does("quiet")(), switcher: does("switcher"), freezeMark: does("mark") });
  m.context.show_fps_monitor = does("fps");
  m.shared["herdr-notices.list"] = [{ terminal: "t2", title: "Finished" }];
  const work = {
    "reopen-closed": "closed", "close-pinned-p2": "closeTabNow", "close-orc-pane-p2": "closePaneNow", "close-space-p2": "closeSpaceNow",
    "orc-tab": "space.new", "close-tab": "closePane", "close-shown": "closeTab", "close-pane": "closePane", quiet: "quiet",
    "last-tab": "switcher", "prev-tab": "switcher", "freeze-mark": "mark", questions: "herdr-tabs.toggle-questions",
    review: "herdr-tabs.toggle-review", feedbacks: "herdr-tabs.toggle-feedbacks", fps: "fps", "next-notice": "openNotice",
  };
  for (const [command, only] of Object.entries(work)) assert.deepEqual((await m.took(command)).map(([name]) => name), [only], command);
  assert.deepEqual(m.logs, []);
});

test("the OK of a confirm closes exactly what it asked for; a pane that is gone closes nothing", async () => {
  const m = keys();
  assert.deepEqual(await m.took("close-pinned-tab9"), [["closeTabNow", "tab9", H]]);
  assert.deepEqual(await m.took("close-space-s-1"), [["closeSpaceNow", "s-1"]]);
  assert.deepEqual(await m.took("close-orc-pane-p2"), [["closePaneNow", "p2", H]]);
  assert.deepEqual(await m.took("close-orc-pane-p9"), []);
});

test("Cmd+W closes the focused pane of a split tab, else the tab; an alias view only goes back", async () => {
  const m = keys();
  assert.deepEqual(await m.took("close-tab"), [["closePane", "p2", H]]);
  m.focus = { space: "s1", tab: "tab1", pane: "p1" };
  assert.deepEqual(await m.took("close-tab"), []);
  m.shared["herdr-tabs.alias"] = { space: "s2" };
  m.focus = null;
  assert.deepEqual([await m.took("close-tab"), m.logs], [[], []]);
  m.focus = { space: "s1", tab: "tab2", pane: "p2" };
  m.shared["herdr-tabs.alias"] = null;
  m.spaces[0].tabs[1].panes = 1;
  assert.deepEqual(await m.took("close-tab"), [["closeTab", "tab2", H]]);
  m.shared["herdr-tabs.alias"] = { space: "s2" };
  assert.deepEqual(await m.took("close-tab"), [["closeTab", "tab2", H]]);
  m.shared["herdr-tabs.alias"] = { space: "s1" };
  assert.deepEqual(await m.took("close-tab"), [["herdr-tabs.dismiss-alias", null]]);
  m.shared["herdr-tabs.alias"] = null;
  m.focus = null;
  assert.deepEqual(await m.took("close-tab"), [["herdr-tabs.dismiss-alias", null]]);
  m.focus = { space: "s1" };
  m.spaces[0].active = false;
  assert.deepEqual([await m.took("close-tab"), m.logs], [[], []]);
});

test("Cmd+Shift+W closes the focused pane; an alias view only goes back", async () => {
  const m = keys();
  assert.deepEqual(await m.took("close-pane"), [["closePane", "p2", H]]);
  m.shared["herdr-tabs.alias"] = { space: "s1" };
  assert.deepEqual(await m.took("close-pane"), [["herdr-tabs.dismiss-alias", null]]);
  m.focus = null;
  assert.deepEqual(await m.took("close-pane"), [["pane.close", null]]);
  m.shared["herdr-tabs.alias"] = null;
  assert.deepEqual([await m.took("close-pane"), m.logs], [[["pane.close", null]], []]);
});

test("the permanent Orchestrator in front: Cmd+W and Cmd+Shift+W close nothing, the X still closes its tab", async () => {
  const m = keys();
  m.mod.overseerInFront = () => true;
  assert.deepEqual(await m.took("close-tab"), []);
  assert.deepEqual(await m.took("close-pane"), []);
  assert.deepEqual(await m.took("close-shown"), [["closeTab", "tab2", H]]);
  m.spaces[0].active = false;
  assert.deepEqual([await m.took("close-shown"), m.logs], [[], []]);
});

test("Ctrl+Tab and Ctrl+Shift+Tab: the switcher, or the alias view's own history", async () => {
  const m = keys(), steps = [];
  m.mod.switcher = (step) => steps.push(step);
  assert.deepEqual([await m.took("last-tab"), await m.took("prev-tab"), steps], [[], [], [1, -1]]);
  m.shared["herdr-tabs.alias"] = { space: "s1" };
  assert.deepEqual(await m.took("last-tab"), [["herdr-tabs.history-next", null]]);
  assert.deepEqual(await m.took("prev-tab"), [["herdr-tabs.history-prev", null]]);
  assert.equal(steps.length, 2);
});

test("Cmd+Shift+N walks the notices in the shown order and keeps them, also when one cannot be opened", async () => {
  const m = keys(), list = ["t2", "t3", "t4"].map((terminal) => ({ terminal, title: "Answer needed" }));
  m.shared["herdr-notices.sort"] = "newest";
  m.shared["herdr-notices.list"] = list;
  assert.deepEqual(await m.took("next-notice"), [["openNotice", "t4"]]);
  m.closeFails = true;
  assert.deepEqual(await m.took("next-notice"), [["openNotice", "t3"]]);
  m.closeFails = false;
  assert.deepEqual(await m.took("next-notice"), [["openNotice", "t4"]]); // t2 has the focus: over the top again
  assert.equal(m.shared["herdr-notices.list"], list);
  assert.deepEqual(m.logs, ["tab-namer: next-notice failed: Error: gone"]);
  m.shared["herdr-notices.list"] = [];
  assert.deepEqual(await m.took("next-notice"), []);
});

// REVIEW DIALOG / QUESTIONS FEED / PANEL VIEWS (references/panels.md): the older commands of Cmd+Shift+R / E / F (PANEL KEYS) run herdr-tabs toggle-review /
// toggle-questions / toggle-feedbacks, which open the item in its view (contained or the dialog) and close it again (check-tabs.cjs).
test("an older keys file: Questions, Review and Feedbacks go on to the tab bar", async () => {
  const m = keys();
  for (const name of ["questions", "review", "feedbacks"]) assert.deepEqual(await m.took(name), [[`herdr-tabs.toggle-${name}`, null]]);
  for (const name of ["unknown", "close-pinned", "close-pinned-", "close-orc-pane", "close-space"]) assert.deepEqual(await m.took(name), [], name);
});

test("Cmd+Shift+T, the freeze mark and the frame counter", async () => {
  const m = keys();
  let marks = 0;
  m.mod.freezeMark = () => marks++;
  await m.send("reopen-closed");
  assert.deepEqual(m.execs.filter((e) => e[0] === "/bin/sh").map((e) => e.slice(-2)), [["/work/herdr/bin/closed.py", "reopen"]]);
  await m.send("freeze-mark");
  assert.equal(marks, 1);
  await m.send("fps");
  assert.equal(m.fps, true);
  await m.send("fps");
  assert.equal(m.fps, false);
});

test("a new Orchestrator tab: in its space, with the launcher of models.json, or the plain one while that cannot be read", async () => {
  const m = keys();
  m.spaces.push({ id: "s2", name: "orchestrator", index: 2, tabs: [] });
  const tab = (launcher) => ["tab.new", { space: "s2", folder: "/work/orchestrator", argv: [launcher] }];
  assert.deepEqual(await m.took("orc-tab"), [["space.select", { id: "s2" }], tab("herdr-codex")]);
  m.context.models = async () => { throw new Error("no file"); };
  assert.deepEqual(await m.took("orc-tab"), [["space.select", { id: "s2" }], tab("herdr-claude")]);
  assert.match(m.logs.at(-1), /^tab-namer: models\.json: Error: no file$/);
  m.spaces.pop();
  assert.deepEqual(await m.took("orc-tab"), [["space.new", { name: "orchestrator", folder: "/work/orchestrator", argv: ["herdr-claude"] }]]);
});

test("a close that fails is logged and the next command still works", async () => {
  const m = keys();
  m.closeFails = true;
  for (const [command, name] of [["close-pinned-tab9", "close-pinned"], ["close-space-s1", "close-space"], ["close-orc-pane-p2", "close-orc-pane"], ["close-tab", "close-tab"], ["close-shown", "close-shown"], ["close-pane", "close-pane"]]) {
    m.logs.length = 0;
    await m.send(command);
    assert.deepEqual(m.logs, [`tab-namer: ${name} failed: Error: gone`]);
  }
  m.closeFails = false;
  assert.equal((await m.took("close-shown")).length, 1);
});

test("no command that fails ends the keys", async () => {
  const m = keys();
  m.onRun = () => { throw new Error("no window"); };
  m.context.fps_monitor_visible = m.mod.switcher = m.mod.freezeMark = () => { throw new Error("no window"); };
  m.mod.quiet = async () => { throw new Error("no window"); };
  for (const name of ["close-pane", "orc-tab", "quiet", "last-tab", "prev-tab", "freeze-mark", "questions", "fps"]) {
    m.logs.length = 0;
    if (name === "close-pane") m.focus = null;
    await m.send(name);
    assert.deepEqual(m.logs, [`tab-namer: ${name} failed: Error: no window`]);
  }
  m.mod.overseerInFront = () => { throw new Error("no window"); };
  await m.send("close-tab");
  assert.equal(m.logs.at(-1), "tab-namer: close-tab failed: Error: no window");
  assert.equal((await m.took("close-shown")).length, 1);
});

test("the next command waits for a quiet open and for a new Orchestrator tab", async () => {
  const m = keys();
  let done;
  m.mod.quiet = m.context.models = () => new Promise((resolve) => { done = resolve; });
  for (const name of ["quiet", "orc-tab"]) {
    await m.send(name);
    assert.equal(m.waiting.length, 0);
    done();
    await settle();
    assert.equal(m.waiting.length, 1);
  }
});

test("without the folder of these scripts none of them starts", async () => {
  const m = keys({ HERDR_DIR: "" });
  await settle();
  m.execs.length = 0;
  for (const i of [2, 3]) m.timers[i][1]();
  m.mod.closed("reopen");
  await settle();
  assert.deepEqual([m.execs, m.logs], [[], []]);
});

test("the timers: a scan every 3 s, one autosave and one watchdog run every 30 s, never two at once", async () => {
  const m = keys();
  assert.deepEqual(m.timers.map(([ms]) => ms), [3000, 250, 30000, 30000, 1000, 100]);
  let scans = 0;
  m.mod.scan = () => scans++;
  m.timers[0][1]({});
  assert.equal(scans, 1);
  await settle();
  const hold = [];
  m.answer = () => new Promise((resolve) => hold.push(resolve));
  m.execs.length = 0;
  for (const i of [2, 3, 2, 3]) m.timers[i][1]();
  await settle();
  assert.deepEqual(m.execs.map((e) => e[0]), ["/work/herdr/bin/snapshot.sh", "/work/herdr/bin/agent-watchdog.py"]);
  hold.forEach((done) => done({ code: 1, stdout: "", stderr: `${"x".repeat(300)}end` }));
  await settle();
  assert.deepEqual(m.logs.slice(-2).map((l) => l.replace(/x+/, (x) => `<${x.length}>`)), ["tab-namer: autosave failed (1): <197>end", "tab-namer: watchdog failed (1): <197>end"]);
  m.answer = () => Promise.reject(new Error("cannot start"));
  for (const i of [2, 3]) m.timers[i][1]();
  await settle();
  assert.deepEqual(m.logs.slice(-2), ["tab-namer: autosave failed: Error: cannot start", "tab-namer: watchdog failed: Error: cannot start"]);
  m.answer = null;
  m.execs.length = 0;
  for (const i of [2, 3]) m.timers[i][1]();
  assert.equal(m.execs.length, 2);
});

for (const counts of ["saved 12 agents", "unchanged", "frozen"]) test(`app start: autosaves wait for the window until one counts (${counts}); that one starts the restore and the sweep once`, async () => {
  const answers = ["skip: another run", "held", counts];
  const m = keys({ checking: () => true });
  m.context.checking = () => false;
  m.answer = (command) => (command.endsWith("snapshot.sh") ? { code: 0, stdout: answers.shift() ?? "busy" } : null);
  const saves = () => m.execs.filter((e) => e[0].endsWith("snapshot.sh")).map((e) => e.slice(1));
  const others = () => m.execs.filter((e) => e[0] === "/bin/sh").map((e) => (e[2].includes("restore.sh") ? "restore" : e.at(-1)));
  for (let i = 0; i < 5; i++) { m.timers[2][1](); await settle(); }
  const first = ["--reason", "auto", "--starting"], later = ["--reason", "auto"];
  assert.deepEqual(saves(), [first, first, first, later, later]);
  assert.deepEqual(others(), ["restore", "sweep"]);
  const limits = m.options.filter(([name]) => name === "snapshot.sh").map(([, options]) => options);
  assert.deepEqual([limits[0], limits.at(-1)], [{ cwd: "/work/herdr", timeout: 60000 }, { cwd: "/work/herdr", timeout: 30000 }]);
});

test("the watchdog's rows become one toast each; a broken answer none", async () => {
  const m = keys();
  m.answer = () => ({ code: 0, stdout: JSON.stringify([{ ok: true, where: "one / a", note: "resumed" }, { ok: false, where: "one / b", note: "gave up" }]) });
  m.timers[3][1]();
  await settle();
  assert.deepEqual(m.toasts, [
    { title: "Agent reconnected", body: "one / a: resumed", level: "success" },
    { title: "Agent lost its connection", body: "one / b: gave up", level: "warning" },
  ]);
  m.answer = () => ({ code: 0, stdout: "{" });
  m.timers[3][1]();
  await settle();
  assert.equal(m.toasts.length, 2);
  m.execs.length = 0;
  for (const stdout of ["[]", ""]) {
    m.answer = () => ({ code: 0, stdout });
    m.timers[3][1]();
    await settle();
  }
  assert.deepEqual([m.execs.length, m.toasts.length], [2, 2]);
});

test("an owner that was not told is told again 30 s later; one that was told is not", async () => {
  const m = keys();
  const again = m.mod.adoptedAgain = new Map();
  const answers = [
    [() => ({ code: 0, stdout: "told t9" }), false], [() => ({ code: 0, stdout: "skip: shutdown is running" }), true],
    [() => ({ code: 1, stdout: "", stderr: "no" }), true], [() => Promise.reject(new Error("cannot start")), true],
  ];
  for (const [answer, later] of answers) {
    again.clear();
    m.answer = answer;
    const before = Date.now();
    m.mod.tellOwner("t2");
    await settle();
    const at = again.get("t2");
    assert.equal(at !== undefined, later);
    if (later) assert.ok(at >= before + 30000 && at <= Date.now() + 30000);
  }
});

test("a script that cannot start or fails is logged with the end of its output", async () => {
  const m = keys();
  await settle();
  const cases = [
    ["closed.py reopen not started", () => m.mod.closed("reopen")],
    ["auto restore not started", () => m.mod.autoRestore()],
    ["held-notes failed", () => { m.mod.blockedAt.set("t2", 5); m.mod.heldNotes({ address: "t2", app: "codex", since: 9, overseer: true }); }],
    ["held-notes --adopted failed", () => m.mod.tellOwner("t2")],
  ];
  m.mod.adoptedAgain = new Map();
  for (const [text, start] of cases) {
    m.logs.length = 0;
    m.answer = () => ({ code: 3, stdout: "out", stderr: "" });
    start();
    await settle();
    m.answer = () => Promise.reject(new Error("cannot start"));
    start();
    await settle();
    assert.deepEqual(m.logs, [`tab-namer: ${text} (3): out`, `tab-namer: ${text}: Error: cannot start`]);
  }
});
