// Checks of the INTEGRATION CONTRACT in the mods (settings.js) and the Settings dialog helpers (main.js).
// Run: node --test herdr-mods/herdr-settings/check-settings.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const strip = (file) => fs.readFileSync(file, "utf8").replace(/^import [\s\S]*?;[^\n]*\n/gm, "").replace(/^export (default )?/gm, "");
const settingsSource = strip(path.join(__dirname, "..", "settings.js"));

function load(over = {}) {
  const store = { ...(over.store ?? {}) };
  const calls = [];
  const context = vm.createContext({
    shared: (k) => store[k],
    setShared: (k, v) => { store[k] = v; },
    appHome: () => "/app",
    watchFolder: async () => [],
    HERDR_DIR: "/w/herdr",
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return over.exec ? over.exec(cmd, args) : { code: 1, stdout: "", stderr: "" };
    },
    JSON,
  });
  vm.runInContext(`${settingsSource}
globalThis.api = { refreshSettings, loadSettings, providerJson, hasOrchestrator, inOrchestratorHome, SETTINGS_KEY,
  get: () => ({ ORCHESTRATOR_DIR, ORC_HOMES, ORC_SPACES, PROVIDER, WORKSPACE, PROTECTED_BRANCHES, INTEGRATION_BRANCHES,
    PROJECT_ICONS, APP_SPACE_PREFIXES }) };`, context);
  return { api: context.api, store, calls };
}

const STATE = { orchestratorDir: "/w/orc", orchestratorHomes: ["/w/orc", "/w/old"], orchestratorSpaces: ["orc"],
  providerBin: "/w/orc/bin/herdr-provider", workspace: "/w", protectedBranches: ["main"], integrationBranches: ["release"],
  projectIcons: { ac: "acme" }, appSpacePrefixes: ["_apps-", 7, ""] };

test("no shared copy: every Orchestrator value off, generic defaults", () => {
  const { api } = load();
  const v = api.get();
  assert.equal(api.hasOrchestrator(), false);
  assert.deepEqual([v.ORCHESTRATOR_DIR, v.PROVIDER, v.WORKSPACE], ["", "", ""]);
  assert.deepEqual([...v.ORC_HOMES, ...v.ORC_SPACES, ...v.INTEGRATION_BRANCHES, ...v.APP_SPACE_PREFIXES], []);
  assert.deepEqual([...v.PROTECTED_BRANCHES], ["main", "master"]);
  assert.equal(api.inOrchestratorHome("/w/orc"), false);
});

test("the shared copy sets the live bindings, once per change", () => {
  const { api, store } = load({ store: { "herdr-settings.state": STATE } });
  const v = api.get();
  assert.equal(api.hasOrchestrator(), true);
  assert.equal(v.PROVIDER, STATE.providerBin);
  assert.deepEqual([...v.APP_SPACE_PREFIXES], ["_apps-"]);
  assert.equal(api.inOrchestratorHome("/w/orc/bin/"), true);
  assert.equal(api.inOrchestratorHome("/w/old"), true);
  assert.equal(api.inOrchestratorHome("/w/orc-2"), false);
  assert.equal(api.refreshSettings(), false);
  store["herdr-settings.state"] = { ...STATE, orchestratorDir: 3, protectedBranches: "x" };
  assert.equal(api.refreshSettings(), true);
  assert.equal(api.get().ORCHESTRATOR_DIR, "");
  assert.deepEqual([...api.get().PROTECTED_BRANCHES], ["main", "master"]);
});

test("loadSettings reads integration.py json and shares only a change", async () => {
  const json = JSON.stringify({ ...STATE, herdrDir: "/w/herdr", extra: 1 });
  const { api, store, calls } = load({ exec: () => ({ code: 0, stdout: json }) });
  assert.equal(await api.loadSettings(), true);
  assert.deepEqual(calls[0], ["python3", "-B", "/w/herdr/bin/integration.py", "json"]);
  assert.equal(store["herdr-settings.state"].extra, undefined);
  assert.equal(api.get().ORCHESTRATOR_DIR, "/w/orc");
  assert.equal(await api.loadSettings(), false);
  const failing = load({ exec: () => ({ code: 1, stdout: "" }) });
  assert.equal(await failing.api.loadSettings(), false);
  assert.equal(failing.store["herdr-settings.state"], undefined);
});

test("providerJson: fallback without a provider or on a failed verb", async () => {
  const none = load();
  assert.equal(await none.api.providerJson(["workflow"], "fb"), "fb");
  assert.equal(none.calls.length, 0);
  const answers = { ok: { code: 0, stdout: '{"a":1}' }, bad: { code: 0, stdout: "x" }, fail: { code: 2, stdout: "{}" } };
  const { api, calls } = load({ store: { "herdr-settings.state": STATE }, exec: (cmd, args) => answers[args[0]] });
  assert.deepEqual({ ...(await api.providerJson(["ok"])) }, { a: 1 });
  assert.equal(await api.providerJson(["bad"], "fb"), "fb");
  assert.equal(await api.providerJson(["fail"], "fb"), "fb");
  assert.equal(calls[0][0], STATE.providerBin);
});

test("the dialog's status line and chosen folder", () => {
  const source = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  const pick = (name) => source.match(new RegExp(`export (?:function ${name}[\\s\\S]*?\\n}|const ${name} = [^\\n]*)`))[0].replace(/^export /, "");
  const context = vm.createContext({});
  vm.runInContext(`${pick("statusLine")}\n${pick("chosenFolder")}\nglobalThis.api = { statusLine, chosenFolder };`, context);
  const { statusLine, chosenFolder } = context.api;
  assert.match(statusLine({ folder: "" }), /features are off/);
  assert.match(statusLine({ folder: "/x", exists: false }), /missing/);
  assert.match(statusLine({ folder: "/x", exists: true, provider: false }), /No bin\/herdr-provider/);
  assert.match(statusLine({ folder: "/x", exists: true, provider: true, error: "boom" }), /boom/);
  assert.match(statusLine({ folder: "/x", exists: true, provider: true, workflow: true }), /features are on/);
  assert.equal(chosenFolder("/Users/me/orc/\n"), "/Users/me/orc");
  assert.equal(chosenFolder(""), "");
});

// SETTINGS DIALOG (settings-frame.js): a centered, dimmed dialog; each tab its own mod; a tab click swaps the dialogs.
function frame() {
  const overlays = [];
  const closed = [];
  const clicks = {};
  const el = (id) => {
    const node = { key: id, kids: [] };
    return new Proxy(node, { get: (o, k) => {
      if (k in o) return o[k];
      if (k === "id") return (v) => { node.key = v; return node.proxy; };
      if (k === "on_click") return (f) => { clicks[node.key] = f; return node.proxy; };
      if (k === "on_mouse_down_out") return (f) => { clicks[`${node.key}:out`] = f; return node.proxy; };
      if (k === "when") return (c, f) => (c ? f(node.proxy) : node.proxy);
      if (k === "child") return (c) => { node.kids.push(c); return node.proxy; };
      if (k === "children") return (cs) => { node.kids.push(...cs); return node.proxy; };
      return () => node.proxy;
    } });
  };
  const make = () => { const p = el(null); p.proxy = p; return p; };
  const context = vm.createContext({
    div: make, v_flex: make, h_flex: make,
    openOverlay: (o) => { overlays.push(o); return `ov-${overlays.length}`; },
    closeOverlay: (id) => closed.push(id),
    props: () => ({ overlay: "ov-open" }),
    fitDialog: (w, h) => ({ width: Math.min(w, 600), height: h }),
  });
  vm.runInContext(`${strip(path.join(__dirname, "..", "settings-frame.js"))}
globalThis.api = { openSettings, settingsFrame, SETTINGS_TABS };`, context);
  return { api: context.api, overlays, closed, clicks };
}

test("openSettings opens a centered dialog fitted to the window; Subscriptions is the t3-limits copy", () => {
  const { api, overlays } = frame();
  api.openSettings();
  api.openSettings("subscriptions");
  api.openSettings("nope");
  assert.deepEqual(JSON.parse(JSON.stringify(overlays)), [
    { mod: "herdr-settings", kind: "dialog", width: 600, height: 560, props: {} },
    { mod: "t3-limits", kind: "dialog", width: 600, height: 560, props: { role: "subscriptions" } },
    { mod: "herdr-settings", kind: "dialog", width: 600, height: 560, props: {} },
  ]);
});

test("the frame's tab strip swaps the dialogs; the open tab and Esc close only this one", () => {
  const { api, overlays, closed, clicks } = frame();
  api.settingsFrame({ t: {}, tab: "orchestrator", body: "x" });
  assert.deepEqual(Object.keys(clicks).filter((k) => k.startsWith("herdr-settings-tab-")),
    [...api.SETTINGS_TABS.map(([key]) => `herdr-settings-tab-${key}`)]);
  clicks["herdr-settings-tab-orchestrator"]();
  assert.deepEqual([closed.length, overlays.length], [0, 0], "the open tab does nothing");
  clicks["herdr-settings-tab-subscriptions"]();
  assert.deepEqual([closed, overlays.map((o) => o.mod)], [["ov-open"], ["t3-limits"]]);
  clicks["herdr-settings-esc"]();
  assert.deepEqual(closed, ["ov-open", "ov-open"]);
});

test("a press beside the card closes the Orchestrator tab while its check allows; the Subscriptions tab has none", () => {
  const { api, closed, clicks } = frame();
  let browsing = true;
  api.settingsFrame({ t: {}, tab: "orchestrator", body: "x", outside: () => !browsing });
  clicks["herdr-settings-card:out"]();
  assert.deepEqual(closed, [], "not while the folder chooser is open");
  browsing = false;
  clicks["herdr-settings-card:out"]();
  assert.deepEqual(closed, ["ov-open"]);
  api.settingsFrame({ t: {}, tab: "subscriptions", body: "x", id: "limits-subscriptions" });
  assert.equal(clicks["limits-subscriptions:out"], undefined, "its account dialogs sit over it");
});
