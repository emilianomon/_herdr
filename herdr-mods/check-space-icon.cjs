// Checks of the space avatars (space-icon.js): the Orchestrator space shows the crown, other spaces their project's
// favicon, nothing without an Orchestrator folder in the Settings. Run: node --test herdr-mods/check-space-icon.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { integration, unregistered } = require("./integration-fixture.cjs");

const source = fs.readFileSync(path.join(__dirname, "space-icon.js"), "utf8")
  .replace(/^import [\s\S]*?;$/gm, "").replace(/export /g, "");

function load(config) {
  const context = vm.createContext({ shared: () => ({}), ...config });
  vm.runInContext(source + "\nglobalThis.api = { spaceIcon, isOrchestratorSpace, isTaskSpace, ORCHESTRATOR_ICON };", context);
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
