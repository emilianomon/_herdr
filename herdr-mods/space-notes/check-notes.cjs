// Checks of SPACE NOTES: the cleanup rules (store.js) and the panel wiring (main.js).
// Run: node --test herdr-mods/space-notes/check-notes.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const source = (file) => fs.readFileSync(path.join(__dirname, file), "utf8")
  .replace(/^import [\s\S]*?;$/gm, "").replace(/export default /g, "").replace(/export /g, "");
const plain = (value) => JSON.parse(JSON.stringify(value));

function store() {
  const context = vm.createContext({});
  vm.runInContext(source("store.js") + "\nglobalThis.api = { TICK_MS, CLOSE_TICKS, ORPHAN_MS, SEEN_STEP_MS, TRASH_MS, parseIndex, cleanupPlan, expiredTrash };", context);
  return context.api;
}

const DAY = 86400000;
const NOW = 100 * DAY;

function world(index, live) {
  return { index, live, seen: new Set(), missing: new Map(), safe: true, now: NOW };
}

test("parseIndex keeps only valid entries", () => {
  const { parseIndex } = store();
  assert.deepEqual(plain(parseIndex(null)), {});
  assert.deepEqual(plain(parseIndex("not json")), {});
  assert.deepEqual(plain(parseIndex("[1]")), {});
  assert.deepEqual(plain(parseIndex(JSON.stringify({ a: { name: "x", seen: 5 }, b: 3, c: { seen: "7" } }))),
    { a: { name: "x", seen: 5 }, c: { name: "", seen: 7 } });
});

test("a space closed while Herdr runs loses its note after CLOSE_TICKS ticks", () => {
  const { cleanupPlan, CLOSE_TICKS } = store();
  assert.equal(CLOSE_TICKS, 2);
  const w = world({ s1: { name: "alpha", seen: NOW }, s2: { name: "beta", seen: NOW } }, [{ id: "s1", name: "alpha" }, { id: "s2", name: "beta" }]);
  assert.equal(cleanupPlan(w).index, null);
  w.live = [{ id: "s2", name: "beta" }];
  let plan = cleanupPlan(w);
  assert.equal(plan.index, null);
  assert.deepEqual(plain(plan.trash), []);
  plan = cleanupPlan(w);
  assert.deepEqual(plain(plan.trash), ["s1"]);
  assert.deepEqual(plain(plan.index), { s2: { name: "beta", seen: NOW } });
});

test("a space back before the second tick keeps its note", () => {
  const { cleanupPlan } = store();
  const w = world({ s1: { name: "alpha", seen: NOW } }, [{ id: "s1", name: "alpha" }]);
  cleanupPlan(w);
  w.live = [];
  cleanupPlan(w);
  w.live = [{ id: "s1", name: "alpha" }];
  const plan = cleanupPlan(w);
  assert.deepEqual(plain(plan.trash), []);
  assert.equal(w.missing.size, 0);
});

test("a note whose space is missing at startup is never trashed as closed", () => {
  const { cleanupPlan } = store();
  const w = world({ old: { name: "gone", seen: NOW - DAY } }, [{ id: "s2", name: "beta" }]);
  for (let i = 0; i < 5; i++) assert.deepEqual(plain(cleanupPlan(w).trash), []);
});

test("a shutdown (not safe) keeps the note, and the restore adopts it by name", () => {
  const { cleanupPlan } = store();
  const w = world({ s1: { name: "[acme1] alpha", seen: NOW } }, [{ id: "s1", name: "[acme1] alpha" }]);
  cleanupPlan(w);
  w.safe = false;
  w.live = [];
  for (let i = 0; i < 3; i++) assert.deepEqual(plain(cleanupPlan(w).trash), []);
  w.safe = true;
  w.live = [{ id: "n1", name: "[acme1] alpha" }];
  const plan = cleanupPlan(w);
  assert.deepEqual(plain(plan.adopt), [["s1", "n1"]]);
  assert.deepEqual(plain(plan.index), { n1: { name: "[acme1] alpha", seen: NOW } });
  assert.deepEqual(plain(plan.trash), []);
});

test("while the local layout is not ready nothing is trashed, orphaned or adopted, and seen ids are forgotten", () => {
  const { cleanupPlan, ORPHAN_MS } = store();
  const w = world({ s1: { name: "a", seen: NOW }, old: { name: "b", seen: NOW - ORPHAN_MS } }, [{ id: "s1", name: "a" }]);
  w.index = { s1: { name: "a", seen: NOW } };
  cleanupPlan(w);
  assert.ok(w.seen.has("s1"));
  w.index = { s1: { name: "a", seen: NOW }, old: { name: "b", seen: NOW - ORPHAN_MS } };
  w.live = [];
  w.ready = false;
  for (let i = 0; i < 3; i++) {
    const plan = cleanupPlan(w);
    assert.equal(plan.index, null);
    assert.deepEqual(plain(plan.trash), []);
  }
  assert.equal(w.seen.size, 0);
  w.ready = true;
  w.live = [{ id: "s1", name: "a" }];
  assert.deepEqual(plain(cleanupPlan(w).trash), ["old"]);
});

test("adoption skips a space that already has a note and a name taken twice", () => {
  const { cleanupPlan } = store();
  const w = world({ old1: { name: "x", seen: NOW }, old2: { name: "x", seen: NOW }, n1: { name: "x", seen: NOW } },
    [{ id: "n1", name: "x" }, { id: "n2", name: "x" }]);
  const plan = cleanupPlan(w);
  assert.equal(plan.adopt.length, 1);
  assert.equal(plan.adopt[0][1], "n2");
});

test("a recently closed space's note is not adopted by another space of the same name", () => {
  const { cleanupPlan } = store();
  const w = world({ s1: { name: "x", seen: NOW } }, [{ id: "s1", name: "x" }]);
  cleanupPlan(w);
  w.live = [{ id: "s2", name: "x" }];
  const first = cleanupPlan(w);
  assert.deepEqual(plain(first.adopt), []);
  const second = cleanupPlan(w);
  assert.deepEqual(plain(second.trash), ["s1"]);
  assert.deepEqual(plain(second.adopt), []);
});

test("orphans are trashed after 30 days; live entries follow renames and refresh seen daily", () => {
  const { cleanupPlan, ORPHAN_MS } = store();
  const w = world({ old: { name: "gone", seen: NOW - ORPHAN_MS }, s1: { name: "before", seen: NOW - 1000 } }, [{ id: "s1", name: "after" }]);
  const plan = cleanupPlan(w);
  assert.deepEqual(plain(plan.trash), ["old"]);
  assert.deepEqual(plain(plan.index), { s1: { name: "after", seen: NOW - 1000 } });
  const stale = world({ s1: { name: "a", seen: NOW - 2 * DAY } }, [{ id: "s1", name: "a" }]);
  assert.deepEqual(plain(cleanupPlan(stale).index), { s1: { name: "a", seen: NOW } });
});

test("expiredTrash keeps files younger than 7 days", () => {
  const { expiredTrash, TRASH_MS } = store();
  assert.deepEqual(plain(expiredTrash([`a-${NOW - TRASH_MS}.md`, `b-${NOW - 1000}.md`, "junk.md"], NOW)), [`a-${NOW - TRASH_MS}.md`]);
});

test("the panel saves under data/space-notes, the controller watches the shutdown freeze", () => {
  const main = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  assert.match(main, /data\/space-notes/);
  assert.match(main, /\.session\/frozen/);
  assert.match(main, /soft_wrap: true, line_numbers: false/);
  assert.match(main, /"note\.md"/);
});

test("the Notes button sits left of Questions in the tab bar", () => {
  const tabs = fs.readFileSync(path.join(__dirname, "..", "herdr-tabs", "main.js"), "utf8");
  const notes = tabs.indexOf("el.child(notesButton)");
  assert.ok(notes > 0);
  assert.ok(notes < tabs.indexOf(".child(questionsButton)"));
  assert.match(tabs, /const enabled = \["notes", /);
});

test("Cmd+P lists Open notes after Open Jobs and shows the Notes in their view (herdr-tabs show-notes)", () => {
  const picker = fs.readFileSync(path.join(__dirname, "..", "herdr-picker", "main.js"), "utf8");
  const notes = picker.indexOf('{ id: "notes", label: "Open notes"');
  assert.ok(notes > picker.indexOf('{ id: "jobs"'));
  assert.ok(notes < picker.indexOf("...Object.entries(AGENTS)"));
  assert.match(picker, /\["review", "questions", "notes"\]\.includes\(a\.id\)\) \{\n\s*run\(`herdr-tabs\.show-\$\{a\.id\}`\)/);
});

test("the panel watches the notes folder for outside writes (bin/space-note.py) and stops on close", () => {
  const main = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  assert.match(main, /watchFolder\(dir\(\)\)/);
  assert.match(main, /this\.watch\?\.cancel\(\)/);
  assert.ok(fs.existsSync(path.join(__dirname, "..", "..", "bin", "space-note.py")));
});

// RESPONSIVE MODES: the header's × outside wide mode hides the side panel (PANEL ALWAYS OPEN exception).
function notesPanel(mode) {
  const calls = [], values = mode ? { "herdr.responsive": { mode, short: false, region: "panel" } } : {};
  const element = () => {
    const node = { kids: [], styles: {}, handlers: {} };
    const proxy = new Proxy(node, { get(target, key) {
      if (key === "node") return node;
      return (...args) => {
        if (key === "child") node.kids.push(args[0]);
        else if (key === "children") node.kids.push(...args[0]);
        else if (key === "when") { if (args[0]) args[1](proxy); }
        else if (key.startsWith("on_")) node.handlers[key] = args[0];
        else node.styles[key] = args;
        return proxy;
      };
    } });
    return proxy;
  };
  const context = vm.createContext({ View: class {}, div: element, svg: element, h_flex: element, v_flex: element,
    theme: () => new Proxy({}, { get: () => "#abcdef" }), spaces: () => [], machines: () => [], layout: () => null,
    shared: (key) => values[key], setShared: (key, value) => { values[key] = value; }, run: (name, args) => calls.push([name, args]),
    props: () => null, settings: () => ({}), window: () => null });
  for (const file of ["../responsive.js", "store.js", "main.js"]) vm.runInContext(source(file), context);
  const panel = vm.runInContext("Object.assign(Object.create(SpaceNotes.prototype), { notes: new Map(), rev: 0, shown: null })", context);
  const nodes = (el) => (el?.node ? [el.node, ...el.node.kids.flatMap(nodes)] : []);
  return { calls, close: () => nodes(panel.render({})).find((n) => n.styles.id?.[0] === "panel-close") };
}

test("the Notes header gets a × only outside wide mode; it hides the panel", () => {
  assert.equal(notesPanel().close(), undefined);
  const { calls, close } = notesPanel("medium");
  const button = close();
  assert.deepEqual(button.styles.size, [26]);
  button.handlers.on_click();
  assert.deepEqual(plain(calls), [["layout.hide", { id: "panel" }]]);
});

// PANEL OVERLAY: each open of the notes overlay is a new copy; the closing copy's write must not race the next copy's read.
function notesCopies() {
  const values = {}, files = { "/h/data/space-notes/s1.md": "old" }, timers = [];
  let hold = null, failWrites = false;
  const write = async (file, text, expected) => {
    if (hold) await hold.promise;
    if (failWrites) throw new Error("disk full");
    if (expected !== undefined && files[file] !== expected) throw new Error("stale");
    files[file] = text;
  };
  const editor = (text) => { let v = text; return { value: () => v, set_value: (x) => { v = x; }, on() {}, release() {} }; };
  const context = vm.createContext({ View: class {}, div: () => null, svg: () => null, h_flex: () => null, v_flex: () => null,
    theme: () => ({}), spaces: () => [{ id: "s1", name: "S" }], machines: () => [], layout: () => null, run() {},
    shared: (key) => values[key], setShared: (key, value) => { values[key] = value; }, props: () => null, settings: () => ({}), window: () => null,
    appHome: () => "/h", exec: async () => ({ code: 0 }), readTextFile: async (file) => files[file] ?? null, writeTextFile: write, newEditor: editor });
  for (const file of ["../responsive.js", "store.js", "main.js"]) vm.runInContext(source(file), context);
  const jobs = [];
  const cx = { notify() {}, sleep: () => new Promise((r) => setImmediate(r)), spawn(fn) { const p = fn(cx); jobs.push(p); return p; },
    timer: { after: (_ms, fn) => { timers.push(fn); return { cancel() {} }; } } };
  const copy = () => vm.runInContext("Object.assign(Object.create(SpaceNotes.prototype), { notes: new Map(), rev: 0, shown: null, overlay: true })", context);
  const note = (state) => ({ id: "s1", name: "S", state, disk: state ? "old" : null, dirty: false, saving: false, again: false, indexed: true, status: "loading", error: "", timer: null, task: null });
  return { values, files, timers, jobs, cx, copy, note, editor, holdWrites() { let release; hold = { promise: new Promise((r) => { release = r; }) }; return () => { hold = null; release(); }; }, failWrites() { failWrites = true; } };
}

test("a reopened notes overlay waits for the closed copy's write, then shows the typed text", async () => {
  const m = notesCopies();
  const old = m.copy(); old.cx = m.cx;
  const n = m.note(m.editor("old"));
  n.state.set_value("typed"); n.dirty = true;
  old.notes.set("s1", n);
  const release = m.holdWrites();
  const closing = old.close();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(plain(m.values["space-notes.pending"]), { s1: "typed" });
  const next = m.copy(); next.cx = m.cx;
  const fresh = m.note(null);
  next.notes.set("s1", fresh);
  next.load(fresh);
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  assert.equal(fresh.state, null, "it waits while the write runs");
  release();
  await closing;
  await Promise.all(m.jobs);
  assert.equal(m.files["/h/data/space-notes/s1.md"], "typed");
  assert.deepEqual(plain(m.values["space-notes.pending"]), {});
  assert.deepEqual([fresh.state.value(), fresh.disk, fresh.dirty], ["typed", "typed", false]);
});

test("a closed copy's text that never reached the file comes back unsaved in the next copy, which saves it", async () => {
  const m = notesCopies();
  const old = m.copy(); old.cx = m.cx;
  const n = m.note(m.editor("old"));
  n.state.set_value("typed"); n.dirty = true;
  old.notes.set("s1", n);
  m.failWrites();
  await old.close();
  assert.deepEqual(plain(m.values["space-notes.pending"]), { s1: "typed" }, "kept: the write failed");
  const next = m.copy(); next.cx = m.cx;
  const fresh = m.note(null);
  next.notes.set("s1", fresh);
  next.load(fresh);
  await Promise.all(m.jobs);
  assert.deepEqual([fresh.state.value(), fresh.disk, fresh.dirty, m.timers.length], ["typed", "old", true, 1], "a save is scheduled");
  assert.deepEqual(plain(m.values["space-notes.pending"]), {});
});

test("a closed copy's write merged with text an agent appended drops its handoff; the next copy keeps the merge", async () => {
  const m = notesCopies();
  const old = m.copy(); old.cx = m.cx;
  const n = m.note(m.editor("old"));
  n.state.set_value("typed"); n.dirty = true;
  old.notes.set("s1", n);
  m.files["/h/data/space-notes/s1.md"] = "old\n\nagent line";
  await old.close();
  assert.equal(m.files["/h/data/space-notes/s1.md"], "typed\n\nagent line");
  assert.deepEqual(plain(m.values["space-notes.pending"]), {}, "the merged write landed: no handoff left");
  const next = m.copy(); next.cx = m.cx;
  const fresh = m.note(null);
  next.notes.set("s1", fresh);
  next.load(fresh);
  await Promise.all(m.jobs);
  assert.deepEqual([fresh.state.value(), fresh.dirty, m.timers.length], ["typed\n\nagent line", false, 0]);
});

// PANEL VIEWS: the expanded Notes (props.view "dialog") is a card in the dialog margin with
// the collapse button; the panel's header has the expand button; a dialog copy herdr-tabs no longer keeps closes itself.
test("PANEL VIEWS: the panel header has the expand button, the dialog the collapse button; a dropped dialog closes itself", () => {
  const values = { "space-notes.dialog": { overlay: "ov7", at: 1 } }, closed = [], runs = [];
  let view = null;
  const element = () => {
    const node = { kids: [], styles: {}, handlers: {} };
    const proxy = new Proxy(node, { get(target, key) {
      if (key === "node") return node;
      return (...args) => {
        if (key === "child") node.kids.push(args[0]);
        else if (key === "children") node.kids.push(...args[0]);
        else if (key === "when") { if (args[0]) args[1](proxy); }
        else if (key.startsWith("on_")) node.handlers[key] = args[0];
        else node.styles[key] = args;
        return proxy;
      };
    } });
    return proxy;
  };
  const context = vm.createContext({ View: class {}, div: element, svg: element, h_flex: element, v_flex: element,
    theme: () => new Proxy({}, { get: () => "#abcdef" }), spaces: () => [], machines: () => [], layout: () => null,
    shared: (key) => values[key], setShared: (key, value) => { values[key] = value; }, run: (name, args) => runs.push([name, args]),
    closeOverlay: (id) => closed.push(id), props: () => (view ? { view, overlay: "ov7" } : null), settings: () => ({}), window: () => null });
  for (const file of ["../responsive.js", "store.js", "main.js"]) vm.runInContext(source(file), context);
  const make = (extra) => vm.runInContext(`Object.assign(Object.create(SpaceNotes.prototype), { notes: new Map(), rev: 0, shown: null }, ${JSON.stringify(extra)})`, context);
  const ids = (el) => (el?.node ? [el.node.styles.id?.[0], ...el.node.kids.flatMap(ids)] : []).filter(Boolean);
  assert.ok(ids(make({}).render({})).includes("view-expand-notes"));
  view = "dialog";
  const dialog = make({ dialog: true, own: "ov7" });
  const drawn = ids(dialog.render({}));
  assert.ok(drawn.includes("notes-dialog-card"));
  assert.ok(drawn.includes("view-collapse-notes"));
  assert.ok(!drawn.includes("view-expand-notes"));
  values["space-notes.dialog"] = null; // herdr-tabs closed it (or reloaded): the copy closes its own overlay
  dialog.render({});
  assert.deepEqual(closed, ["ov7"]);
});
