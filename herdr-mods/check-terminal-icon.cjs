const assert = require("node:assert/strict");
const { integration, unregistered } = require("./integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

function element(asset = null) {
  const node = { asset, items: [], style: {} };
  const proxy = new Proxy(node, { get(target, key) {
    if (key in target) return target[key];
    return (...args) => {
      if (key === "child") node.items.push(args[0]);
      else node.style[key] = args;
      return proxy;
    };
  } });
  return proxy;
}

const context = vm.createContext({ div: element, svg: element, image: element, ...integration("/w/_herdr") });
const source = fs.readFileSync(path.join(__dirname, "terminal-icon.js"), "utf8").replace(/^import .*;.*$/gm, "").replace(/export /g, "");
vm.runInContext(source, context);
const { terminalIcon, isOrchestratorTerminal } = context;
const program = { agent: true, name: "Codex", icon: "codex.svg", tint: true };

test("role detection follows the terminal's folder, never its tab name or its parent", () => {
  const pane = { terminal: "t1", program, cwd: "/w/_herdr/" };
  assert.equal(isOrchestratorTerminal(pane, { name: "[acme2] work" }), true);
  assert.equal(isOrchestratorTerminal({ ...pane, cwd: "/w/_herdr/bin" }), true);
  assert.equal(isOrchestratorTerminal({ ...pane, cwd: "/w/repo-1" }, { name: "[orc] work" }), false);
  assert.equal(isOrchestratorTerminal({ ...pane, cwd: "/w/_herdr-2", parent: "orchestrator" }), false);
  assert.equal(isOrchestratorTerminal({ ...pane, terminal: "remote/t1" }), false);
  assert.equal(isOrchestratorTerminal({ ...pane, program: { shell: true } }), false);
  assert.equal(isOrchestratorTerminal(null), false);
});

// INTEGRATION CONTRACT: the Settings Orchestrator folder elsewhere (orc-home, plus a provider home) and none at all.
test("Orchestrator by folder follows the Settings folder only", () => {
  const load = (values) => {
    const c = vm.createContext({ div: element, svg: element, image: element, ...values });
    vm.runInContext(source, c);
    return c;
  };
  const pane = { terminal: "t1", program, cwd: "/w/orc-home" };
  const moved = load(integration("/w/_herdr", { ORC_HOMES: ["/w/orc-home", "/w/_herdr"] }, "/w/orc-home"));
  assert.equal(moved.isOrchestratorTerminal(pane), true);
  assert.equal(moved.isOrchestratorTerminal({ ...pane, cwd: "/w/_herdr" }), true);
  assert.equal(moved.isOrchestratorTerminal({ ...pane, cwd: "/w/orc-home-2" }), false);
  const none = load(unregistered("/w/_herdr"));
  assert.equal(none.isOrchestratorTerminal({ ...pane, cwd: "/w/_herdr" }), false);
  assert.equal(none.isOrchestratorTerminal({ ...pane, cwd: "/w/repo-1" }, { name: "[orc] work" }), false);
  assert.equal(none.inOrchestratorHome("/w/_herdr"), false);
});

test("Claude and Codex retain their base icon and receive one small gold crown", () => {
  for (const name of ["Codex", "Claude Code", "Claude", "claude-code"]) {
    for (const tint of [true, false]) {
      for (const size of [12, 14, 16]) {
        const icon = terminalIcon({ ...program, name, tint }, size, "#aaa", true);
        assert.equal(icon.items.length, 2);
        assert.equal(icon.items[0].asset, program.icon);
        assert.equal(icon.style.size[0], size);
        assert.equal(icon.items[0].style.size[0], size);
        const crown = icon.items[1];
        assert.equal(crown.asset, "mods/herdr-tabs/crown.svg");
        assert.equal(crown.style.size[0], 8);
        assert.equal(crown.style.left[0], (size - 8) / 2);
        assert.equal(crown.style.top[0], -5);
        assert.equal(crown.style.text_color[0], "#e8b34b");
      }
    }
  }
});

test("the crown follows the Orchestrator flag on any program, a missing icon included", () => {
  assert.equal(terminalIcon(program, 14, "#aaa").asset, program.icon);
  assert.equal(terminalIcon(null, 14, "#aaa"), null);
  for (const shown of [{ ...program, agent: false }, { ...program, name: "Other" }, { shell: true, name: "zsh" }, null]) {
    const icon = terminalIcon(shown, 14, "#aaa", true);
    assert.equal(icon.items[0].asset, shown?.icon ?? "mods/workspace-chrome/terminal.svg");
    assert.equal(icon.items[1].asset, "mods/herdr-tabs/crown.svg");
  }
});

test("any local terminal with live hc children is an Orchestrator", () => {
  const parents = new Set(["sh", "w", "remote/x"]);
  const shell = { terminal: "sh", program: { shell: true }, cwd: "/w/repo-1" };
  assert.equal(isOrchestratorTerminal(shell, { name: "zsh" }, parents), true);
  assert.equal(isOrchestratorTerminal({ terminal: "w", program, cwd: "/w/repo-1" }, { name: "[acme1 server] api" }, parents), true);
  assert.equal(isOrchestratorTerminal({ ...shell, terminal: "lone" }, { name: "zsh" }, parents), false);
  assert.equal(isOrchestratorTerminal({ terminal: "lone", program, cwd: "/w/repo-1" }, { name: "[acme1 server] api" }, parents), false);
  assert.equal(isOrchestratorTerminal({ ...shell, terminal: "remote/x" }, null, parents), false);
});

test("Claude and Codex are the only agent harnesses", () => {
  const { displayProgram, isAgentPane } = context;
  const { harnessOf, harnessOfApp, HARNESS_ORDER } = vm.runInContext("({ harnessOf, harnessOfApp, HARNESS_ORDER })", context);
  assert.deepEqual([...HARNESS_ORDER], ["claude", "codex"]);
  const pane = { terminal: "t2", app: "grok", program: { name: "", icon: null }, cwd: "/w/_herdr" };
  assert.equal(isAgentPane(pane), false);
  assert.equal(isAgentPane({ address: "t2", agent: "grok" }), false);
  assert.equal(isOrchestratorTerminal(pane), false);
  assert.deepEqual({ ...displayProgram(pane) }, { name: "", icon: null });
  assert.deepEqual({ ...displayProgram({ program }) }, program);
  assert.equal(harnessOf(pane), null);
  assert.equal(harnessOfApp("Grok 4.7"), null);
  assert.equal(harnessOf({ program: { name: "Claude Code" } }), "claude");
  assert.equal(harnessOfApp("codex"), "codex");
  assert.equal(harnessOfApp("zsh"), null);
});

// QUESTION OWNERS: the main cases of bin/test-owners.py.
test("questionOwners: who an agent's questions go through", () => {
  const load = (values) => { const c = vm.createContext({ div: element, svg: element, image: element, ...values }); vm.runInContext(source, c); return c; };
  const on = load(integration("/w/_herdr", {}, "/w/orc")), off = load(unregistered("/w/_herdr"));
  const agent = (address, parent, cwd = "/w/repo") => ({ address, parent, cwd, state: "live", program });
  const owner = (c, address, records, tabs = { "[acme1] one": records.map((r) => r.address) }) => {
    const all = Object.entries(tabs).map(([name]) => ({ id: name, name, tabs: [{ id: `tab-${name}` }] }));
    const ps = Object.entries(tabs).flatMap(([name, list]) => list.map((t) => ({ tab: `tab-${name}`, terminal: t, cwd: records.find((r) => r.address === t).cwd, program: records.find((r) => r.address === t).program })));
    return c.questionOwners(records, ps, all).ownerOf(address);
  };
  const orc = agent("o", undefined, "/w/orc"), lost = agent("w", "gone");
  assert.equal(owner(on, "w", [lost, orc]), "o");
  assert.equal(owner(off, "w", [lost, orc]), null);
  assert.equal(owner(on, "w", [lost]), null);
  assert.equal(owner(on, "w", [lost, orc], { "[acme1] one": ["w"], "[acme2] two": ["o"] }), null);
  assert.equal(owner(on, "w", [lost, agent("k", "o"), orc], { "[acme1] one": ["w", "k"], "[acme2] two": ["o"] }), "o");
  assert.equal(owner(on, "w", [agent("w", "o"), orc], { "[acme1] one": ["w"], "[acme2] two": ["o"] }), "o");
  const old = agent("old", undefined, "/w/other");
  assert.equal(owner(on, "old", [old, agent("k", "old"), orc]), null);
  assert.equal(owner(on, "w", [lost, old, agent("k", "old")]), "old");
  assert.equal(owner(on, "w", [lost, old, { address: "app", parent: "old", state: "live" }]), null); // only an app: it leads no agents
  // The harness label stays on a shell whose agent ended: neither a parent that relays nor an agent it leads.
  const ended = (address, parent) => ({ address, parent, cwd: "/w/repo", state: "live", labels: { "agent.harness": "claude" } });
  assert.equal(owner(on, "w", [agent("w", "p"), ended("p"), orc]), "o");
  assert.equal(owner(on, "w", [lost, ended("k", "w"), orc]), "o");
  assert.equal(owner(on, "w", [lost, orc], { orchestrator: ["w", "o"] }), null);
  // PERMANENT ORCHESTRATOR: the last owner, only in the Settings folder; a Review chat has none.
  const last = { ...agent("p", undefined, "/w/orc"), labels: { "herdr.overseer": "1" } };
  const tabs = { "[acme1] one": ["w"] };
  assert.equal(owner(on, "w", [lost, last], tabs), "p");
  assert.equal(owner(on, "w", [lost, orc, last], { "[acme1] one": ["w", "o"] }), "o");
  assert.equal(owner(on, "p", [lost, last], tabs), null);
  assert.equal(owner(on, "w", [lost, { ...last, cwd: "/w/repo" }], tabs), null);
  assert.equal(owner(on, "w", [{ ...lost, labels: { "review.chat": "s1" } }, last], tabs), null);
  assert.equal(owner(off, "w", [lost, last], tabs), null);
});

test("the Notes icon and name: the outline crown and Overseer with an Orchestrator folder, the notebook and Notes without; both are Lucide outlines", () => {
  assert.equal(vm.runInContext("notesIcon()", context), "mods/space-notes/crown-outline.svg");
  const off = vm.createContext({ div: element, svg: element, image: element, ...unregistered("/w/_herdr") });
  vm.runInContext(source, off);
  assert.equal(vm.runInContext("notesIcon()", off), "mods/space-notes/notebook-pen.svg");
  assert.deepEqual([vm.runInContext("notesName()", context), vm.runInContext("notesName()", off)], ["Overseer", "Notes"]);
  for (const name of ["crown-outline", "notebook-pen"]) {
    const icon = fs.readFileSync(path.join(__dirname, "space-notes", `${name}.svg`), "utf8");
    assert.match(icon, /viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"/);
  }
});

test("the permanent Orchestrator is the live local terminal with its label", () => {
  const labels = { "herdr.overseer": "1" };
  assert.equal(context.overseerTerminal([{ address: "t1", state: "live" }, { address: "m/t2", state: "live", labels }, { address: "t3", state: "exited", labels }, { address: "t4", state: "live", labels }]), "t4");
  assert.equal(context.overseerTerminal([]), null);
});

test("workFocus: the shown tab's terminal while the permanent Orchestrator has the keyboard, else the focus itself", () => {
  const c = vm.createContext({ div: element, svg: element, image: element, ...integration("/w/_herdr", {}, "/w/orc") });
  vm.runInContext(source, c);
  c.terminals = () => [{ address: "t9", state: "live", labels: { "herdr.overseer": "1" } }];
  c.panes = () => [{ pane: "p1", tab: "c1", terminal: "t1", cwd: "/w/repo" }];
  c.shared = () => null;
  const other = { space: "s1", tab: "c1", pane: "p2", terminal: "t2", cwd: "/w/x" };
  c.focused = () => other;
  assert.equal(c.workFocus(), other);
  c.focused = () => null;
  assert.equal(c.workFocus(), null);
  const own = { space: "s1", tab: "c1", pane: null, terminal: "t9", cwd: "/w/orc" };
  const at = (f) => { const r = c.workFocus(f); return [r.space, r.tab, r.pane, r.terminal, r.cwd]; };
  assert.deepEqual(at(own), ["s1", "c1", "p1", "t1", "/w/repo"]);
  // A split tab: the pane last used, which Herdr names only until the keyboard leaves it.
  const kept = [];
  c.setShared = (key, value) => { kept.push(value); c.shared = (k) => (k === key ? value : null); };
  c.keepWorkPane(other); // one pane: nothing to keep
  c.panes = () => [{ pane: "p1", tab: "c1", terminal: "t1", cwd: "/w/repo" }, { pane: "p2", tab: "c1", terminal: "t2", cwd: "/w/other" }];
  assert.deepEqual(at(own), ["s1", "c1", "p1", "t1", "/w/repo"]);
  c.keepWorkPane(other);
  c.keepWorkPane(other);
  c.keepWorkPane(own);
  c.keepWorkPane({ ...other, pane: "p3", terminal: null }); // a mod pane
  assert.equal(kept.length, 1);
  assert.deepEqual(at(own), ["s1", "c1", "p2", "t2", "/w/other"]);
  c.panes = () => [];
  assert.deepEqual(at(own), ["s1", "c1", null, null, null]);
});
