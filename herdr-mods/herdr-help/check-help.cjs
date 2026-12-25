// node --test herdr-mods/herdr-help/check-help.cjs: the Cmd+/ shortcuts sheet (herdr-help) names every _herdr key
// bin/tab-namer-install.sh binds, shows keys as macOS glyphs and folds Cmd+1..9 / Ctrl+1..9 into one row each.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "main.js"), "utf8")
  .replace(/^import .*;.*$/gm, "").replace(/^export default /gm, "").replace("class Help extends View", "class Help");
// RESPONSIVE MODES: responsive.js loaded for real; `view.size` is the window's drawable area (null: no window).
const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import .*;.*$/gm, "").replace(/^export /gm, "");
const view = { size: null, closed: [] };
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
const ctx = vm.createContext({
  View: class {}, div: element, v_flex: element, h_flex: element,
  InputState: { new: () => ({ on() {}, focus() {}, value: () => "" }) }, Input: { new: () => element() },
  keys: () => [{ section: "global", keys: "cmd-p", action: "mod.open:herdr-picker" }],
  props: () => ({ overlay: "ov1" }), closeOverlay: (id) => view.closed.push(id), theme: () => ({ accent: "accent", popover: "pop", border: "line" }),
  layout: () => ({ id: "root", children: [] }), run() {}, shared: () => null, setShared() {}, settings: () => ({ zoom: 1 }),
  window: Object.assign(() => ({ platform: "macos" }), { viewport_size: () => view.size }),
});
vm.runInContext(strip("../responsive.js"), ctx);
const { label, shippedLabel, glyphs, sheet, grouped, listHeight, keyColumn, cardWidth, Help } = vm.runInContext(`${source}\n({ label, shippedLabel, glyphs, sheet, grouped, listHeight, keyColumn, cardWidth, Help })`, ctx);
const plain = (v) => JSON.parse(JSON.stringify(v)); // arrays from the vm realm

// Every _herdr command the install script binds today ("{n}" ranges expanded; replaced bindings left out).
// Replaced: file-search: Cmd+Shift+F opens the Feedbacks (Files panel removed); palette: now herdr-tabs.palette;
// board: the removed Board's key; toggle-sidebar: Cmd+B's first home, now herdr-responsive.toggle-sidebar.
const REPLACED = new Set(["tab-namer.agent-tab", "tab-namer.claude-tab", "tab-namer.file-search", "tab-namer.palette", "herdr-tabs.board",
  "tab-namer.toggle-sidebar"]);
function boundCommands() {
  const script = fs.readFileSync(path.join(__dirname, "..", "..", "bin", "tab-namer-install.sh"), "utf8");
  const found = new Set();
  for (const [m] of script.matchAll(/(?:tab-namer|herdr-tabs|herdr-spaces|herdr-responsive)\.[a-z0-9{}-]+|mod\.open:herdr-[a-z-]+/g)) {
    if (m.includes("{") && !m.includes("{n}")) continue; // f"...tab-{n - 1}": the earlier binding
    for (const n of m.includes("{n}") ? [1, 2, 3, 4, 5, 6, 7, 8, 9] : [null]) found.add(n ? m.replace("{n}", n) : m);
  }
  return [...found].filter((c) => !REPLACED.has(c) && !c.endsWith("-") && !c.endsWith("."));
}

test("every _herdr key the install binds has a plain name", () => {
  const commands = boundCommands();
  assert.ok(commands.includes("tab-namer.reopen-closed") && commands.includes("mod.open:herdr-help"));
  for (const c of commands) assert.notEqual(label(c), shippedLabel(c), `no LABELS / PATTERNS entry for ${c}`);
});

test("keys as macOS glyphs, modifiers in the ⌃⌥⇧⌘ order", () => {
  assert.equal(glyphs("cmd-shift-t"), "⇧⌘T");
  assert.equal(glyphs("cmd-alt-up"), "⌥⌘↑");
  assert.equal(glyphs("ctrl-shift-tab"), "⌃⇧⇥");
  assert.equal(glyphs("cmd--"), "⌘-");
  assert.equal(glyphs("cmd-shift-/"), "⇧⌘/");
  assert.equal(glyphs("shift-f2"), "⇧F2");
  assert.equal(glyphs("cmd-ctrl-left"), "⌃⌘←");
});

test("Cmd+1..9 fold into one row; a lone range member stays as it is", () => {
  const bindings = [
    { section: "global", keys: "cmd-p", action: "mod.open:herdr-picker" },
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({ section: "global", keys: `cmd-${n}`, action: `herdr-tabs.tab-${n}` })),
    { section: "global", keys: "ctrl-3", action: "space.select:3" },
  ];
  const rows = sheet(bindings);
  assert.equal(rows.length, 3);
  assert.equal(rows[1].name, "Strip item 1–9");
  assert.equal(rows[1].glyph, "⌘1…⌘9");
  assert.equal(rows[2].name, "Space 3");
  assert.equal(rows[2].glyph, "⌃3");
  assert.equal(rows[2].members, undefined);
  assert.equal(plain(grouped(rows, "⌘5"))[0][1][0].name, "Strip item 1–9");
});

test("groups and the filter (key, glyph or name)", () => {
  const rows = sheet([
    { section: "global", keys: "cmd-shift-t", action: "tab-namer.reopen-closed" },
    { section: "global", keys: "cmd-p", action: "mod.open:herdr-picker" },
    { section: "global", keys: "cmd-shift-m", action: "tab-namer.freeze-mark" },
    { section: "terminal", keys: "cmd-c", action: "terminal.copy" },
  ]);
  assert.deepEqual(plain(grouped(rows, "").map(([g, list]) => [g, list.length])),
    [["navigation", 1], ["tabs", 1], ["terminal", 1], ["panels and tools", 1]]);
  assert.deepEqual(plain(grouped(rows, "reopen").map(([, list]) => list[0].keys)), ["cmd-shift-t"]);
  assert.deepEqual(plain(grouped(rows, "⇧⌘t").map(([, list]) => list[0].action)), ["tab-namer.reopen-closed"]);
  assert.deepEqual(plain(grouped(rows, "cmd-c").map(([g]) => g)), ["terminal"]);
  assert.deepEqual(plain(grouped(rows, "nothing here")), []);
});

test("the list has a height (a popup is as tall as its content), capped at 560", () => {
  assert.equal(listHeight([]), 34);
  assert.equal(listHeight([["tabs", [1, 2]]]), 4 + 18 + 64);
  assert.equal(listHeight([["tabs", [1]], ["spaces", [1, 2, 3]]]), 4 + 10 + (18 + 32) + (18 + 96));
  assert.equal(listHeight([["all", Array(40).fill(0)]]), 560);
});

const nodes = (node) => !node || typeof node !== "object" ? [] : [node, ...(node.items ?? []).flatMap(nodes)];
function render(size) {
  view.size = size;
  const help = new Help();
  help.init({}, { focus_handle: () => ({}), timer: { after() {} }, notify() {} });
  return help.render();
}

test("RESPONSIVE MODES: a 640 px card centered in the 0.96 overlay; desktop unchanged, key column 120", () => {
  assert.equal(cardWidth(), 640);
  for (const size of [null, { width: 1440, height: 900 }]) {
    const root = render(size);
    assert.equal(root.key, "herdr-help-frame");
    assert.deepEqual(root.style.items_center, []);
    const card = root.items[0];
    assert.equal(card.key, "herdr-help");
    assert.deepEqual(card.style.max_w, [640]);
    assert.deepEqual([card.style.bg, card.style.border_color, card.style.rounded_lg, card.style.shadow_lg], [["pop"], ["line"], [], []]);
    const key = nodes(card).find((n) => n.style.text_color?.[0] === "accent" && n.style.w);
    assert.deepEqual(key.style.w, [120]);
  }
});

test("RESPONSIVE MODES: under 480 px the key column is 88; a press beside the card closes the sheet", () => {
  assert.equal(keyColumn(479), 88);
  assert.equal(keyColumn(480), 120);
  const card = render({ width: 390, height: 844 }).items[0];
  assert.equal(cardWidth(), Math.floor(390 * 0.96));
  assert.deepEqual(nodes(card).find((n) => n.style.text_color?.[0] === "accent" && n.style.w).style.w, [88]);
  card.handlers.on_mouse_down_out({}, {});
  assert.deepEqual(view.closed, ["ov1"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(__dirname, "mod.json"), "utf8")).overlay.width, 0.96);
});
