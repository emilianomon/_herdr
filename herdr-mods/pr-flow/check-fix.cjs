// node --test check-fix.cjs: the PR panel's "Fix" button (PR FIX REQUEST to the Orchestrator): it shows for a failed CI and for a merge
// conflict of an open PR, and its prompt tells the Orchestrator whether the PR conflicts (present.js fixNeed / fixPrompt / endStep).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "present.js"), "utf8").replace(/^import .*;.*$/gm, "").replace(/^export /gm, "");
const context = vm.createContext({ relative: () => "now" });
vm.runInContext(source, context);
const { fixNeed, fixPrompt, endStep, facts } = context;

const card = ({ state = "OPEN", mergeable = "MERGEABLE", ci = "passed", failed = [] } = {}) => ({
  url: "https://github.com/o/r/pull/7", repo: "o/r", number: 7,
  pr: { state, mergeable, headRefName: "feature/x", baseRefName: "release" },
  status: { name: mergeable === "CONFLICTING" ? "conflict" : "ready", review: "none", ci: { kind: ci, failed, checks: [] } },
});
const plain = (v) => JSON.parse(JSON.stringify(v));

test("fixNeed: failed CI, merge conflict, both, neither, closed or merged PR", () => {
  assert.deepEqual(plain(fixNeed(card({ ci: "failed" }))), { ci: true, conflict: false });
  assert.deepEqual(plain(fixNeed(card({ mergeable: "CONFLICTING", ci: "none" }))), { ci: false, conflict: true });
  assert.deepEqual(plain(fixNeed(card({ mergeable: "CONFLICTING", ci: "failed" }))), { ci: true, conflict: true });
  assert.deepEqual(plain(fixNeed(card())), { ci: false, conflict: false });
  assert.deepEqual(plain(fixNeed(card({ mergeable: "UNKNOWN" }))), { ci: false, conflict: false });
  for (const state of ["CLOSED", "MERGED"]) assert.deepEqual(plain(fixNeed(card({ state, mergeable: "CONFLICTING", ci: "failed" }))), { ci: false, conflict: false });
  assert.deepEqual(plain(fixNeed({ pr: { state: "OPEN" } })), { ci: false, conflict: false });
});

test("fixPrompt: the conflict flag and the failed checks", () => {
  const both = fixPrompt(card({ mergeable: "CONFLICTING", ci: "failed", failed: [{ name: "lint", url: "https://x/run/1" }, { name: "ts", url: "https://x/run/2" }] }));
  assert.equal(both, "PR FIX REQUEST for https://github.com/o/r/pull/7 · repo o/r · broken branch feature/x · target release · merge conflict with release: yes · failed checks: lint https://x/run/1; ts https://x/run/2");
  assert.match(fixPrompt(card({ mergeable: "CONFLICTING", ci: "none" })), /merge conflict with release: yes · failed checks: none$/);
  assert.match(fixPrompt(card({ ci: "failed" })), /merge conflict with release: no · failed checks: see the PR checks$/);
});

test("endStep: the merge conflict row carries conflict (the detail's Fix button); other end rows do not", () => {
  const t = (key) => key;
  assert.equal(endStep(card({ mergeable: "CONFLICTING" }), t, () => "").conflict, true);
  assert.equal(endStep(card(), t, () => "").conflict, undefined);
  const draft = card({ mergeable: "CONFLICTING" });
  draft.status.name = "draft";
  assert.equal(endStep(draft, t, () => "").conflict, true);
  assert.ok(facts(draft, t).some((f) => f.label === "conflict"));
});
