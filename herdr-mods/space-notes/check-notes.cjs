// Checks of SPACE NOTES (main.js), NOTES VIEW (../notes-view.js), the permanent Orchestrator's runner (overseer.js) and its
// suggestions (suggestions.js).
// Run: node --test herdr-mods/space-notes/check-notes.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { integration, unregistered, element, nodes, find } = require("../integration-fixture.cjs");

const source = (file) => fs.readFileSync(path.join(__dirname, file), "utf8")
  .replace(/^import [\s\S]*?;$/gm, "").replace(/export default /g, "").replace(/export /g, "");
const MODULES = ["../responsive.js", "../terminal-icon.js", "../notes-view.js", "../notices.js", "../spinner.js", "../own-writes.js", "../card-reader.js", "overseer.js", "suggestions.js", "main.js"];
const plain = (value) => JSON.parse(JSON.stringify(value));

test("the panel saves one note under data/space-notes", () => {
  const main = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  assert.match(main, /data\/space-notes/);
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
  assert.ok(notes < picker.indexOf("...Object.entries(HARNESSES)"));
  assert.match(picker, /\["review", "questions", "feedbacks", "notes"\]\.includes\(a\.id\)\) \{\n\s*run\(`herdr-tabs\.show-\$\{a\.id\}`\)/);
});

test("the panel watches the notes folder for outside writes (bin/space-note.py) and stops on close", () => {
  const main = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  assert.match(main, /watchFolder\(dir\(\)\)/);
  assert.match(main, /this\.watch\?\.cancel\(\)/);
  assert.ok(fs.existsSync(path.join(__dirname, "..", "..", "bin", "space-note.py")));
});

// RESPONSIVE MODES: the header's × hides the side panel in every mode (PANEL ON CLICK).
function notesPanel(mode, { agents = [], focus = null, alias = null } = {}) {
  const calls = [], values = mode ? { "herdr.responsive": { mode, short: false, region: "panel" } } : {};
  values["herdr-tabs.alias"] = alias;
  const context = vm.createContext({ View: class {}, div: element, svg: element, h_flex: element, v_flex: element,
    theme: () => new Proxy({}, { get: () => "#abcdef" }), ...integration("/w/_herdr", {}, "/w/orc"), terminals: () => agents, spaces: () => [],
    focused: () => focus, panes: () => [{ tab: "t", pane: "p1", terminal: "w1" }], spinner: element, layout: () => null,
    shared: (key) => values[key], setShared: (key, value) => { values[key] = value; }, run: (name, args) => calls.push([name, args]),
    props: () => null, settings: () => ({}), window: () => null });
  for (const file of MODULES) vm.runInContext(source(file), context);
  const panel = vm.runInContext("Object.assign(Object.create(SpaceNotes.prototype), { note: { asked: true, state: null } })", context);
  return { calls, close: () => nodes(panel.render({})).find((n) => n.key === "panel-close") };
}

test("the Notes header ends with a × in every mode; it hides the panel", () => {
  for (const mode of [undefined, "medium"]) {
    const { calls, close } = notesPanel(mode);
    const button = close();
    assert.deepEqual(button.style.size, [26]);
    button.handlers.on_click();
    assert.deepEqual(plain(calls), [["layout.hide", { id: "panel" }]]);
  }
});

test("PANEL ON CLICK: the × gives the keyboard of the Overseer's terminal back to the shown tab's terminal or alias", () => {
  const press = (options) => { const { calls, close } = notesPanel("wide", options); close().handlers.on_click(); return plain(calls); };
  const agents = [{ address: "t9", state: "live", labels: { "herdr.overseer": "1" }, cwd: "/w/orc", program: { name: "Claude Code", agent: true } }];
  const hide = ["layout.hide", { id: "panel" }], focus = { tab: "t", terminal: "t9" };
  assert.deepEqual(press({ agents, focus }), [hide, ["pane.focus", { pane: "p1" }]]);
  assert.deepEqual(press({ agents, focus, alias: { terminal: "a1" } }), [hide, ["pane.focus", { terminal: "a1" }]]);
  assert.deepEqual(press({ agents, focus: { tab: "t", pane: "p1", terminal: "w1" } }), [hide], "the keyboard was elsewhere");
});

// PANEL OVERLAY: each open of the notes overlay is a new copy; the closing copy's write must not race the next copy's read.
function notesCopies() {
  const values = {}, files = { "/h/data/space-notes/note.md": "old" }, timers = [];
  let hold = null, failWrites = false;
  const write = async (file, text, expected) => {
    if (hold) await hold.promise;
    if (failWrites) throw new Error("disk full");
    if (expected !== undefined && files[file] !== expected) throw new Error("stale");
    files[file] = text;
  };
  const editor = (text) => { let v = text; return { value: () => v, set_value: (x) => { v = x; }, on() {}, release() {} }; };
  const context = vm.createContext({ View: class {}, div: () => null, svg: () => null, h_flex: () => null, v_flex: () => null,
    theme: () => ({}), ...integration("/w/_herdr"), terminals: () => [], spaces: () => [], layout: () => null, run() {},
    shared: (key) => values[key], setShared: (key, value) => { values[key] = value; }, props: () => null, settings: () => ({}), window: () => null,
    appHome: () => "/h", exec: async () => ({ code: 0 }), readTextFile: async (file) => files[file] ?? null, writeTextFile: write, newEditor: editor });
  for (const file of MODULES) vm.runInContext(source(file), context);
  const jobs = [];
  const cx = { notify() {}, sleep: () => new Promise((r) => setImmediate(r)), spawn(fn) { const p = fn(cx); jobs.push(p); return p; },
    timer: { after: (_ms, fn) => { timers.push(fn); return { cancel() {} }; } } };
  const copy = () => vm.runInContext("Object.assign(Object.create(SpaceNotes.prototype), { note: { asked: true, state: null }, overlay: true })", context);
  const note = (state) => ({ state, disk: state ? "old" : null, dirty: false, saving: false, again: false, status: "loading", error: "", timer: null, task: null });
  return { values, files, timers, jobs, cx, copy, note, editor, holdWrites() { let release; hold = { promise: new Promise((r) => { release = r; }) }; return () => { hold = null; release(); }; }, failWrites() { failWrites = true; } };
}

test("a reopened notes overlay waits for the closed copy's write, then shows the typed text", async () => {
  const m = notesCopies();
  const old = m.copy(); old.cx = m.cx;
  const n = m.note(m.editor("old"));
  n.state.set_value("typed"); n.dirty = true;
  old.note = n;
  const release = m.holdWrites();
  const closing = old.close();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(plain(m.values["space-notes.pending"]), "typed");
  const next = m.copy(); next.cx = m.cx;
  const fresh = m.note(null);
  next.note = fresh;
  next.load();
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  assert.equal(fresh.state, null, "it waits while the write runs");
  release();
  await closing;
  await Promise.all(m.jobs);
  assert.equal(m.files["/h/data/space-notes/note.md"], "typed");
  assert.deepEqual(m.values["space-notes.pending"], null);
  assert.deepEqual([fresh.state.value(), fresh.disk, fresh.dirty], ["typed", "typed", false]);
});

test("a closed copy's text that never reached the file comes back unsaved in the next copy, which saves it", async () => {
  const m = notesCopies();
  const old = m.copy(); old.cx = m.cx;
  const n = m.note(m.editor("old"));
  n.state.set_value("typed"); n.dirty = true;
  old.note = n;
  m.failWrites();
  await old.close();
  assert.deepEqual(plain(m.values["space-notes.pending"]), "typed", "kept: the write failed");
  const next = m.copy(); next.cx = m.cx;
  const fresh = m.note(null);
  next.note = fresh;
  next.load();
  await Promise.all(m.jobs);
  assert.deepEqual([fresh.state.value(), fresh.disk, fresh.dirty, m.timers.length], ["typed", "old", true, 1], "a save is scheduled");
  assert.deepEqual(m.values["space-notes.pending"], null);
});

test("a closed copy's write merged with text an agent appended drops its handoff; the next copy keeps the merge", async () => {
  const m = notesCopies();
  const old = m.copy(); old.cx = m.cx;
  const n = m.note(m.editor("old"));
  n.state.set_value("typed"); n.dirty = true;
  old.note = n;
  m.files["/h/data/space-notes/note.md"] = "old\n\nagent line";
  await old.close();
  assert.equal(m.files["/h/data/space-notes/note.md"], "typed\n\nagent line");
  assert.deepEqual(m.values["space-notes.pending"], null, "the merged write landed: no handoff left");
  const next = m.copy(); next.cx = m.cx;
  const fresh = m.note(null);
  next.note = fresh;
  next.load();
  await Promise.all(m.jobs);
  assert.deepEqual([fresh.state.value(), fresh.dirty, m.timers.length], ["typed\n\nagent line", false, 0]);
});

// PANEL VIEWS: the expanded Notes (props.view "dialog") is a card in the dialog margin with
// the collapse button; the panel's header has the expand button; a dialog copy herdr-tabs no longer keeps closes itself.
test("the note gives the keyboard back before the terminal beside it takes it, once per request", () => {
  const values = {}, calls = [], later = [];
  const context = vm.createContext({ View: class {}, div: element, svg: element, h_flex: element, v_flex: element, TextView: { markdown: element },
    theme: () => new Proxy({}, { get: () => "#abcdef" }), ...integration("/w/_herdr"), spaces: () => [], layout: () => null,
    terminals: () => [{ address: "t9", state: "live", labels: { "herdr.overseer": "1" }, program: { agent: true, name: "Agent" } }],
    shared: (key) => values[key], setShared: (key, value) => { values[key] = value; }, run: (name, args) => calls.push([name, args.terminal]),
    props: () => ({ view: "dialog", overlay: "o1" }), settings: () => ({}), window: () => null });
  for (const file of MODULES) vm.runInContext(source(file), context);
  values["space-notes.dialog"] = { overlay: "o1" };
  const view = vm.runInContext("Object.assign(Object.create(SpaceNotes.prototype), { dialog: true, own: 'o1' })", context);
  Object.assign(view, { cx: { timer: { after: (_ms, fn) => later.push(fn) } }, note: { asked: true, status: "saved", state: { value: () => "", blur: () => calls.push(["blur"]) } } });
  view.render({});
  assert.equal(later.length, 0);
  values["space-notes.terminal-keys"] = 5;
  view.render({}); view.render({});
  later.forEach((fn) => fn());
  assert.deepEqual(plain(calls), [["blur"], ["pane.focus", "t9"]]);
});

// FORMATTED NOTE: one copy of the note with its editor, `props` as Herdr gives them.
function noteCopy(text, { dialog = false, active = true } = {}) {
  const values = { "space-notes.dialog": { overlay: "o1" } }, calls = [], timers = [], on = {}, box = { active };
  const context = vm.createContext({ View: class {}, div: element, svg: element, h_flex: element, v_flex: element,
    Editor: { new: () => element().id("the-editor") }, TextView: { markdown: (id, value) => element().id(id).text(value) },
    theme: () => new Proxy({}, { get: () => "#abcdef" }), ...integration("/w/_herdr"), spaces: () => [], terminals: () => [],
    shared: (key) => values[key] ?? null, setShared: (key, value) => { values[key] = value; }, run: (name) => calls.push(name),
    props: () => (dialog ? { view: "dialog", overlay: "o1", framed: true } : null), settings: () => ({}), window: () => box,
    layout: () => ({ id: "panel", children: [{ id: "panel-body", active: "notes" }] }),
    appHome: () => "/h", exec: async () => ({ code: 0 }), readTextFile: async () => text });
  for (const file of MODULES) vm.runInContext(source(file), context);
  context.newEditor = (value) => ({ value: () => value, set_value: (v) => { value = v; }, on: (event, fn) => { on[event] = fn; },
    focus: () => { calls.push("focus"); on.focus?.(); }, blur: () => { calls.push("blur"); on.blur?.({}, cx); } });
  const cx = { notify() {}, sleep: async () => {}, stop_propagation: () => calls.push("stop"), spawn: (fn) => fn(cx),
    timer: { after: (_ms, fn) => { const t = { fn, cancel() { t.fn = null; } }; timers.push(t); return t; } } };
  const view = vm.runInContext("Object.create(SpaceNotes.prototype)", context);
  Object.assign(view, { cx, dialog, keysAt: null, own: dialog ? "o1" : null, note: { state: null, disk: null, dirty: false, saving: false, status: "loading", error: "", timer: null, task: null } });
  const get = (id) => nodes(view.render()).find((n) => n.key === id);
  return { view, values, context, calls, cx, box, get, on, write: (value) => { text = value; }, elapse: () => { for (const t of timers.splice(0)) t.fn?.(cx); },
    load: async () => { view.render(); await new Promise((r) => setImmediate(r)); },
    pencil: () => { const b = get("note-edit"); b.handlers.on_mouse_down({}, cx); b.handlers.on_click({}, cx); } };
}

test("FORMATTED NOTE: it opens rendered and takes no keyboard; the pencil and a double-click open the editor", async () => {
  for (const dialog of [false, true]) {
    const m = noteCopy("**bold**", { dialog });
    await m.load();
    assert.deepEqual([m.get("note-markdown").style.text, m.get("note-markdown").style.raw_html], [["**bold**"], [false]]);
    assert.equal(m.get("the-editor"), undefined);
    m.elapse();
    assert.deepEqual(m.calls, []);
    m.get("note-text").handlers.on_mouse_down({ click_count: 1 }, m.cx);
    assert.equal(m.get("the-editor"), undefined);
    m.get("note-text").handlers.on_mouse_down({ click_count: 2 }, m.cx);
    m.elapse();
    assert.ok(m.get("the-editor"));
    assert.equal(m.get("note-markdown"), undefined);
    assert.deepEqual(m.calls, ["focus"]);
    m.pencil();
    assert.ok(m.get("note-markdown"));
    m.pencil();
    assert.ok(m.get("the-editor"));
  }
});

test("FORMATTED NOTE: Esc ends the editing only; the next one is the view's", async () => {
  const m = noteCopy("text", { dialog: true });
  await m.load();
  m.pencil();
  m.get("note-editor").handlers.on_key_down({ key: "a" }, m.cx);
  assert.ok(m.get("the-editor"));
  m.calls.length = 0;
  m.get("note-editor").handlers.on_key_down({ key: "escape" }, m.cx);
  assert.deepEqual(m.calls, ["stop", "blur"]);
  assert.ok(m.get("note-markdown"));
  m.get("notes-framed").handlers.on_key_down({ key: "escape" }, m.cx);
  assert.equal(m.calls.at(-1), "herdr-tabs.close-notes");
});

test("FORMATTED NOTE: leaving the editor formats the note with its unsaved text; another app in front does not", async () => {
  const m = noteCopy("old");
  await m.load();
  m.pencil(); m.elapse();
  m.view.note.state.set_value("typed"); m.view.note.dirty = true;
  m.box.active = false;
  m.on.blur({}, m.cx); m.elapse();
  assert.ok(m.get("the-editor"));
  m.box.active = true;
  m.on.blur({}, m.cx); m.on.focus(); m.elapse();
  assert.ok(m.get("the-editor"), "the keyboard came back at once");
  m.on.blur({}, m.cx);
  const pencil = m.get("note-edit"); // the press took the keyboard: it ends the editing, it does not open it again
  pencil.handlers.on_mouse_down({}, m.cx); m.elapse(); pencil.handlers.on_click({}, m.cx);
  assert.deepEqual(m.get("note-markdown").style.text, ["typed"]);
  assert.equal(m.view.note.dirty, true);
});

test("FORMATTED NOTE: an agent's text shows at once, an empty note says how to write", async () => {
  const m = noteCopy("  \n");
  await m.load();
  assert.equal(m.get("note-markdown"), undefined);
  assert.match(m.get("note-text").items[0].items[0], /Double-click here/);
  m.view.replace("from an agent");
  assert.deepEqual(m.get("note-markdown").style.text, ["from an agent"]);
});

test("a note emptied outside (space-note.py set --rev) shows the empty line", async () => {
  const m = noteCopy("- a line\n");
  await m.load();
  assert.deepEqual(m.get("note-markdown").style.text, ["- a line\n"]);
  m.write("");
  m.view.load();
  await new Promise((r) => setImmediate(r));
  assert.equal(m.get("note-markdown"), undefined);
  assert.match(m.get("note-text").items[0].items[0], /Double-click here/);
  assert.equal(m.view.note.disk, "");
});

test("MOD MEMORY GUARD: the expanded Notes loaded again in the same dialog stays open; another dialog's flag is not taken", async () => {
  for (const [overlay, kept] of [["o1", true], ["o2", false]]) {
    const m = noteCopy("text", { dialog: true }), flag = { overlay: "o1", terminal: "t9", arrange: "row" }, closed = [];
    Object.assign(m.context, { closeOverlay: (id) => closed.push(id) });
    m.values["space-notes.dialog"] = flag;
    await m.view.close();
    assert.equal(m.values["space-notes.dialog"], null);
    m.context.props = () => ({ view: "dialog", overlay, framed: true });
    const copy = vm.runInContext("Object.create(SpaceNotes.prototype)", m.context);
    copy.watchNotes = () => {};
    m.cx.new = () => null;
    m.cx.timer.every = () => ({ cancel() {} });
    copy.init({}, m.cx);
    assert.deepEqual(m.values["space-notes.dialog"] ?? null, kept ? flag : null);
    copy.closeStale();
    assert.deepEqual(closed, kept ? [] : ["o2"]);
  }
});

test("MOD MEMORY GUARD: the Notes card beside the terminal, loaded again, still closes on Esc", async () => {
  const m = noteCopy("text"), state = { id: "ov1", child: "notes", at: 1 }, closed = [];
  m.context.closeOverlay = (id) => closed.push(id);
  m.context.props = () => ({ panelOverlay: true, panelChild: "notes", framed: true, overlay: "ov1" });
  Object.assign(m.values, { "herdr.responsive": { mode: "medium" }, "herdr.responsive.panel": state });
  await m.view.close();
  assert.equal(m.values["herdr.responsive.panel"], null);
  await m.load();
  assert.equal(m.values["herdr.responsive.panel"].id, "ov1");
  m.get("notes-framed").handlers.on_key_down({ key: "escape" }, m.cx);
  assert.deepEqual(closed, ["ov1"]);
});

test("PANEL VIEWS: the panel header has the expand button, the dialog the collapse button; a dropped dialog closes itself", () => {
  const values = { "space-notes.dialog": { overlay: "ov7" } }, closed = [], runs = [];
  let view = null;
  const context = vm.createContext({ View: class {}, div: element, svg: element, h_flex: element, v_flex: element,
    theme: () => new Proxy({}, { get: () => "#abcdef" }), ...integration("/w/_herdr"), terminals: () => [], spaces: () => [], layout: () => null,
    shared: (key) => values[key], setShared: (key, value) => { values[key] = value; }, run: (name, args) => runs.push([name, args]),
    closeOverlay: (id) => closed.push(id), props: () => (view ? { view, overlay: "ov7" } : null), settings: () => ({}), window: () => null });
  for (const file of MODULES) vm.runInContext(source(file), context);
  const make = (extra) => vm.runInContext(`Object.assign(Object.create(SpaceNotes.prototype), { note: { asked: true, state: null } }, ${JSON.stringify(extra)})`, context);
  const ids = (el) => nodes(el).map((n) => n.key).filter(Boolean);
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

// ---- NOTES VIEW (../notes-view.js) and the controller (overseer.js)

// The shown child of the stack beside the note.
const beside = (n) => n.children.find((c) => c.id === n.active)?.content;
const LINE = { mod: "space-notes", props: { view: "overseer" } };
const OVERSEER = { address: "t9", state: "live", labels: { "herdr.overseer": "1" }, cwd: "/w/orc", program: { name: "Claude Code", agent: true }, turn: 1, status: "idle" };

function views({ width = 663, mode = "wide", over = integration("/w/_herdr", {}, "/w/orc"), size = { width: 1800, height: 1100 } } = {}) {
  const m = { values: { "herdr.responsive": { mode, short: false, region: "panel" } }, terminals: [OVERSEER], spaces: [{ id: "s1", name: "one" }],
    overlays: [], closed: [], runs: [], execs: [], size, answer: { state: "live", waiting: false }, sets: 0 };
  // As deep as the real layout: root > work > work-body > sheet > panel.
  const inside = (ids, child) => (ids.length ? { id: ids[0], type: "row", children: [{ id: `${ids[0]}-before`, type: "block" }, inside(ids.slice(1), child)] } : child);
  m.layout = inside(["root", "work", "work-body", "sheet"], { id: "panel", type: "column", size: { px: width }, children: [{ id: "panel-body", type: "stack",
    active: "notes", children: [{ id: "jobs", type: "block", content: { mod: "herdr-jobs" } }, { id: "notes", type: "block", content: { mod: "space-notes" } }] }] });
  const depth = (v) => (v && typeof v === "object" ? 1 + Math.max(0, ...Object.values(v).map(depth)) : 0);
  const win = () => ({ visible: true });
  win.viewport_size = () => m.size;
  m.context = vm.createContext({ View: class {}, ...over, terminals: () => m.terminals, spaces: () => m.spaces, panes: () => [], layout: () => m.layout,
    shared: (key) => m.values[key] ?? null, setShared: (key, value) => { m.values[key] = value; }, props: () => null, settings: () => ({ zoom: 1 }), window: win,
    openOverlay: (spec) => { m.overlays.push(plain(spec)); return `ov${m.overlays.length}`; }, closeOverlay: (id) => m.closed.push(id),
    run: (command, args) => {
      if (depth(args) > 16) throw new Error("a host argument may not nest more than 16 levels deep"); // Herdr's own limit
      m.runs.push([command, args]);
      if (command === "layout.set") { m.layout = plain(args.layout); m.sets++; }
      if (command === "layout.show" || command === "layout.hide") find(m.layout, args.id).hidden = command === "layout.hide";
      if (command === "layout.select") find(m.layout, args.stack).active = args.child;
    },
    exec: async (...args) => { m.execs.push(args); if (m.answer instanceof Error) throw m.answer; return { code: 0, stdout: JSON.stringify(m.answer) }; },
    console: { log: (line) => (m.lines ??= []).push(line) } });
  for (const file of ["../responsive.js", "../terminal-icon.js", "../notes-view.js", "overseer.js"]) vm.runInContext(source(file), m.context);
  m.sync = () => { const before = m.runs.length; vm.runInContext("syncNotesPanel()", m.context); return m.runs.slice(before).map(([c]) => c); };
  m.panel = () => find(m.layout, "panel");
  m.shown = () => m.panel().children.filter((c) => !c.hidden).map((c) => c.id);
  m.controller = vm.runInContext("new Overseer()", m.context);
  m.tick = async (now) => { m.controller.tick(now); await new Promise((r) => setImmediate(r)); };
  return m;
}

test("the side panel shows the terminal left of the note from 640 px, above it below that, with some slack at the edge", () => {
  const m = views();
  assert.deepEqual(m.sync(), ["layout.set"]);
  assert.equal(m.panel().type, "row");
  assert.deepEqual(m.shown(), ["notes-terminal", "panel-body"]);
  assert.deepEqual(beside(m.panel().children[0]), { terminal: "t9" });
  assert.deepEqual(m.sync(), [], "nothing changed: no second write");
  m.panel().size.px = 610;
  assert.deepEqual(m.sync(), [], "40 px of slack before it turns");
  m.panel().size.px = 590;
  assert.deepEqual(m.sync(), ["layout.set"]);
  assert.equal(m.panel().type, "column");
  m.panel().size.px = 630;
  assert.deepEqual(m.sync(), []);
});

test("a phone shows the terminal above the note", () => {
  const m = views({ mode: "phone" });
  m.sync();
  assert.equal(m.panel().type, "column");
});

test("the terminal shows with the note only: another panel hides it at once, also one shown past the panel callers", () => {
  const m = views();
  m.sync();
  vm.runInContext('openPanel("jobs")', m.context);
  assert.deepEqual(m.shown(), ["panel-body"]);
  vm.runInContext('openPanel("notes")', m.context);
  assert.deepEqual(m.shown(), ["notes-terminal", "panel-body"]);
  find(m.layout, "panel-body").active = "jobs";
  assert.deepEqual(m.sync(), ["layout.hide"]);
  m.terminals = [{ ...OVERSEER, address: "t10" }];
  m.sync();
  assert.deepEqual(m.shown(), ["panel-body"], "a new terminal does not show beside another panel");
});

test("the dragged divider is kept for each arrangement and comes back with a new terminal", () => {
  const m = views();
  m.sync();
  m.panel().children[0].size = { weight: 0.7 }; m.panel().children[1].size = { weight: 0.3 };
  m.sync();
  m.terminals = [{ ...OVERSEER, address: "t10" }];
  assert.deepEqual(m.sync(), ["layout.set"]);
  assert.deepEqual(m.panel().children.map((c) => c.size), [{ weight: 0.7 }, { weight: 0.3 }]);
  assert.equal(beside(m.panel().children[0]).terminal, "t10");
});

test("a missing terminal keeps its place: one line stands there and the note keeps its side and size", () => {
  const m = views();
  m.sync();
  m.panel().children[0].size = { weight: 0.7 }; m.panel().children[1].size = { weight: 0.3 };
  m.sync();
  m.terminals = [];
  m.panel().children[0].children.shift(); // Herdr takes an ended terminal's block out itself
  assert.deepEqual([m.shown(), m.panel().type], [["notes-terminal", "panel-body"], "row"], "the place is still there");
  assert.deepEqual(m.sync(), ["layout.set"]);
  assert.deepEqual([m.shown(), m.panel().type, beside(m.panel().children[0])], [["notes-terminal", "panel-body"], "row", LINE]);
  assert.deepEqual(m.panel().children.map((c) => c.size), [{ weight: 0.7 }, { weight: 0.3 }]);
  assert.deepEqual(m.sync(), []);
  m.terminals = [OVERSEER];
  assert.deepEqual(m.sync(), ["layout.set"]);
  assert.deepEqual([beside(m.panel().children[0]), m.panel().children[0].size], [{ terminal: "t9" }, { weight: 0.7 }]);
  const fresh = views();
  fresh.terminals = [];
  fresh.sync();
  assert.deepEqual([fresh.shown(), beside(fresh.panel().children[0])], [["notes-terminal", "panel-body"], LINE], "also before its first start");
});

test("no Orchestrator folder: the note alone; a layout with no notes child is left alone", () => {
  const over = integration("/w/_herdr", {}, "/w/orc"), m = views({ over });
  m.sync();
  m.terminals = [];
  m.context.hasOrchestrator = () => false;
  assert.deepEqual(m.sync(), ["layout.set"]);
  assert.deepEqual([m.shown(), m.panel().type, m.panel().divider], [["panel-body"], "column", undefined]);
  assert.deepEqual(m.sync(), []);
  m.layout = { id: "root", children: [] };
  assert.deepEqual(m.sync(), []);
});

test("the expanded Notes: a dialog of both blocks, and the side panel then has no second copy of the terminal", () => {
  const m = views();
  m.sync();
  vm.runInContext("openNotesDialog()", m.context);
  const spec = m.overlays.at(-1);
  assert.equal(spec.kind, "dialog");
  assert.deepEqual(spec.layout.children.map((c) => c.content ?? beside(c)), [{ terminal: "t9" }, { mod: "space-notes", props: { view: "dialog", framed: true } }]);
  assert.equal(m.values["space-notes.dialog"].overlay, "ov1");
  assert.deepEqual(m.shown(), ["panel-body"]);
  vm.runInContext("closeNotesDialog()", m.context);
  assert.deepEqual(m.sync(), ["layout.show"]);
  assert.deepEqual(m.shown(), ["notes-terminal", "panel-body"]);
});

test("the expanded Notes opens again when the window size or its terminal changed, not when the user closed it", () => {
  const m = views();
  vm.runInContext("openNotesDialog()", m.context);
  m.controller.tick(1);
  assert.equal(m.overlays.length, 1);
  m.size = { width: 1500, height: 900 };
  m.controller.tick(2);
  assert.deepEqual([m.overlays.length, m.closed], [2, ["ov1"]]);
  m.controller.tick(3);
  m.values["space-notes.dialog"] = null; // the user closed it
  m.controller.tick(4);
  assert.equal(m.overlays.length, 2);
  vm.runInContext("openNotesDialog()", m.context);
  m.controller.tick(5);
  m.values["space-notes.dialog"] = null; // Herdr closed it: its terminal ended
  m.terminals = [{ address: "t1", state: "live" }];
  m.controller.tick(6);
  assert.deepEqual(beside(m.overlays.at(-1).layout.children[0]), LINE, "open again, with the line in its place");
  const count = m.overlays.length;
  m.controller.tick(7);
  assert.equal(m.overlays.length, count);
  m.terminals = [OVERSEER];
  m.controller.tick(8);
  assert.deepEqual(beside(m.overlays.at(-1).layout.children[0]), { terminal: "t9" });
  m.context.hasOrchestrator = () => false;
  m.terminals = [{ address: "t1", state: "live" }];
  m.controller.tick(9);
  assert.equal(m.overlays.at(-1).mod, "space-notes", "no folder: the note alone");
});

test("the panel over the terminals (medium, tablet) shows the terminal and the note as a dialog of both", () => {
  const m = views({ mode: "medium" });
  m.sync();
  assert.equal(vm.runInContext('openPanelOverlay("notes")', m.context), true);
  const spec = m.overlays.at(-1);
  assert.deepEqual(spec.layout.children.map((c) => c.content ?? beside(c)), [{ terminal: "t9" },
    { mod: "space-notes", props: { panelOverlay: true, panelChild: "notes", framed: true } }]);
  assert.equal(m.values["herdr.responsive.panel"].terminal, "t9");
  m.terminals = [];
  m.sync();
  m.values["herdr.responsive.panel"] = null;
  vm.runInContext('openPanelOverlay("notes")', m.context);
  assert.deepEqual(beside(m.overlays.at(-1).layout.children[0]), LINE);
  m.context.hasOrchestrator = () => false;
  m.sync();
  m.values["herdr.responsive.panel"] = null;
  vm.runInContext('openPanelOverlay("notes")', m.context);
  assert.equal(m.overlays.at(-1).mod, "space-notes", "no folder: the card as before");
});

test("the controller runs the tick at once while the terminal is missing, then only on a change, 30 s apart at most", async () => {
  const m = views();
  const other = { address: "t1", state: "live", cwd: "/w/orc", program: { name: "Codex", agent: true }, turn: 1, status: "working" };
  m.terminals = [other];
  m.answer = { state: "started", waiting: true, address: "t9" };
  await m.tick(1000);
  assert.equal(m.execs.length, 1);
  assert.deepEqual(plain(m.execs[0].slice(0, 2)), ["python3", ["/w/_herdr/bin/overseer.py", "tick"]]);
  await m.tick(2000);
  assert.equal(m.execs.length, 1, "the next try waits");
  m.terminals = [other, OVERSEER];
  m.answer = { state: "live", waiting: false };
  await m.tick(20000);
  assert.equal(m.execs.length, 1);
  await m.tick(31000);
  assert.equal(m.execs.length, 2);
  await m.tick(90000);
  assert.equal(m.execs.length, 2, "nothing changed: no Python");
  m.terminals = [{ ...other, turn: 2 }, { ...OVERSEER, turn: 5, status: "working" }];
  await m.tick(120000);
  assert.equal(m.execs.length, 3);
  m.terminals = [{ ...other, turn: 2 }, { ...OVERSEER, turn: 5 }];
  await m.tick(180000);
  assert.equal(m.execs.length, 3, "its status alone is no change");
  m.terminals = [{ ...other, turn: 2 }, { ...OVERSEER, turn: 6 }];
  await m.tick(240000);
  assert.equal(m.execs.length, 4, "its own turn: its session may be another one");
});

test("the controller reads the spaces and panes once per look, and not at all in the 30 s after a run", async () => {
  const m = views(), reads = { spaces: 0, panes: 0 };
  for (const name of Object.keys(reads)) {
    const read = m.context[name];
    m.context[name] = () => { reads[name] += 1; return read(); };
  }
  m.terminals = [{ address: "t1", state: "live", cwd: "/w/repo", program: { agent: true }, turn: 1 }, OVERSEER];
  m.answer = { state: "live", waiting: false };
  for (const [now, count] of [[40000, 1], [42000, 1], [69999, 1], [70000, 2], [72000, 3]]) {
    await m.tick(now);
    assert.deepEqual([now, reads], [now, { spaces: count, panes: count }]);
  }
  assert.equal(m.execs.length, 1);
});

test("the controller: a missing terminal is tried again though nothing changed; a remote space is no change", async () => {
  const m = views(), spaces = [{ id: "s1", name: "one", tabs: [] }, { id: "r1", name: "far", machine: "box", tabs: [] }];
  m.context.spaces = () => spaces;
  m.terminals = [{ address: "t1", state: "live" }];
  m.answer = { state: "failed", waiting: false, retry_at: 50 };
  for (const [now, runs] of [[40000, 1], [49999, 1], [50000, 2]]) {
    await m.tick(now);
    assert.equal(m.execs.length, runs, String(now));
  }
  m.terminals = [...m.terminals, OVERSEER];
  m.answer = { state: "live", waiting: false };
  await m.tick(90000);
  assert.equal(m.execs.length, 3);
  spaces[1].name = "further";
  await m.tick(130000);
  assert.equal(m.execs.length, 3);
  spaces[0].name = "other";
  await m.tick(140000);
  assert.equal(m.execs.length, 4);
});

test("the controller: a worker's turn is no change, and a line due later waits until then unless something changes", async () => {
  const m = views();
  const worker = { address: "t1", state: "live", cwd: "/w/repo", program: { name: "Codex", agent: true }, turn: 1, status: "working" };
  m.terminals = [worker, OVERSEER];
  m.answer = { state: "live", waiting: true, again_at: 600 };
  await m.tick(40000);
  assert.equal(m.execs.length, 1);
  m.terminals = [{ ...worker, turn: 2 }, OVERSEER];
  await m.tick(80000);
  assert.equal(m.execs.length, 1);
  await m.tick(600000);
  assert.equal(m.execs.length, 2, "the line is due");
  m.terminals = [{ ...worker, status: "blocked" }, OVERSEER];
  await m.tick(640000);
  assert.equal(m.execs.length, 3);
  m.answer = { state: "live", waiting: true };
  m.terminals = [worker, OVERSEER];
  await m.tick(680000);
  await m.tick(711000);
  assert.equal(m.execs.length, 5, "a loss waits: every 30 s");
});

test("the controller looks for conflicts when look_at has passed and an agent worked since the last look", async () => {
  const m = views();
  const worker = { address: "t1", state: "live", program: { agent: true }, turn: 1, status: "idle", parent: "t9", labels: {} };
  m.terminals = [OVERSEER, worker];
  m.answer = { state: "live", waiting: false, looked: true, look_at: 100 + 120 };
  await m.tick(100_000);
  await m.tick(230_000);
  assert.equal(m.execs.length, 1, "nobody worked");
  worker.status = "working";
  m.answer = { state: "live", waiting: false, looked: true, look_at: 232 + 120 };
  await m.tick(232_000);
  assert.equal(m.execs.length, 2);
  await m.tick(240_000);
  worker.status = "blocked";
  m.answer = { state: "live", waiting: false, looked: false, look_at: 232 + 120 };
  await m.tick(264_000);
  assert.equal(m.execs.length, 3, "a change, between two looks");
  await m.tick(350_000);
  assert.equal(m.execs.length, 3);
  m.answer = { state: "live", waiting: false, looked: true, look_at: 353 + 120 };
  await m.tick(353_000);
  assert.equal(m.execs.length, 4, "the work before that run is still looked at");
  await m.tick(480_000);
  assert.equal(m.execs.length, 4, "nobody worked since");
  worker.status = "working";
  m.answer = { state: "live", waiting: false, looked: true }; // no two Orchestrators share a repo any more
  await m.tick(520_000);
  const runs = m.execs.length;
  await m.tick(900_000);
  assert.equal(m.execs.length, runs);
});

test("the controller waits for retry_at, says a failure once, and does nothing without an Orchestrator folder", async () => {
  const m = views();
  m.terminals = [{ address: "t1", state: "live" }];
  m.answer = { state: "failed", waiting: true, why: "no launcher", retry_at: (Date.now() + 600000) / 1000 };
  await m.tick(Date.now());
  await m.tick(Date.now() + 300000);
  assert.equal(m.execs.length, 1);
  await m.tick(Date.now() + 601000);
  assert.equal(m.execs.length, 2);
  assert.deepEqual(m.lines, ["space-notes: overseer: no launcher"]);
  assert.deepEqual([m.values["space-notes.overseer"].why, m.values["space-notes.overseer"].retry_at], ["no launcher", m.answer.retry_at]);
  m.answer = { state: "started", waiting: true, address: "t9" };
  await m.tick(Date.now() + 1300000);
  assert.equal(m.values["space-notes.overseer"], null);
  const none = views({ over: unregistered("/w/_herdr") });
  none.terminals = [{ address: "t1", state: "live" }];
  await none.tick(1000);
  assert.equal(none.execs.length, 0);
});

test("the line in the terminal's place says when it is back", () => {
  const context = vm.createContext({ View: class {}, ...integration("/w/_herdr"), shared: () => null, setShared() {} });
  for (const file of MODULES) vm.runInContext(source(file), context);
  const text = (missing, now) => vm.runInContext(`missingText(${JSON.stringify(missing)}, ${now})`, context);
  const at = new Date(2026, 0, 5, 18, 2).getTime();
  assert.equal(text(null, at), "Starting…");
  assert.equal(text({ retry_at: at / 1000 }, at - 60000), "Starts again at 18:02");
  assert.equal(text({ retry_at: at / 1000 }, at), "Starting…");
  assert.equal(text({ held: "shutdown" }, at), "Herdr is shutting down");
  assert.equal(text({ held: "restore due" }, at), "Waits for the session restore");
});

// ---- OVERSEER SUGGESTIONS (suggestions.js)

const NOW = 1_700_000_000_000;
const suggestion = (id, extra = {}) => ({ id, at: NOW, state: "open", state_at: NOW, rev: 1, title: `title ${id}`, text: `text ${id}`, edited: false,
  terminal: null, why: null, space: "s1", links: [], answer: null, ...extra });
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

// The Notes with cards: copies share `values`; `answers[verb]` is what bin/suggestions.py prints.
function suggestionViews(items = [], { over = integration("/w/_herdr", {}, "/w/orc") } = {}) {
  const m = { values: { "space-notes.suggestions": { items, waiting: false } }, writes: [], execs: [], runs: [], answers: {}, fields: [], opened: [], watches: [], now: NOW,
    terminals: [{ ...OVERSEER }], scan: { items, waiting: false } };
  m.context = vm.createContext({ View: class {}, div: element, svg: element, h_flex: element, v_flex: element,
    Editor: { new: () => element().id("the-editor") }, TextView: { markdown: (id, value) => element().id(id).text(value) }, Textarea: { new: (s) => element().id("field").state(s) },
    TextareaState: { new: ({ value }) => { const s = { text: value, on: (e, fn) => { s[`on_${e}`] = fn; }, value: () => s.text, set_value: (v) => { s.text = v; }, set_soft_wrap() {},
      set_auto_grow() {}, focus: () => { s.focused = true; }, blur: () => { s.focused = false; s.on_blur?.(); }, release: () => { s.released = true; } }; m.fields.push(s); return s; } },
    theme: () => new Proxy({}, { get: (_t, key) => String(key) }), ...over, spaces: () => [{ id: "s1", name: "one", tabs: [] }], panes: () => [], terminals: () => m.terminals,
    shared: (key) => m.values[key] ?? null, setShared: (key, value) => { m.writes.push(key); m.values[key] = value; }, run: (...a) => m.runs.push(plain(a)),
    props: () => null, settings: () => ({}), window: () => ({ active: true }), checking: () => false, Date: class extends Date { static now() { return m.now; } },
    layout: () => ({ id: "panel", children: [{ id: "panel-body", active: "notes" }] }), watchFolder: () => new Promise((resolve) => m.watches.push(resolve)),
    exec: async (cmd, args) => { if (cmd !== "python3") return { code: 0, stdout: "" }; m.execs.push(args.slice(1));
      const out = args[1] === "scan" ? m.scan : m.answers[args[1]] ?? { ok: true }; return { code: out.ok === false ? 3 : 0, stdout: JSON.stringify(out) }; } });
  for (const file of MODULES) vm.runInContext(source(file), m.context);
  const cx = { stop_propagation() {}, notify() {}, open_url: (url) => m.opened.push(url), spawn: (fn) => fn(cx),
    timer: { after: (_ms, fn) => { const t = { fn, cancel() { t.fn = null; } }; (m.timers ??= []).push(t); return t; }, every() {} } };
  m.cx = cx;
  m.elapse = () => { for (const t of (m.timers ?? []).splice(0)) t.fn?.(cx); };
  m.copy = () => {
    const view = vm.runInContext("Object.create(SpaceNotes.prototype)", m.context);
    m.context.cx = cx;
    return Object.assign(view, { cx, keysAt: null, cards: vm.runInContext("new SuggestionCards(cx)", m.context),
      note: { asked: true, status: "saved", state: { value: () => "the note", blur() {}, focus() {} } } });
  };
  m.nodes = (view) => nodes(view.render());
  m.get = (view, id) => m.nodes(view).find((n) => n.key === id);
  m.ids = (view) => m.nodes(view).map((n) => n.key).filter(Boolean);
  m.words = (view) => m.nodes(view).flatMap((n) => n.items.filter((k) => typeof k === "string"));
  m.click = async (view, id) => { m.get(view, id).handlers.on_click({}, cx); await flush(); };
  return m;
}

test("OVERSEER SUGGESTIONS: the cards stand above the note, whose bar has the pencil; with none the note fills the view", () => {
  const m = suggestionViews([suggestion("sa", { links: [{ label: "PR", url: "https://git.example/1" }] })]), view = m.copy();
  const ids = m.ids(view);
  assert.ok(ids.indexOf("suggestion-sa") < ids.indexOf("note-part") && ids.indexOf("note-part") < ids.indexOf("note-edit"));
  assert.equal(ids.filter((id) => id === "note-edit").length, 1);
  assert.deepEqual(m.get(view, "note-markdown").style.text, ["the note"]);
  assert.deepEqual(m.get(view, "suggestion-text-sa").style.text, ["text sa"]);
  const at = new Date(NOW), two = (n) => String(n).padStart(2, "0"), day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  for (const word of ["title sa", "one", day, "PR", "Edit", "Decline", "Approve"]) assert.ok(m.words(view).includes(word), word);
  m.get(view, "slink-sa-0").handlers.on_click({}, m.cx);
  assert.deepEqual(m.opened, ["https://git.example/1"]);
  assert.deepEqual(m.get(view, "note-part").style.flex_grow, [1]);
  m.values["space-notes.suggestions"] = { items: [], waiting: false };
  assert.ok(!m.ids(view).includes("suggestions") && m.ids(view).includes("note-edit"));
  assert.ok(!m.words(view).includes("Note"));
  assert.ok(m.words(view).includes("Saved"));
});

test("OVERSEER SUGGESTIONS: no Orchestrator folder, only the note", () => {
  const m = suggestionViews([suggestion("sa")], { over: unregistered("/w/_herdr") });
  assert.ok(!m.ids(m.copy()).some((id) => id.startsWith("suggestion")));
});

test("OVERSEER SUGGESTIONS: Approve sends the revision on screen, Decline closes the card at once, a refusal shows", async () => {
  const m = suggestionViews([suggestion("sa", { rev: 4 }), suggestion("sb"), suggestion("sc")]), view = m.copy();
  m.answers.approve = { ok: true, state: "approved" };
  await m.click(view, "sapprove-sa");
  await m.click(view, "sdecline-sb");
  assert.deepEqual(plain(m.execs), [["approve", "--id", "sa", "--rev", "4"], ["decline", "--id", "sb"]]);
  assert.ok(m.words(view).includes("Sending…"));
  assert.ok(!m.ids(view).includes("suggestion-sb") && !m.ids(view).includes("sapprove-sa"));
  m.answers.approve = { ok: false, error: "refused: the suggestion changed: read it again" };
  await m.click(view, "sapprove-sc");
  assert.ok(m.words(view).includes("refused: the suggestion changed: read it again") && m.ids(view).includes("sapprove-sc"));
  m.values["space-notes.suggestions"] = { items: [suggestion("sa", { rev: 4, state: "approved", answer: { state: "held", why: "dialog" } })], waiting: true };
  assert.ok(m.words(view).some((w) => /has a dialog open/.test(w)));
});

test("OVERSEER SUGGESTIONS: the states of an approved card", async () => {
  const sent = { state: "sent", why: null, sent_at: NOW };
  const m = suggestionViews(), view = m.copy();
  const show = (extra) => { m.values["space-notes.suggestions"] = { items: [suggestion("sa", extra)], waiting: false }; return m.words(view); };
  assert.ok(show({ state: "approved", answer: sent }).includes("Starting…"));
  assert.ok(!m.ids(view).includes("sretry-sa"));
  m.now = NOW + 11 * 60000;
  assert.ok(show({ state: "approved", answer: sent }).includes("The Overseer has not started it yet."));
  assert.ok(m.ids(view).includes("sretry-sa") && !m.ids(view).includes("sdecline-sa"));
  assert.ok(show({ state: "failed", why: "no launcher" }).includes("Not started: no launcher"));
  assert.ok(m.ids(view).includes("sdecline-sa"));
  await m.click(view, "sretry-sa");
  assert.deepEqual(plain(m.execs), [["retry", "--id", "sa"]]);
  assert.ok(show({ state: "started", terminal: "tN" }).includes("Started"));
  await m.click(view, "sopen-sa");
  assert.deepEqual(m.runs, [["agent.focus", { terminal: "tN" }]]);
});

test("OVERSEER SUGGESTIONS: a text being edited goes over to another copy, and Save sends it", async () => {
  const m = suggestionViews([suggestion("sa")]), panel = m.copy(), dialog = m.copy();
  await m.click(panel, "sedit-sa");
  assert.deepEqual([m.fields.length, m.fields[0].focused, m.ids(panel).includes("sapprove-sa")], [1, true, false]);
  m.fields[0].text = "my words"; m.fields[0].on_change({}, m.cx);
  panel.handoff();
  assert.ok(!m.ids(dialog).includes("field"), "no field is made in a render");
  assert.deepEqual(m.get(dialog, "suggestion-text-sa").style.text, ["my words"]);
  m.elapse();
  assert.deepEqual([m.fields[1].text, m.fields[1].focused], ["my words", undefined]);
  assert.ok(m.ids(dialog).includes("field"));
  m.fields[1].text = "my words again"; m.fields[1].on_change({}, m.cx);
  m.ids(dialog); // a render between two keys keeps what was typed
  assert.equal(m.fields[1].text, "my words again");
  m.get(dialog, "sfield-sa").handlers.on_key_down({ key: "escape" }, m.cx);
  m.ids(panel); m.elapse();
  assert.equal(m.fields[0].text, "my words again");
  m.answers.edit = { ok: true, rev: 2 };
  await m.click(dialog, "ssave-sa");
  assert.deepEqual(plain(m.execs), [["edit", "--id", "sa", "--text=my words again"]]);
  assert.deepEqual(m.get(dialog, "suggestion-text-sa").style.text, ["my words again"]);
  assert.ok(m.fields[1].released);
  await m.click(dialog, "sapprove-sa");
  assert.deepEqual(plain(m.execs.at(-1)), ["approve", "--id", "sa", "--rev", "2"]);
  m.ids(panel); m.elapse();
  assert.ok(m.fields[0].released);
});

test("OVERSEER SUGGESTIONS: Cancel keeps the text; a card taken back while it is edited stays until Save or Cancel", async () => {
  const m = suggestionViews([suggestion("sa")]), view = m.copy();
  await m.click(view, "sedit-sa");
  m.fields[0].text = "half"; m.fields[0].on_change({}, m.cx); m.elapse();
  m.values["space-notes.suggestions"] = { items: [], waiting: false };
  assert.ok(m.ids(view).includes("suggestion-sa") && m.words(view).some((w) => /took this suggestion back/.test(w)));
  await m.click(view, "scancel-sa");
  assert.ok(!m.ids(view).includes("suggestion-sa"));
  assert.deepEqual([plain(m.execs), plain(m.values["space-notes.suggestion-drafts"])], [[], {}]);
});

test("OVERSEER SUGGESTIONS: a copy's own draft counts until it reads back, at most 2 s; another copy's draft counts at once", async () => {
  const m = suggestionViews([suggestion("sa")]), view = m.copy(), key = "space-notes.suggestion-drafts";
  const edited = () => m.ids(view).filter((id) => id.startsWith("ssave-"));
  await m.click(view, "sedit-sa");
  const own = m.values[key];
  m.values[key] = null;
  m.now += 1999;
  assert.deepEqual(edited(), ["ssave-sa"]);
  m.now += 1;
  assert.deepEqual(edited(), [], "a lost write is given up");
  m.values[key] = own;
  assert.deepEqual(edited(), ["ssave-sa"]);
  await m.click(view, "scancel-sa");
  m.values[key] = { sb: { text: "theirs", card: suggestion("sb") } };
  assert.deepEqual(edited(), ["ssave-sb"]);
});

test("OVERSEER SPINNER: the header's crown turns into the spinner only while the Overseer works", () => {
  const m = suggestionViews(), view = m.copy();
  const assets = () => m.nodes(view).map((n) => n.asset).filter(Boolean);
  assert.ok(assets().includes("mods/space-notes/crown-outline.svg") && !assets().some((a) => /spin/.test(a)));
  m.terminals[0].status = "working";
  assert.ok(!assets().includes("mods/space-notes/crown-outline.svg") && assets().some((a) => /^mods\/space-notes\/spin/.test(a)));
});

test("SuggestionReader: scans on a folder change, the Overseer's return and a finished card; writes only a change", async () => {
  const m = suggestionViews([suggestion("sa")]);
  const scans = () => m.execs.length;
  const reader = vm.runInContext("new SuggestionReader()", m.context);
  reader.start(m.cx);
  await flush();
  assert.deepEqual([scans(), m.writes], [1, []]);
  m.scan = { items: [suggestion("sa", { state: "approved", answer: { state: "sent", sent_at: NOW } })], waiting: false };
  m.watches.shift()(["x"]);
  await flush();
  assert.deepEqual([scans(), m.writes], [2, ["space-notes.suggestions"]]);
  reader.tick(m.now += 3600000);
  await flush();
  assert.equal(scans(), 2);
  m.terminals = [{ ...OVERSEER, address: "t10" }];
  reader.tick(m.now += 2000);
  await flush();
  assert.equal(scans(), 3);
  m.scan = { items: [suggestion("sa", { state: "started", state_at: m.now, terminal: "gone" })], waiting: false };
  m.watches.shift()([]);
  m.now += 200;
  await flush(); m.elapse(); await flush();
  const before = scans();
  reader.tick(m.now += 2000);
  await flush();
  reader.tick(m.now += 2000);
  await flush();
  assert.equal(scans(), before + 1, "once at once, then slowly");
});

test("SuggestionReader: nothing runs without an Orchestrator folder", async () => {
  const m = suggestionViews([suggestion("sa")], { over: unregistered("/w/_herdr") });
  vm.runInContext("new SuggestionReader()", m.context).start(m.cx);
  await flush();
  assert.deepEqual([m.execs, m.values["space-notes.suggestions"]], [[], null]);
});
