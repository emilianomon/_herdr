// Checks of the space avatars (space-icon.js): the Orchestrator space shows the crown, other spaces their project's
// favicon, nothing without an Orchestrator folder in the Settings; the letter square and its colors.
// Run: node --test herdr-mods/check-space-icon.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { integration, unregistered, element } = require("./integration-fixture.cjs");

const source = fs.readFileSync(path.join(__dirname, "space-icon.js"), "utf8")
  .replace(/^import [\s\S]*?;$/gm, "").replace(/export /g, "");

function load(config) {
  const context = vm.createContext({ shared: () => ({}), ...config });
  vm.runInContext(source + "\nglobalThis.api = { spaceIcon, isOrchestratorSpace, isTaskSpace, ORCHESTRATOR_ICON, spaceColor, keepSpaceColors, spaceAvatar };", context);
  return context.api;
}

const MAP = { acme: "mods/herdr-spaces/favicons/acme.svg" };
const task = { name: "[acme1] login page", tabs: [{ id: "t" }] };
const panes = [{ tab: "t", cwd: "/w/acme-web-1" }];

test("the Orchestrator space shows the crown, first, whatever its folders", () => {
  const m = load(integration("/w/herdr", {}, "/w/orchestrator"));
  assert.equal(m.spaceIcon({ name: "orchestrator", tabs: [{ id: "t" }] }, panes, MAP), m.ORCHESTRATOR_ICON);
  const home = load(integration("/w/herdr", { ORC_SPACES: ["my-orc"] }, "/w/my-orc"));
  assert.equal(home.spaceIcon({ name: "my-orc", tabs: [] }, [], MAP), home.ORCHESTRATOR_ICON);
  assert.equal(m.ORCHESTRATOR_ICON, "mods/herdr-spaces/orchestrator-space.svg");
});

test("a space of the Herdr repo shows its favicon; an app space shows its project's", () => {
  const m = load(integration("/w/herdr", {}, "/w/orchestrator"));
  const map = { ...MAP, herdr: "mods/herdr-spaces/favicons/herdr.png" };
  const herdr = { name: "mods", tabs: [{ id: "h" }] };
  assert.equal(m.isOrchestratorSpace(herdr), false);
  assert.equal(m.spaceIcon(herdr, [{ tab: "h", cwd: "/w/herdr/bin" }], map), map.herdr);
  assert.equal(m.spaceIcon({ name: "_apps-acme", tabs: [] }, [], map), MAP.acme);
  assert.equal(m.spaceIcon({ name: "_proxies-acme", tabs: [] }, [], map), null);
});

test("no workspace in the Settings: no repo favicons from folders", () => {
  const m = load(integration("/w/herdr", { WORKSPACE: "" }, "/w/orchestrator"));
  assert.equal(m.spaceIcon({ name: "mods", tabs: [{ id: "h" }] }, [{ tab: "h", cwd: "/w/herdr" }], { herdr: "x.png" }), null);
});

test("a task space keeps its project's favicon", () => {
  const m = load(integration("/w/herdr", {}, "/w/orchestrator"));
  assert.equal(m.spaceIcon(task, panes, MAP), MAP.acme);
  assert.equal(m.isOrchestratorSpace(task), false);
});

test("a remote space with an Orchestrator name gets no avatar", () => {
  const m = load(integration("/w/herdr", {}, "/w/orchestrator"));
  assert.equal(m.spaceIcon({ name: "orchestrator", machine: "box", tabs: [] }, [], MAP), null);
});

test("no Orchestrator folder in the Settings: no crown", () => {
  const m = load(unregistered("/w/herdr"));
  assert.equal(m.isOrchestratorSpace({ name: "orchestrator" }), false);
  assert.equal(m.spaceIcon({ name: "orchestrator", tabs: [] }, [], MAP), null);
  assert.equal(m.spaceIcon(task, panes, MAP), MAP.acme);
});

test("a task space is a local space named `[<word><N>] ...`, only with an Orchestrator folder in the Settings", () => {
  const m = load(integration("/w/herdr", {}, "/w/orchestrator"));
  for (const name of ["[acme1] login page", "[acme12] x", "[acme] login page"]) assert.equal(m.isTaskSpace({ name }), true, name);
  for (const name of ["orchestrator", "_apps-acme", "login page", "login [acme1]", "[1] x", "", undefined]) assert.equal(m.isTaskSpace({ name }), false, String(name));
  assert.equal(m.isTaskSpace({ ...task, machine: "box" }), false);
  assert.equal(load(unregistered("/w/herdr")).isTaskSpace(task), false);
});

test("a space's color: the picked one, the list's color for a name, a theme color, else the first of the list", () => {
  const theme = { border: "line", ansi4: "blue" }, colors = { a: "#123456", b: "ansi4", c: "border" };
  const m = load({ ...integration("/w/herdr"), shared: () => ({ a: "ansi1" }) });
  assert.deepEqual(["a", "b", "c", "d"].map((id) => m.spaceColor(theme, { id }, colors)), ["#123456", "#5b8def", "line", "#22a99a"]);
  assert.equal(m.spaceColor(theme, null, colors), "#22a99a");
  assert.equal(m.spaceColor(theme, { id: "a" }), "#d9649a");
});

test("a new space gets the first of the least used colors, a closed one leaves the list, and only a change is stored", () => {
  let colors, writes = 0;
  const m = load({ ...integration("/w/herdr"), shared: () => colors ?? null, setShared: (_key, value) => { writes += 1; colors = { ...value }; } });
  const all = (...ids) => ids.map((id) => ({ id, name: id }));
  const keep = (...ids) => ({ ...m.keepSpaceColors(all(...ids)) });
  assert.deepEqual(keep("a", "b", "c", "d", "e", "f", "g"), { a: "ansi6", b: "ansi3", c: "ansi4", d: "ansi5", e: "ansi2", f: "ansi1", g: "ansi6" });
  assert.deepEqual([colors.g, writes], ["ansi6", 1]);
  keep("a", "b", "c", "d", "e", "f", "g");
  assert.equal(writes, 1);
  assert.deepEqual(keep("a", "c", "g", "h", "~"), { a: "ansi6", c: "ansi4", g: "ansi6", h: "ansi3" });
  assert.deepEqual([colors, writes], [{ a: "ansi6", c: "ansi4", g: "ansi6", h: "ansi3" }, 2]);
  keep("a", "c", "g");
  assert.deepEqual([colors, writes], [{ a: "ansi6", c: "ansi4", g: "ansi6" }, 3]);
});

test("the square: the favicon, else the first letter on the color, which is asked for only then", () => {
  const m = load({ ...integration("/w/herdr"), image: element, h_flex: element });
  const icon = m.spaceAvatar("mods/x/acme.svg", "alpha", () => assert.fail("no color needed"));
  assert.deepEqual([icon.asset, icon.style], ["mods/x/acme.svg", { w: [18], h: [18], flex_none: [], rounded: [5] }]);
  const letter = (name) => m.spaceAvatar(null, name, () => "teal");
  const { bg, size, flex_none } = letter("alpha").style;
  assert.deepEqual([bg, size, flex_none], [["teal"], [18], []]);
  assert.deepEqual(["alpha", "[acme1] x", "\u{1f680} go", "", undefined].map((name) => letter(name).items[0]), ["A", "[", "\u{1f680}", "?", "?"]);
});
