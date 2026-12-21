// node --test herdr-mods/herdr-new-menu/check-new-menu.cjs: the tab bar "+" menu (clone of the shipped new-menu) shows an
// "Orchestrator" row first under "Start an agent"; a click or key "o" runs the Cmd+Shift+O command (tab-namer.orc-tab);
// the agents keep keys 1-9 (NEW ORCHESTRATOR in references/keys-picker.md). No Orchestrator folder in the Settings: no row.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { integration } = require("../integration-fixture.cjs");

const source = fs.readFileSync(path.join(__dirname, "main.js"), "utf8")
  .replace(/^import .*;.*$/gm, "").replace(/^export default /gm, "").replace(/^export /gm, "");

function element(arg) {
  const node = { key: null, items: [], handlers: {}, style: {}, asset: arg };
  const proxy = new Proxy(node, { get(target, key) {
    if (key in target) return target[key];
    return (...args) => {
      if (key === "when") { if (args[0]) args[1](proxy); }
      else if (key === "child") node.items.push(args[0]);
      else if (key === "children") node.items.push(...args[0]);
      else if (key === "id") node.key = args[0];
      else if (key.startsWith("on_")) node.handlers[key] = args.at(-1);
      else node.style[key] = args;
      return proxy;
    };
  } });
  return proxy;
}
const nodes = (n) => !n || typeof n !== "object" ? [] : [n, ...(n.items ?? []).flatMap(nodes)];
const find = (root, key) => nodes(root).find((n) => n.key === key) ?? null;
const text = (n) => nodes(n).flatMap((x) => (x.items ?? []).filter((i) => typeof i === "string")).join(" ");

const m = { runs: [], closed: [], overlays: [] };
const AGENTS = [
  { key: "claude", name: "Claude Code", installed: true, icon: "c.svg", run: ["claude"] },
  { key: "codex", name: "Codex", installed: true, icon: "x.svg", run: ["codex"] },
];
const ctx = vm.createContext({
  ...integration("/w/herdr", {}, "/w/orchestrator"),
  View: class {}, div: element, svg: element, image: element, v_flex: element, h_flex: element,
  theme: () => ({ popover: "pop", border: "line", dim: "dim", foreground: "fg", selected: "sel" }),
  spaces: () => [{ id: "s1", active: true }], panes: () => [], knownAgents: async () => AGENTS,
  run: (...args) => m.runs.push(args), openOverlay: (spec) => m.overlays.push(spec), closeOverlay: (id) => m.closed.push(id),
  fitDialog: (width, height) => ({ width: width - 1, height: height - 1 }), // DIALOG MARGIN stand-in: shows it was used
  HARNESSES: { claude: { launcher: "herdr-claude" }, codex: { launcher: "herdr-codex" } },
  props: () => ({ overlay: "ov1" }), window: () => ({ platform: "macos" }),
  keys: () => [{ section: "global", action: "tab-namer.orc-tab", keys: "cmd-shift-o" }],
  shared: () => ({ "": AGENTS }), setShared() {},
});
const NewMenu = vm.runInContext(`${source.replace("class NewMenu extends View", "class NewMenu")}\nNewMenu`, ctx);

function menu() {
  const v = new NewMenu();
  v.init({}, { focus_handle: () => ({ focus() {} }), spawn() {}, notify() {} });
  m.runs = []; m.closed = [];
  return v;
}

test("the Orchestrator row comes first under Start an agent, crown icon and the Cmd+Shift+O hint", () => {
  const root = menu().render();
  const keys = nodes(root).map((n) => n.key).filter(Boolean);
  assert.deepEqual(keys.slice(0, 5), ["new-menu", "terminal", "orchestrator", "claude", "codex"]);
  const row = find(root, "orchestrator");
  assert.match(text(row), /Orchestrator/);
  assert.match(text(row), /⇧⌘O/);
  assert.equal(row.items[0].asset, "mods/herdr-tabs/crown.svg");
  assert.deepEqual([root.style.bg, root.style.p, root.style.text_size], [["pop"], [5], [12.8]]);
});

test("a click on Orchestrator closes the menu and runs tab-namer.orc-tab", () => {
  const root = menu().render();
  find(root, "orchestrator").handlers.on_click();
  assert.deepEqual(m.closed, ["ov1"]);
  assert.deepEqual(m.runs, [["tab-namer.orc-tab"]]);
});

test("key o starts an Orchestrator; the agents keep keys 1-9", () => {
  const root = menu().render();
  const press = (key) => root.handlers.on_key_down({ key, modifiers: {} });
  press("o");
  assert.deepEqual(m.runs, [["tab-namer.orc-tab"]]);
  m.runs = [];
  press("1");
  assert.deepEqual(JSON.parse(JSON.stringify(m.runs)), [["tab.new", { space: "s1", argv: ["herdr-claude"] }]]);
  m.runs = [];
  root.handlers.on_key_down({ key: "o", modifiers: { platform: true } });
  assert.deepEqual(m.runs, []);
});

test("agent rows start the launcher locally, the bare program on another machine", () => {
  const root = menu().render();
  find(root, "codex").handlers.on_click();
  assert.deepEqual(JSON.parse(JSON.stringify(m.runs)), [["tab.new", { space: "s1", argv: ["herdr-codex"] }]]);
  const [spaces, shared] = [ctx.spaces, ctx.shared];
  ctx.spaces = () => [{ id: "s2", active: true, machine: "box" }];
  ctx.shared = () => ({ box: AGENTS });
  try {
    menu().render().handlers.on_key_down({ key: "1", modifiers: {} });
    assert.deepEqual(JSON.parse(JSON.stringify(m.runs)), [["tab.new", { space: "s2", argv: ["claude"] }]]);
  } finally { [ctx.spaces, ctx.shared] = [spaces, shared]; }
});

test("DIALOG MARGIN: the worktree rows open their dialogs through fitDialog", () => {
  const root = menu().render();
  m.overlays = [];
  find(root, "worktree").handlers.on_click();
  find(root, "worktree-open").handlers.on_click();
  assert.deepEqual(m.overlays.map((o) => [o.mod, o.kind, o.width, o.height, o.props.action]),
    [["worktree", "dialog", 459, 279, "new"], ["worktree", "dialog", 559, 479, "open"]]);
});

test("no Orchestrator folder in the Settings: no Orchestrator row and key o does nothing", () => {
  const has = ctx.hasOrchestrator;
  ctx.hasOrchestrator = () => false;
  try {
    const root = menu().render();
    assert.equal(find(root, "orchestrator"), null);
    root.handlers.on_key_down({ key: "o", modifiers: {} });
    assert.deepEqual(m.runs, []);
  } finally { ctx.hasOrchestrator = has; }
});
