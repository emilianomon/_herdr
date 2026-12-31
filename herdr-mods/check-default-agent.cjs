// node --test check-default-agent.cjs: Cmd+Shift+O starts p1Model's harness, whatever the
// usage (default-agent.js orchestratorAgent; AGENTS.md, NO AUTO HARNESS SWITCH).
const assert = require("node:assert/strict");
const { integration } = require("./integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import .*;.*$/gm, "").replace(/^export /gm, "");
const shared = { "limits.claude": { checkedAt: Date.now(), windows: [{ id: "five_hour", used: 99 }] } };
const context = vm.createContext({ div() {}, svg() {}, image() {}, ...integration("/w/_herdr"), shared: (k) => shared[k] ?? null, setShared() {} });
vm.runInContext(strip("terminal-icon.js") + "\n" + strip("default-agent.js"), context);
const { orchestratorAgent } = context;

const M = {
  p1Model: { harness: "claude", model: "claude-opus-5-5" },
  p2Model: { harness: "codex", model: "gpt-6.2-astra" },
};

test("p1Model's harness, even with Claude usage at 99%", () => {
  const agent = orchestratorAgent(M);
  assert.equal(agent.key, "claude");
  assert.equal(agent.launcher, "herdr-claude");
});

test("the p1Model slot decides the harness; missing or unknown is Claude", () => {
  assert.equal(orchestratorAgent({ ...M, p1Model: M.p2Model }).key, "codex");
  assert.equal(orchestratorAgent(null).key, "claude");
  assert.equal(orchestratorAgent({}).key, "claude");
  assert.equal(orchestratorAgent({ p1Model: { harness: "other" } }).key, "claude");
});
