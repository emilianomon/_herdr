// Checks of the right-click row actions (hover-summary.js rowActions / rowActionItems) and the hover card. Run: node --test herdr-mods/check-row-actions.cjs
const assert = require("node:assert/strict");
const { integration, element, nodes } = require("./integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const textOf = (node) => typeof node === "string" ? node : (node?.items ?? []).map(textOf).join(" ");
const URL_A = "https://tracker.example/issues/1";
const URL_B = "https://docs.example/specs/2";

function fixture(stored = null) {
  const program = { agent: true, name: "Codex" };
  const m = { now: 10000, shared: {}, jobs: [], calls: [], writes: [], branches: { "/w/server-1": "feature/a", "/w/portal-1": "feature/b" },
    origins: { "/w/server-1": "https://github.com/Owner/Server.git", "/w/portal-1": "git@github.com:Owner/Portal.git" },
    provider: { "space-info --space [acme1] batch": { task: "batch", links: [{ title: "Batch issue", url: URL_A, kind: "issue" },
      { title: "Batch spec", url: URL_B, kind: "doc" }] } },
    spaces: [{ id: "home", name: "orchestrator", tabs: [{ id: "orc", name: "batch" }] },
      { id: "task", name: "[acme1] batch", tabs: [{ id: "server", name: "[server] conflicts" }, { id: "portal", name: "[portal] conflicts" }] }],
    panes: [{ terminal: "orc", pane: "orc-pane", tab: "orc", cwd: "/w/orchestrator", program },
      { terminal: "server", pane: "server-pane", tab: "server", cwd: "/w/server-1", program },
      { terminal: "portal", pane: "portal-pane", tab: "portal", cwd: "/w/portal-1", program }],
    terminals: [{ address: "orc", state: "live" }, { address: "server", parent: "orc", state: "live" }, { address: "portal", parent: "orc", state: "live" }],
  };
  const env = { layout: () => null, div: element, svg: element, image: element, v_flex: element, h_flex: element,
    HoverCard: { new: element }, Popup: { new: (_id, trigger) => element().child(trigger) },
    ...integration("/w/herdr", { provider: m.provider }, "/w/orchestrator"), Date: { now: () => m.now },
    spaces: () => m.spaces, panes: () => m.panes, terminals: () => m.terminals,
    shared: (key) => m.shared[key] ?? null, setShared: (key, value) => { m.shared[key] = value; }, run: (command, args) => m.calls.push({ command, args }), appWindow: () => ({ platform: "macos" }),
    localStorage: { getItem: () => stored, setItem() {} },
    readTextFile: async (file) => {
      if (file.endsWith("/.session/space-prs.json")) {
        if (!m.cache) throw Error("No cache");
        return JSON.stringify(m.cache);
      }
      throw Error(`unexpected read ${file}`);
    },
    writeTextFile: async (file, text, expected) => {
      m.writes.push({ file, expected });
      m.cache = JSON.parse(text);
      return null;
    },
    branchOf: (cwd, fresh) => !fresh ? Promise.resolve("an old branch") : m.branchRead ? m.branchRead(cwd) : Promise.resolve(m.branches[cwd] ?? "master"),
    exec: async (command, args, options) => {
      m.calls.push({ command, args, cwd: options?.cwd });
      if (command === "git") return { code: 0, stdout: m.origins[options.cwd] ?? "" };
      if (command === "python3" && String(args[0]).endsWith("/bin/space-prs.py")) return m.prsReply ?? { code: 1, stdout: "" };
      if (command === "python3" && m.summaryRun) return m.summaryRun(args);
      if (command === "python3") return { code: 1, stdout: "", stderr: "Summary unavailable" };
      return { code: 0, stdout: "" };
    },
  };
  const context = vm.createContext(env);
  const source = ["responsive.js", "hover-summary.js"].map((file) => fs.readFileSync(path.join(__dirname, file), "utf8")
    .replace(/^import .*;.*$/gm, "").replace(/export /g, "")).join("\n"); // RESPONSIVE MODES helpers first
  vm.runInContext(fs.readFileSync(path.join(__dirname, "terminal-icon.js"), "utf8").replace(/^import .*;.*$/gm, "").replace(/export /g, ""), context);
  vm.runInContext(source + "\nglobalThis.HoverSummaries = HoverSummaries; globalThis.rowActions = rowActions; globalThis.rowActionItems = rowActionItems; globalThis.refreshSpacePrsFor = refreshSpacePrsFor; globalThis.refreshAgentPrsFor = refreshAgentPrsFor;", context);
  m.h = new context.HoverSummaries();
  // RIGHT-CLICK ACTIONS: what a menu opened on a row offers (rowActions), as the menus call it.
  m.actions = (address = "server", space = "task") => context.rowActions(`agent:${address}`, space);
  m.spaceActions = (space) => context.rowActions(`space:${space}`, space);
  // SPACE PRS: what herdr-spaces does as it opens a space row's menu (the menu itself, then the background read).
  m.openSpaceMenu = async (space) => { const actions = m.spaceActions(space); await context.refreshSpacePrsFor(space); return actions; };
  // The same for the menu of an agent row or a tab.
  m.openAgentMenu = async (address) => { const actions = m.actions(address); await context.refreshAgentPrsFor(address); return actions; };
  m.warm = async () => { await m.actions(); await new Promise((resolve) => setImmediate(resolve)); }; // SPACE LINKS read once
  m.items = (actions) => context.rowActionItems(actions);
  m.titles = (actions) => actions.links.map((x) => x.title);
  m.cx = { notify() {}, stop_propagation() {}, spawn(fn) { const job = fn(m.cx); m.jobs.push(job); return job; } };
  m.flush = async () => { while (m.jobs.length) await Promise.all(m.jobs.splice(0)); };
  m.locate = async (address) => { m.h.readBranch(address, m.cx, false, context.sidebarSnapshot()); await m.flush(); };
  m.h.terminalCard = (_id, _row, card) => card();
  m.card = (address = "server", space = "task", options = {}) => m.h.wrap("row", element(), `agent:${address}`, "Task", {}, "top_center", space, options);
  return m;
}

test("an agent row: the Orchestrator item first, then the space's links; each item runs", async () => {
  const m = fixture();
  await m.warm();
  const actions = await m.actions();
  assert.deepEqual([...m.titles(actions)], ["Batch issue", "Batch spec"]);
  const items = m.items(actions);
  assert.deepEqual([...items.map((x) => x.key)], ["orc", "link-0", "link-1"]);
  assert.equal(items[0].label, "Go to batch");
  assert.equal(items[1].icon, "mods/herdr-tabs/link.svg");
  items[1].run();
  assert.deepEqual(JSON.parse(JSON.stringify(m.calls.at(-1))), { command: "open", args: [URL_A] });
  items[0].run();
  assert.deepEqual(JSON.parse(JSON.stringify(m.calls.at(-1))), { command: "pane.focus", args: { pane: "orc-pane" } });
});

test("SPACE LINKS: only titled https links of the provider's space-info; none without a provider answer", async () => {
  const m = fixture();
  m.provider["space-info --space [acme1] batch"].links.push({ title: "", url: "https://x.example/a" },
    { title: "Script", url: "javascript:alert(1)" }, { title: "Plain", url: "http://x.example/b" }, null);
  await m.warm();
  assert.deepEqual([...m.titles(await m.actions())], ["Batch issue", "Batch spec"]);
  m.spaces[1].name = "[acme2] other";
  await m.warm();
  assert.deepEqual([...m.titles(await m.actions())], []);
});

test("SPACE LINKS: never waited on; kept per space name, used at once when stale and read again in the background", async () => {
  const m = fixture();
  assert.equal((await m.actions()).links.length, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await m.actions()).links.length, 2);
  m.provider["space-info --space [acme1] batch"] = { links: [] };
  assert.equal((await m.actions()).links.length, 2);
  m.now += 60001;
  assert.equal((await m.actions()).links.length, 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await m.actions()).links.length, 0);
});

test("the Orchestrator's own row: no Orchestrator item and no links in its own space", async () => {
  const m = fixture();
  const own = await m.actions("orc", "home");
  assert.equal(own.orc, null);
  assert.deepEqual([...own.links], []);
  assert.equal((await m.spaceActions("home")).orc, null);
});

test("a space row: its Orchestrator by the hc parents of its terminals, never by a matching title", async () => {
  const m = fixture();
  const actions = await m.spaceActions("task");
  assert.equal(actions.orc.name, "batch");
  assert.equal(actions.pr, null); // a space row has no PR item
  for (const t of m.terminals) delete t.parent;
  assert.equal((await m.spaceActions("task")).orc, null);
});

test("no Orchestrator folder set: no Orchestrator item and no links", async () => {
  const m = fixture();
  m.panes[0].cwd = "/w/elsewhere";
  m.terminals = m.terminals.map((t) => ({ ...t, parent: undefined }));
  const actions = await m.actions();
  assert.equal(actions.orc, null);
});

test("the open PR of an agent row's repo + branch is an item; it opens on GitHub", async () => {
  const m = fixture();
  const server = (n) => `https://github.com/owner/server/pull/${n}`;
  const read = (...prs) => { m.now += 3000; m.cache = { prs: prs.map((pr) => ({ repo: "owner/server", branch: "feature/a", state: "OPEN", url: server(pr.number), ...pr })) }; };
  const number = async (...row) => (await m.actions(...row)).pr?.number ?? null;
  read({ repo: "owner/portal", number: 9, url: "https://github.com/owner/portal/pull/9" }, { number: 12, title: "Server PR" });
  const pr = m.items(await m.actions()).find((x) => x.key === "pr");
  assert.equal(pr.label, "Open PR #12");
  pr.run();
  assert.deepEqual(JSON.parse(JSON.stringify(m.calls.at(-1))), { command: "open", args: [server(12)] });
  m.branches["/w/orchestrator"] = "feature/a"; m.origins["/w/orchestrator"] = m.origins["/w/server-1"];
  assert.equal(await number("orc", "task"), 12, "an alias row: the Orchestrator's own folder");
  read({ number: 12 }, { number: 14 }, { number: 15, state: "MERGED" });
  assert.equal(await number(), 14, "the newest open one");
  read({ number: 12, state: "MERGED" }, { number: 13, state: "CLOSED" });
  assert.equal(await number(), null, "merged or closed: no item");
  read({ number: 12, url: "https://evil.example/pull/12" });
  assert.equal(await number(), null, "no GitHub link: no item");
  m.branches["/w/server-1"] = "release";
  read({ number: 30, branch: "release" });
  assert.equal(await number(), 30, "a protected branch too");
});

test("SPACE PRS: opening the menu of an agent row or a tab reads the PRs of its own branch in the background", async () => {
  const m = fixture();
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const runs = () => m.calls.filter((c) => c.command === "python3" && String(c.args[0]).endsWith("/bin/space-prs.py"));
  m.prsReply = { code: 0, stdout: JSON.stringify({ prs: [{ repo: "owner/server", branch: "feature/a", state: "OPEN", number: 12, url: "https://github.com/owner/server/pull/12" }], failed: [] }) };
  assert.equal((await m.openAgentMenu("server")).pr, null, "a menu never waits on gh");
  await settle(); await settle();
  assert.deepEqual(runs().map((c) => JSON.parse(c.args[2])), [[{ repo: "owner/server", branch: "feature/a" }]]);
  m.now += 3000;
  assert.equal((await m.openAgentMenu("server")).pr.number, 12);
  await settle();
  assert.equal(runs().length, 1, "read less than 60 s ago");
  await m.openAgentMenu("gone");
  await settle();
  assert.equal(runs().length, 1, "a terminal that is gone reads none");
});

test("SPACE PRS: an Orchestrator's agents count for its row: all of them in the Orchestrator space, else those of its space", async () => {
  const m = fixture();
  m.cache = { prs: [{ repo: "owner/server", branch: "feature/a", state: "OPEN", number: 12, url: "https://github.com/owner/server/pull/12" },
    { repo: "owner/portal", branch: "feature/b", state: "OPEN", number: 7, url: "https://github.com/owner/portal/pull/7" }] };
  const numbers = async (space) => [...(await m.spaceActions(space)).prs.map((x) => x.number)];
  assert.deepEqual(await numbers("home"), [7, 12]);
  m.panes[0].tab = "server";
  m.spaces.push({ id: "other", name: "[acme2] other", tabs: [m.spaces[1].tabs.pop()] });
  assert.deepEqual(await numbers("task"), [12]);
  assert.deepEqual(await numbers("other"), [7]);
});

test("SPACE PRS: a space row lists its branches' PRs, once each, opening their URL", async () => {
  const m = fixture();
  const server = (n) => `https://github.com/owner/server/pull/${n}`, portal = (n) => `https://github.com/owner/portal/pull/${n}`;
  m.cache = { prs: [{ repo: "owner/server", branch: "feature/a", state: "OPEN", number: 12, title: "Server PR", url: server(12) },
    { repo: "Owner/Server", branch: "feature/a", state: "OPEN", number: 12, title: "Server PR", url: server(12) },
    { repo: "owner/server", branch: "feature/other", state: "OPEN", number: 99, title: "Not ours", url: server(99) },
    { repo: "owner/portal", branch: "feature/b", state: "MERGED", number: 7, title: "Portal PR", url: portal(7) },
    { repo: "owner/portal", branch: "release", state: "OPEN", number: 8, title: "Deploy", url: portal(8) }] };
  await m.warm();
  const actions = await m.spaceActions("task");
  assert.deepEqual(JSON.parse(JSON.stringify(actions.prs.map((x) => [x.repo, x.number]))), [["owner/portal", 7], ["owner/server", 12]]);
  const items = m.items(actions).filter((x) => x.key.startsWith("pr-"));
  assert.deepEqual([...items.map((x) => x.label)], ["portal · #7 · Portal PR", "server · #12 · Server PR"]);
  items[0].run();
  assert.deepEqual(JSON.parse(JSON.stringify(m.calls.at(-1))), { command: "open", args: [portal(7)] });
  assert.equal(m.items(actions).findIndex((x) => x.key === "pr-0"), m.items(actions).findIndex((x) => x.key === "link-1") + 1);
  // One repo: no repo prefix; a PR with no title reads "PR #n".
  m.now += 3000;
  m.cache = { prs: [{ repo: "owner/server", branch: "feature/a", state: "MERGED", number: 3, url: server(3) }] };
  assert.deepEqual([...m.items(await m.spaceActions("task")).filter((x) => x.key.startsWith("pr-")).map((x) => x.label)], ["PR #3"]);
  // An agent row keeps its single "Open PR #n" item; a non-GitHub link is never an item.
  m.now += 3000;
  m.cache = { prs: [{ repo: "owner/server", branch: "feature/a", state: "OPEN", number: 12, title: "Server PR", url: server(12) }] };
  const agent = await m.actions();
  assert.equal(agent.prs.length, 0);
  assert.deepEqual([...m.items(agent).filter((x) => x.key.startsWith("pr")).map((x) => x.key)], ["pr"]);
  m.now += 3000;
  m.cache = { prs: [{ repo: "owner/server", branch: "feature/a", state: "OPEN", number: 4, url: "https://evil.example/pull/4" }] };
  assert.equal((await m.spaceActions("task")).prs.length, 0);
  // A protected branch (Settings workflow values) brings no PR.
  m.branches["/w/server-1"] = "release"; m.branches["/w/portal-1"] = "main"; m.now += 3000;
  m.cache = { prs: [{ repo: "owner/server", branch: "release", state: "OPEN", number: 30, title: "Deploy", url: server(30) },
    { repo: "owner/portal", branch: "main", state: "MERGED", number: 31, url: portal(31) }] };
  assert.equal((await m.spaceActions("task")).prs.length, 0);
  // The menu does not scroll: at most 5 PRs, open ones first, then the newest.
  m.branches["/w/server-1"] = "feature/a"; m.now += 3000;
  m.cache = { prs: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ repo: "owner/server", branch: "feature/a", state: n === 1 ? "OPEN" : "MERGED", number: n, url: server(n) })) };
  assert.deepEqual(JSON.parse(JSON.stringify((await m.spaceActions("task")).prs.map((x) => x.number))), [1, 4, 5, 6, 7]);
});

test("SPACE PRS: opening a space menu reads its branches' PRs in the background (herdr-spaces), at most every 60 s, and keeps them", async () => {
  const m = fixture();
  const server = (n) => `https://github.com/owner/server/pull/${n}`;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const runs = () => m.calls.filter((c) => c.command === "python3" && String(c.args[0]).endsWith("/bin/space-prs.py"));
  m.prsReply = { code: 0, stdout: JSON.stringify({ prs: [{ repo: "owner/server", branch: "feature/a", state: "MERGED", number: 3, title: "Done", url: server(3) },
    { repo: "owner/server", branch: "feature/other", state: "MERGED", number: 4, url: server(4) }], failed: ["owner/portal"] }) };
  assert.equal((await m.openSpaceMenu("task")).prs.length, 0, "a menu never waits on gh");
  await settle(); await settle();
  assert.equal(runs().length, 1);
  const [script, , branches] = runs()[0].args;
  assert.equal(script, "/w/herdr/bin/space-prs.py");
  assert.deepEqual(JSON.parse(branches).map((b) => `${b.repo}:${b.branch}`).sort(), ["owner/portal:feature/b", "owner/server:feature/a"]);
  // Only the branches asked for; a failed repo gets no read time (asked again once 60 s passed).
  assert.equal(m.writes.length, 1);
  assert.equal(m.writes[0].expected, null);
  assert.deepEqual(m.cache.prs.map((x) => x.number), [3]);
  assert.deepEqual(Object.keys(m.cache.read), ["owner/server:feature/a"]);
  m.now += 3000;
  assert.deepEqual([...(await m.openSpaceMenu("task")).prs.map((x) => x.number)], [3]);
  await settle();
  assert.equal(runs().length, 1, "read less than 60 s ago");
  // 60 s later both branches are due; a failed run keeps the file as it was.
  m.now += 60000;
  m.prsReply = { code: 1, stdout: "" };
  assert.deepEqual([...(await m.openSpaceMenu("task")).prs.map((x) => x.number)], [3]);
  await settle(); await settle();
  assert.equal(runs().length, 2);
  assert.equal(m.writes.length, 1);
  m.now += 60000;
  m.spaces[1].machine = "box";
  await m.openSpaceMenu("task");
  await settle(); await settle();
  assert.equal(runs().length, 2, "a remote space reads none");
});

test("a terminal whose folder changes during the reads brings no PR", async () => {
  const m = fixture();
  m.cache = { prs: [{ repo: "owner/server", branch: "feature/a", state: "OPEN", number: 12, url: "https://github.com/owner/server/pull/12" }] };
  let resolveOld;
  m.branchRead = (cwd) => cwd === "/w/server-1" ? new Promise((resolve) => { resolveOld = resolve; }) : Promise.resolve("feature/b");
  const pending = m.spaceActions("task");
  while (!resolveOld) await Promise.resolve();
  m.panes[1].cwd = "/w/portal-1";
  resolveOld("feature/a");
  assert.equal((await pending).prs.length, 0);
});

test("a thousand same-folder descendants share one branch read per folder", async () => {
  const m = fixture();
  m.panes.pop();
  m.terminals.pop();
  for (let i = 0; i < 999; i++) {
    m.panes.push({ ...m.panes[1], terminal: `worker-${i}`, pane: `pane-${i}` });
    m.terminals.push({ address: `worker-${i}`, parent: "orc", state: "live" });
  }
  let branchReads = 0;
  m.branchRead = cwd => { branchReads++; return Promise.resolve(m.branches[cwd] ?? "master"); };
  await m.spaceActions("task");
  assert.equal(branchReads, 1);
  await m.actions("orc", "home");
  assert.equal(branchReads, 2, "an agent row needs its own folder alone");
});

// CARD SUMMARY ONLY: the hover card holds title, branch line, summary and foot; no actions.
test("the hover card has no Orchestrator, link or PR element", async () => {
  const m = fixture();
  m.prs = [{ repo: "owner/server", branch: "feature/a", number: 12, url: "https://github.com/owner/server/pull/12" }];
  await m.locate("server");
  const card = m.card();
  assert.match(textOf(card), /feature\/a/);
  assert.doesNotMatch(textOf(card), /Batch issue|Go to|PR #/);
  assert.equal(nodes(card).filter((n) => /-(orc|link-\d+|pr)$/.test(n.key ?? "")).length, 0);
});

test("CARD AGENT BADGES: the line sits between the branch and the summary; no line without badges or for a mod with none", async () => {
  const m = fixture();
  const asked = [];
  m.shared["hover.terminal-summaries"] = { server: { fp: "x", text: "The summary", at: m.now } };
  m.shared["hover.agent-info"] = { server: { model: "x", effort: "high" } };
  await m.locate("server");
  const line = () => m.card().items.map((n) => n.key ?? textOf(n));
  assert.ok(!line().includes("row-agent"), "herdr-menu and herdr-questions pass no badges");
  m.h.badges = (_t, id, name, info) => { asked.push([id, name, info]); return info ? ["badge"] : []; };
  m.terminals[1].name = "robin";
  const shown = line();
  assert.deepEqual(shown.slice(1, 4), ["\u2387 feature/a", "row-agent", "The summary"]);
  assert.deepEqual(JSON.parse(JSON.stringify(asked.at(-1))), ["row", "robin", { model: "x", effort: "high" }]);
  m.shared["hover.agent-info"] = null;
  assert.ok(!line().includes("row-agent"));
});

test("a hover locates only the row's own terminal (the branch line)", async () => {
  const m = fixture();
  m.h.want("agent:orc", ["orc"], ["--terminal", "orc"], m.cx);
  await m.flush();
  assert.deepEqual(Object.keys(m.h.where), ["orc"]);
});

test("SPACE PRS: a branch whose own read failed keeps its last PR and counts as not read", async () => {
  const m = fixture(), url = "https://github.com/owner/server/pull/9";
  m.cache = { prs: [{ repo: "owner/server", branch: "feature/a", state: "OPEN", number: 9, url }], read: { "owner/server:feature/a": m.now - 70000 } };
  m.prsReply = { code: 0, stdout: JSON.stringify({ prs: [], failed: ["owner/server:feature/a"] }) };
  await m.openSpaceMenu("task");
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(m.cache.read, { "owner/server:feature/a": m.now - 70000, "owner/portal:feature/b": m.now });
  m.now += 3000;
  assert.equal((await m.actions()).pr?.number, 9);
});

test("SPACE PRS: a menu opened during a read gets the next one; a terminal on another machine has none", async () => {
  const m = fixture(), waiting = [];
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const asked = () => m.calls.filter((c) => c.command === "python3").map((c) => JSON.parse(c.args[2]).map((b) => b.branch));
  Object.defineProperty(m, "prsReply", { get: () => new Promise((resolve) => waiting.push(() => resolve({ code: 0, stdout: '{"prs": [], "failed": []}' }))) });
  await m.openAgentMenu("server"); await m.openAgentMenu("portal"); await m.openAgentMenu("server");
  assert.deepEqual(asked(), [["feature/a"]]);
  waiting.shift()(); await settle(); await settle();
  assert.deepEqual(asked(), [["feature/a"], ["feature/b"]]);
  waiting.shift()(); await settle(); await settle();
  assert.equal(asked().length, 2);
  m.now += 120000;
  m.panes.push({ ...m.panes[1], terminal: "box/server" });
  m.terminals.push({ address: "box/server", state: "live" });
  assert.equal((await m.openAgentMenu("box/server")).pr, null);
  assert.equal(asked().length, 2);
});

test("failed summaries use a cooldown while the branch line stays usable", async () => {
  const m = fixture();
  const request = () => m.h.want("agent:server", ["server"], ["--terminal", "server"], m.cx);
  request();
  await m.flush();
  request();
  await m.flush();
  assert.equal(m.calls.filter(c => c.command === "python3").length, 1);
  assert.match(textOf(m.card()), /Summary failed/);
  assert.match(textOf(m.card()), /feature\/a/);
  m.now += 30000;
  request();
  await m.flush();
  assert.equal(m.calls.filter(c => c.command === "python3").length, 2);
});

test("summary results from an obsolete turn cannot replace cached text", async () => {
  const m = fixture();
  let resolve;
  const source = ["responsive.js", "hover-summary.js"].map((file) => fs.readFileSync(path.join(__dirname, file), "utf8")
    .replace(/^import .*;.*$/gm, "").replace(/export /g, "")).join("\n"); // RESPONSIVE MODES helpers first
  const environment = {
    ...integration("/w/herdr", {}, "/w/orchestrator"), localStorage: { getItem: () => null, setItem() {} },
    spaces: () => m.spaces, panes: () => m.panes, terminals: () => m.terminals,
    shared: () => null, setShared() {},
    exec: () => new Promise(r => { resolve = r; }),
  };
  const context = vm.createContext(environment);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "terminal-icon.js"), "utf8").replace(/^import .*;.*$/gm, "").replace(/export /g, ""), context);
  vm.runInContext(source + "\nglobalThis.HoverSummaries = HoverSummaries;", context);
  const h = new context.HoverSummaries();
  h.readBranch = () => {};
  h.cache["agent:server"] = { text: "Previous summary", fp: "old", at: m.now };
  h.want("agent:server", ["server"], ["--terminal", "server"], m.cx);
  h.want("agent:server", ["server"], ["--terminal", "server"], m.cx);
  assert.equal(h.busy.size, 1);
  m.terminals[1].turn = 2;
  resolve({ code: 0, stdout: "Obsolete summary" });
  await m.flush();
  assert.equal(h.cache["agent:server"].text, "Previous summary");
  assert.equal(h.busy.size, 0);
  h.want("agent:server", ["server"], ["--terminal", "server"], m.cx);
  resolve({ code: 0, stdout: "Current summary" });
  await m.flush();
  assert.equal(h.cache["agent:server"].text, "Current summary");
});

test("ordinary hover polling retains metadata and avoids unchanged redraws", async () => {
  const m = fixture();
  await m.locate("server");
  let resolve;
  m.branchRead = () => new Promise(done => { resolve = done; });
  let notifications = 0;
  m.cx.notify = () => notifications++;
  m.h.cache["agent:server"] = { text: "Summary", fp: JSON.stringify([["server", null]]), at: m.now };
  m.h.want("agent:server", ["server"], ["--terminal", "server"], m.cx, true);
  assert.equal(m.h.where.server.branch, "feature/a");
  assert.match(textOf(m.card()), /feature\/a/);
  while (!resolve) await Promise.resolve();
  resolve("feature/a");
  await m.flush();
  assert.equal(notifications, 0);
});

function branchLine() {
  const m = fixture(), reads = [];
  const b = { m, reads, settle: () => new Promise((resolve) => setImmediate(resolve)) };
  let redraws = 0;
  m.cx.notify = () => { redraws++; };
  for (const id of ["server", "portal"]) m.h.cache[`agent:${id}`] = { text: "Summary", fp: JSON.stringify([[id, null]]), at: m.now };
  m.branchRead = (cwd) => { const branch = m.branches[cwd]; return new Promise((resolve) => reads.push(() => resolve(branch))); };
  b.open = (id = "server", refresh = false) => { m.h.want(`agent:${id}`, [id], ["--terminal", id], m.cx, refresh); return b.settle(); };
  b.refresh = (id) => b.open(id, true);
  b.end = async () => { redraws = 0; while (reads.length) { reads.shift()(); await b.settle(); } return redraws; };
  b.shown = (id) => m.card(id).items.map(textOf).find((x) => x.startsWith("\u2387"))?.slice(2) ?? null;
  return b;
}

test("branch line: an opened card waits for its own read; a refresh keeps the line and redraws only on a change", async () => {
  const b = branchLine();
  await b.open();
  assert.equal(b.shown(), null);
  assert.equal(await b.end(), 1);
  assert.equal(b.shown(), "feature/a");
  await b.refresh();
  assert.equal(b.shown(), "feature/a");
  assert.equal(await b.end(), 0);
  b.m.branches["/w/server-1"] = "feature/c";
  await b.refresh();
  assert.equal(b.shown(), "feature/a");
  assert.equal(await b.end(), 1);
  assert.equal(b.shown(), "feature/c");
  b.m.branches["/w/server-1"] = "feature/d";
  await b.open();
  assert.equal(b.shown(), null, "an old branch does not lead a card opened again");
  assert.equal(await b.end(), 1);
  assert.equal(b.shown(), "feature/d");
});

test("branch line: a read is dropped when the terminal left its folder or the view closed; no folder, no line", async () => {
  const b = branchLine(), pane = b.m.panes[1];
  await b.open();
  pane.cwd = "/w/portal-1";
  assert.equal(await b.end(), 0);
  assert.equal(b.shown(), null);
  await b.refresh();
  assert.equal(await b.end(), 1);
  assert.equal(b.shown(), "feature/b");
  pane.cwd = "/w/server-1";
  await b.refresh();
  assert.equal(b.shown(), null, "the other folder's branch is not kept");
  assert.equal(await b.end(), 1);
  assert.equal(b.shown(), "feature/a");
  pane.cwd = null;
  await b.refresh();
  assert.deepEqual([b.reads.length, b.shown()], [0, null]);
  pane.cwd = "/w/server-1";
  await b.refresh();
  b.m.panes.splice(1, 1);
  assert.equal(await b.end(), 0);
  await b.refresh();
  assert.deepEqual([b.reads.length, b.shown()], [0, null]);
  b.m.panes.push(pane);
  await b.refresh();
  b.m.h.close();
  assert.equal(await b.end(), 0);
  await b.open();
  assert.equal(b.reads.length, 0);
});

test("branch line: one read at a time while a card refreshes; a card opened meanwhile gets a read of its own", async () => {
  const b = branchLine();
  await b.open();
  for (let i = 0; i < 3; i++) await b.refresh();
  assert.equal(b.reads.length, 1);
  b.m.branches["/w/server-1"] = "feature/c";
  await b.open();
  await b.end();
  assert.equal(b.shown(), "feature/c", "read after the card opened");
  await b.refresh();
  b.m.branches["/w/server-1"] = "feature/d";
  await b.open();
  await b.end();
  assert.equal(b.shown(), "feature/d");
  await b.open();
  b.m.branches["/w/server-1"] = "feature/e";
  await b.open();
  b.reads.reverse();
  assert.equal(await b.end(), 1, "the older read ends last and changes nothing");
  assert.equal(b.shown(), "feature/e");
});

test("branch line: a folder with no branch shows no line; the line of the folder before goes from the screen", async () => {
  const b = branchLine();
  b.m.branches["/w/portal-1"] = null;
  await b.open();
  await b.end();
  assert.equal(b.shown(), "feature/a");
  b.m.panes[1].cwd = "/w/portal-1";
  await b.refresh();
  assert.deepEqual([await b.end(), b.shown()], [1, null]);
  await b.refresh();
  assert.deepEqual([await b.end(), b.shown()], [0, null]);
});

test("branch line: two cards' reads do not disturb each other; a failed read shows no line and is tried again", async () => {
  const b = branchLine();
  await b.open("server");
  await b.open("portal");
  assert.equal(b.reads.length, 2);
  assert.equal(await b.end(), 2);
  assert.deepEqual([b.shown("server"), b.shown("portal")], ["feature/a", "feature/b"]);
  const read = b.m.branchRead;
  b.m.branchRead = () => Promise.reject(new Error("gone"));
  await b.open("server");
  assert.equal(b.shown("server"), null);
  b.m.branchRead = read;
  await b.refresh("server");
  assert.equal(await b.end(), 1);
  assert.equal(b.shown("server"), "feature/a");
});

test("stored summaries: only those with a text of the last seven days come back", () => {
  const at = (days) => 10000 - days * 24 * 3600 * 1000;
  const kept = { new: { fp: "x", text: "New", at: at(0) }, week: { fp: "x", text: "A week old", at: at(7) } };
  const m = fixture(JSON.stringify({ ...kept, old: { fp: "x", text: "Old", at: at(7) - 1 }, none: null, blank: { fp: "x", at: at(0) } }));
  assert.deepEqual(JSON.parse(JSON.stringify(m.h.cache)), kept);
});

// CARD SUMMARIES and SHARED TERMINAL SUMMARIES (hover-summary.js fill, entry, share).
const SUMMARIES = "hover.terminal-summaries";
const runs = (m) => m.calls.filter((c) => c.command === "python3").map((c) => c.args.at(-1));

test("fill: missing summaries in order, two at a time, the next as one ends; the text is shared", async () => {
  const m = fixture(), ends = {};
  m.shared[SUMMARIES] = { gone: { fp: "x", text: "Closed terminal", at: m.now }, portal: "broken" };
  m.summaryRun = (args) => new Promise((resolve) => { ends[args.at(-1)] = resolve; });
  const fill = (cx) => m.h.fill(["orc", "missing", "vps/t1", "server", "portal"], cx, fill);
  fill(m.cx);
  assert.deepEqual(runs(m), ["orc", "server"]);
  fill(m.cx);
  assert.equal(runs(m).length, 2);
  ends.orc({ code: 0, stdout: "Goal of orc\n" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(runs(m), ["orc", "server", "portal"]);
  assert.equal(m.h.terminalSummary("orc").text, "Goal of orc");
  assert.deepEqual(Object.keys(m.shared[SUMMARIES]), ["orc"]);
  ends.server({ code: 0, stdout: "Goal of server" });
  ends.portal({ code: 0, stdout: "Goal of portal" });
  await m.flush();
  assert.deepEqual(Object.keys(m.shared[SUMMARIES]).sort(), ["orc", "portal", "server"]);
  assert.equal(runs(m).length, 3);
});

test("a summary another mod shared is used with no run, on the hover card too; the newest text wins", async () => {
  const m = fixture();
  m.shared[SUMMARIES] = { server: { fp: JSON.stringify([["server", null]]), text: "Shared goal", at: m.now } };
  m.h.fill(["server"], m.cx);
  m.h.want("agent:server", ["server"], ["--terminal", "server"], m.cx);
  await m.flush();
  assert.deepEqual(runs(m), []);
  assert.equal(m.h.terminalSummary("server").text, "Shared goal");
  assert.match(textOf(m.card()), /Shared goal/);
  m.h.cache["agent:server"] = { fp: "own", text: "Own goal", at: m.now + 1 };
  assert.equal(m.h.terminalSummary("server").text, "Own goal");
});

test("a failure here is over once another mod shares the current text", async () => {
  const m = fixture(), hover = async () => { m.h.want("agent:server", ["server"], ["--terminal", "server"], m.cx); await m.flush(); };
  await hover();
  assert.match(textOf(m.card()), /Summary failed/);
  m.shared[SUMMARIES] = { server: { fp: JSON.stringify([["server", null]]), text: "Shared goal", at: m.now } };
  let notifications = 0;
  m.cx.notify = () => notifications++;
  for (let poll = 0; poll < 2; poll++) m.h.make("agent:server", ["server"], ["--terminal", "server"], m.cx);
  assert.equal(notifications, 1);
  assert.match(textOf(m.card()), /Shared goal Updated/);
  assert.equal(runs(m).length, 1);
});

test("fill: a text is written again only after a new turn and 10 minutes", async () => {
  const m = fixture();
  m.summaryRun = async () => ({ code: 0, stdout: "Goal" });
  const step = async () => { m.h.fill(["server"], m.cx); await m.flush(); return runs(m).length; };
  assert.equal(await step(), 1);
  m.now += 11 * 60000;
  assert.equal(await step(), 1); // no new turn
  m.terminals[1].turn = 1;
  assert.equal(await step(), 2);
  m.terminals[1].turn = 2;
  m.now += 9 * 60000;
  assert.equal(await step(), 2);
  assert.equal(m.h.terminalSummary("server").text, "Goal");
  m.now += 60000;
  assert.equal(await step(), 3);
});

test("fill: failures in a row wait 30 s, 2, 8, then 30 minutes; a success starts over", async () => {
  const m = fixture();
  const step = async () => { m.h.fill(["server"], m.cx); await m.flush(); return runs(m).length; };
  assert.equal(await step(), 1);
  assert.deepEqual({ ...m.h.terminalSummary("server") }, { text: "", error: "Summary unavailable" });
  let n = 1;
  for (const wait of [30, 120, 480, 1800, 1800]) {
    m.now += wait * 1000 - 1;
    assert.equal(await step(), n);
    m.now += 1;
    if (wait === 1800 && n === 5) m.summaryRun = async () => ({ code: 0, stdout: "Goal" });
    assert.equal(await step(), ++n);
  }
  assert.deepEqual({ ...m.h.terminalSummary("server") }, { text: "Goal", error: "" });
  assert.equal(m.h.failed["agent:server"], undefined);
});

test("fill: a turn that ends during each run starts no run after run, on success or failure", async () => {
  for (const [reply, expected] of [[{ code: 0, stdout: "Goal" }, 2], [{ code: 1, stdout: "", stderr: "down" }, 3]]) {
    const m = fixture(), done = (cx) => m.h.fill(["server"], cx, done);
    m.summaryRun = async () => { m.now += 10000; m.terminals[1].turn = (m.terminals[1].turn ?? 0) + 1; return reply; };
    for (const end = m.now + 11 * 60000; m.now < end; m.now += 4000) { done(m.cx); await m.flush(); }
    assert.equal(runs(m).length, expected);
    assert.equal(m.h.terminalSummary("server").text, reply.stdout);
  }
});

test("fill: a run that ends late leaves the newer text of another mod, on success or failure", async () => {
  for (const reply of [{ code: 0, stdout: "Old goal" }, { code: 1, stdout: "", stderr: "down" }]) {
    const m = fixture();
    m.summaryRun = async () => {
      m.now += 5000;
      m.shared[SUMMARIES] = { server: { fp: "newer", text: "New goal", at: m.now } };
      m.now += 5000;
      return reply;
    };
    m.h.fill(["server"], m.cx);
    await m.flush();
    assert.equal(m.shared[SUMMARIES].server.text, "New goal");
    assert.equal(m.h.terminalSummary("server").text, "New goal");
    assert.equal(m.h.terminalSummary("server").error, "");
  }
});

test("fill: a terminal closed during its run leaves no summary", async () => {
  const m = fixture();
  m.summaryRun = async () => { m.terminals.splice(1, 1); return { code: 0, stdout: "Late" }; };
  m.h.fill(["server"], m.cx);
  await m.flush();
  assert.equal(m.h.terminalSummary("server").text, "");
  assert.equal(m.shared[SUMMARIES], undefined);
});

test("a closed view starts no run and shares nothing", async () => {
  const m = fixture();
  let end;
  m.summaryRun = () => new Promise((resolve) => { end = resolve; });
  m.h.fill(["server"], m.cx, () => assert.fail("no next run"));
  m.h.close();
  end({ code: 0, stdout: "Late" });
  await m.flush();
  m.h.fill(["orc"], m.cx);
  assert.deepEqual(runs(m), ["server"]);
  assert.equal(m.shared[SUMMARIES], undefined);
});

// CARD NOW TEXT (hover-summary.js makeNow, nowText).
const nowRuns = (m) => m.calls.filter((c) => c.command === "python3" && c.args[1] === "--now").map((c) => c.args.slice(2).join(" "));
const goalRuns = (m) => m.calls.filter((c) => c.command === "python3" && c.args[1] !== "--now").length;
function nowFixture() {
  const m = fixture();
  m.reply = "Fixing the login page";
  m.summaryRun = async (args) => (args[1] !== "--now" ? { code: 0, stdout: "Goal" } : m.reply === null ? { code: 1, stdout: "", stderr: "down" } : { code: 0, stdout: `${m.reply}\n` });
  m.hover = async (address = "server") => { m.h.want(`agent:${address}`, [address], ["--terminal", address], m.cx, true); await m.flush(); };
  m.text = (address) => textOf(m.card(address));
  return m;
}

test("CARD NOW TEXT: only while an agent works, under the goal; gone as its work ends", async () => {
  const m = nowFixture();
  await m.hover();
  assert.deepEqual(nowRuns(m), []);
  assert.ok(!m.text().includes("Now:"));
  m.terminals[1].status = "working";
  assert.match(m.text(), /Goal Now: Summarizing…/);
  await m.hover();
  assert.deepEqual(nowRuns(m), ["--terminal server"]);
  assert.match(m.text(), /Goal Now: Fixing the login page Updated just now/);
  m.terminals[1].status = "done";
  assert.ok(!m.text().includes("Now:"));
});

test("CARD NOW TEXT: written again every 30 s in one long turn, with no new goal run; an old text is not shown", async () => {
  const m = nowFixture();
  m.terminals[1].status = "working";
  await m.hover();
  m.reply = "Testing the login page";
  m.now += 29999;
  await m.hover();
  assert.equal(nowRuns(m).length, 1);
  m.now += 1;
  await m.hover();
  assert.equal(nowRuns(m).length, 2);
  assert.equal(goalRuns(m), 1);
  assert.match(m.text(), /Now: Testing the login page/);
  m.now += 120000;
  assert.match(m.text(), /Now: Summarizing…/);
});

test("CARD NOW TEXT: an Orchestrator and a space tell what their agents do", async () => {
  const m = nowFixture();
  m.terminals[2].status = "working";
  await m.hover("orc");
  m.h.want("space:task", ["server", "portal"], ["task"], m.cx, true);
  m.h.want("space:home", ["orc"], ["home"], m.cx, true);
  await m.flush();
  assert.deepEqual(nowRuns(m), ["--terminal orc", "task"]);
  assert.match(m.text("orc"), /Now: Fixing the login page/);
  assert.match(textOf(m.h.wrap("row", element(), "space:task", "Task", {}, "left_center", "task")), /Now: Fixing the login page/);
  assert.ok(!m.text("server").includes("Now:"));
});

test("CARD NOW TEXT: a failed run says so and waits 30 s; an empty answer shows nothing", async () => {
  const m = nowFixture();
  m.terminals[1].status = "working";
  m.reply = null;
  await m.hover();
  await m.hover();
  assert.equal(nowRuns(m).length, 1);
  assert.match(m.text(), /Goal Now: not available Updated/);
  m.now += 30000;
  m.reply = "";
  await m.hover();
  assert.equal(nowRuns(m).length, 2);
  assert.ok(!m.text().includes("Now:"));
});

test("CARD NOW TEXT: the text of a finished turn never shows in a later one; one agent's end keeps an overview", async () => {
  const m = nowFixture(), server = m.terminals[1];
  Object.assign(server, { status: "working", turn: 4 });
  await m.hover();
  Object.assign(server, { status: "done", turn: 5 });
  m.now += 6000;
  server.status = "working";
  assert.match(m.text(), /Now: Summarizing…/);
  m.reply = ""; // its work ended during the run
  await m.hover();
  assert.equal(nowRuns(m).length, 2);
  server.turn = 6;
  m.reply = "Testing the login page";
  await m.hover();
  assert.match(m.text(), /Now: Testing the login page/);
  m.terminals[2].status = "working";
  await m.hover("orc");
  server.status = "done";
  assert.match(m.text("orc"), /Now: Testing the login page/);
});

test("CARD NOW TEXT: turns shorter than a run start no run after run", async () => {
  const m = nowFixture(), server = m.terminals[1], reply = m.summaryRun;
  Object.assign(server, { status: "working", turn: 1 });
  m.summaryRun = (args) => { if (args[1] === "--now") server.turn++; return reply(args); };
  await m.hover();
  assert.match(m.text(), /Now: Summarizing…/);
  m.now += 29999;
  await m.hover();
  assert.equal(nowRuns(m).length, 1);
  m.now += 1;
  m.summaryRun = reply;
  await m.hover();
  assert.equal(nowRuns(m).length, 2);
  assert.match(m.text(), /Now: Fixing the login page/);
  // The run ends in the pause between two short turns.
  m.now += 30000;
  m.summaryRun = (args) => { if (args[1] === "--now") { server.turn++; server.status = "done"; } return reply(args); };
  await m.hover();
  server.status = "working";
  m.now += 2000;
  await m.hover();
  assert.equal(nowRuns(m).length, 3);
  m.now += 28000;
  await m.hover();
  assert.equal(nowRuns(m).length, 4);
});

test("CARD NOW TEXT: failures in a row wait longer, a reopened card 30 s again; a resting pointer starts no run", async () => {
  const m = nowFixture();
  m.terminals[1].status = "working";
  m.reply = null;
  const count = async (wait) => { m.now += wait; await m.hover(); return nowRuns(m).length; };
  assert.equal(await count(0), 1);
  assert.equal(await count(30000), 2);
  assert.equal(await count(119999), 2);
  assert.equal(await count(1), 3);
  m.now += 30000;
  m.reply = "Fixing the login page";
  m.h.want("agent:server", ["server"], ["--terminal", "server"], m.cx);
  await m.flush();
  assert.equal(nowRuns(m).length, 4);
  m.h.hover = { id: "row", movedAt: m.now };
  assert.equal(await count(179999), 5);
  assert.equal(await count(30001), 5);
  assert.match(m.text(), /Now: Fixing the login page/);
  m.now += 120000;
  assert.ok(!m.text().includes("Now:"));
  m.h.hover.movedAt = m.now;
  assert.equal(await count(0), 6);
});

test("CARD NOW TEXT: at most two runs at a time, one per card; the Questions cards start none", async () => {
  const m = nowFixture(), ends = [];
  for (const x of m.terminals) x.status = "working";
  m.h.fill(["orc", "server", "portal"], m.cx);
  await m.flush();
  assert.deepEqual(nowRuns(m), []);
  m.summaryRun = () => new Promise((resolve) => ends.push(resolve));
  for (const address of ["server", "server", "portal", "orc"]) m.h.makeNow(`agent:${address}`, ["--terminal", address], m.cx);
  assert.deepEqual(nowRuns(m), ["--terminal server", "--terminal portal"]);
  for (const end of ends) end({ code: 0, stdout: "Late" });
  await m.flush();
  assert.equal(m.h.nowBusy.size, 0);
  assert.equal(m.h.terminalSummary("server").text, "Goal");
});
