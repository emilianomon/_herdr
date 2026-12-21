// node --test herdr-mods/tab-switcher/check-switcher.cjs: the Ctrl+Tab switcher's card (RESPONSIVE MODES): the overlay is
// 0.96 of the window (mod.json, frame "none"), the card is 520 px at most and centered, a press beside it closes the
// switcher with no switch, and a narrow card truncates its key hint. responsive.js is loaded for real.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8")
  .replace(/^import .*;.*$/gm, "").replace(/^export default /gm, "").replace(/^export /gm, "");

function element() {
  const node = { key: null, items: [], handlers: {}, style: {} };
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
const nodes = (node) => !node || typeof node !== "object" ? [] : [node, ...(node.items ?? []).flatMap(nodes)];

const m = { size: null, closed: [], shared: {}, runs: [] };
const ctx = vm.createContext({
  View: class {}, div: element, image: element, v_flex: element, h_flex: element,
  SpinPool: class {}, beginSpinners() {}, spinner: () => element(),
  spaces: () => [{ id: "s1", name: "alpha", active: true, tabs: [{ id: "c1", name: "one", active: true }, { id: "c2", name: "two" }] }],
  panes: () => [], run: (c) => m.runs.push(c), theme: () => ({ popover: "pop", border: "line", dim: "dim" }),
  props: () => ({ overlay: "ov1" }), closeOverlay: (id) => m.closed.push(id),
  shared: (k) => m.shared[k] ?? null, setShared: (k, v) => { m.shared[k] = v; }, settings: () => ({ zoom: 1 }),
  layout: () => ({ id: "root", children: [] }),
  window: Object.assign(() => ({ platform: "macos" }), { viewport_size: () => m.size }),
  terminalIcon: () => null, isOrchestratorTerminal: () => false, displayProgram: () => ({}), isAgentPane: () => false, spaceIcon: () => null,
});
vm.runInContext(strip("../responsive.js"), ctx);
const Switcher = vm.runInContext(`${strip("main.js").replace("class TabSwitcher extends View", "class TabSwitcher")}\nTabSwitcher`, ctx);

function render(size) {
  m.size = size;
  m.closed = [];
  const s = new Switcher();
  s.init({}, { focus_handle: () => ({ focus() {} }), timer: { after() {}, every() {} } });
  s.shown = true;
  return { s, root: s.render() };
}
const hint = (root) => nodes(root).find((n) => (n.items ?? []).some((i) => typeof i === "string" && i.startsWith("⌃ Tab")));

test("the overlay is a 0.96 window share with no frame; the card is 520 px at most, centered, the hint whole on a desktop", () => {
  const overlay = JSON.parse(fs.readFileSync(path.join(__dirname, "mod.json"), "utf8")).overlay;
  assert.deepEqual([overlay.width, overlay.frame, overlay.at, overlay.offset, overlay.height], [0.96, "none", "top", 80, 0.7]);
  for (const size of [null, { width: 1440, height: 900 }]) {
    const { root } = render(size);
    assert.deepEqual(root.style.items_center, []);
    const card = root.items[0];
    assert.equal(card.key, "tab-switcher-card");
    assert.deepEqual(card.style.max_w, [520]);
    assert.deepEqual([card.style.bg, card.style.border_color, card.style.rounded_lg, card.style.shadow_lg], [["pop"], ["line"], [], []]);
    assert.equal(hint(card).style.truncate, undefined);
  }
});

test("a narrow window truncates the hint; a press beside the card closes the switcher with no switch", () => {
  const { s, root } = render({ width: 390, height: 844 });
  const card = root.items[0];
  assert.deepEqual(hint(card).style.truncate, []);
  card.handlers.on_mouse_down_out({}, {});
  assert.deepEqual(m.closed, ["ov1"]);
  assert.ok(m.shared["tab-switcher.closed"] > 0);
  assert.equal(s.done, true);
  assert.deepEqual(m.runs, []);
});
