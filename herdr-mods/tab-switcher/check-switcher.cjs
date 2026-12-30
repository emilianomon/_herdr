// node --test herdr-mods/tab-switcher/check-switcher.cjs: the Ctrl+Tab switcher's card (RESPONSIVE MODES): the overlay is
// 0.96 of the window (mod.json, frame "none"), the card is 520 px at most and centered, a press beside it closes the
// switcher with no switch, and a narrow card truncates its key hint. responsive.js is loaded for real.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { element, nodes, spaceSquare, squares } = require("../integration-fixture.cjs");

const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8")
  .replace(/^import .*;.*$/gm, "").replace(/^export default /gm, "").replace(/^export /gm, "");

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
spaceSquare(ctx);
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

test("a tab without a name of its own shows the program of its first agent pane, else of its first pane, else Terminal", () => {
  const stubs = { spaces: ctx.spaces, panes: ctx.panes, isAgentPane: ctx.isAgentPane, displayProgram: ctx.displayProgram };
  Object.assign(ctx, {
    spaces: () => [{ id: "s1", name: "alpha", active: true, tabs: ["tb1", "tb22", "tb3", "tb4", "tb5x"].map((name, i) => ({ id: `c${i}`, name, active: !i })) }],
    panes: () => [["c0", "zsh"], ["c0", "Codex", true], ["c0", "Claude", true], ["c1", "vim"], ["c1", "zsh"], ["c2", ""], ["c4", "Codex", true]]
      .map(([tab, name, agent]) => ({ tab, program: { name, agent } })),
    isAgentPane: (pane) => Boolean(pane.program.agent), displayProgram: (pane) => ({ name: pane?.program.name }),
  });
  const { root } = render(null);
  Object.assign(ctx, stubs);
  const names = nodes(root).filter((n) => n.key?.startsWith("ts-")).map((row) => nodes(row).find((n) => n.style.flex_1).items[0]);
  assert.deepEqual(names, ["Codex", "vim", "Terminal", "Terminal", "tb5x"]);
});

test("a space shows its favicon, else its letter on its color: a picked one, a list color, a theme color, else the default; ~ is dim", () => {
  const { spaces, spaceIcon } = ctx;
  m.shared["space.colors"] = { s2: "#123456", s3: "ansi4", s4: "border", s5: "ansi4" };
  ctx.spaces = () => ["alpha", "beta", "gamma", "", "~", "icon"].map((name, i) => ({ id: `s${i + 1}`, name, active: !i, tabs: [{ id: `c${i}`, name: `tab ${i}`, active: !i }] }));
  ctx.spaceIcon = (w, ps) => (Array.isArray(ps) && w.name === "icon" ? "six.svg" : null);
  const { root } = render(null);
  Object.assign(ctx, { spaces, spaceIcon });
  m.shared = {};
  assert.deepEqual(squares(root), [["#22a99a", "A"], ["#123456", "B"], ["#5b8def", "G"], ["line", "?"], ["dim", "~"], ["six.svg"]]);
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
