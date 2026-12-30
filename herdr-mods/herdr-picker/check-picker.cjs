// node --test herdr-mods/herdr-picker/check-picker.cjs: the Cmd+P picker's card (RESPONSIVE MODES): the overlay is 0.96 of
// the window with no frame (mod.json), the view draws a 640 px card centered in it, a press beside the card closes it,
// and on a narrow card the agent names truncate. responsive.js is loaded for real.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { integration, element, nodes, spaceSquare, squares } = require("../integration-fixture.cjs");

const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8")
  .replace(/^import .*;.*$/gm, "").replace(/^export default /gm, "").replace(/^export /gm, "");

const m = { size: null, closed: [], input: {}, value: "" };
const ctx = vm.createContext({
  ...integration("/w/herdr", {}, "/w/orchestrator"),
  View: class {}, div: element, svg: element, image: element, v_flex: element, h_flex: element,
  InputState: { new: () => ({ on: (k, f) => (m.input[k] = f), focus() {}, value: () => m.value }) }, Input: { new: () => element() },
  SpinPool: class {}, beginSpinners() {}, spinner: () => element(),
  spaces: () => [{ id: "s1", name: "[acme1] alpha", status: "working", active: true, tabs: [{ id: "c1", name: "[portal] layout", active: true }] }],
  agents: () => [{ tab: "c1", address: "a1", name: "claude-code-agent-with-a-long-name" }, { tab: "c1", address: "a2", name: "codex-second-agent" }],
  terminals: () => [], panes: () => [], focused: () => null, knownAgents: async () => [], hc: async () => ({ code: 1 }),
  exec: async () => ({ code: 0 }), run() {}, notify() {}, openOverlay() {},
  theme: () => ({ popover: "pop", border: "line", dim: "dim" }), settings: () => ({ zoom: 1 }),
  props: () => ({ overlay: "ov1" }), closeOverlay: (id) => m.closed.push(id),
  shared: () => null, setShared() {}, layout: () => ({ id: "root", children: [] }),
  window: Object.assign(() => ({ platform: "macos" }), { viewport_size: () => m.size }),
  spaceIcon: () => null, displayProgram: (a) => ({ name: a.name }), notesIcon: () => "crown", workFocus: () => ctx.focused(), closeTab() {},
  AGENTS: { claude: { label: "Claude", launcher: "herdr-claude" } }, defaultAgent: () => "claude", otherAgent: () => "claude", setDefaultAgent() {},
});
spaceSquare(ctx);
vm.runInContext(strip("../responsive.js"), ctx);
vm.runInContext(strip("../git-head.js"), ctx);
const Picker = vm.runInContext(`${strip("main.js").replace("class Picker extends View", "class Picker")}\nPicker`, ctx);
const pick = (expr) => vm.runInContext(expr, ctx);

function render(size) {
  m.size = size;
  const picker = new Picker();
  picker.init({}, { focus_handle: () => ({}), timer: { after() {} }, spawn() {}, notify() {} });
  return picker.render();
}
const who = (root) => nodes(root).find((n) => (n.items ?? []).some((i) => typeof i === "string" && i.includes("claude-code-agent")));

test("the overlay is a frameless 0.96 window share; the card keeps the popup look, 640 px at most, centered", () => {
  const overlay = JSON.parse(fs.readFileSync(path.join(__dirname, "mod.json"), "utf8")).overlay;
  assert.deepEqual([overlay.width, overlay.frame, overlay.at, overlay.offset, overlay.height], [0.96, "none", "top", 40, 0.8]);
  for (const size of [null, { width: 1440, height: 900 }]) {
    const root = render(size);
    assert.equal(root.key, "picker-frame");
    assert.deepEqual(root.style.items_center, []);
    const card = root.items[0];
    assert.equal(card.key, "picker");
    assert.deepEqual(card.style.max_w, [640]);
    assert.deepEqual([card.style.bg, card.style.border_color, card.style.rounded_lg, card.style.shadow_lg], [["pop"], ["line"], [], []]);
    // Desktop: the agent names keep their full width.
    assert.equal(who(card).style.truncate, undefined);
  }
});

test("a narrow window: the agent names truncate; a press beside the card closes the picker", () => {
  const root = render({ width: 390, height: 844 });
  const names = who(root);
  assert.deepEqual(names.style.truncate, []);
  assert.deepEqual(names.style.max_w, [Math.round(Math.floor(390 * 0.96) * 0.3)]);
  root.items[0].handlers.on_mouse_down_out({}, {});
  assert.deepEqual(m.closed, ["ov1"]);
});

test("Layout actions match only a deliberate filter, so tab and space filters keep their rows first", () => {
  const layoutMatch = vm.runInContext("layoutMatch", ctx);
  const a = { label: "Layout: tablet", layout: "tablet" };
  for (const f of ["", "ta", "tab", "desk", "one", "top", "out", "la"]) assert.equal(layoutMatch(a, f), false, f);
  for (const f of ["lay", "layout", "resp", "mob", "layout tab", "layout tablet", "layout "]) assert.equal(layoutMatch(a, f), true, f);
  assert.equal(layoutMatch(a, "layout phone"), false);
});

// mode "actions" = opened by Cmd+Shift+P (a fresh shared "herdr-picker.mode"); else Cmd+P's search mode.
function picker(mode = "search", spawn = () => {}) {
  const sh = ctx.shared, set = ctx.setShared;
  let v = mode === "actions" ? { mode: "actions", at: Date.now() } : null;
  ctx.shared = (k) => (k === "herdr-picker.mode" ? v : sh(k));
  ctx.setShared = (k, x) => { if (k === "herdr-picker.mode") v = x; else set(k, x); };
  try {
    const p = new Picker();
    p.init({}, { focus_handle: () => ({}), timer: { after() {} }, spawn, notify() {} });
    assert.equal(v, null, "the mode value is taken once");
    return p;
  } finally { ctx.shared = sh; ctx.setShared = set; }
}
const picks = (p) => p.rows().filter(vm.runInContext("isPick", ctx));

test("typing selects the first matching tab, as the shipped picker does; no tab match or no filter: the first row", () => {
  const firstPick = vm.runInContext("firstPick", ctx);
  assert.equal(firstPick([{ kind: "action" }, { kind: "goto" }, { kind: "ctx" }], "x"), 2);
  assert.equal(firstPick([{ kind: "action" }, { kind: "goto" }], "x"), 0);
  assert.equal(firstPick([{ kind: "action" }, { kind: "ctx" }], ""), 0);
  // Cmd+P lists no actions (they moved to Cmd+Shift+P): "layout" selects the tab "[portal] layout" and Enter shows it.
  const p = picker();
  const ran = [];
  ctx.run = (...args) => ran.push(args);
  try {
    m.value = "layout";
    m.input.change({}, { notify() {} });
    const rows = picks(p);
    assert.equal(rows.some((r) => r.kind === "action"), false);
    assert.equal(rows[p.at].kind, "ctx");
    m.closed.length = 0;
    m.input.submit({}, { notify() {} });
    assert.deepEqual(JSON.parse(JSON.stringify(ran)), [["tab.select", { id: "c1" }]]);
    assert.deepEqual(m.closed, ["ov1"]);
  } finally {
    ctx.run = () => {};
    m.value = "";
  }
});

test("Enter on the earlier row folds / unfolds the quiet spaces and keeps the picker open with that row selected", () => {
  const spaces = ctx.spaces;
  ctx.spaces = () => [{ id: "s2", name: "quiet", status: null, active: false, tabs: [{ id: "c2", name: "shell", active: false }] }];
  try {
    const p = picker();
    m.closed.length = 0;
    let notified = 0;
    const earlier = picks(p).find((r) => r.kind === "earlier");
    assert.ok(earlier);
    assert.equal(picks(p).some((r) => r.kind === "ctx"), false);
    p.go(earlier, { notify: () => notified++ });
    assert.equal(p.showEarlier, true);
    assert.equal(picks(p)[p.at].kind, "earlier");
    assert.equal(picks(p).some((r) => r.kind === "ctx" && r.ctx.id === "c2"), true);
    assert.deepEqual(m.closed, []);
    assert.equal(notified, 1);
  } finally {
    ctx.spaces = spaces;
  }
});

test("New Orchestrator runs the Cmd+Shift+O command and keeps the default agent (NEW ORCHESTRATOR)", () => {
  const p = picker("actions");
  const ran = [];
  const set = [];
  ctx.run = (...args) => ran.push(args);
  const setDefault = ctx.setDefaultAgent;
  ctx.setDefaultAgent = (k) => set.push(k);
  try {
    m.value = "new orc";
    m.input.change({}, { notify() {} });
    const row = picks(p)[p.at];
    assert.equal(row.kind, "action");
    assert.equal(row.a.label, "New Orchestrator");
    m.closed.length = 0;
    m.input.submit({}, { notify() {} });
    assert.deepEqual(m.closed, ["ov1"]);
    assert.deepEqual(JSON.parse(JSON.stringify(ran)), [["tab-namer.orc-tab"]]);
    assert.deepEqual(set, []);
    m.value = "orc";
    m.input.change({}, { notify() {} });
    assert.equal(picks(p)[p.at].a.label, "New Orchestrator");
    // No Orchestrator folder in the Settings: no New Orchestrator action.
    const has = ctx.hasOrchestrator;
    ctx.hasOrchestrator = () => false;
    try {
      const q = picker("actions");
      m.input.change({}, { notify() {} });
      assert.ok(!picks(q).some((r) => r.a?.label === "New Orchestrator"));
      m.value = "open feedbacks";
      m.input.change({}, { notify() {} });
      assert.ok(!picks(q).some((r) => r.a?.label === "Open feedbacks"));
    } finally { ctx.hasOrchestrator = has; }
  } finally {
    ctx.run = () => {};
    ctx.setDefaultAgent = setDefault;
    m.value = "";
  }
});

test("every row that can be picked has its id and look, lights up when selected and goes where it says", () => {
  const spaces = ctx.spaces, theme = ctx.theme;
  ctx.spaces = () => [...spaces(), { id: "s2", name: "quiet", status: null, active: false, tabs: [{ id: "c2", name: "shell", active: false }] }];
  ctx.theme = () => ({ hover: "hover", muted: "muted", foreground: "front", dim: "dim" });
  try {
    const search = picker();
    search.machines = ["m1"];
    search.showEarlier = true;
    const look = {};
    for (const p of [search, picker("actions")]) {
      const went = [];
      p.go = (r) => went.push(r);
      for (const [i, r] of picks(p).entries()) {
        p.at = i;
        const list = nodes(p.render()).find((n) => n.key === "pk-list");
        const lit = list.items.filter((n) => n.key && n.style.bg);
        assert.equal(lit.length, 1);
        const { key, style, handlers } = lit[0];
        if (key === "pk-earlier") continue;
        assert.deepEqual([style.bg, style.mx, style.px, style.h, style.rounded, style.items_center, style.cursor_pointer], [["hover"], [4], [10], [32], [7], [], []], key);
        const over = [];
        style.hover[0]({ bg: (color) => over.push(color) });
        assert.deepEqual(over, ["hover"]);
        handlers.on_click();
        assert.deepEqual(went.pop(), r, key);
        look[r.kind === "action" ? "pk-act" : key] = [style.gap[0], style.text_color?.[0], style.mt?.[0]];
      }
    }
    assert.deepEqual(look, {
      "pk-go-s1": [10, undefined, undefined], "pk-go-s2": [10, undefined, undefined], "pk-c1": [10, undefined, undefined], "pk-c2": [10, undefined, undefined],
      "pk-new": [8, "muted", 4], "pk-space-here": [8, "muted", undefined], "pk-space-m1": [8, "muted", undefined], "pk-act": [10, "front", undefined],
    });
  } finally { Object.assign(ctx, { spaces, theme }); }
});

async function opened(mode) {
  const jobs = [], asked = [], saved = { hc: ctx.hc, knownAgents: ctx.knownAgents };
  let draws = 0;
  ctx.hc = async (args) => (asked.push(args.join(" ")), { code: 0, stdout: JSON.stringify({ machines: [
    { name: "m1", state: "connected" }, { name: "m2", state: "offline" }, { name: "m3", state: "connected", temporary: true }] }) });
  ctx.knownAgents = async ({ on }) => (asked.push(`agents of ${on}`), [{ key: "claude", installed: true, run: ["claude", "--fast"], icon: "claude.svg" }]);
  try {
    const p = picker(mode, (fn) => jobs.push(fn({ notify() { draws++; } })));
    await Promise.all(jobs);
    return { p, asked, draws };
  } finally { Object.assign(ctx, saved); }
}

test("a space shows its favicon, else its letter on its color; a space seen without a color gets the least used one, once; ~ is dim", () => {
  const { spaces, shared, setShared, spaceIcon } = ctx, writes = [];
  let colors = { s2: "#123456", gone: "ansi3" };
  Object.assign(ctx, {
    spaces: () => ["alpha", "beta", "gamma", "~", "icon"].map((name, i) => ({ id: `s${i + 1}`, name, active: !i, tabs: [{ id: `c${i}`, name: `tab ${i}`, active: !i }] })),
    spaceIcon: (w, ps) => (Array.isArray(ps) && w.name === "icon" ? "five.svg" : null), shared: (key) => (key === "space.colors" ? colors : null), setShared: (key, value) => { writes.push(key); colors = JSON.parse(JSON.stringify(value)); },
  });
  try {
    const p = picker();
    p.showEarlier = true;
    writes.length = 0;
    const five = [["#22a99a", "A"], ["#123456", "B"], ["#e3814f", "G"], ["dim", "~"], ["five.svg"]];
    assert.deepEqual(squares(p.render()), [...five, ...five]);
    assert.deepEqual([writes, colors], [["space.colors"], { s2: "#123456", s1: "ansi6", s3: "ansi3", s5: "ansi4" }]);
    p.render();
    assert.equal(writes.length, 1, "nothing new: no write");
  } finally { Object.assign(ctx, { spaces, shared, setShared, spaceIcon }); }
});

test("Cmd+P offers a new space on each connected machine; Cmd+Shift+P starts an agent the way the app knows it", async () => {
  const { p, ...search } = await opened("search");
  assert.deepEqual(search, { asked: ["machine ls --json"], draws: 1 });
  assert.deepEqual([...p.rows().filter((r) => r.kind === "space").map((r) => r.machine)], [null, "m1"]);
  const { p: acts, ...actions } = await opened("actions");
  assert.deepEqual(actions, { asked: ["agents of null"], draws: 1 });
  const ran = [];
  ctx.run = (...args) => ran.push(args);
  try { acts.act({ agent: "claude", fallback: ["herdr-claude"] }); } finally { ctx.run = () => {}; }
  assert.deepEqual(JSON.parse(JSON.stringify(ran)), [["tab.new", { argv: ["herdr-claude", "--fast"] }]]);
  assert.equal(acts.actIcon({}, { agent: "claude" }).asset, "claude.svg");
  const spaces = ctx.spaces;
  ctx.spaces = () => spaces().map((s) => ({ ...s, machine: "m1" }));
  try { assert.ok((await opened("actions")).asked.includes("agents of m1")); } finally { ctx.spaces = spaces; }
});

// REVIEW DIALOG / PANEL VIEWS: "Review changes", "Answer questions", "Open feedbacks" and "Open notes" run
// herdr-tabs show-<item> (the item in its view, never closed by the action; check-tabs.cjs).
test("the Review changes, Answer questions, Open feedbacks and Open notes actions show the item in its view", () => {
  const action = pick("ACTIONS").find((a) => a.id === "review");
  assert.equal(action.label, "Review changes");
  assert.equal(action.need, "space");
  assert.equal(action.icon.svg, "mods/workspace-chrome/git-compare.svg");
  const acts = picker("actions");
  const ran = [];
  ctx.run = (...args) => ran.push(args);
  try { for (const id of ["review", "questions", "feedbacks", "notes"]) acts.act({ id }); } finally { ctx.run = () => {}; }
  assert.deepEqual(ran.map(([c]) => c), ["herdr-tabs.show-review", "herdr-tabs.show-questions", "herdr-tabs.show-feedbacks", "herdr-tabs.show-notes"]);
  const notes = pick("actionList")().find((a) => a.id === "notes"); // "notes" still finds it
  assert.deepEqual([notes.label, notes.keys, notes.icon.svg], ["Open Overseer", "notes", "crown"]);
  assert.equal(pick("ACTIONS").find((a) => a.id === "browser"), undefined); // the Browser panel was removed
});

// REVIEW DIALOG: Review changes shows only while the shown tab's terminal is in a git repo.
test("the Review changes action shows only for a focused terminal in a git repo", async () => {
  const saved = { focused: ctx.focused, exec: ctx.exec };
  const reviewShown = async (cwd, git) => {
    ctx.focused = () => (cwd ? { cwd } : null);
    ctx.exec = async (_p, args, opts) => (args.includes("--is-inside-work-tree") && git ? { code: 0, stdout: "true\n" } : { code: 128, stdout: "" });
    const jobs = [];
    const p = picker("actions", (fn) => jobs.push(fn({ notify() {} })));
    await Promise.all(jobs);
    return p.rows().some((r) => r.kind === "action" && r.a.id === "review");
  };
  assert.equal(await reviewShown("/w/repo", true), true);
  assert.equal(await reviewShown("/Users/me/Downloads", false), false);
  assert.equal(await reviewShown(null, true), false, "no terminal: no Review");
  let started = 0;
  ctx.exec = async () => { started++; };
  assert.equal(await pick("inGitRepo")(null), false);
  assert.equal(started, 0, "no folder, no git process");
  Object.assign(ctx, saved);
});

// CMD+P / CMD+SHIFT+P: Cmd+P searches spaces and tabs only; Cmd+Shift+P lists only the actions.
test("Cmd+P searches spaces and tabs only; Cmd+Shift+P lists only the actions, ending with Herdr's command palette", () => {
  const search = picker();
  assert.equal(search.mode, "search");
  const kinds = new Set(search.rows().map((r) => r.kind));
  assert.ok(kinds.has("goto") && kinds.has("ctx"));
  assert.ok(!kinds.has("action") && !kinds.has("acthead"));
  assert.ok(nodes(search.render()).some((n) => (n.items ?? []).includes("Go to…")));
  const acts = picker("actions");
  assert.equal(acts.mode, "actions");
  const rows = acts.rows();
  assert.deepEqual([...new Set(rows.map((r) => r.kind))], ["acthead", "action"]);
  assert.equal(rows.at(-1).a.id, "palette");
  assert.equal(rows.at(-1).a.label, "Command palette");
  assert.ok(nodes(acts.render()).some((n) => (n.items ?? []).includes("Actions")));
  const ran = [];
  ctx.run = (...args) => ran.push(args);
  try { acts.act(rows.at(-1).a); } finally { ctx.run = () => {}; }
  assert.deepEqual(JSON.parse(JSON.stringify(ran)), [["app.palette"]]);
  // takeMode: a value older than 2 s (or another mode) opens the search mode, and is cleared either way.
  const store = {}, sh = ctx.shared, set = ctx.setShared;
  ctx.shared = (k) => store[k] ?? null;
  ctx.setShared = (k, v) => { store[k] = v; };
  try {
    const take = pick("takeMode");
    store["herdr-picker.mode"] = { mode: "actions", at: 1000 };
    assert.equal(take(2999), "actions");
    assert.equal(store["herdr-picker.mode"], null);
    store["herdr-picker.mode"] = { mode: "actions", at: 1000 };
    assert.equal(take(3000), "search");
    assert.equal(store["herdr-picker.mode"], null);
    assert.equal(take(3000), "search");
  } finally { ctx.shared = sh; ctx.setShared = set; }
});
