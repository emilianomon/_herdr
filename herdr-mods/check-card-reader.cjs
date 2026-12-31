// The readers of a folder of cards (feedbacks.js FeedbackReader, space-notes/suggestions.js SuggestionReader): when each
// one scans, and what it does with a failed scan, a change during a scan and a folder that is no longer set.
// Run: node --test herdr-mods/check-card-reader.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { integration } = require("./integration-fixture.cjs");

const NOW = 1_800_000_000_000, HOUR = 3600000;
const source = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import [\s\S]*?;.*$/gm, "").replace(/^export /gm, "");
const plain = (x) => JSON.parse(JSON.stringify(x));
const READERS = {
  FeedbackReader: { files: ["questions.js", "card-reader.js", "feedbacks.js"], key: "herdr-feedbacks.cards", script: "/w/herdr/bin/feedbacks.py", folder: "/w/herdr/.session/feedbacks" },
  SuggestionReader: { files: ["card-reader.js", "space-notes/suggestions.js"], key: "space-notes.suggestions", script: "/w/herdr/bin/suggestions.py", folder: "/w/herdr/.session/suggestions" },
};
const card = (id, extra = {}) => ({ id, state: "open", state_at: NOW, gone: false, feedback: null, ...extra });
const result = (out, code = 0) => async () => ({ code, stdout: typeof out === "string" ? out : JSON.stringify(out) });

async function start(name, { items = [card("a")], checking = false } = {}) {
  const m = { ...READERS[name], shared: {}, writes: 0, steps: [], watches: [], pauses: [], every: [], jobs: 0, now: NOW, set: true, settings: 0,
    terminals: [{ address: "tO", state: "live", cwd: "/w/orc" }], overseer: "tO", answer: result({ items, waiting: false }) };
  const context = vm.createContext({ ...integration("/w/herdr", {}, "/w/orc"), hasOrchestrator: () => m.set, refreshSettings: () => { m.settings += 1; return false; }, checking: () => checking, runsAgent: () => true,
    Date: class extends Date { static now() { return m.now; } }, overseerTerminal: () => m.overseer,
    terminals: () => { if (!m.terminals) throw new Error("not yet"); return m.terminals; },
    shared: (key) => m.shared[key] ?? null, setShared: (key, value) => { m.writes += 1; m.shared[key] = plain(value); },
    watchFolder: (folder) => {
      m.steps.push(`watch ${folder}`);
      const watch = new Promise((resolve, reject) => m.watches.push({ end: resolve, fail: reject }));
      watch.cancel = () => m.steps.push("watch ended");
      return watch;
    },
    exec: async (command, args, options) => {
      if (command !== "python3") { await null; m.steps.push(`${path.basename(command)} ${args.join(" ")}`); return { code: 0, stdout: "" }; }
      m.steps.push(["scan", ...args.slice(2)].join(" "));
      assert.deepEqual([plain(args.slice(0, 2)), options.timeout], [[m.script, "scan"], 120000]);
      return m.answer();
    } });
  for (const file of m.files) vm.runInContext(source(file), context);
  m.reader = vm.runInContext(`new ${name}()`, context);
  const cx = { spawn: (fn) => fn(cx), timer: { every: (ms, fn) => m.every.push([ms, fn]), after: (ms, fn) => m.pauses.push([ms, fn]) } };
  m.settle = () => new Promise((resolve) => setImmediate(resolve));
  m.reader.start(cx);
  await m.settle();
  m.scans = () => m.steps.filter((step) => step.startsWith("scan")).length;
  m.look = async (ms) => { const before = m.scans(); m.now += ms; m.every[0][1](cx); await m.settle(); return m.scans() - before; };
  m.change = async (files = ["x"]) => { const before = m.scans(); m.watches.at(-1).end(files); await m.settle(); return m.scans() - before; };
  m.shows = () => (m.shared[m.key]?.items ?? []).map((c) => c.id).join(" ");
  return m;
}
const each = (title, fn) => { for (const name of Object.keys(READERS)) test(`${name}: ${title}`, () => fn(name)); };

each("the folder is made and watched before the first scan; then a look every 2 s that scans nothing", async (name) => {
  const m = await start(name);
  assert.deepEqual(m.steps, [`mkdir -p ${m.folder}`, `watch ${m.folder}`, "scan"]);
  assert.deepEqual([m.shows(), m.writes, m.every.length, m.every[0][0]], ["a", 1, 1, 2000]);
  assert.deepEqual([await m.look(2000), await m.look(HOUR), m.settings], [0, 0, 3]);
  const check = await start(name, { checking: true });
  assert.deepEqual([check.steps, check.every], [[], []]);
});

each("a change in the folder scans at once; one during a scan scans once more after it; only a change is written", async (name) => {
  const m = await start(name);
  assert.deepEqual([await m.change(), m.writes], [1, 1]);
  let done;
  m.answer = () => new Promise((resolve) => { done = resolve; });
  assert.equal(await m.change(), 1);
  assert.deepEqual([await m.change(), await m.change()], [0, 0]);
  m.answer = result({ items: [card("a"), card("b")], waiting: false });
  const before = m.scans();
  done(await result({ items: [], waiting: false })());
  await m.settle();
  assert.deepEqual([m.scans() - before, m.shows(), m.writes], [1, "a b", 3]);
});

each("a failed scan keeps the cards and is tried again 6 s later", async (name) => {
  for (const failure of [result("Traceback", 1), result({ items: [] }, 1), result("no JSON"), result({ items: null }), result({}), async () => { throw new Error("no python"); }]) {
    const m = await start(name);
    m.answer = failure;
    await m.change();
    assert.deepEqual([m.shows(), await m.look(5999), await m.look(1), await m.look(5999), await m.look(1)], ["a", 0, 1, 0, 1]);
    m.answer = result({ items: [card("b")], waiting: false });
    assert.deepEqual([await m.look(6000), m.shows(), await m.look(HOUR)], [1, "b", 0]);
  }
});

each("a watch that ends with nothing waits 6 s for the next one", async (name) => {
  for (const [end, ms, pause] of [[(w) => w.end(null), 5000, true], [(w) => w.fail(new Error("gone")), 5000, true], [(w) => w.end([]), 99, true], [(w) => w.end([]), 100, false]]) {
    const m = await start(name);
    m.now += ms;
    end(m.watches[0]);
    await m.settle();
    assert.deepEqual([m.pauses.map(([after]) => after), m.watches.length], pause ? [[6000], 1] : [[], 2]);
    if (!pause) continue;
    m.pauses[0][1]();
    await m.settle();
    assert.deepEqual([m.watches.length, m.scans()], [2, 2]);
  }
});

each("no Orchestrator folder: the cards go, nothing is read, also not from a scan that still ran; set again it scans", async (name) => {
  const m = await start(name);
  let done;
  m.answer = () => new Promise((resolve) => { done = resolve; });
  await m.change();
  m.set = false;
  assert.deepEqual([await m.look(2000), m.shared[m.key], m.writes], [0, null, 2]);
  done(await result({ items: [card("b")], waiting: false })());
  await m.settle();
  assert.deepEqual([await m.look(2000), await m.change(), m.shows(), m.writes], [0, 0, "", 2]);
  m.set = true;
  m.answer = result({ items: [card("b")], waiting: false });
  assert.deepEqual([await m.look(6000), m.shows()], [1, "b"]);
});

test("FeedbackReader: a card whose state is not final is asked again every 6 s", async () => {
  for (const open of [{ gone: null }, { feedback: { state: "sending", text: "x" } }]) {
    const m = await start("FeedbackReader", { items: [card("a", open), card("b")] });
    assert.deepEqual([await m.look(5999), await m.look(1), await m.look(6000)], [0, 1, 1]);
    m.answer = result({ items: [card("a"), card("b")] });
    assert.deepEqual([await m.look(6000), await m.look(HOUR)], [1, 0]);
  }
});

test("FeedbackReader: a closed Orchestrator is looked for every 6 s for a minute after a terminal came or went, then every minute", async () => {
  const m = await start("FeedbackReader", { items: [card("a", { gone: true })] });
  for (let at = 6000; at < 60000; at += 6000) assert.equal(await m.look(6000), 1, String(at));
  assert.deepEqual([await m.look(6000), await m.look(54000), await m.look(59999), await m.look(1)], [0, 1, 0, 1]);
  m.terminals = [...m.terminals, { address: "tN", state: "live", cwd: "/w/orc" }];
  assert.deepEqual([await m.look(2000), await m.look(5999), await m.look(1)], [1, 0, 1]);
  m.terminals = [{ address: "tX", state: "exited", cwd: "/w/orc" }, { address: "far/t1", state: "live", cwd: "/w/orc" }, { address: "tY", state: "live", cwd: "/w/other" }];
  assert.deepEqual([await m.look(2000), await m.look(HOUR)], [1, 0], "none is live");
});

test("FeedbackReader: with no card, terminals that come and go scan nothing; closed, it does nothing more", async () => {
  const m = await start("FeedbackReader", { items: [] });
  m.terminals = [];
  assert.equal(await m.look(2000), 0);
  let done;
  m.answer = () => new Promise((resolve) => { done = resolve; });
  await m.change();
  m.reader.close();
  done(await result({ items: [card("b")] })());
  await m.settle();
  assert.deepEqual([m.steps.at(-1), m.shows(), await m.look(HOUR), await m.change(), m.watches.length, m.settings], ["watch ended", "", 0, 0, 2, 2]);
});

test("SuggestionReader: scans when the Overseer came or went, only while there is something to show", async () => {
  const m = await start("SuggestionReader");
  m.overseer = "tN";
  m.terminals = null;
  assert.equal(await m.look(2000), 0, "terminals not known yet");
  m.terminals = [];
  assert.equal(await m.look(2000), 0);
  m.terminals = [{ address: "tN", state: "live" }];
  assert.deepEqual([await m.look(2000), await m.look(2000)], [1, 0]);
  m.answer = result({ items: [], waiting: false });
  await m.change();
  m.overseer = null;
  assert.equal(await m.look(2000), 0);
});

test("SuggestionReader: every minute while an answer waits", async () => {
  const m = await start("SuggestionReader");
  m.answer = result({ items: [], waiting: true });
  await m.change();
  assert.deepEqual([await m.look(59999), await m.look(1), await m.look(59999), await m.look(1)], [0, 1, 0, 1]);
  m.overseer = "tN";
  assert.equal(await m.look(2000), 1, "nothing shows, but an answer waits for the Overseer");
});

test("SuggestionReader: a started card whose terminal ended or that is a day old: at once, then every minute", async () => {
  const items = [card("a", { state: "started", terminal: "tN" })], live = [{ address: "tO", state: "live" }, { address: "tN", state: "live" }];
  const m = await start("SuggestionReader", { items });
  m.terminals = live;
  await m.look(2000);
  assert.equal(await m.look(NOW + 24 * HOUR - m.now), 0);
  assert.deepEqual([await m.look(1), await m.look(59999), await m.look(1)], [1, 0, 1]);
  for (const terminals of [[live[0]], [live[0], { address: "tN", state: "exited" }]]) {
    const other = await start("SuggestionReader", { items });
    other.terminals = live;
    assert.equal(await other.look(2000), 0);
    other.terminals = terminals;
    assert.deepEqual([await other.look(2000), await other.look(59999), await other.look(1)], [1, 0, 1]);
    other.terminals = live;
    assert.deepEqual([await other.look(HOUR)], [0]);
    other.terminals = terminals;
    assert.equal(await other.look(2000), 1);
  }
});
