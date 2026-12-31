const assert = require("node:assert/strict");
const { integration, unregistered, element, nodes, find, spaceSquare, squares } = require("../integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

test("Jobs uses a clock icon", () => {
  const source = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  assert.match(source, /mods\/herdr-jobs\/clock\.svg/);
});

const plain = (value) => JSON.parse(JSON.stringify(value));
const click = (node) => node.handlers.on_click({}, { stop_propagation() {}, notify() {} });
const hover = (node, on = true) => node.handlers.on_hover(on, { notify() {} });

// The Spaces list state of most tests: the user opened the task space (a task space starts folded).
const opened = () => ({ spaceOpens: JSON.stringify({ task: { name: "[acme10] release conflicts", seen: Date.now() } }) });

function fixture(storage = opened(), values = integration("/w/herdr", {}, "/w/orchestrator")) {
  const m = { shared: {}, runs: [], jobs: [], commands: [], overlays: [], closed: [], activeProps: {}, focus: { space: "task", tab: "apps", pane: "app-pane" } };
  m.spaces = [
    { id: "home", name: "orchestrator", tabs: [
      { id: "orc-a", name: "alpha", status: "working" },
      { id: "orc-b", name: "beta", status: "blocked" },
    ] },
    { id: "task", name: "[acme10] release conflicts", active: true, tabs: [
      { id: "apps", name: "apps", active: true },
      { id: "worker", name: "[server] release conflicts" },
    ] },
  ];
  const program = { agent: true, name: "Agent", icon: "agent.png" };
  m.panes = [
    { pane: "orc-pane-a", tab: "orc-a", terminal: "a", cwd: "/w/orchestrator", program },
    { pane: "orc-pane-b", tab: "orc-b", terminal: "b", cwd: "/w/orchestrator", program },
    { pane: "app-pane", tab: "apps", terminal: "app", cwd: "/w/server-10" },
    { pane: "worker-pane", tab: "worker", terminal: "w", cwd: "/w/server-10", program },
  ];
  m.terminals = [
    { address: "a", state: "live" },
    { address: "b", state: "live" },
    { address: "app", state: "live", parent: "a" },
    { address: "w", state: "live", parent: "b" },
  ];
  m.layout = { id: "root", children: [
    { id: "sidebar", size: { px: 200 } },
    { id: "main", type: "stack", active: "task-view", children: [
      { id: "task-view", type: "block", content: { tab: "active", pane: { header: { height: 30 } } } },
    ] },
    { id: "panel", hidden: true, children: [{ id: "panel-body", active: "notes" }] },
  ] };
  const env = {
    View: class {}, div: element, svg: element, image: element, h_flex: element, v_flex: element,
    HoverCard: { new: (id) => element().id(id) },
    Popup: { new: (id, trigger) => element().id(id).child(trigger) },
    SpinPool: class {}, beginSpinners() {}, spinner: element,
    SliderState: { new: ({ value }) => ({ current: value, handlers: {},
      value() { return this.current; }, set_value(value) { this.current = value; },
      on(event, handler) { this.handlers[event] = handler; }, release() { this.released = true; } }) },
    Slider: { new: element }, SliderTrack: { new: element }, SliderIndicator: { new: element }, SliderThumb: { new: element },
    Scrollbar: { horizontal: element, vertical: element },
    ...values, branchOf: async () => m.branch ?? null,
    spaces: () => m.spaces, panes: () => m.panes, terminals: () => m.terminals,
    agents: () => m.agents ?? [], focused: () => m.focus, layout: () => plain(m.layout),
    props: () => m.activeProps, keys: () => m.keys ?? [], settings: () => ({ zoom: 1 }),
    theme: () => ({ border: "border", chrome: "chrome", raised: "raised", selected: "selected", foreground: "foreground", accent: "accent" }),
    window: () => ({ platform: m.platform ?? "macos" }), appWindow: () => ({ platform: m.platform ?? "macos" }),
    shared: (key) => m.shared[key] ?? null,
    setShared: (key, value) => { m.shared[key] = value; },
    localStorage: { getItem: (key) => storage[key] ?? null, setItem: (key, value) => { storage[key] = value; }, removeItem: (key) => { delete storage[key]; } },
    nextCommand: () => new Promise((resolve) => m.commands.push(resolve)),
    exec: async (cmd, args, ...rest) => (m.chat && cmd === "hc" && args[0] === "get" ? { code: 0, stdout: JSON.stringify({ address: m.chat, state: "live" }) }
      : m.exec ? m.exec(cmd, args, ...rest) : { code: 0, stdout: "" }),
    readTextFile: async (file) => (file.endsWith("/space-prs.json") && m.prCache ? JSON.stringify(m.prCache) : "{}"),
    watchFolder: () => new Promise(() => {}), checking: () => true, // no FeedbackReader (check-feedbacks.cjs runs it)
    openOverlay: (spec) => { m.overlays.push(plain(spec)); return `ov${m.overlays.length}`; },
    closeOverlay: (id) => { m.closed.push(id); },
    spaceIcon: (space) => m.icons?.[space.id] ?? null, // SPACE LOGO: space-icon.js
    isPinned: () => false,
    clampIndex: (_space, _id, index) => index, setPin() {}, closeTab: (id) => m.runs.push(["closeTab", id]), isShownTab: (id) => m.shownTab === id,
    run: (command, args) => {
      m.runs.push([command, args]);
      if (command === "layout.set") m.layout = plain(args.layout);
      if (command === "space.select") {
        for (const space of m.spaces) space.active = space.id === args.id;
        m.focus.space = args.id;
      }
      if (command === "tab.select") {
        for (const s of m.spaces) if (s.tabs.some((t) => t.id === args.id)) {
          for (const t of s.tabs) t.active = t.id === args.id;
          for (const space of m.spaces) space.active = space.id === s.id;
          m.focus.space = s.id;
        }
        m.focus = { ...m.focus, tab: args.id, pane: m.panes.find((p) => p.tab === args.id)?.pane };
      }
      if (command === "pane.focus") {
        if (args.pane) {
          const pane = m.panes.find((p) => p.pane === args.pane);
          for (const space of m.spaces) if (space.tabs.some((t) => t.id === pane.tab)) {
            for (const s of m.spaces) s.active = s.id === space.id;
            for (const t of space.tabs) t.active = t.id === pane.tab;
            m.focus = { space: space.id, tab: pane.tab, pane: pane.pane, terminal: pane.terminal };
          }
        } else m.focus = { ...m.focus, terminal: args.terminal, pane: null };
      }
    },
  };
  const context = spaceSquare(vm.createContext(env));
  const source = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import .*;.*$/gm, "").replace(/export default /g, "").replace(/export /g, "");
  vm.runInContext(source("../follow-scroll.js") + "\nglobalThis.FollowScroll = FollowScroll;", context);
  env.FollowScroll = context.FollowScroll;
  m.FollowScroll = context.FollowScroll;
  vm.runInContext(source("../terminal-icon.js"), context);
  // terminal-icon.js's exports, for the mods loaded in their own contexts below.
  const iconHelpers = () => vm.runInContext("({ terminalIcon, isOrchestratorTerminal, displayProgram, isAgentPane, agentLike, isReviewChat, isOverseer, overseerTerminal, HARNESSES, HARNESS_ORDER, AGENT_APPS, harnessOf, harnessOfApp })", context);
  vm.runInContext(source("../responsive.js"), context); // RESPONSIVE MODES helpers (wide unless a test sets the mode)
  vm.runInContext(source("../notes-view.js"), context); // NOTES VIEW
  env.inGitRepo = vm.runInContext(`(() => { ${source("../git-head.js")}\nreturn inGitRepo; })()`, context);
  vm.runInContext(source("../hover-summary.js") + "\nglobalThis.lookup = orchestratorsOf; globalThis.primary = orchestratorOf;", context);
  vm.runInContext(source("../agent-rows.js"), context); // agentNameBadge, cardBadges
  vm.runInContext(source("../questions.js"), context); // QUESTIONS FEED (the Questions button)
  vm.runInContext(source("../card-reader.js"), context);
  vm.runInContext(source("../feedbacks.js"), context); // ORCHESTRATOR FEEDBACKS (the Feedbacks button)
  vm.runInContext(source("../review-chat.js"), context); // REVIEW CHAT (the Review dialog's chat)
  vm.runInContext(source("main.js") + "\nglobalThis.Tabs = Tabs;", context);
  m.tabs = new context.Tabs();
  m.tabs.init({}, { spawn: (fn) => m.jobs.push(fn({ notify() {} })) });
  m.lookup = () => plain(context.lookup("task"));
  m.primary = () => plain(context.primary("task"));
  m.command = async (command) => { m.commands.shift()(command); await Promise.resolve(); await Promise.resolve(); };
  m.main = () => find(m.layout, "main");
  m.loadNamer = () => {
    const commands = [];
    const namerContext = vm.createContext({ ...env, ...iconHelpers(), nextCommand: () => new Promise((resolve) => commands.push(resolve)) });
    vm.runInContext(source("../responsive.js"), namerContext); // RESPONSIVE MODES helpers
    vm.runInContext(source("../notices.js"), namerContext);
    vm.runInContext(source("../tab-namer/main.js") + "\nglobalThis.TabNamer = TabNamer;", namerContext);
    const namer = new namerContext.TabNamer();
    namer.scan = () => {};
    m.switches = [];
    namer.switcher = (step) => m.switches.push(step);
    namer.init({}, { timer: { every() {} }, spawn: (fn) => m.jobs.push(fn()) });
    m.namerCommand = async (command) => { commands.shift()(command); await Promise.resolve(); await Promise.resolve(); };
  };
  m.loadSpaces = () => {
    const iconContext = vm.createContext({ ...env });
    vm.runInContext(source("../space-icon.js"), iconContext);
    const spacesContext = vm.createContext({ ...env,
      ...iconHelpers(), ...vm.runInContext("({ HoverSummaries, AGENT_INFO, sidebarSnapshot, naturalCompare, spaceTerminals, orchestratorsOf })", context),
      machines: () => [],
      FadeScrollbar: class { area(_id, node) { return node; } },
      FoldSection: class { fit() {} view({ body }) { return body; } },
      ...vm.runInContext("({ isTaskSpace })", iconContext),
    });
    vm.runInContext(source("../agent-rows.js"), spacesContext);
    vm.runInContext(source("../tab-pins.js"), spacesContext);
    vm.runInContext(source("../uncommitted.js"), spacesContext);
    vm.runInContext(source("../responsive.js"), spacesContext); // RESPONSIVE MODES helpers
    vm.runInContext(source("../herdr-spaces/main.js") + "\nglobalThis.Spaces = Spaces;", spacesContext);
    m.spacesList = new spacesContext.Spaces();
    m.spacesList.refreshMachines = () => {};
    m.spacesList.collectFavicons = () => {};
    m.redraws = 0;
    m.spacesList.init({}, { timer: { every() {} }, spawn: (fn) => m.jobs.push(fn({ notify() { m.redraws += 1; } })) });
  };
  return m;
}

test("the space's single Orchestrator precedes apps and uses its name, icon and status", () => {
  const m = fixture();
  const before = plain(m.terminals);
  const strip = find(m.tabs.render(), "tab-scroll");
  assert.deepEqual(strip.items[0].items.map((n) => n.items[0].key), ["alias-orc-a-hover", "tab-apps-hover", "tab-worker-hover"]);
  assert.deepEqual(m.lookup().map((c) => [c.name, c.program.icon, c.status]), [["alpha", "agent.png", "working"]]);
  assert.deepEqual(m.terminals, before);
});

test("SPACE LOGO: the shown space's favicon sits right before the tab strip, outside its scroll", () => {
  const m = fixture();
  m.icons = { task: "mods/herdr-spaces/favicons/acme.svg" };
  const bar = m.tabs.render();
  const at = bar.items.findIndex((n) => n?.key === "space-logo");
  assert.ok(at >= 0, "the logo is a child of the bar");
  assert.ok(find(bar.items[at + 1], "tab-scroll"), "the strip follows it");
  assert.equal(find(find(bar, "tab-scroll"), "space-logo"), null, "not inside the scrolled strip");
  const logo = bar.items[at];
  assert.equal(logo.items[0].asset, "mods/herdr-spaces/favicons/acme.svg");
  assert.deepEqual(logo.style.tooltip, ["[acme10] release conflicts"]);
});

test("SPACE LOGO: a space with no favicon shows its letter square; the phone bar shows none", () => {
  const m = fixture();
  m.shared["space.colors"] = { task: "ansi4" };
  const square = find(m.tabs.render(), "space-logo").items[0];
  assert.deepEqual(square.items, ["["]);
  assert.deepEqual(square.style.bg, ["#5b8def"]);
  m.spaces[1].name = "release conflicts";
  assert.deepEqual(find(m.tabs.render(), "space-logo").items[0].items, ["R"]);
  setMode(m, "phone");
  assert.equal(find(m.tabs.render(), "space-logo"), null);
});

test("an agent tab shows its codename badge right after the title; app and Orchestrator tabs show none", () => {
  const m = fixture();
  m.terminals.find((t) => t.address === "w").name = "acme10-server-robin";
  m.terminals.find((t) => t.address === "app").name = "acme10-server";
  const tab = find(m.tabs.render(), "tab-worker");
  const badge = find(tab, "agent-name-worker");
  assert.equal(badge.items[0], "acme10-server-robin"); // the hc name, whole
  assert.deepEqual(badge.style.tooltip, ["Agent: acme10-server-robin"]);
  assert.equal(tab.items.indexOf(badge) - 1, tab.items.findIndex((n) => n?.items?.[0] === "[server] release conflicts"));
  assert.equal(find(m.tabs.render(), "agent-name-apps"), null);
  assert.equal(find(m.tabs.render(), "agent-name-orc-a"), null);
  m.terminals.find((t) => t.address === "w").name = "otter";
  assert.equal(find(m.tabs.render(), "agent-name-worker").items[0], "otter");
  assert.deepEqual(find(m.tabs.render(), "agent-name-worker").style.tooltip, ["Agent: otter"]);
  m.terminals.find((t) => t.address === "w").name = "reviewer";
  assert.equal(find(m.tabs.render(), "agent-name-worker").items[0], "reviewer");
  m.spaces[1].machine = "remote";
  assert.equal(find(m.tabs.render(), "agent-name-worker"), null);
  m.spaces[1].machine = null;
  m.terminals.find((t) => t.address === "w").name = null;
  assert.equal(find(m.tabs.render(), "agent-name-worker"), null);
});

const INFO_KEY = /^(agent-name|model|ef)-/;
const infoBadges = (root) => nodes(root).filter((n) => INFO_KEY.test(n.key ?? "")).map((n) => [n.key.match(INFO_KEY)[1], n.items[0]]);

test("a Spaces terminal row shows no agent name, model or effort badge; its hover card shows them (CARD AGENT BADGES)", () => {
  const m = fixture();
  m.terminals.find((t) => t.address === "w").name = "acme10-server-robin";
  m.terminals.find((t) => t.address === "app").name = "acme10-server";
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  m.spacesList.efforts = { w: { model: "model-a-1", model_name: "Model A", effort: "xhigh", ultracode: true, mode: "plan" } };
  m.spacesList.publishAgentInfo();
  const row = find(m.spacesList.render(), "st-task-w");
  assert.deepEqual(infoBadges(row), []);
  assert.ok(find(row, "mode-st-task-w"), "the plan badge stays on the row");
  const card = (address) => m.spacesList.summaries.card(`st-task-${address}`, `agent:${address}`, "Title", {}, "left_center");
  assert.deepEqual(infoBadges(card("w")), [["agent-name", "acme10-server-robin"], ["model", "model a"], ["ef", "xhigh"]]);
  assert.deepEqual(infoBadges(card("app")), [], "an app terminal has a name but is no agent");
  assert.deepEqual(infoBadges(m.spacesList.summaries.card("space-task", "space:task", "Title", {}, "left_center")), []);
});

test("CARD AGENT BADGES: a tab's card shows the values herdr-spaces shared; a missing one is left out", () => {
  const m = fixture();
  const card = (address = "w") => infoBadges(m.tabs.summaries.card("tab-worker", `agent:${address}`, "Title", {}, "top_center"));
  assert.deepEqual(card(), []);
  m.shared["hover.agent-info"] = { w: { model: "model-a-1", effort: "medium" } };
  assert.deepEqual(card(), [["model", "model-a-1"], ["ef", "med"]]);
  m.terminals.find((t) => t.address === "w").name = "robin";
  m.shared["hover.agent-info"] = null;
  assert.deepEqual(card(), [["agent-name", "robin"]]);
  assert.deepEqual(card("app"), []);
  const w = m.terminals.find((t) => t.address === "w");
  w.program = { name: "zsh", shell: true };
  w.labels = { ...w.labels, "agent.harness": "claude" };
  m.panes.find((p) => p.terminal === "w").program = w.program;
  assert.deepEqual(card(), [], "a shell whose agent ended keeps its name and label, but is no agent");
  w.agent = "herdr-claude";
  assert.deepEqual(card(), [["agent-name", "robin"]], "a starting launcher is one");
});

test("CARD AGENT BADGES: shared only on a change, whatever the key order; a new tab bar clears it, a popup copy does not", () => {
  const m = fixture();
  m.loadSpaces();
  const KEY = "hover.agent-info", list = m.spacesList;
  const publish = (efforts) => { const before = m.shared[KEY]; list.efforts = efforts; list.publishAgentInfo(); return m.shared[KEY] !== before; };
  assert.equal(publish({}), false, "nothing known, nothing written");
  assert.equal(publish({ w: { model: "x", effort: "high", mode: "plan" }, a: { effort: "low" }, b: { mode: "exec" } }), true);
  assert.deepEqual(plain(m.shared[KEY]), { a: { effort: "low" }, w: { model: "x", effort: "high" } });
  assert.equal(publish({ a: { effort: "low", needs_input: true }, w: { effort: "high", mode: "exec", model: "x" } }), false);
  m.shared[KEY] = { w: { effort: "high", model: "x" }, a: { effort: "low" } }; // read back from disk in another order
  assert.equal(publish({ a: { effort: "low" }, w: { model: "x", effort: "high" } }), false);
  assert.equal(publish({ w: { model: "x", effort: "high" } }), true, "a closed agent leaves");
  const Tabs = m.tabs.constructor, start = () => new Tabs().init({}, { spawn() {} });
  for (const popup of [{ panelMenu: true }, { tabMenu: { id: "worker", space: "task", term: "w" } }]) {
    m.activeProps = popup;
    start();
    assert.ok(m.shared[KEY]);
  }
  m.activeProps = {};
  start();
  assert.equal(m.shared[KEY], null);
  assert.equal(publish(list.efforts), true, "the next poll writes it again");
});

test("parent traversal finds all ancestors once, stops at cycles and handles missing parents", () => {
  const m = fixture();
  m.terminals.find((t) => t.address === "a").parent = "b";
  m.terminals.find((t) => t.address === "b").parent = "a";
  assert.deepEqual(m.lookup().map((c) => c.id), ["orc-a"]);
  m.terminals.find((t) => t.address === "app").parent = "missing";
  m.terminals.find((t) => t.address === "w").parent = "missing";
  assert.deepEqual(m.lookup(), []);
});

test("an Orchestrator tab titled like the space is no alias without an hc parent link", () => {
  const m = fixture();
  m.spaces[0].tabs[1].name = "release conflicts";
  m.terminals.find((t) => t.address === "w").parent = null;
  assert.deepEqual(m.lookup().map((c) => c.id), ["orc-a"]);
  assert.equal(m.primary().id, "orc-a");
  m.terminals.find((t) => t.address === "app").parent = null;
  assert.deepEqual(m.lookup(), []);
});

test("the one alias is the nearest parent of most terminals, not a higher ancestor", () => {
  const m = fixture();
  m.spaces[0].tabs.reverse();
  m.terminals.find((t) => t.address === "a").parent = "b";
  m.terminals.find((t) => t.address === "w").parent = "a";
  assert.deepEqual(m.lookup().map((c) => c.id), ["orc-a"]);
  assert.equal(m.primary().id, "orc-a");
});

test("remote spaces, closed sources and orchestrator spaces have no aliases; any other space name does", () => {
  const m = fixture();
  m.spaces[1].machine = "remote";
  assert.deepEqual(m.lookup(), []);
  m.spaces[1].machine = null;
  m.spaces[1].name = "other";
  assert.deepEqual(m.lookup().map((c) => c.id), ["orc-a"]);
  m.spaces[1].name = "Orchestrator"; // the Settings folder's name (ORC_SPACES)
  assert.deepEqual(m.lookup(), []);
  m.spaces[1].name = "[acme10] release conflicts";
  m.terminals = m.terminals.filter((t) => !["a", "b"].includes(t.address));
  assert.deepEqual(m.lookup(), []);
});

test("selecting an alias shows the original terminal without selecting its home tab", () => {
  const m = fixture();
  const before = plain(m.terminals);
  click(find(m.tabs.render(), "alias-orc-a"));
  assert.equal(m.main().active, "orchestrator-view");
  assert.equal(find(m.layout, "orchestrator-view").content.terminal, "a");
  assert.equal(m.focus.space, "task");
  assert.equal(m.focus.terminal, "a");
  assert.equal(m.shared["herdr-tabs.alias"].returnTab, "apps");
  assert.equal(m.runs.some(([c]) => c === "tab.select"), false);
  assert.deepEqual(m.terminals, before);
  assert.equal(find(m.tabs.render(), "tab-apps").style.bg[0], "chrome");
});

test("selecting the same regular tab restores its original panes", () => {
  const m = fixture();
  const original = plain(find(m.layout, "task-view"));
  m.tabs.selectAlias(m.lookup()[0]);
  const tab = find(m.tabs.render(), "tab-apps");
  tab.handlers["on_mouse_down:left"]({}, { stop_propagation() {} });
  tab.handlers["on_mouse_up:left"]();
  assert.equal(m.main().active, "task-view");
  assert.equal(find(m.layout, "orchestrator-view"), null);
  assert.deepEqual(find(m.layout, "task-view"), original);
  assert.equal(m.shared["herdr-tabs.alias"], null);
});

test("Cmd+W dismisses an alias without closing a tab or terminal", async () => {
  const m = fixture();
  m.loadNamer();
  m.tabs.selectAlias(m.lookup()[0]);
  await m.namerCommand("close-tab");
  assert.equal(m.runs.at(-1)[0], "herdr-tabs.dismiss-alias");
  await m.command("dismiss-alias");
  assert.equal(m.main().active, "task-view");
  assert.deepEqual(m.runs.filter(([c]) => /close|kill|park/.test(c)), []);
  assert.equal(m.focus.tab, "apps");
});

test("keyboard navigation steps through the alias and the tabs and wraps", async () => {
  const m = fixture();
  await m.command("prev");
  assert.equal(m.tabs.alias.id, "orc-a");
  await m.command("prev");
  assert.equal(m.tabs.alias, null);
  assert.equal(m.focus.tab, "worker");
  await m.command("next");
  assert.equal(m.tabs.alias.id, "orc-a");
  await m.command("next");
  assert.equal(m.tabs.alias, null);
  assert.equal(m.focus.tab, "apps");
});

test("native tab selection is preserved when an alias is cleared", () => {
  const m = fixture();
  m.tabs.selectAlias(m.lookup()[0]);
  m.spaces[1].tabs[0].active = false;
  m.spaces[1].tabs[1].active = true;
  m.focus.tab = "worker";
  m.tabs.render();
  assert.equal(m.tabs.alias, null);
  assert.equal(m.focus.tab, "worker");
  assert.equal(m.main().active, "task-view");
});

test("a stale shortcut layout cannot cover the selected tab after dismissal", () => {
  const m = fixture();
  m.tabs.selectAlias(m.lookup()[0]);
  const stale = plain(m.layout);
  m.tabs.dismissAlias();
  m.spaces[1].active = false;
  m.spaces[0].active = true;
  m.spaces[0].tabs[1].active = true;
  m.focus = { space: "home", tab: "orc-b", pane: "orc-pane-b", terminal: "b" };
  m.layout = stale;
  m.runs = [];
  m.tabs.render();
  assert.equal(m.main().active, "task-view");
  assert.equal(find(m.layout, "orchestrator-view"), null);
  assert.equal(m.focus.terminal, "b");
  assert.equal(m.runs.some(([command]) => command === "tab.select" || command === "pane.focus"), false);
  m.runs = [];
  m.tabs.render();
  assert.equal(m.runs.some(([command]) => command === "layout.set"), false);
});

test("focusing a real pane in the same return tab restores it without stealing focus", () => {
  const m = fixture();
  m.tabs.selectAlias(m.lookup()[0]);
  m.tabs.render();
  m.focus = { space: "task", tab: "apps", pane: "app-pane", terminal: "app" };
  m.runs = [];
  m.tabs.render();
  assert.equal(m.tabs.alias, null);
  assert.equal(m.main().active, "task-view");
  assert.equal(m.focus.pane, "app-pane");
  assert.equal(m.runs.some(([command]) => command === "tab.select" || command === "pane.focus"), false);
});

test("space changes, closed sources and app starts restore regular content", async () => {
  for (const trigger of ["space", "source", "app start"]) {
    const m = fixture();
    m.tabs.selectAlias(m.lookup()[0]);
    if (trigger === "space") {
      m.spaces[1].active = false;
      m.spaces[0].active = true;
      m.focus.space = "home";
      m.tabs.render();
    } else if (trigger === "source") {
      m.terminals.find((t) => t.address === "a").state = "exited";
      m.tabs.render();
    } else {
      m.shared["herdr-tabs.app"] = "41";
      m.exec = async () => ({ code: 0, stdout: "42\n" });
      m.tabs.init({}, { spawn: (fn) => m.jobs.push(fn({ notify() {} })) });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(m.shared["herdr-tabs.app"], "42");
    }
    assert.equal(m.main().active, "task-view", trigger);
    assert.equal(m.shared["herdr-tabs.alias"], null, trigger);
  }
});

test("MOD MEMORY GUARD: the alias view and the Notes dialog stay when the same app starts a new copy", async () => {
  const m = fixture();
  m.tabs.selectAlias(m.lookup()[0]);
  m.shared["herdr-tabs.app"] = "42";
  m.shared["space-notes.dialog"] = { overlay: "ov1" };
  m.exec = async () => ({ code: 0, stdout: "42\n" });
  const alias = plain(m.shared["herdr-tabs.alias"]), copy = new m.tabs.constructor();
  m.runs = [];
  copy.init({}, { spawn: (fn) => m.jobs.push(fn({ notify() {} })) });
  copy.render();
  await new Promise((resolve) => setImmediate(resolve));
  copy.render();
  assert.deepEqual(plain(copy.alias), alias);
  assert.equal(m.main().active, "orchestrator-view");
  assert.equal(m.shared["space-notes.dialog"].overlay, "ov1");
  assert.deepEqual(m.runs.filter(([command]) => ["layout.set", "tab.select", "pane.focus"].includes(command)), []);
});

test("history navigation restores content before asking the existing switcher to run", async () => {
  const m = fixture();
  m.loadNamer();
  m.tabs.selectAlias(m.lookup()[0]);
  await m.namerCommand("last-tab");
  assert.equal(m.runs.at(-1)[0], "herdr-tabs.history-next");
  assert.deepEqual(m.switches, []);
  await m.command("history-next");
  assert.equal(m.shared["herdr-tabs.alias"], null);
  assert.equal(m.main().active, "task-view");
  assert.equal(m.runs.at(-1)[0], "tab-namer.last-tab");
  await m.namerCommand("last-tab");
  assert.deepEqual(m.switches, [1]);
});

test("tab shortcut arrows replace pins and open only the original context", async () => {
  const m = fixture();
  m.spaces[0].tabs[0].status = "idle"; // not working: the arrow always shows
  const tab = find(m.tabs.render(), "alias-orc-a");
  const assets = nodes(tab).map((n) => n.asset).filter(Boolean);
  assert.ok(assets.includes("mods/herdr-tabs/shortcut.svg"));
  assert.ok(!assets.some((p) => p.endsWith("/pin.svg")));
  m.tabs.selectAlias(m.lookup()[0]);
  hover(find(m.tabs.render(), "alias-orc-a"));
  const arrow = find(m.tabs.render(), "alias-original-orc-a");
  let stops = 0;
  const cx = { stop_propagation() { stops++; }, notify() {} };
  arrow.handlers["on_mouse_down:left"]({}, cx);
  arrow.handlers["on_mouse_up:left"]({}, cx);
  arrow.handlers.on_click({}, cx);
  assert.equal(stops, 3);
  assert.equal(m.shared["herdr-tabs.open-alias"].id, "orc-a");
  await m.command("open-alias");
  assert.equal(m.main().active, "task-view");
  assert.equal(m.focus.space, "home");
  assert.equal(m.focus.pane, "orc-pane-a");
});

const scrollContext = () => ({ notify() {}, stop_propagation() {} });
const followItems = (count, extent = 30) => Array.from({ length: count }, (_, i) => ({ key: String(i), extent, element: element().h(extent) }));

test("selection following moves only enough in both directions and wraps", () => {
  const { FollowScroll } = fixture();
  const follow = new FollowScroll();
  let root = follow.view("list", followItems(5), "2");
  root.handlers.on_size_change({ width: 100, height: 60 }, scrollContext());
  follow.view("list", followItems(5), "2");
  assert.equal(follow.offset, 30);
  follow.view("list", followItems(5), "3");
  assert.equal(follow.offset, 60);
  follow.view("list", followItems(5), "2");
  assert.equal(follow.offset, 60);
  follow.view("list", followItems(5), "4");
  assert.equal(follow.offset, 90);
  follow.view("list", followItems(5), "0");
  assert.equal(follow.offset, 0);
  follow.offset = 45;
  follow.view("list", followItems(5), "1");
  assert.equal(follow.offset, 30);
});

test("manual wheel scrolling survives refresh until selection changes", () => {
  const { FollowScroll } = fixture();
  const follow = new FollowScroll();
  follow.viewport = 60;
  const root = follow.view("list", followItems(8), "0");
  root.handlers.on_scroll_wheel({ delta: { x: 0, y: -100 } }, scrollContext());
  assert.equal(follow.offset, 100);
  follow.view("list", followItems(8), "0");
  assert.equal(follow.offset, 100);
  follow.view("list", followItems(8), "1");
  assert.equal(follow.offset, 30);
});

test("horizontal measurements correct selection visibility without resetting manual scroll", () => {
  const { FollowScroll } = fixture();
  const follow = new FollowScroll();
  follow.viewport = 150;
  const items = () => ["a", "b", "c"].map((key) => ({ key, element: follow.measure(key, element()) }));
  let data = items();
  follow.view("tabs", data, "c", { horizontal: true, gap: 3 });
  assert.equal(follow.offset, 566);
  for (const item of data) item.element.handlers.on_size_change({ width: 100, height: 29 }, scrollContext());
  let root = follow.view("tabs", items(), "c", { horizontal: true, gap: 3 });
  assert.equal(follow.offset, 156);
  root.handlers.on_scroll_wheel({ delta: { x: 100, y: 0 } }, scrollContext());
  assert.equal(follow.offset, 56);
  data = items();
  data[0].element.handlers.on_size_change({ width: 105, height: 29 }, scrollContext());
  follow.view("tabs", items(), "c", { horizontal: true, gap: 3 });
  assert.equal(follow.offset, 56);
});

test("scrollbar dragging preserves its position and selection changes resume following", () => {
  const { FollowScroll } = fixture();
  const follow = new FollowScroll();
  follow.viewport = 60;
  follow.view("list", followItems(10), "0");
  follow.slider.current = 0.5;
  follow.slider.handlers.change(0.5, scrollContext());
  follow.view("list", followItems(10), "0");
  assert.equal(follow.offset, 120);
  follow.view("list", followItems(10), "1");
  assert.equal(follow.offset, 30);
  follow.close();
  assert.equal(follow.slider.released, true);
});

test("NaN input never blanks the strip, and a NaN offset recovers", () => {
  const { FollowScroll } = fixture();
  const follow = new FollowScroll();
  follow.viewport = 600;
  const items = () => ["a", "b", "c"].map((key) => ({ key, element: follow.measure(key, element()) }));
  // Nothing to scroll: the slider's track has no length, so a press there can report NaN.
  for (const item of items()) item.element.handlers.on_size_change({ width: 100, height: 29 }, scrollContext());
  let root = follow.view("tabs", items(), "a", { horizontal: true, gap: 3 });
  follow.slider.handlers.change(NaN, scrollContext());
  assert.equal(follow.offset, 0);
  root.handlers.on_scroll_wheel({ delta: { x: NaN, y: NaN } }, scrollContext());
  assert.equal(follow.offset, 0);
  root.handlers.on_size_change({ width: NaN, height: 42 }, scrollContext());
  assert.equal(follow.viewport, 600);
  const data = items();
  data[0].element.handlers.on_size_change({ width: NaN, height: 29 }, scrollContext());
  follow.view("tabs", items(), "a", { horizontal: true, gap: 3 });
  assert.ok(Number.isFinite(follow.total));
  // An offset that became NaN anyway starts over at the selection, and the slider value is reset with it.
  follow.offset = NaN;
  follow.slider.current = NaN;
  root = follow.view("tabs", items(), "a", { horizontal: true, gap: 3 });
  assert.equal(follow.offset, 0);
  assert.equal(follow.slider.current, 0);
  assert.equal(root.items[0].style.left[0], -0);
});

test("no slider is drawn while nothing scrolls", () => {
  const { FollowScroll } = fixture();
  for (const horizontal of [false, true]) {
    const follow = new FollowScroll();
    follow.viewport = 600;
    follow.view("short", followItems(3), "0", { horizontal });
    assert.equal(nodes(follow.bar()).length, 1);
    follow.viewport = 50;
    follow.view("short", followItems(3), "0", { horizontal });
    assert.equal(nodes(follow.bar()).length, 4);
  }
});

test("viewport changes reveal selection and removed items clamp the offset", () => {
  const { FollowScroll } = fixture();
  const follow = new FollowScroll();
  follow.viewport = 90;
  const root = follow.view("list", followItems(5), "4");
  assert.equal(follow.offset, 60);
  root.handlers.on_size_change({ width: 100, height: 40 }, scrollContext());
  follow.view("list", followItems(5), "4");
  assert.equal(follow.offset, 110);
  follow.view("list", followItems(1), "missing");
  assert.equal(follow.offset, 0);
  follow.view("list", [], null);
  assert.equal(follow.total, 0);
  assert.equal(follow.offset, 0);
});

test("an item wider than its viewport stays aligned at its start", () => {
  const { FollowScroll } = fixture();
  const follow = new FollowScroll();
  follow.viewport = 50;
  follow.view("tabs", followItems(3, 100), "1", { horizontal: true });
  assert.equal(follow.offset, 100);
  follow.view("tabs", followItems(3, 100), "1", { horizontal: true });
  assert.equal(follow.offset, 100);
});

test("tab shortcuts reveal aliases and regular tabs in their active space", async () => {
  const m = fixture();
  m.tabs.follow.viewport = 100;
  m.tabs.render();
  assert.equal(m.tabs.follow.selected, "tab-apps");
  assert.ok(m.tabs.follow.offset > 0);
  await m.command("prev");
  m.tabs.render();
  assert.equal(m.tabs.follow.selected, "alias-orc-a");
  assert.equal(m.tabs.follow.offset, 0);
  m.tabs.follow.cancel();
  m.tabs.follow.offset = 100;
  m.tabs.render();
  assert.equal(m.tabs.follow.offset, 100);
});

test("SIDEBAR OPEN OR HIDDEN: a hidden sidebar puts its show button at the tab bar's left end", () => {
  const m = fixture();
  assert.equal(find(m.tabs.render(), "sidebar-show"), null, "an open sidebar: no button");
  find(m.layout, "sidebar").hidden = true;
  m.shared["sidebar.width"] = 386;
  const bar = m.tabs.render();
  assert.equal(bar.items.map((n) => n.key).filter(Boolean)[0], "sidebar-show");
  m.runs = [];
  click(find(bar, "sidebar-show"));
  assert.deepEqual(plain(m.runs), [["layout.show", { id: "sidebar" }], ["layout.resize", { id: "sidebar", px: 386 }]]);
});

test("the + button opens herdr-new-menu, the new-menu clone with the Orchestrator row (NEW ORCHESTRATOR)", () => {
  const m = fixture();
  const bar = m.tabs.render();
  click(find(bar, "tab-new"));
  const { mod, kind } = m.overlays.at(-1);
  assert.deepEqual({ mod, kind }, { mod: "herdr-new-menu", kind: "popup" });
});

test("the item buttons sit before Jobs, outside the strip; no PR or Board button and no board command", async () => {
  const m = fixture();
  find(m.layout, "panel-body").children = ["pr", "jobs"].map(id => ({ id })); // an old layout still holds the PR panel
  const bar = m.tabs.render();
  assert.deepEqual(bar.items.map((n) => n.key).filter(Boolean).slice(0, 6), ["space-logo", "tab-new", "tab-questions", "tab-feedbacks", "tab-review", "panel-jobs"]);
  assert.equal(find(bar, "tab-board"), null);
  for (const command of ["board", "toggle-board", "show-board", "expand-board"]) await m.command(command);
  assert.equal(m.overlays.length, 0);
});

test("Cmd+1..9 select the strip items: aliases, then tabs", async () => {
  const m = fixture();
  await m.command("tab-1");
  assert.equal(m.tabs.alias.id, "orc-a");
  await m.command("tab-3");
  assert.equal(m.tabs.alias, null);
  assert.equal(m.focus.tab, "worker");
  await m.command("tab-9");
  assert.equal(m.focus.tab, "worker");
  for (const t of m.terminals) t.parent = null; // no Orchestrator parent: no alias, Cmd+1 = the first tab
  await m.command("tab-1");
  assert.equal(m.focus.tab, "apps");
  m.spaces[1].tabs = [];
  m.runs = [];
  m.tabs.step(1);
  m.tabs.selectItem(0);
  assert.deepEqual(m.runs, [], "a space with nothing in its strip");
});

test("Spaces lists every live local terminal with no pane as a root row after the spaces", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  assert.equal(find(m.spacesList.render(), "loose-divider"), null);
  m.terminals.push(
    { address: "zsh", state: "live", program: { name: "zsh" } },
    { address: "chrome", name: "chrome-debug", state: "live", parent: "gone" },
    { address: "check10", name: "check10", state: "live" },
    { address: "check2", name: "check2", state: "live" },
    { address: "job", state: "live", labels: { "job.id": "daily" } },
    { address: "jobkid", state: "live", parent: "job" },
    { address: "parked", state: "live" },
    { address: "parkedkid", state: "live", parent: "parked" },
    { address: "kid", state: "live", parent: "a" },
    { address: "grandkid", state: "live", parent: "kid" },
    { address: "dead", state: "exited" },
    { address: "vps/t1", state: "live" },
    { address: "chat", state: "live", labels: { "review.chat": "task" } }, // REVIEW CHAT: shown only in its Review dialog
  );
  const root = m.spacesList.render();
  const keys = nodes(root).map((n) => n.key).filter((key) => /^(space-(home|task)|loose-.*)$/.test(String(key ?? "")));
  assert.deepEqual(keys, ["space-home", "space-task", "loose-divider", "loose-check2", "loose-check10", "loose-chrome", "loose-grandkid",
    "loose-job", "loose-jobkid", "loose-kid", "loose-parked", "loose-parkedkid", "loose-zsh"]);
  assert.ok(nodes(find(root, "loose-chrome")).some((n) => n.items.includes("chrome-debug")));
  click(find(root, "loose-chrome"));
  assert.deepEqual(plain(m.runs.at(-1)), ["terminal.peek", { terminal: "chrome" }]);
  assert.equal(m.spacesList.follow.selected, "st-task-app"); // the focused terminal's row
});

test("Spaces follows the focused terminal row, else the active space, and preserves manual scroll", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 30;
  m.spacesList.render();
  assert.equal(m.spacesList.follow.selected, "st-task-app");
  assert.equal(m.spacesList.follow.offset, 134); // orchestrator + 2 terminal rows, the task row, its alias row, then app (no pins: no divider)
  m.spacesList.follow.cancel();
  m.spacesList.follow.offset = 0;
  m.spacesList.render();
  assert.equal(m.spacesList.follow.offset, 0);
  m.spaces[0].active = true;
  m.spaces[1].active = false;
  m.focus = { space: "home", tab: "orc-a", pane: null };
  m.spacesList.render();
  assert.equal(m.spacesList.follow.selected, "space-home");
  assert.equal(m.spacesList.follow.offset, 0);
});

const COUNT_BADGES = ["counts-space-task", "count-ag-space-task", "count-sh-space-task"];

test("a space lists its single Orchestrator first, then its tabs' terminals, with no count badges", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  const tree = m.spacesList.render();
  const keys = nodes(tree).map((n) => n.key ?? n.id).filter((k) => typeof k === "string" && k.startsWith("st-"));
  assert.deepEqual([...new Set(keys.filter((k) => /^st-[^-]+-[^-]+$/.test(k)))],
    ["st-home-a", "st-home-b", "st-task-a", "st-task-app", "st-task-w"]);
  assert.ok(find(tree, "st-task-a").items.some((n) => n.asset === "mods/herdr-tabs/shortcut.svg" || nodes(n).some((x) => x.asset === "mods/herdr-tabs/shortcut.svg")));
  assert.equal(nodes(find(tree, "st-task-app")).some((x) => x.asset === "mods/herdr-tabs/shortcut.svg"), false);
  for (const key of COUNT_BADGES) assert.equal(find(tree, key), null);
});

const foldFixture = (storage, values) => {
  const m = fixture(storage, values);
  m.reload = () => { m.loadSpaces(); m.spacesList.follow.viewport = 10000; };
  m.shows = (key) => {
    for (const space of m.spaces) m.spacesList.shown.add(space.id); // a new space's row waits for its git
    return Boolean(find(m.spacesList.render(), key));
  };
  m.toggle = (space) => {
    hover(find(m.spacesList.render(), `space-${space}`));
    click(find(m.spacesList.render(), `fold-space-${space}`));
  };
  m.reload();
  return m;
};
const daysAgo = (n) => Date.now() - n * 86400000;

test("a task space's terminal rows start folded, open from the chevron and stay open after a reload", () => {
  const storage = {};
  const m = foldFixture(storage);
  assert.equal(m.shows("st-task-w"), false);
  assert.ok(m.shows("space-task"));
  assert.ok(m.shows("st-home-a"), "any other space starts open");
  m.toggle("task");
  assert.ok(m.shows("st-task-w"));
  assert.equal(JSON.parse(storage.spaceOpens).task.name, "[acme10] release conflicts");
  m.reload();
  assert.ok(m.shows("st-task-w"));
  m.toggle("task");
  assert.equal(m.shows("st-task-w"), false);
  assert.ok(JSON.parse(storage.spaceFolds).task);
  assert.deepEqual(JSON.parse(storage.spaceOpens), {});
  for (const key of COUNT_BADGES) assert.equal(m.shows(key), false);
  m.reload();
  assert.equal(m.shows("st-task-w"), false);
  m.toggle("task");
  assert.ok(m.shows("st-task-w"));
});

test("a space that is no task space folds from the chevron, stays folded after a reload and opens again", () => {
  const storage = {};
  const m = foldFixture(storage);
  m.toggle("home");
  assert.equal(m.shows("st-home-a"), false);
  m.reload();
  assert.equal(m.shows("st-home-a"), false);
  m.toggle("home");
  assert.ok(m.shows("st-home-a"));
  assert.deepEqual([JSON.parse(storage.spaceFolds), JSON.parse(storage.spaceOpens)], [{}, {}]);
});

test("an opened task space stays open under a new id (a restore) and a new name (a rename)", () => {
  const storage = opened();
  const m = foldFixture(storage);
  m.spaces[1].id = "restored";
  assert.ok(m.shows("st-restored-w"));
  assert.deepEqual(Object.keys(JSON.parse(storage.spaceOpens)), ["restored"]);
  m.spaces[1].name = "[acme10] other work";
  assert.ok(m.shows("st-restored-w"));
  assert.equal(JSON.parse(storage.spaceOpens).restored.name, "[acme10] other work");
  m.spaces[1].id = "restored-2";
  assert.ok(m.shows("st-restored-2-w"));
});

test("a second task space with the name of an opened one starts folded and stays folded when that one closes", () => {
  const m = foldFixture(opened());
  m.spaces.push({ id: "twin", name: m.spaces[1].name, tabs: [{ id: "twin-tab", name: "twin" }] });
  m.panes.push({ pane: "twin-pane", tab: "twin-tab", terminal: "tw", cwd: "/w/server-11" });
  m.terminals.push({ address: "tw", state: "live" });
  assert.ok(m.shows("st-task-w"));
  assert.ok(m.shows("space-twin"));
  assert.equal(m.shows("st-twin-tw"), false);
  m.spaces.splice(1, 1);
  assert.ok(m.shows("space-twin"));
  assert.equal(m.shows("st-twin-tw"), false);
});

test("a restore finds opened spaces by name one by one, never a machine space or one the user folded", () => {
  const name = "[acme1] twins", seen = Date.now();
  const m = foldFixture({ spaceOpens: JSON.stringify({ a: { name, seen }, b: { name, seen } }), spaceFolds: JSON.stringify({ folded: seen }) });
  const list = [{ id: "remote", name, machine: "box" }, { id: "folded", name }];
  const keep = () => { m.spacesList.keepSpaceFolds([...list], Date.now()); return Object.keys(m.spacesList.spaceOpens).sort(); };
  assert.deepEqual(keep(), ["a", "b"]);
  list.push({ id: "c", name });
  assert.deepEqual(keep(), ["b", "c"]);
  list.push({ id: "d", name });
  assert.deepEqual(keep(), ["c", "d"]);
  assert.deepEqual(Object.keys(m.spacesList.spaceFolds), ["folded"]);
});

test("the choice for a space gone for 30 days is dropped, a newer one is kept, also with no space listed yet", () => {
  const storage = { spaceOpens: JSON.stringify({ old: { name: "[acme1] old", seen: daysAgo(31) }, new: { name: "[acme2] new", seen: daysAgo(29) } }),
    spaceFolds: JSON.stringify({ gone: daysAgo(31), kept: daysAgo(29) }) };
  const m = foldFixture(storage);
  m.spacesList.keepSpaceFolds([], Date.now());
  assert.deepEqual(Object.keys(JSON.parse(storage.spaceOpens)), ["new"]);
  assert.deepEqual(Object.keys(JSON.parse(storage.spaceFolds)), ["kept"]);
});

test("the fold choices are written only on a change, and an open space's time at most hourly", () => {
  const storage = opened();
  const m = foldFixture(storage);
  m.spacesList.saveSpaceFolds = () => { m.saves = (m.saves ?? 0) + 1; };
  m.spacesList.render();
  assert.equal(m.saves, undefined);
  m.spacesList.keepSpaceFolds(m.spaces, Date.now() + 2 * 3600000);
  assert.equal(m.saves, 1);
});

test("with no Orchestrator folder in the Settings every space starts open", () => {
  const m = foldFixture({}, unregistered("/w/herdr"));
  assert.ok(m.shows("st-task-w"));
});

test("broken fold choices count as none", () => {
  for (const value of ["{", "[]", "null", JSON.stringify({ task: 1, home: null, x: { name: "x" } })]) {
    const m = foldFixture({ spaceOpens: value });
    assert.equal(m.shows("st-task-w"), false, value);
    assert.ok(m.shows("st-home-a"), value);
    assert.deepEqual(plain(m.spacesList.spaceOpens), {}, value);
  }
});

test("a terminal row click shows its pane; an alias row shows the alias in its task space", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  find(m.spacesList.render(), "st-task-w").handlers.on_click({ click_count: 1 }, { stop_propagation() {}, notify() {} });
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { pane: "worker-pane" }]);
  find(m.spacesList.render(), "st-task-a").handlers.on_click({ click_count: 1 }, { stop_propagation() {}, notify() {} });
  assert.deepEqual(plain(m.runs.at(-1)), ["herdr-tabs.show-alias", null]);
  assert.deepEqual(plain(m.shared["herdr-tabs.show-alias"]), { space: "task", id: "orc-a", terminal: "a" });
  find(m.spacesList.render(), "st-task-w").handlers.on_click({ click_count: 2 }, { stop_propagation() {}, notify() {} });
  assert.deepEqual(plain(m.runs.at(-1)), ["tab.rename", { id: "worker" }]);
});

test("an Orchestrator that moved into its task space is its only Orchestrator there: the first row, no alias", () => {
  const m = fixture();
  // orc-a moves into the space: its tab now belongs to that space, after the others.
  const tab = m.spaces[0].tabs.shift();
  tab.name = "[acme10] release conflicts";
  m.spaces[1].tabs.push(tab);
  assert.deepEqual(m.lookup(), []);
  assert.equal(m.primary().id, "orc-a");
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  const tree = m.spacesList.render();
  const rows = nodes(tree).map((n) => n.key ?? n.id).filter((k) => typeof k === "string" && /^st-task-[^-]+$/.test(k));
  assert.deepEqual([...new Set(rows)], ["st-task-a", "st-task-app", "st-task-w"]);
  assert.equal(nodes(find(tree, "st-task-a")).some((x) => x.asset === "mods/herdr-tabs/shortcut.svg"), false);
  assert.equal(find(tree, "st-task-b"), null);
  // A click on the space row opens its Orchestrator's own tab.
  const row = find(tree, "space-task");
  row.handlers["on_mouse_down:left"]({}, { stop_propagation() {} });
  row.handlers["on_mouse_up:left"]({}, { stop_propagation() {}, notify() {} });
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { pane: "orc-pane-a" }]);
});

// What herdr-tabs does on "show-alias": the alias shows in the task space and its terminal takes the focus.
const showAlias = (m) => {
  m.shared["herdr-tabs.alias"] = { space: "task", id: "orc-a", terminal: "a", returnTab: "apps" };
  m.focus = { space: "task", tab: "apps", pane: null, terminal: "a" };
};

test("Cmd+Option+Up/Down move one row per press, across spaces too", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  m.spacesList.render();
  // Down from the app row: the worker row, then (wrapping, one press) the orchestrator space's first terminal row.
  m.spacesList.step(1);
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { pane: "worker-pane" }]);
  m.spacesList.render();
  m.spacesList.step(1);
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { pane: "orc-pane-a" }]);
  m.spacesList.render();
  // Up from it (wrapping): the task space's last terminal row.
  m.spacesList.step(-1);
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { pane: "worker-pane" }]);
  // Up from the task space's app row: its Orchestrator alias row, then (one press) the orchestrator space's last terminal row.
  m.focus = { space: "task", tab: "apps", pane: "app-pane" };
  m.spacesList.cursor = null;
  m.spacesList.render();
  m.spacesList.step(-1);
  assert.deepEqual(plain(m.runs.at(-1)), ["herdr-tabs.show-alias", null]);
  assert.deepEqual(plain(m.shared["herdr-tabs.show-alias"]), { space: "task", id: "orc-a", terminal: "a" });
  showAlias(m);
  m.spacesList.render();
  m.spacesList.step(-1);
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { pane: "orc-pane-b" }]);
});

test("a step onto a folded space opens its first tab going down and its last tab going up", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  m.spacesList.spaceFolds = { home: Date.now() };
  m.focus = { space: "task", tab: "worker", pane: "worker-pane" };
  m.spacesList.render();
  m.spacesList.step(1);
  assert.deepEqual(plain(m.runs.slice(-2)), [["space.select", { id: "home" }], ["tab.select", { id: "orc-a" }]]);
  m.focus = { space: "task", tab: "apps", pane: "app-pane" };
  m.spacesList.cursor = null;
  m.spacesList.render();
  m.spacesList.step(-1); // the alias row
  showAlias(m);
  m.spacesList.render();
  m.spacesList.step(-1);
  assert.deepEqual(plain(m.runs.at(-1)), ["tab.select", { id: "orc-b" }]);
});

test("a click on a space row opens its Orchestrator; a space with none shows its last tab", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  const press = (key) => {
    const row = find(m.spacesList.render(), key);
    row.handlers["on_mouse_down:left"]({}, { stop_propagation() {} });
    row.handlers["on_mouse_up:left"]({}, { stop_propagation() {}, notify() {} });
  };
  press("space-task");
  assert.deepEqual(plain(m.runs.at(-1)), ["herdr-tabs.show-alias", null]);
  assert.deepEqual(plain(m.shared["herdr-tabs.show-alias"]), { space: "task", id: "orc-a", terminal: "a" });
  press("space-home");
  assert.deepEqual(plain(m.runs.at(-1)), ["space.select", { id: "home" }]);
});

test("a terminal that a job run started shows the clock badge on its Spaces row", () => {
  const m = fixture();
  m.terminals.find((t) => t.address === "w").labels = { "job.id": "daily" };
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  const tree = m.spacesList.render();
  assert.ok(find(tree, "job-badge-st-task-w"));
  assert.equal(find(tree, "job-badge-st-task-app"), null);
  assert.ok(find(tree, "space-job-task")); // SPACE JOB BADGE: its space row too
  assert.equal(find(tree, "space-job-home"), null);
});

test("a space with no job-run terminal shows no clock on its space row", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  assert.equal(find(m.spacesList.render(), "space-job-task"), null);
});

test("an agent row shows its repo's uncommitted count left of the status mark; app rows and 0 show none", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  let count = 3;
  m.spacesList.dirty = { want() {}, of: (cwd) => (cwd === "/w/server-10" ? count : 0) };
  let tree = m.spacesList.render();
  const row = find(tree, "st-task-w");
  const badge = find(row, "dirty-st-task-w");
  assert.ok(badge);
  assert.equal(badge.items.length, 2);
  assert.equal(badge.items[0].asset, "mods/git-graph/icons/graph.svg"); // the Git panel's icon, then the count
  assert.equal(badge.items[1], "3");
  assert.deepEqual(plain(badge.style.text_color), ["#fbbf2499"]); // the needs-you style in amber
  assert.equal(row.items.at(-2), badge); // directly before the status mark
  assert.equal(find(tree, "dirty-st-task-app"), null); // an app terminal in the same repo
  count = 0;
  tree = m.spacesList.render();
  assert.equal(find(tree, "dirty-st-task-w"), null);
});

test("SPACE GIT BADGE: a space row shows the Git icon while an agent row of it has uncommitted files, open or folded", () => {
  const m = fixture();
  m.terminals.find((t) => t.address === "w").name = "robin";
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  let count = 2;
  m.spacesList.dirty = { want() {}, of: (cwd) => (cwd === "/w/server-10" ? count : 0) };
  let badge = find(m.spacesList.render(), "space-dirty-task");
  assert.ok(badge);
  assert.equal(badge.items.length, 1); // the icon only: the counts stay on the terminal rows
  assert.equal(badge.items[0].asset, "mods/git-graph/icons/graph.svg");
  assert.deepEqual(plain(badge.style.text_color), ["#fbbf2499"]);
  assert.deepEqual(badge.style.tooltip, ["robin: 2 uncommitted files"]); // the app terminal in the same repo is no agent
  assert.equal(find(m.spacesList.render(), "space-dirty-home"), null); // its agents' repo is clean
  m.spacesList.spaceFolds = { task: true };
  assert.ok(find(m.spacesList.render(), "space-dirty-task"));
  count = 0;
  assert.equal(find(m.spacesList.render(), "space-dirty-task"), null);
});

test("no Git button or file count badge: the Git panel is removed (the Review dialog, Cmd+Shift+R)", () => {
  const m = fixture();
  find(m.layout, "panel-body").children = [{ id: "graph" }, { id: "jobs" }];
  const bar = m.tabs.render();
  assert.equal(find(bar, "panel-graph"), null);
  assert.ok(find(bar, "panel-jobs"));
  m.tabs.openPanelMenu();
  assert.deepEqual(plain(m.overlays.at(-1).props), { panelMenu: true });
});

function countsFixture(answers) {
  const t = { execs: [], watchers: [], timers: [], notified: 0 };
  const kinds = { "rev-parse": "top", "check-ignore": "ignore" };
  const exec = async (cmd, args, { cwd }) => {
    const kind = kinds[args[0]] ?? "status";
    t.execs.push([kind, cwd, kind === "ignore" ? args.slice(3) : null]);
    if (kind === "ignore") return answers.ignore?.(args.slice(3)) ?? { code: 1, stdout: "" };
    return kind === "top" ? answers.top(cwd) : answers.status(cwd);
  };
  const context = vm.createContext({
    exec, window: () => ({ active: true }),
    watchFolder: (dir) => {
      const w = { dir };
      const pending = new Promise((resolve) => { w.resolve = resolve; });
      pending.cancel = () => { w.cancelled = true; w.resolve([]); };
      t.watchers.push(w);
      return pending;
    },
  });
  const code = fs.readFileSync(path.join(__dirname, "../uncommitted.js"), "utf8").replace(/^import .*;.*$/gm, "").replace(/export /g, "");
  vm.runInContext(code + "\nglobalThis.UncommittedCounts = UncommittedCounts;", context);
  t.counts = new context.UncommittedCounts();
  t.cx = { notify() { t.notified++; }, spawn: (fn) => fn(t.cx), timer: { after: (_ms, fn) => t.timers.push(fn) } };
  t.settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return t;
}

test("uncommitted counts: one status per repo, noise skipped, edits recounted, unwanted repos dropped", async () => {
  let files = "M  a.js\0?? b.txt\0";
  const t = countsFixture({
    top: (cwd) => (cwd.startsWith("/w/repo") ? { code: 0, stdout: "/w/repo\n" } : { code: 128, stdout: "", stderr: "not a git repository" }),
    status: () => ({ code: 0, stdout: files }),
  });
  t.counts.want(["/w/repo", "/w/repo/src", "/tmp"], t.cx);
  await t.settle();
  assert.equal(t.counts.of("/w/repo"), 2);
  assert.equal(t.counts.of("/w/repo/src"), 2);
  assert.equal(t.counts.of("/tmp"), 0);
  assert.equal(t.execs.filter(([k]) => k === "status").length, 1);
  assert.deepEqual(t.watchers.map((w) => w.dir), ["/w/repo"]);
  // A batch of git-ignored churn changes nothing.
  t.watchers.shift().resolve(["/w/repo/node_modules/x/index.js", "/w/repo/.git/objects/ab/cd"]);
  await t.settle();
  assert.equal(t.timers.length, 0);
  // A real edit: recounted after the gap.
  files = "M  a.js\0";
  t.watchers.shift().resolve(["/w/repo/a.js"]);
  await t.settle();
  assert.equal(t.timers.length, 1);
  t.timers.shift()(t.cx);
  await t.settle();
  assert.equal(t.counts.of("/w/repo"), 1);
  const before = t.notified;
  // No agent works there any more: the repo is dropped and its badge redrawn away.
  const watch = t.watchers.at(-1);
  t.counts.want([], t.cx);
  assert.equal(t.counts.of("/w/repo"), 0);
  assert.equal(t.counts.repos.size, 0);
  assert.equal(watch.cancelled, true); // its pending watch is released at once
  assert.equal(t.notified, before + 1);
});

test("uncommitted counts: git-ignored top-level entries start no count; git's index and exclude rules always count", async () => {
  const t = countsFixture({
    top: () => ({ code: 0, stdout: "/w/repo\n" }),
    status: () => ({ code: 0, stdout: "?? new.txt\0" }),
    // A deleted folder matches its folder-only rule only as `dist/`.
    ignore: (entries) => { const hit = entries.filter((e) => e === "dist/"); return { code: hit.length ? 0 : 1, stdout: hit.map((e) => `${e}\0`).join("") }; },
  });
  t.counts.want(["/w/repo"], t.cx);
  await t.settle();
  const statuses = () => t.execs.filter(([k]) => k === "status").length;
  t.watchers.shift().resolve(["/w/repo/dist/app.js", "/w/repo/dist/app.js.map"]);
  await t.settle();
  assert.equal(t.timers.length, 0);
  assert.deepEqual(plain(t.execs.filter(([k]) => k === "ignore").map(([, , e]) => e)), [["dist", "dist/"]]);
  t.watchers.shift().resolve(["/w/repo/dist/other.js"]); // answered from the cache
  await t.settle();
  assert.equal(t.execs.filter(([k]) => k === "ignore").length, 1);
  assert.equal(t.timers.length, 0);
  t.watchers.shift().resolve(["/w/repo/.git/index"]); // staging: always counted
  await t.settle();
  assert.equal(t.timers.length, 1);
  t.timers.shift()(t.cx);
  await t.settle();
  assert.equal(statuses(), 2);
  t.watchers.shift().resolve(["/w/repo/.git/info/exclude"]); // a rule change: counted, cache cleared
  await t.settle();
  assert.equal(t.timers.length, 1);
  assert.equal(t.counts.repos.get("/w/repo").ignored.size, 0);
});

test("uncommitted counts: an agent's cd inside the same repo keeps its count", async () => {
  const t = countsFixture({ top: () => ({ code: 0, stdout: "/w/repo\n" }), status: () => ({ code: 0, stdout: "M  a.js\0" }) });
  t.counts.want(["/w/repo"], t.cx);
  await t.settle();
  const before = t.counts.repos.get("/w/repo");
  t.counts.want(["/w/repo/src"], t.cx);
  assert.equal(t.counts.repos.get("/w/repo"), before); // kept while the new folder resolves
  await t.settle();
  assert.equal(t.counts.of("/w/repo/src"), 1);
  assert.equal(t.counts.repos.get("/w/repo"), before);
  assert.equal(t.execs.filter(([k]) => k === "status").length, 1);
});

test("a Notifications click keeps a folded space folded, and the keys go on from the terminal it shows", async () => {
  const m = fixture();
  m.loadSpaces();
  const list = m.spacesList;
  list.follow.viewport = 10000;
  list.spaceFolds = { task: Date.now() };
  assert.equal(find(list.render(), "st-task-w"), null);
  list.step(1);
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { pane: "orc-pane-a" }]);
  m.focus = { space: "home", tab: "orc-b", pane: "orc-pane-b" };
  await flush();
  const redraws = m.redraws;
  m.commands.at(-1)("reveal");
  await flush();
  assert.equal(m.redraws, redraws + 1);
  assert.equal("herdr-spaces.reveal" in m.shared, false);
  assert.ok("task" in list.spaceFolds);
  const tree = list.render();
  assert.equal(find(tree, "st-task-w"), null);
  assert.ok(find(tree, "space-task"));
  list.step(-1);
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { pane: "orc-pane-a" }]);
});

test("a space row shows its favicon, else its letter on its color; a space seen without a color gets the least used one, once", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  m.shared["space.colors"] = { task: "#123456", gone: "ansi6" };
  for (const [id, name] of [["third", "third"], ["tilde", "~"]]) { m.spaces.push({ id, name, tabs: [] }); m.spacesList.shown.add(id); }
  const square = (id) => squares(find(m.spacesList.render(), `space-${id}`))[0];
  assert.deepEqual(square("home"), ["#22a99a", "O"]);
  assert.deepEqual(square("task"), ["#123456", "["]);
  assert.deepEqual(square("third"), ["#e3814f", "T"]);
  assert.deepEqual(square("tilde"), ["#22a99a", "~"]);
  assert.deepEqual(plain(m.shared["space.colors"]), { task: "#123456", home: "ansi6", third: "ansi3" });
  const kept = m.shared["space.colors"];
  m.spacesList.render();
  assert.equal(m.shared["space.colors"], kept, "nothing new: no write");
  m.icons = { task: "acme.svg" };
  assert.deepEqual(square("task"), ["acme.svg"]);
});

test("only pinned spaces sit above the divider (_ spaces too, only when pinned); the rest below it", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  const dividers = (tree) => nodes(tree).filter((n) => String(n.key ?? "").startsWith("space-divider-")).map((n) => n.key);
  let tree = m.spacesList.render();
  assert.deepEqual(dividers(tree), []); // nothing pinned: no divider (ONLY PINNED ON TOP)
  hover(find(tree, "space-home"));
  tree = m.spacesList.render();
  click(find(tree, "space-pin-home"));
  assert.deepEqual(plain(m.shared["herdr-spaces.pinned"]), { home: "orchestrator" });
  assert.deepEqual(dividers(m.spacesList.render()), ["space-divider-task"]); // pinned orchestrator on top, [acme10] below
  hover(find(m.spacesList.render(), "space-home"));
  click(find(m.spacesList.render(), "space-pin-home"));
  assert.deepEqual(plain(m.shared["herdr-spaces.pinned"]), {});
  assert.deepEqual(dividers(m.spacesList.render()), []);
});

test("a tab row under a space pins and unpins its tab (the tab bar's pin)", () => {
  const m = fixture();
  m.loadSpaces();
  m.spacesList.follow.viewport = 10000;
  hover(find(m.spacesList.render(), "st-task-w"));
  click(find(m.spacesList.render(), "pin-st-task-w"));
  assert.deepEqual(plain(m.shared["herdr-tabs.pinned"]), { worker: "task" });
  assert.deepEqual(plain(m.runs.at(-1)), ["tab.move", { id: "worker", index: 1 }]);
  assert.equal(find(m.spacesList.render(), "pin-st-task-a"), null); // alias rows have no pin
});

test("show-alias from the Spaces list shows the alias in its task space, never the original space", async () => {
  const m = fixture();
  for (const sp of m.spaces) sp.active = sp.id === "home";
  m.focus = { space: "home", tab: "orc-a", pane: "orc-pane-a" };
  m.shared["herdr-tabs.show-alias"] = { space: "task", id: "orc-a", terminal: "a" };
  await m.command("show-alias");
  assert.equal(m.shared["herdr-tabs.show-alias"], null);
  assert.ok(m.runs.some(([c, a]) => c === "space.select" && a.id === "task"));
  assert.equal(m.main().active, "orchestrator-view");
  assert.equal(m.focus.space, "task");
  assert.equal(m.focus.terminal, "a");
  assert.equal(m.runs.some(([c, a]) => c === "pane.focus" && a.pane === "orc-pane-a"), false);
});

test("Spaces follows the machine heading when its active space is folded", () => {
  const m = fixture();
  m.spaces[1].machine = "remote";
  m.loadSpaces();
  m.spacesList.machines.push({ name: "remote", state: "connected" });
  m.spacesList.folded.add("remote");
  m.spacesList.follow.viewport = 30;
  m.spacesList.render();
  assert.equal(m.spacesList.follow.selected, "machine-remote");
  assert.ok(m.spacesList.follow.offset > 0);
  assert.ok(m.spacesList.folded.has("remote"));
});

test("every scrollbar part uses the list axis, including the draggable thumb", () => {
  const { FollowScroll } = fixture();
  for (const horizontal of [false, true]) {
    const follow = new FollowScroll();
    follow.viewport = 90;
    follow.view("axis-check", followItems(10), "0", { horizontal });
    const parts = nodes(follow.bar());
    assert.equal(parts.length, 4);
    for (const part of parts) assert.deepEqual(part.style.axis, [horizontal ? "horizontal" : "vertical"]);
    const thumb = parts.at(-1);
    assert.equal(thumb.style[horizontal ? "h" : "w"][0], 4);
  }
});

test("vertical scrollbar keeps its size and reaches both viewport edges", () => {
  const { FollowScroll } = fixture();
  const follow = new FollowScroll();
  follow.viewport = 300;
  follow.view("vertical", followItems(30, 30), null);
  const parts = nodes(follow.bar());
  const track = parts[1], thumb = parts.at(-1);
  const height = thumb.style.h[0];
  const padding = track.style.py[0];
  const margin = thumb.style.mb?.[0] ?? 0;
  const travel = follow.viewport - padding * 2;
  assert.equal(thumb.style.mt, undefined);
  const bounds = value => {
    const bottom = padding + travel - value * travel - margin;
    return { top: bottom - height, bottom };
  };
  assert.equal(bounds(1).top, 0);
  assert.equal(bounds(0).bottom, follow.viewport);
  for (const value of [1, 0.5, 0]) {
    follow.slider.current = value;
    follow.slider.handlers.change(value, scrollContext());
    follow.view("vertical", followItems(30, 30), null);
    assert.equal(follow.offset, (1 - value) * follow.maximum());
    assert.equal(bounds(value).bottom - bounds(value).top, height);
    assert.equal(nodes(follow.bar()).at(-1).style.h[0], height);
  }
});


test("Orchestrator crowns appear on aliases and original tabs but not workers", () => {
  const m = fixture();
  m.panes[0].program = { agent: true, name: "Codex", icon: "codex.svg", tint: true };
  m.panes[1].program = { agent: true, name: "Claude Code", icon: "claude.png" };
  m.panes[3].program = { ...m.panes[0].program };
  const crowns = (root) => nodes(root).filter(n => n.asset === "mods/herdr-tabs/crown.svg");
  const task = m.tabs.render();
  assert.equal(crowns(find(task, "alias-orc-a")).length, 1);
  assert.ok(nodes(find(task, "alias-orc-a")).some((n) => n.asset === "codex.svg"));
  assert.equal(find(task, "alias-orc-b"), null); // one Orchestrator per space
  assert.equal(crowns(find(task, "tab-worker")).length, 0);
  m.spaces[0].active = true;
  m.spaces[1].active = false;
  m.spaces[0].tabs[0].name = "[acme2] work";
  const home = m.tabs.render();
  assert.equal(crowns(find(home, "tab-orc-a")).length, 1);
  assert.equal(crowns(find(home, "tab-orc-b")).length, 1);
});


// PANEL ON CLICK: Herdr's own commands on the fixture's layout.
const apply = (m) => { m.runs = { push([command, args]) {
  if (command === "layout.show" || command === "layout.hide") find(m.layout, args.id).hidden = command === "layout.hide";
  if (command === "layout.select") find(m.layout, args.stack).active = args.child;
} }; };
const goTo = (m, id) => { for (const s of m.spaces) s.active = s.id === id; m.tabs.render(); m.tabs.render(); };

test("PANEL ON CLICK: a space change never opens the panel; an open one stays open and shows the panel of that space", () => {
  const m = fixture({ panels: JSON.stringify({ task: "jobs", home: "notes" }) });
  viewLayout(m, "jobs", true);
  const panel = find(m.layout, "panel"), body = find(m.layout, "panel-body");
  apply(m);
  m.tabs.render();
  for (const id of ["home", "task"]) { goTo(m, id); assert.equal(panel.hidden, true, id); }
  panel.hidden = false;
  goTo(m, "home");
  assert.deepEqual([panel.hidden, body.active], [false, "notes"]);
  goTo(m, "task");
  assert.deepEqual([panel.hidden, body.active], [false, "jobs"]);
});

test("PANEL ON CLICK: an app start closes the panel Herdr kept open; a new copy in the same app leaves it", async () => {
  for (const [mode, before, hidden] of [["wide", "41", true], ["phone", "41", true], ["wide", "42", false]]) {
    const m = fixture();
    if (mode === "phone") setMode(m, mode, { region: "panel" });
    viewLayout(m, "jobs");
    m.shared["herdr-tabs.app"] = before;
    m.exec = async () => ({ code: 0, stdout: "42\n" });
    apply(m);
    m.tabs.init({}, { spawn: (fn) => m.jobs.push(fn({ notify() {} })) });
    await flush();
    m.tabs.render();
    assert.equal(find(m.layout, "panel").hidden, hidden, `${mode} ${before}`);
    if (mode === "phone") assert.equal(m.shared["herdr.responsive"].region, "terminal");
  }
});

test("PANEL ON CLICK: a saved panel that is gone (PR, Diff, Git) does not open", () => {
  for (const gone of ["pr", "changes", "graph"]) {
    const m = fixture({ panels: JSON.stringify({ task: gone }) });
    viewLayout(m, gone, true);
    apply(m);
    m.tabs.render();
    assert.deepEqual([find(m.layout, "panel").hidden, find(m.layout, "panel-body").active], [true, "notes"], gone);
  }
});

test("PANEL ON CLICK: the shown panel's button closes it, in wide too; another button switches", () => {
  const m = fixture();
  viewLayout(m, "notes");
  m.tabs.render();
  m.runs = [];
  click(find(m.tabs.render(), "panel-jobs"));
  assert.deepEqual(plain(m.runs), [["layout.select", { stack: "panel-body", child: "jobs" }], ["layout.show", { id: "panel" }]]);
  find(m.tabs.render(), "panel-jobs").handlers.on_click({}, { stop_propagation() {}, notify: () => assert.fail("Herdr redraws after the command") });
  for (const [key, id] of [["panel-jobs", "jobs"], ["panel-notes", "notes"], ["tab-questions", "questions"], ["tab-feedbacks", "feedbacks"]]) {
    find(m.layout, "panel-body").active = id;
    m.runs = [];
    click(find(m.tabs.render(), key));
    assert.deepEqual(plain(m.runs), [["layout.hide", { id: "panel" }]], key);
  }
  find(m.layout, "panel").hidden = true;
  m.runs = [];
  m.tabs.render();
  assert.deepEqual(m.runs, [], "a redraw does not open it again");
});

test("a window still showing a removed panel (Files, PR) closes it; the shown panel's button is lit", () => {
  for (const gone of ["files", "pr"]) {
    for (const mode of ["wide", "phone"]) {
      const m = fixture();
      if (mode === "phone") setMode(m, mode, { region: "panel" });
      Object.assign(find(m.layout, "panel-body"), { active: gone, children: ["notes", "jobs"].map((id) => ({ id })) });
      find(m.layout, "panel").hidden = false;
      apply(m);
      const bar = m.tabs.render();
      assert.deepEqual([find(m.layout, "panel-body").active, find(m.layout, "panel").hidden], ["notes", true], `${gone} ${mode}`);
      if (mode === "phone") continue;
      assert.deepEqual(["panel-notes", "panel-jobs"].map((id) => find(bar, id).style.bg[0]), ["chrome", "chrome"]);
      find(m.layout, "panel").hidden = false;
      assert.deepEqual(["panel-notes", "panel-jobs"].map((id) => find(m.tabs.render(), id).style.bg[0]), ["selected", "chrome"]);
    }
  }
});

test("panel order is Notes Jobs with no Files, Diff, Git or PR button", () => {
  const m = fixture();
  find(m.layout, "panel-body").children = ["files", "changes", "graph", "pr", "notes", "jobs"].map(id => ({ id }));
  const buttons = nodes(m.tabs.render()).filter(node => node.key?.startsWith("panel-"));
  assert.deepEqual(buttons.map(node => node.key), ["panel-notes", "panel-jobs"]);
});

test("a working orchestrator shortcut shows its spinner and the arrow only on hover", () => {
  const m = fixture();
  const arrowAsset = (root, key) => nodes(find(root, key)).some((n) => n.asset === "mods/herdr-tabs/shortcut.svg");
  const root = m.tabs.render();
  assert.equal(arrowAsset(root, "alias-orc-a"), false);
  assert.ok(nodes(find(root, "alias-orc-a")).length > 1);
  hover(find(root, "alias-orc-a"));
  assert.equal(arrowAsset(m.tabs.render(), "alias-orc-a"), true);
  hover(find(m.tabs.render(), "alias-orc-a"), false);
  assert.equal(arrowAsset(m.tabs.render(), "alias-orc-a"), false);
  m.spaces[0].tabs[0].status = "idle";
  assert.equal(arrowAsset(m.tabs.render(), "alias-orc-a"), true); // not working: the arrow always shows
});

test("shortcut status follows the orchestrator pane, not a more urgent tab status", () => {
  const m = fixture();
  m.spaces[0].tabs[0].status = "blocked";
  m.panes[0].status = "working";
  assert.equal(m.lookup()[0].status, "working");
});

test("the X and menu Close on the shown tab close it through tab-namer (TAB CLOSE FOCUS)", () => {
  const m = fixture();
  m.shownTab = "apps";
  m.tabs.closeTab("apps");
  assert.deepEqual(m.runs.at(-1), ["tab-namer.close-shown", undefined]);
  m.tabs.closeTab("other");
  assert.deepEqual(m.runs.at(-1), ["closeTab", "other"]);
});

const openMenu = (m, tabMenu) => {
  const jobs = [], timers = [];
  m.activeProps = { overlay: "menu", tabMenu };
  const menu = new m.tabs.constructor(), cx = { notify: () => opened.redraws++ };
  menu.init({}, { spawn: (fn) => jobs.push(fn(cx)), timer: { after: (ms, fn) => timers.push({ ms, fn: () => fn(cx) }) } });
  const rows = () => nodes(menu.render()).filter((n) => n.key?.startsWith("tm-"));
  const opened = { redraws: 0, jobs, timers, rows, keys: () => rows().map((n) => n.key.slice(3)), texts: () => labels(menu.render()).filter(Boolean) };
  return opened;
};

test("TAB MENU: the row actions come first, then the tab's own items; each closes the menu and runs", async () => {
  const m = fixture();
  m.keys = [["cmd-r", "tab.rename"], ["cmd-t", "tab.new"], ["cmd-w", "tab-namer.close-tab"], ["cmd-f4", "tab.close"]]
    .map(([keys, action]) => ({ section: "global", keys, action }));
  const execs = [], prReads = () => execs.filter(([, script]) => String(script).endsWith("/space-prs.py")).map(([, , , branches]) => JSON.parse(branches));
  m.exec = async (cmd, args) => { execs.push([cmd, ...args]); return { code: 0, stdout: cmd === "git" && args.includes("get-url") ? "git@github.com:acme/server.git\n" : "" }; };
  m.branch = "fix-10";
  m.prCache = { prs: [{ repo: "acme/server", branch: "fix-10", state: "OPEN", number: 7, url: "https://github.com/acme/server/pull/7" }] };
  find(m.tabs.render(), "tab-worker").handlers["on_mouse_down:right"]({}, { stop_propagation() {} });
  const menu = openMenu(m, m.overlays.at(-1).props.tabMenu);
  assert.deepEqual([menu.texts(), menu.redraws], [["…"], 0]);
  await Promise.all(menu.jobs);
  await flush();
  assert.deepEqual(prReads(), [[{ repo: "acme/server", branch: "fix-10" }]], "the bar's copy reads the PRs of the tab's branch");
  assert.deepEqual(menu.keys(), ["action-orc", "action-pr", "rename", "pin", "new", "close"]);
  assert.deepEqual([menu.texts(), menu.redraws], [["Go to alpha", "Open PR #7", "Rename", "cmd-r", "Pin tab", "New tab", "cmd-t", "Close", "cmd-w"], 1]);
  m.spaces[0].tabs[0].name = "gamma";
  menu.timers[0].fn();
  assert.deepEqual([menu.texts()[0], menu.redraws], ["Go to alpha", 1], "read in time: the 400 ms change nothing");
  m.runs = [];
  for (const row of menu.rows()) click(row);
  assert.ok(execs.some((x) => x.at(-1) === "https://github.com/acme/server/pull/7"), "Open PR #7 opens GitHub");
  assert.deepEqual(plain(m.runs), [["pane.focus", { pane: "orc-pane-a" }], ["tab.rename", { id: "worker" }], ["tab.new", { space: "task" }], ["closeTab", "worker"]]);
  assert.deepEqual(m.closed, Array(6).fill("menu"));
  const panes = m.panes;
  Object.defineProperty(m, "panes", { configurable: true, get() { throw Error("Herdr reloads"); } });
  const failed = openMenu(m, { id: "worker", space: "task", term: "w" });
  await Promise.all(failed.jobs);
  Object.defineProperty(m, "panes", { value: panes });
  assert.deepEqual(failed.keys(), ["rename", "pin", "new", "close"], "failed reads: the tab's own items");
  assert.deepEqual(openMenu(m, { id: "worker", space: "task", term: null }).keys(), ["rename", "pin", "new", "close"], "no terminal: nothing to read");
});

test("TAB MENU: slow actions show the Orchestrator item alone after 400 ms and drop the late answer; an actions-only menu waits", async () => {
  const m = fixture();
  const held = [];
  m.exec = () => new Promise((resolve) => held.push(() => resolve({ code: 0, stdout: "" })));
  const tab = { id: "worker", space: "task", term: "w" };
  const slow = openMenu(m, tab), only = openMenu(m, { ...tab, id: null, actionsOnly: true });
  assert.deepEqual([slow.timers.map((t) => t.ms), only.timers.length], [[400], 0]);
  m.spaces[0].tabs[0].name = "gamma";
  m.activeProps = { overlay: "menu", tabMenu: tab };
  slow.timers[0].fn();
  assert.deepEqual([slow.texts(), slow.redraws], [["Go to gamma", "Rename", "Pin tab", "New tab", "Close"], 1]);
  m.activeProps = { overlay: "menu", tabMenu: { ...tab, id: null, actionsOnly: true } };
  assert.deepEqual(only.texts(), ["…"]);
  while (held.length) { held.shift()(); await flush(); }
  await Promise.all([...slow.jobs, ...only.jobs]);
  assert.deepEqual(only.texts(), ["Go to alpha"]);
  m.activeProps = { overlay: "menu", tabMenu: tab };
  assert.deepEqual([slow.texts(), slow.redraws], [["Go to gamma", "Rename", "Pin tab", "New tab", "Close"], 1], "no item moves under the pointer");
  m.panes = m.panes.filter((p) => !p.pane.startsWith("orc-"));
  const none = openMenu(m, { ...tab, id: null, actionsOnly: true });
  while (held.length) { held.shift()(); await flush(); }
  await Promise.all(none.jobs);
  assert.deepEqual(none.texts(), ["No actions"]);
});

// RESPONSIVE MODES (references/responsive.md): the mode comes from shared "herdr.responsive" (herdr-responsive).
const setMode = (m, mode, extra = {}) => { m.shared["herdr.responsive"] = { mode, short: false, region: "terminal", width: 390, height: 844, ...extra }; };
const labels = (node) => nodes(node).flatMap((n) => n.items).filter((x) => typeof x === "string");

test("RESPONSIVE medium: the hidden panel is not forced open; a panel button opens it over the terminals, again hides it", () => {
  const m = fixture();
  setMode(m, "medium");
  find(m.layout, "panel-body").children = ["notes", "jobs"].map(id => ({ id, content: { mod: id === "jobs" ? "herdr-jobs" : "space-notes" } }));
  find(m.layout, "panel").hidden = true;
  m.tabs.render();
  assert.ok(!m.runs.some(([command, args]) => command === "layout.show" && args.id === "panel"));
  m.runs = [];
  click(find(m.tabs.render(), "panel-jobs"));
  // PANEL OVERLAY: the layout panel stays hidden (the terminals keep their width); the panel opens as a full-window dimmed dialog.
  assert.deepEqual(plain(m.runs), [["layout.select", { stack: "panel-body", child: "jobs" }]]);
  assert.equal(m.overlays.at(-1).kind, "dialog");
  assert.equal(m.overlays.at(-1).mod, "herdr-jobs");
  m.runs = [];
  click(find(m.tabs.render(), "panel-jobs"));
  assert.deepEqual(m.closed, [`ov${m.overlays.length}`], "the shown panel's button closes the overlay");
  assert.equal(m.shared["herdr.responsive.panel"], null);
  assert.ok(!labels(find(m.tabs.render(), "panel-jobs")).includes("Jobs"), "ICONS ONLY: medium too");
});

// ICONS ONLY: every width.
test("ICONS ONLY: panel and item buttons show icons only at every width, with the label as tooltip", () => {
  for (const mode of ["wide", "tablet"]) {
    const m = fixture();
    if (mode !== "wide") setMode(m, mode);
    find(m.layout, "panel-body").children = ["notes", "jobs"].map(id => ({ id }));
    const bar = m.tabs.render();
    for (const [key, label] of [["panel-notes", "Overseer"], ["tab-questions", "Questions"], ["tab-review", "Review"], ["panel-jobs", "Jobs"]]) {
      assert.ok(!labels(find(bar, key)).includes(label), `${mode}: ${key} has no label`);
    }
    assert.deepEqual(find(bar, "panel-jobs").style.tooltip, ["Jobs"]);
    assert.deepEqual(find(bar, "panel-notes").style.tooltip, ["Overseer"]);
  }
});

test("OVERSEER SPINNER: the Overseer button shows the spinner in place of its crown only while the Overseer works", () => {
  const m = fixture();
  find(m.layout, "panel-body").children = ["notes", "jobs"].map(id => ({ id }));
  const overseer = { address: "ov", state: "live", status: "idle", labels: { "herdr.overseer": "1" } };
  m.terminals.push(overseer);
  const crown = () => nodes(find(m.tabs.render(), "panel-notes")).some((n) => n.asset === "mods/space-notes/crown-outline.svg");
  assert.equal(crown(), true);
  overseer.status = "working";
  assert.equal(crown(), false);
});

test("RESPONSIVE phone: the bar has no tab strip, only Spaces, +, Panels; Spaces shows the sidebar region", () => {
  const m = fixture();
  setMode(m, "phone");
  const bar = m.tabs.render();
  assert.ok(find(bar, "phone-spaces") && find(bar, "tab-new") && find(bar, "phone-panels"));
  assert.equal(find(bar, "tab-apps"), null, "no tabs in the phone bar");
  m.tabs.summaries.hover = { id: "tab-apps" };
  m.tabs.render();
  assert.equal(m.tabs.summaries.hover, null, "the card of a tab that is not drawn any more closes");
  assert.equal(find(bar, "panel-graph"), null);
  m.runs = [];
  click(find(bar, "phone-spaces"));
  assert.deepEqual(plain(m.runs).slice(0, 3), [["layout.show", { id: "sidebar" }], ["layout.hide", { id: "work" }], ["layout.resize", { id: "sidebar", weight: 1 }]]);
  assert.equal(m.shared["herdr.responsive"].region, "sidebar");
});

test("RESPONSIVE phone: the Panels menu opens a panel region; the panel bar goes back to the terminal", () => {
  const m = fixture();
  setMode(m, "phone");
  find(m.layout, "panel-body").children = ["notes", "graph", "pr", "jobs"].map(id => ({ id }));
  click(find(m.tabs.render(), "phone-panels"));
  assert.deepEqual(m.overlays.at(-1).props, { panelMenu: true });
  m.activeProps = { panelMenu: true, overlay: "ov1" };
  const menu = m.tabs.render();
  assert.deepEqual(["pm-notes", "pm-board", "pm-review", "pm-graph", "pm-pr", "pm-jobs"].map((k) => Boolean(find(menu, k))), [true, false, true, false, false, true]);
  assert.equal(find(menu, "pm-review").handlers.on_click, undefined, "Review is off outside a git terminal");
  m.runs = [];
  click(find(menu, "pm-jobs"));
  assert.deepEqual(m.closed, ["ov1"]);
  assert.deepEqual(plain(m.runs[0]), ["layout.select", { stack: "panel-body", child: "jobs" }]);
  assert.ok(m.runs.some(([command, args]) => command === "layout.hide" && args.id === "main"));
  assert.equal(m.shared["herdr.responsive"].region, "panel");
  m.activeProps = {};
  const panelBar = m.tabs.render();
  assert.ok(labels(panelBar).includes("Overseer"));
  m.runs = [];
  click(find(panelBar, "phone-back"));
  assert.ok(m.runs.some(([command, args]) => command === "layout.show" && args.id === "main"));
  assert.equal(m.shared["herdr.responsive"].region, "terminal");
});

test("RESPONSIVE commands: herdr-tabs.responsive-<mode | region> force a mode or show a region", async () => {
  const m = fixture();
  await m.command("responsive-phone");
  assert.equal(m.shared["herdr.responsive.force"], "phone");
  await m.command("responsive-auto");
  assert.equal(m.shared["herdr.responsive.force"], "auto");
});

// REVIEW DIALOG (references/panels.md): Cmd+Opt+Left / Right (herdr-tabs.prev / .next) switch the open Review dialog's
// projects (forwarded as shared "git-graph.review-step") and move the strip only while no fresh Review flag is set.
test("prev / next go to an open Review dialog, else to the strip", () => {
  const source = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  const helpers = /const REVIEW = [^\n]*\nconst reviewOpen = [^\n]*\n/.exec(source)[0];
  const branch = /if \(command === "next" \|\| command === "prev"\) \{[\s\S]*?\n        \}\n/.exec(source)[0];
  const keys = /  reviewKeys\(\) \{[\s\S]*?\n  \}\n/.exec(source)[0];
  const run = (flag, now, panel = null) => {
    const store = { "git-graph.review": flag, "git-graph.review-panel": panel }, steps = [];
    vm.runInNewContext(`const REVIEW_PANEL = "git-graph.review-panel";\n${helpers}const self = { step: (d) => steps.push(d), ${keys.replace("reviewKeys()", "reviewKeys: function ()")} };\n(function (command) { ${branch} }).call(self, "prev")`,
      { steps, panelShows: (c) => c === "review" && Boolean(panel?.shown), shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; }, Date: { now: () => now } });
    return { steps, sent: store["git-graph.review-step"] ?? null };
  };
  assert.deepEqual(run(null, 10).steps, [-1]);
  const open = run({ overlay: "ov", seen: 1000 }, 2000);
  assert.deepEqual(open.steps, []);
  assert.deepEqual({ ...open.sent }, { dir: -1, at: 2000 });
  assert.deepEqual(run({ overlay: "ov", seen: 1000 }, 1000 + 46000).steps, [-1]); // stale flag (over 45 s): the strip moves
  // PANEL VIEWS: the contained Review takes them while it shows and has the keyboard.
  assert.deepEqual({ ...run(null, 2000, { focus: true, shown: true }).sent }, { dir: -1, at: 2000 });
  assert.deepEqual(run(null, 2000, { focus: false, shown: true }).steps, [-1]);
  assert.deepEqual(run(null, 2000, { focus: true, shown: false }).steps, [-1]);
});

// Cmd+Shift+P (herdr-tabs.palette): the open Review dialog's Push (shared "git-graph.review-push"), else the Actions
// picker (herdr-picker in actions mode: shared "herdr-picker.mode", then mod.open).
test("palette presses an open Review dialog's Push, else opens the Actions picker", () => {
  const source = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  const helpers = /const REVIEW = [^\n]*\nconst reviewOpen = [^\n]*\nconst PICKER_MODE = [^\n]*\n/.exec(source)[0];
  const branch = /if \(command === "palette"\) \{[\s\S]*?\n        \}\n/.exec(source)[0];
  const keys = /  reviewKeys\(\) \{[\s\S]*?\n  \}\n/.exec(source)[0];
  const press = (flag, now, panel = null) => {
    const store = { "git-graph.review": flag, "git-graph.review-panel": panel }, runs = [];
    vm.runInNewContext(`const REVIEW_PANEL = "git-graph.review-panel";\n${helpers}const self = { ${keys.replace("reviewKeys()", "reviewKeys: function ()")} };\n(function (command) { ${branch} }).call(self, "palette")`,
      { panelShows: (c) => c === "review" && Boolean(panel?.shown), run: (c, a) => runs.push(a ? `${c}:${a.name}` : c), shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; }, Date: { now: () => now } });
    return { runs, push: store["git-graph.review-push"] ?? null, mode: store["herdr-picker.mode"] ?? null };
  };
  const none = press(null, 10);
  assert.deepEqual(none.runs, ["mod.open:herdr-picker"]);
  assert.deepEqual({ ...none.mode }, { mode: "actions", at: 10 });
  const open = press({ overlay: "ov", seen: 1000 }, 2000);
  assert.deepEqual(open.runs, []);
  assert.equal(open.mode, null);
  assert.deepEqual({ ...open.push }, { at: 2000 });
  assert.deepEqual(press({ overlay: "ov", seen: 1000 }, 1000 + 46000).runs, ["mod.open:herdr-picker"]); // stale flag
  assert.deepEqual({ ...press(null, 2000, { focus: true, shown: true }).push }, { at: 2000 }); // PANEL VIEWS: the contained Review
});

// REVIEW CHAT: the Review dialog is a layout (head, the Review beside or below its chat, foot); a space whose chat runs
// (listed, then confirmed by hc get) opens with that terminal, else at once with the card.
const blocks = (node) => (!node ? [] : node.type === "block" ? [node.content] : (node.children ?? []).flatMap(blocks));
const reviewOf = (o) => (o.mod === "git-graph" ? o : blocks(o.layout).find((c) => c?.mod === "git-graph" && c.props?.role === "review") ?? null);
const chatOf = (o) => blocks(o.layout).find((c) => c?.terminal) ?? null;
const withChat = (m) => { m.chat = "chat"; m.terminals = [...m.terminals, { address: "chat", state: "live", labels: { "review.chat": "task" } }]; };
const flush = () => new Promise((r) => setImmediate(r));

test("REVIEW BUTTON: right of Questions; off outside a git terminal; a click opens one Review, again closes it", async () => {
  const m = fixture();
  withChat(m);
  const git = new Set(["/w/server-10"]);
  m.exec = async (cmd, args, opts) => (cmd === "git" && args[0] === "rev-parse" && git.has(opts.cwd) ? { code: 0, stdout: "true\n" } : { code: 128, stdout: "" });
  const reads = [];
  const cx = { spawn: (fn) => reads.push(fn({ notify() {} })) };
  const settle = async () => { await Promise.all(reads.splice(0)); };
  m.focus = { ...m.focus, cwd: "/tmp/plain" };
  m.tabs.checkGit(cx); await settle();
  let button = find(m.tabs.render(), "tab-review");
  assert.ok(!labels(button).includes("Review")); // ICONS ONLY: the label is the tooltip
  assert.equal(button.handlers.on_click, undefined, "non-git cwd: no click");
  assert.deepEqual(button.style.tooltip, ["Review: the shown terminal is not in a git repo"]);
  m.focus = { ...m.focus, cwd: "/w/server-10" };
  m.tabs.checkGit(cx); m.tabs.checkGit(cx);
  assert.equal(reads.length, 1, "one read in flight per cwd");
  await settle();
  m.tabs.checkGit(cx);
  assert.equal(reads.length, 0, "cached for 30 s");
  button = find(m.tabs.render(), "tab-review");
  assert.deepEqual(button.style.tooltip, ["Review"]);
  click(button);
  click(button); // a quick second click: the flag is written at once, so it closes, never a second dialog
  await flush();
  assert.equal(m.overlays.filter(reviewOf).length, 0, "closed while its chat was found: nothing opens");
  click(button);
  await flush();
  const reviews = m.overlays.filter(reviewOf);
  assert.equal(reviews.length, 1);
  const props = plain(reviewOf(reviews[0]).props);
  assert.deepEqual([props.role, props.space, props.orc, props.chat, props.parts], ["review", "task", null, "chat", true]);
  assert.deepEqual(plain(chatOf(reviews[0])), { terminal: "chat" });
  click(button);
  assert.equal(m.shared["git-graph.review"], null);
  assert.deepEqual(m.closed, ["ov1"]);
  click(find(m.tabs.render(), "tab-review"));
  m.shared["git-graph.review"] = { ...m.shared["git-graph.review"], busy: true };
  assert.equal(find(m.tabs.render(), "tab-review").style.bg[0], "selected");
  click(find(m.tabs.render(), "tab-review"));
  assert.ok(m.shared["git-graph.review"], "a Push in progress keeps it open");
});

test("REVIEW BUTTON: only a folder git calls a work tree counts; the shown tab's folder while the Overseer has the keyboard", async () => {
  const m = fixture();
  const read = async (cwd, exec) => {
    m.focus = { ...m.focus, cwd };
    m.exec = exec;
    m.tabs.gitCwd.clear();
    const reads = [];
    m.tabs.checkGit({ spawn: (fn) => reads.push(fn({ notify() {} })), notify() {} });
    await Promise.all(reads);
    return find(m.tabs.render(), "tab-review").style.tooltip[0];
  };
  const on = "Review", off = "Review: the shown terminal is not in a git repo";
  assert.equal(await read("/w/server-10", async () => ({ code: 0, stdout: "true\n" })), on);
  assert.equal(await read("/w/server-10/.git", async () => ({ code: 0, stdout: "false\n" })), off);
  assert.equal(await read("/w/server-10", async () => ({ code: 1, stdout: "true\n" })), off);
  assert.equal(await read("/w/server-10", async () => { throw Error("no git here"); }), off);
  assert.equal(await read(null, () => assert.fail("no folder, no git")), off);
  m.terminals.push({ address: "boss", state: "live", labels: { "herdr.overseer": "1" } });
  m.focus = { ...m.focus, terminal: "boss", pane: null };
  assert.equal(await read("/w/orchestrator", async (_cmd, _args, { cwd }) => ({ code: 0, stdout: String(cwd === "/w/server-10") })), on);
});

test("REVIEW BUTTON: opens the Review; none on a remote space", async () => {
  const m = fixture();
  withChat(m);
  m.exec = async () => ({ code: 0, stdout: "true" });
  const reads = [];
  m.focus = { ...m.focus, cwd: "/w/server-10" };
  m.tabs.checkGit({ spawn: (fn) => reads.push(fn({ notify() {} })) }); await Promise.all(reads);
  click(find(m.tabs.render(), "tab-review"));
  await flush();
  assert.ok(reviewOf(m.overlays.at(-1)));
  m.spaces.find((s) => s.active).machine = "remote-1";
  assert.equal(find(m.tabs.render(), "tab-review"), null);
});

// PANEL VIEWS (references/panels.md): Notes, Review and Questions show contained (their
// panel child) or expanded (their dialog), in the view used last ("herdr-tabs.views", contained by default).
const viewLayout = (m, active = "jobs", hidden = false) => {
  find(m.layout, "panel").hidden = hidden;
  const body = find(m.layout, "panel-body");
  body.children = ["notes", "review", "questions", "feedbacks", "jobs"].map((id) => ({ id }));
  body.active = active;
};

test("PANEL VIEWS: the Questions button sits left of Review; its badge counts blocked Orchestrators and top-level agents", () => {
  const m = fixture();
  viewLayout(m);
  let bar = m.tabs.render();
  const keys = bar.items.map((n) => n.key).filter(Boolean);
  assert.equal(keys.indexOf("tab-feedbacks"), keys.indexOf("tab-questions") + 1);
  assert.equal(keys.indexOf("tab-review"), keys.indexOf("tab-feedbacks") + 1);
  assert.equal(String(find(bar, "tab-questions").style.tooltip[0]).startsWith("Questions"), true);
  assert.ok(!labels(find(bar, "tab-questions")).includes("1"), "nothing blocked: no badge");
  m.panes.find((p) => p.terminal === "b").status = "blocked"; // an Orchestrator (no parent)
  m.panes.find((p) => p.terminal === "w").status = "blocked"; // a child of a live parent: through its Orchestrator
  bar = m.tabs.render();
  assert.ok(labels(find(bar, "tab-questions")).includes("1"));
  // QUESTION OWNERS: a worker whose parent is gone has the space's Orchestrator; its question is not counted, its plan is.
  const w = m.terminals.find((t) => t.address === "w");
  w.parent = "gone"; w.report = { kind: "question" };
  assert.ok(labels(find(m.tabs.render(), "tab-questions")).includes("1"));
  w.report = { kind: "permission" };
  assert.ok(labels(find(m.tabs.render(), "tab-questions")).includes("2"));
  // A worker with a live parent and its own live child: its permission is counted, its question is not.
  w.parent = "b"; m.terminals.push({ ...w, address: "w-app", parent: "w", program: null, status: null });
  assert.ok(labels(find(m.tabs.render(), "tab-questions")).includes("2"));
  w.report = { kind: "question" };
  assert.ok(labels(find(m.tabs.render(), "tab-questions")).includes("1"));
});

test("ORCHESTRATOR FEEDBACKS: the button counts the open warnings, names its key and opens contained only", async () => {
  const m = fixture();
  viewLayout(m);
  m.exec = async () => ({ code: 0, stdout: "" });
  const count = () => labels(find(m.tabs.render(), "tab-feedbacks"));
  const menuCount = () => {
    m.activeProps = { panelMenu: true, overlay: "ov1" };
    try { return labels(find(m.tabs.render(), "pm-feedbacks")); } finally { m.activeProps = {}; }
  };
  assert.deepEqual(count(), []);
  assert.deepEqual(menuCount(), ["Feedbacks"]);
  const questions = labels(find(m.tabs.render(), "tab-questions"));
  const open = (id, extra = {}) => ({ id, terminal: "a", withdrawn: false, feedback: null, ...extra });
  m.shared["herdr-feedbacks.cards"] = { at: 1, items: [open("f1"), open("f2"), open("f3", { withdrawn: true })] };
  assert.deepEqual(count(), ["2"]);
  assert.deepEqual(menuCount(), ["Feedbacks", "2"]);
  const button = find(m.tabs.render(), "tab-feedbacks");
  assert.equal(button.items[0].style.text_color, undefined, "the icon keeps its color");
  assert.deepEqual(button.style.tooltip, ["Feedbacks"]);
  assert.deepEqual(labels(find(m.tabs.render(), "tab-questions")), questions, "a warning is no question");
  m.shared["herdr-feedbacks.cards"] = { at: 2, items: Array.from({ length: 10 }, (_, i) => open(`g${i}`)) };
  assert.deepEqual(count(), ["9+"]);
  assert.deepEqual(menuCount(), ["Feedbacks", "9+"]);
  m.runs = [];
  click(button);
  assert.ok(m.runs.some(([c, a]) => c === "layout.select" && a.child === "feedbacks"));
  m.shared["herdr-tabs.views"] = { feedbacks: "dialog" };
  await m.command("expand-feedbacks");
  assert.equal(m.overlays.length, 0);
  find(m.layout, "panel-body").children = [{ id: "jobs" }]; // a layout with no panel child
  await m.command("show-feedbacks");
  assert.equal(m.overlays.at(-1).mod, "herdr-feedbacks");
  await m.command("show-feedbacks");
  assert.ok(m.shared["herdr-feedbacks.open"], "show never closes");
  await m.command("toggle-feedbacks");
  assert.equal(m.shared["herdr-feedbacks.open"], null);
});

test("PANEL BUTTONS: a tooltip names the button's key, as glyphs on macOS only", () => {
  const tip = (combo, platform, action = "herdr-tabs.toggle-feedbacks", section = "global") => {
    const m = fixture();
    viewLayout(m);
    Object.assign(m, { platform, keys: [{ section, keys: combo, action }] });
    return find(m.tabs.render(), "tab-feedbacks").style.tooltip[0];
  };
  assert.equal(tip("cmd-shift-f", "macos"), "Feedbacks (⇧⌘F)");
  assert.equal(tip("cmd-shift-f", "linux"), "Feedbacks (cmd-shift-f)");
  assert.equal(tip("cmd-enter", "macos"), "Feedbacks (cmd-enter)");
  assert.equal(tip("cmd-shift-f", "macos", undefined, "picker"), "Feedbacks");
  assert.equal(tip("cmd-shift-f", "macos", "tab-namer.feedbacks"), "Feedbacks (⇧⌘F)"); // PANEL KEYS: an older keys.json
});

test("one redraw reads the layout and the focus twice and everything else once, also while the Overseer has the keyboard", () => {
  const m = fixture();
  viewLayout(m);
  m.keys = ["review", "questions", "feedbacks", "overseer"].map((item) => ({ section: "global", keys: "cmd-shift-x", action: `herdr-tabs.toggle-${item}` }));
  m.focus = { ...m.focus, terminal: "app", cwd: "/w/server-10" };
  m.terminals.push({ address: "boss", state: "live", labels: { "herdr.overseer": "1" } });
  m.tabs.render();
  const reads = {};
  for (const key of ["spaces", "panes", "terminals", "focus", "layout", "keys", "platform"]) {
    let value = m[key];
    Object.defineProperty(m, key, { get() { reads[key] = (reads[key] ?? 0) + 1; return value; }, set(next) { value = next; } });
  }
  m.platform = "macos";
  const once = { spaces: 1, panes: 1, terminals: 1, focus: 2, layout: 2, keys: 1, platform: 1 };
  assert.ok(find(m.tabs.render(), "alias-orc-a"));
  assert.deepEqual(reads, once);
  m.focus = { ...m.focus, terminal: "boss", pane: null };
  for (const key of Object.keys(reads)) delete reads[key];
  m.tabs.render();
  assert.deepEqual(reads, once);
});

test("PANEL KEYS: each key's own herdr-tabs command opens its panel and closes it again; the tooltips name the keys", async () => {
  const m = fixture();
  viewLayout(m);
  m.exec = async () => ({ code: 0, stdout: "true" });
  m.focus = { ...m.focus, cwd: "/w/server-10" };
  const reads = [];
  m.tabs.checkGit({ spawn: (fn) => reads.push(fn({ notify() {} })) }); await Promise.all(reads);
  const items = [["questions", "E"], ["review", "R"], ["feedbacks", "F"]];
  Object.assign(m, { platform: "macos", keys: items.map(([item, k]) => ({ section: "global", keys: `cmd-shift-${k.toLowerCase()}`, action: `herdr-tabs.toggle-${item}` })) });
  for (const [item, k] of items) {
    assert.ok(find(m.tabs.render(), `tab-${item}`).style.tooltip[0].endsWith(`(⇧⌘${k})`), item);
    const shown = find(m.layout, "panel-body");
    m.runs = [];
    await m.command(`toggle-${item}`); await flush();
    assert.ok(m.runs.some(([c, a]) => c === "layout.select" && a.child === item), `${item} opens`);
    shown.active = item;
    m.tabs.render();
    m.runs = [];
    await m.command(`toggle-${item}`); await flush();
    assert.ok(m.runs.length && !m.runs.some(([c, a]) => c === "layout.select" && a.child === item), `${item} closes`);
    assert.ok(!m.runs.some(([c]) => c.startsWith("tab-namer.")));
    shown.active = "jobs";
  }
});

test("ORCHESTRATOR FEEDBACKS: with no Orchestrator folder the button, the menu entry and the panel are off", async () => {
  const m = fixture({}, unregistered("/w/herdr"));
  viewLayout(m, "feedbacks");
  m.runs = [];
  assert.equal(find(m.tabs.render(), "tab-feedbacks"), null);
  assert.ok(m.runs.some(([c, a]) => c === "layout.select" && a.child === "notes"), "a saved Feedbacks panel falls back to the Notes");
  assert.ok(m.runs.some(([c, a]) => c === "layout.hide" && a.id === "panel"), "and closes");
  m.activeProps = { panelMenu: true, overlay: "ov1" };
  assert.equal(find(m.tabs.render(), "pm-feedbacks"), null);
  assert.ok(find(m.tabs.render(), "pm-questions"));
  m.activeProps = {};
  m.runs = [];
  await m.command("show-feedbacks");
  assert.deepEqual(m.runs, []);
  assert.equal(m.overlays.length, 0);
});

test("PANEL VIEWS: a button shows its item contained by default and asks its copy to take the keyboard; Questions never expands", async () => {
  const m = fixture();
  viewLayout(m);
  m.tabs.render();
  m.runs = [];
  click(find(m.tabs.render(), "tab-questions"));
  assert.deepEqual(plain(m.runs), [["layout.select", { stack: "panel-body", child: "questions" }], ["layout.show", { id: "panel" }]]);
  assert.equal(m.shared["herdr-tabs.view-focus"].item, "questions");
  assert.equal(m.overlays.length, 0);
  find(m.layout, "panel-body").active = "questions";
  assert.equal(find(m.tabs.render(), "tab-questions").style.bg[0], "selected");
  m.runs = [];
  click(find(m.tabs.render(), "tab-questions")); // PANEL ON CLICK: its own button closes the panel
  assert.deepEqual(plain(m.runs), [["layout.hide", { id: "panel" }]]);
  // An old saved "dialog" view and expand-questions are ignored: Questions shows only contained.
  m.shared["herdr-tabs.views"] = { questions: "dialog" };
  find(m.layout, "panel-body").active = "jobs";
  click(find(m.tabs.render(), "tab-questions"));
  assert.equal(m.overlays.length, 0);
  assert.ok(m.runs.some(([c, a]) => c === "layout.select" && a.child === "questions"));
  find(m.layout, "panel-body").active = "questions";
  await m.command("expand-questions");
  assert.equal(m.overlays.length, 0);
});

test("PANEL VIEWS: a toggle of the contained item: again, the panel closes", async () => {
  const m = fixture();
  viewLayout(m, "jobs");
  m.tabs.render();
  find(m.layout, "panel-body").active = "notes";
  m.tabs.render();
  m.runs = [];
  await m.command("toggle-notes");
  assert.deepEqual(plain(m.runs), [["layout.hide", { id: "panel" }]]);
  assert.equal(m.overlays.length, 0);
});

test("PANEL VIEWS: expand opens the dialog and closes the panel; collapse closes the dialog and shows the panel child", async () => {
  const m = fixture();
  viewLayout(m);
  m.tabs.render();
  find(m.layout, "panel-body").active = "notes";
  m.tabs.render();
  m.runs = [];
  await m.command("expand-notes");
  assert.equal(m.shared["herdr-tabs.views"].notes, "dialog");
  assert.deepEqual(plain(m.runs.filter(([c]) => c === "layout.hide" || c === "layout.select")), [["layout.hide", { id: "panel" }]]);
  assert.equal(m.shared["space-notes.dialog"].overlay, "ov1");
  find(m.layout, "panel-body").active = "jobs";
  m.runs = [];
  await m.command("collapse-notes");
  assert.equal(m.shared["herdr-tabs.views"].notes, "panel");
  assert.equal(m.shared["space-notes.dialog"], null);
  assert.deepEqual(m.closed, ["ov1"]);
  assert.ok(m.runs.some(([c, a]) => c === "layout.select" && a.child === "notes"));
  assert.equal(m.shared["herdr-tabs.view-focus"].item, "notes");
  // The Notes dialog: space-notes with props.view "dialog", its open key written at once.
  await m.command("expand-notes");
  assert.deepEqual(plain(m.overlays.at(-1).layout.children.map((c) => c.content ?? c.children.map((x) => x.content))),
    [[{ mod: "space-notes", props: { view: "overseer" } }], { mod: "space-notes", props: { view: "dialog", framed: true } }]);
  assert.equal(m.shared["space-notes.dialog"].overlay, `ov${m.overlays.length}`);
  await m.command("toggle-notes");
  assert.equal(m.shared["space-notes.dialog"], null);
  const none = fixture({}, unregistered("/w/herdr")); // no Orchestrator folder: the note alone
  viewLayout(none);
  none.tabs.render();
  await none.command("expand-notes");
  assert.deepEqual(plain(none.overlays.at(-1)), { mod: "space-notes", kind: "dialog", width: 1, height: 1, frame: "none", props: { view: "dialog" } });
  assert.equal(m.shared["space-notes.dialog"], null);
  // A Review dialog whose Push runs stays: no collapse.
  m.shared["git-graph.review"] = { overlay: "ovr", space: "task", seen: Date.now(), busy: true };
  await m.command("collapse-review");
  assert.ok(m.shared["git-graph.review"]);
  assert.notEqual(m.shared["herdr-tabs.views"].review, "panel");
});

test("PANEL VIEWS: show-<item> (Cmd+Shift+P) opens and never closes; a layout with no panel child opens the dialog", async () => {
  const m = fixture();
  viewLayout(m);
  m.tabs.render();
  find(m.layout, "panel-body").active = "review";
  m.runs = [];
  await m.command("show-review");
  assert.deepEqual(m.runs, []);
  assert.equal(m.shared["herdr-tabs.view-focus"].item, "review");
  find(m.layout, "panel-body").children = ["jobs"].map((id) => ({ id }));
  find(m.layout, "panel-body").active = "jobs";
  await m.command("show-questions");
  assert.equal(m.overlays.at(-1).mod, "herdr-questions");
  await m.command("show-questions");
  assert.ok(m.shared["herdr-questions.open"], "show never closes");
});

test("PANEL VIEWS: close-<item> only closes; a contained item opened under another item's dialog closes that dialog first", async () => {
  const m = fixture();
  withChat(m);
  viewLayout(m);
  m.tabs.render();
  await m.command("close-notes");
  assert.equal(m.overlays.length, 0, "close never opens");
  m.shared["herdr-tabs.views"] = { review: "dialog" };
  await m.command("show-review");
  await flush();
  assert.ok(m.overlays.some(reviewOf));
  m.shared["git-graph.review"] = { overlay: m.overlays.at(-1).id, space: "task", seen: Date.now(), busy: false };
  await m.command("show-questions"); // contained Questions: the Review dialog would cover it
  assert.equal(m.shared["git-graph.review"], null);
  assert.ok(m.runs.some(([c, a]) => c === "layout.select" && a.child === "questions"));
  // A Review dialog whose Push runs stays: the item opens in its dialog, above it.
  m.shared["git-graph.review"] = { overlay: "ovr", space: "task", seen: Date.now(), busy: true };
  find(m.layout, "panel-body").active = "jobs";
  const before = m.overlays.length;
  await m.command("show-notes");
  assert.equal(m.overlays.length, before + 1);
  assert.equal(m.overlays.at(-1).layout.children[1].content.mod, "space-notes");
});

test("PANEL VIEWS: a contained Review whose Push runs is neither expanded nor hidden", async () => {
  const m = fixture();
  viewLayout(m, "review");
  m.tabs.render();
  m.shared["git-graph.review-panel"] = { space: "task", focus: true, busy: true };
  m.runs = [];
  await m.command("expand-review");
  assert.equal(m.overlays.length, 0);
  assert.notEqual((m.shared["herdr-tabs.views"] ?? {}).review, "dialog");
  setMode(m, "medium");
  m.shared["herdr.responsive.panel"] = { id: "card1", child: "review" };
  find(m.layout, "panel").hidden = true;
  const closedBefore = m.closed.length;
  await m.command("toggle-review");
  assert.equal(m.closed.length, closedBefore, "the panel card stays open");
  assert.ok(m.shared["herdr.responsive.panel"]);
});

test("PANEL VIEWS: no contained copy calls focus() in render (Herdr refuses it; focusLater runs it after the frame)", () => {
  const files = ["../feed-view.js", "../space-notes/main.js", "../git-graph/review.js"];
  for (const f of files) {
    const lines = fs.readFileSync(path.join(__dirname, f), "utf8").split("\n");
    assert.ok(lines.some((l) => /wantsFocus\(/.test(l)), f);
    lines.forEach((l, i) => {
      // The render-time branch: a focus request (event handlers inside render are fine).
      if (!/wantsFocus\(/.test(l)) return;
      for (const near of lines.slice(i, i + 10)) {
        const bare = near.replace(/focusLater\([^;]*;?/g, "").replace(/this\.load\([^;]*;?/g, "");
        assert.ok(!/\.focus\(\)/.test(bare), `${f}:${i + 1}: focus() in render: ${near.trim()}`);
      }
    });
  }
});

const withOverseer = (m, status = "idle") => m.terminals.push({ address: "p", state: "live", status, cwd: "/w/orchestrator", labels: { "herdr.overseer": "1" }, program: { agent: true, name: "Agent" } });

test("PERMANENT ORCHESTRATOR: show-overseer shows the Notes and gives its terminal the keyboard, not the note", async () => {
  const m = fixture();
  viewLayout(m);
  m.tabs.render();
  m.runs = [];
  await m.command("show-overseer");
  assert.deepEqual(m.runs, [], "none is running");
  withOverseer(m);
  await m.command("show-overseer");
  assert.ok(m.runs.some(([c, a]) => c === "layout.select" && a.child === "notes"));
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { terminal: "p" }]);
  m.shared["herdr-tabs.views"] = { notes: "dialog" };
  find(m.layout, "panel-body").active = "jobs";
  await m.command("show-overseer");
  assert.equal(m.overlays.at(-1).layout.children[1].content.props.view, "dialog");
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { terminal: "p" }]);
  assert.equal(m.shared["space-notes.terminal-keys"], undefined, "newly opened: the note has no keyboard to give back");
  await m.command("show-overseer");
  assert.ok(m.shared["space-notes.terminal-keys"] > 0);
});

test("OVERSEER KEY: opens with the keyboard in the terminal, closes again and gives the keyboard back", async () => {
  const m = fixture();
  viewLayout(m, "jobs");
  m.tabs.render();
  withOverseer(m);
  m.panes.push({ tab: "apps", pane: "two", terminal: "b" });
  m.focus = { space: "task", tab: "apps", pane: "two", terminal: "b" }; // a split tab, its second pane in use
  m.runs = [];
  await m.command("toggle-overseer");
  assert.ok(m.runs.some(([c, a]) => c === "layout.select" && a.child === "notes"));
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { terminal: "p" }]);
  find(m.layout, "panel-body").active = "notes";
  m.tabs.render();
  m.focus = { space: "task", tab: "apps", pane: null, terminal: "p", cwd: "/w/orchestrator" };
  m.runs = [];
  await m.command("toggle-overseer");
  assert.deepEqual(plain(m.runs), [["layout.hide", { id: "panel" }], ["pane.focus", { pane: "two" }]]);
  // An Orchestrator alias over the tab: the keyboard goes back to it.
  click(find(m.tabs.render(), "alias-orc-a"));
  m.focus = { space: "task", tab: "apps", pane: null, terminal: "p", cwd: "/w/orchestrator" };
  find(m.layout, "panel-body").active = "notes";
  m.runs = [];
  await m.command("toggle-overseer");
  assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { terminal: "a" }]);
  // The keyboard elsewhere (the note): it only closes.
  m.focus = { space: "task", tab: "apps", pane: "app-pane", terminal: "app" };
  find(m.layout, "panel-body").active = "notes";
  m.runs = [];
  await m.command("toggle-overseer");
  assert.ok(!m.runs.some(([c]) => c === "pane.focus"));
});

test("KEYBOARD BACK: the Jobs button and the phone bar's back button give the keyboard back too", () => {
  for (const [mode, button] of [["wide", "panel-jobs"], ["phone", "phone-back"]]) {
    const m = fixture();
    if (mode === "phone") setMode(m, mode, { region: "panel" });
    viewLayout(m, mode === "phone" ? "notes" : "jobs");
    withOverseer(m);
    m.tabs.render();
    m.focus = { space: "task", tab: "apps", pane: null, terminal: "p", cwd: "/w/orchestrator" };
    m.runs = [];
    click(find(m.tabs.render(), button));
    assert.deepEqual(plain(m.runs.at(-1)), ["pane.focus", { pane: "app-pane" }], button);
  }
});

test("PANEL ON CLICK: the Feedbacks card over the terminals closes once no Orchestrator folder is set", () => {
  const m = fixture({}, unregistered("/w/herdr"));
  setMode(m, "medium");
  viewLayout(m, "feedbacks", true);
  m.shared["herdr.responsive.panel"] = { id: "ov9", child: "feedbacks" };
  apply(m);
  m.tabs.render();
  assert.deepEqual([m.closed, m.shared["herdr.responsive.panel"], find(m.layout, "panel-body").active], [["ov9"], null, "notes"]);
});

test("OVERSEER KEY: with no terminal or no Orchestrator folder it opens the note, as the button", async () => {
  for (const [settings, name] of [[undefined, "Overseer"], [unregistered("/w/herdr"), "Notes"]]) {
    const m = fixture({}, settings);
    viewLayout(m);
    m.keys = [{ section: "global", keys: "cmd-shift-g", action: "herdr-tabs.toggle-overseer" }];
    const tip = find(m.tabs.render(), "panel-notes").style.tooltip[0];
    assert.equal(tip, `${name} (⇧⌘G)`);
    m.runs = [];
    await m.command("toggle-overseer");
    assert.ok(m.runs.some(([c, a]) => c === "layout.select" && a.child === "notes"));
    assert.equal(m.shared["herdr-tabs.view-focus"].item, "notes", "the note reads itself again");
  }
});

test("PERMANENT ORCHESTRATOR: its dialog counts in the Questions badge", () => {
  const m = fixture();
  const count = () => m.tabs.blockedQuestions({ panes: [], terminals: m.terminals, byAddress: new Map(), children: new Map() });
  withOverseer(m, "blocked");
  assert.equal(count(), 1);
});

test("PERMANENT ORCHESTRATOR: Cmd+W and Cmd+Shift+W close nothing while it has the keyboard", async () => {
  const m = fixture();
  withOverseer(m);
  m.loadNamer();
  m.focus = { space: "task", tab: "apps", pane: null, terminal: "p" };
  m.layout = { id: "panel", children: [{ id: "panel-body", active: "notes", children: [] }] };
  m.runs = [];
  await m.namerCommand("close-tab");
  await m.namerCommand("close-pane");
  assert.deepEqual(m.runs, []);
  m.focus = { space: "task", tab: "apps", pane: "app-pane", terminal: "app" };
  await m.namerCommand("close-tab");
  assert.notDeepEqual(m.runs, []);
});
