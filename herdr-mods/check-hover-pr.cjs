const assert = require("node:assert/strict");
const { integration, element, find } = require("./integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

function source(file) {
  return fs.readFileSync(path.join(__dirname, file), "utf8")
    .replace(/^import .*;.*$/gm, "").replace(/export default /g, "").replace(/export /g, "");
}

function fixture() {
  const m = { now: 0, timers: [], jobs: [], requests: [], shared: {}, runs: [], focuses: 0, pointer: { x: 0, y: 0 } };
  m.contextReads = []; m.prLookups = []; m.notifications = [];
  m.readContext = async (cwd, on) => ({ root: cwd, on, branch: "feature/test", repo: { owner: "owner", slug: cwd }, info: { base: "release", commits: 1 } });
  m.findPr = async () => null;
  m.tab = (name, branch = "feature/test", repo = name) => {
    m.focus = { tab: name, pane: `pane-${name}`, cwd: repo };
    m.panes = [{ pane: `pane-${name}`, cwd: repo, branch }];
  };
  m.flush = () => new Promise((resolve) => setImmediate(resolve));
  const env = {
    div: element, svg: element, image: element, v_flex: element, h_flex: element,
    HoverCard: { new: (id) => element().id(id) }, Popup: { new: (id, trigger) => element().id(id).child(trigger) },
    View: class {}, SpinPool: class {}, beginSpinners() {},
    ...integration("/workspace/_herdr"), terminals: () => [], panes: () => m.panes ?? [], spaces: () => m.spaces ?? [],
    agents: () => [], focused: () => m.focus ?? null,
    home: () => "/home", readTextFile: async () => m.paused ? "" : null,
    readPrContext: (...args) => { m.contextReads.push(args); return m.readContext(...args); },
    findPr: (...args) => { m.prLookups.push(args); return m.findPr(...args); },
    performPrAction: (...args) => m.createPr(...args),
    notify: (value) => m.notifications.push(value),
    shared: (key) => m.shared[key], setShared: (key, value) => { m.shared[key] = value; },
    run: (...args) => m.runs.push(args), theme: () => ({}), props: () => m.props ?? {},
    localStorage: { getItem: () => null, setItem() {} },
    window: { mouse_position: () => m.pointer }, appWindow: () => ({ active: m.active ?? true, platform: "macos" }),
    sanitize: String, prState: () => ({ ci: {} }), flowActive: () => false,
  };
  m.cx = {
    notify() {}, stop_propagation() {}, focus_handle: () => ({ focus() { m.focuses++; } }),
    sleep: async () => {},
    timer: {
      after(delay, callback) {
        const timer = { at: m.now + delay, callback, cancelled: false, cancel() { this.cancelled = true; } };
        m.timers.push(timer);
        return timer;
      },
      every() {},
    },
    spawn(callback) { const promise = callback(m.cx); m.jobs.push(promise); return promise; },
  };
  m.advance = (ms) => {
    const end = m.now + ms;
    for (;;) {
      const next = m.timers.filter((t) => !t.cancelled && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.cancelled = true;
      m.now = next.at;
      next.callback(m.cx);
    }
    m.now = end;
  };
  const context = vm.createContext(env);
  vm.runInContext(source("terminal-icon.js"), context);
  vm.runInContext(source("responsive.js"), context); // RESPONSIVE MODES helpers (wide: no shared state)
  vm.runInContext(source("hover-summary.js") + "\nglobalThis.HoverSummaries = HoverSummaries;", context);
  m.summaries = new context.HoverSummaries();
  m.summaries.want = () => {};
  m.card = (anchor = "left_center", id = "row") => m.summaries.wrap(id, element().id("original"), "agent:t1", "Terminal", {}, anchor);
  m.enter = (anchor = "left_center", id = "row", position = { x: 50, y: 15 }) => {
    const trigger = find(m.card(anchor, id), `${id}-trigger`);
    trigger.handlers.on_hover(true, m.cx);
    trigger.handlers.on_mouse_move({ position, bounds: { x: 0, y: 0, width: 100, height: 30 } }, m.cx);
  };
  m.leave = (position, anchor = "left_center", id = "row") => {
    m.pointer = position;
    find(m.card(anchor, id), `${id}-trigger`).handlers.on_hover(false, m.cx);
  };
  m.visible = (anchor = "left_center", id = "row") => Boolean(find(m.card(anchor, id), `${id}-surface`));
  m.open = (anchor = "left_center") => { m.enter(anchor); m.advance(3000); assert.equal(m.visible(anchor), true); };

  vm.runInContext(source("pr-flow/gh.js"), context);
  vm.runInContext(source("pr-flow/tracker.js") + "\nglobalThis.makeTracker = createTracker;", context);
  vm.runInContext(source("pr-flow/main.js") + "\nglobalThis.PrFlow = PrFlow;", context);
  m.pr = new context.PrFlow();
  const gh = {
    fetchPr: (url) => new Promise((resolve, reject) => m.requests.push({ url, resolve, reject })),
    fetchThreads: async () => ({ threads: [], issues: [] }),
  };
  m.tracker = context.makeTracker({ gh, remoteOf: async () => null, store: { load: () => ({}), save() {} }, settings: {} });
  Object.assign(m.pr, {
    tracker: m.tracker, loadingPrs: new Set(), prErrors: new Map(), logs: new Map(),
    handle: m.cx.focus_handle(), t: String, url: null,
  });
  m.pr.useLang = () => {};
  m.pr.shown = () => m.tracker.cards();
  m.pr.list = () => element().id("list");
  m.detail = m.pr.detail.bind(m.pr);
  m.pr.detail = (card) => { const node = element().id("detail"); node.card = card; return node; };
  m.request = (url, at = Date.now()) => { m.shared["pr-flow.show"] = { url, at }; };
  m.render = () => m.pr.render(m.cx);
  m.resolve = async (url, state = "OPEN") => {
    const request = m.requests.find((r) => r.url === url);
    assert.ok(request, "the selected PR must be fetched");
    request.resolve({ url, state, title: "PR details", updatedAt: new Date().toISOString(), headRefName: "feature/test" });
    await Promise.all(m.jobs);
  };
  return m;
}

const PR_A = "https://github.com/owner/repo/pull/1";
const OPEN = 3000; // CARD AFTER 3 S: a card opens after the pointer rests 3 s (hover-summary.js OPEN_MS)
const PR_B = "https://github.com/owner/repo/pull/2";

test("opening waits 3 s and an early exit cancels opening", () => {
  const m = fixture();
  m.enter();
  m.advance(OPEN - 1);
  assert.equal(m.visible(), false);
  m.leave({ x: 101, y: 15 });
  m.advance(1000);
  assert.equal(m.visible(), false);
  m.enter();
  m.advance(OPEN);
  assert.equal(m.visible(), true);
});

for (const [anchor, exit] of [["left_center", { x: 110, y: 15 }], ["top_center", { x: 50, y: 40 }]]) {
  test(`${anchor}: exit toward the card closes at 500 ms`, () => {
    const m = fixture();
    m.open(anchor);
    m.leave(exit, anchor);
    m.advance(499);
    assert.equal(m.visible(anchor), true);
    m.advance(1);
    assert.equal(m.visible(anchor), false);
  });
}

for (const [anchor, exits] of [
  ["left_center", [{ x: -1, y: 15 }, { x: 50, y: -1 }, { x: 50, y: 31 }]],
  ["top_center", [{ x: -1, y: 15 }, { x: 50, y: -1 }, { x: 101, y: 15 }]],
]) {
  test(`${anchor}: exits through other edges close immediately`, () => {
    for (const exit of exits) {
      const m = fixture();
      m.open(anchor);
      m.leave(exit, anchor);
      assert.equal(m.visible(anchor), false);
    }
  });
}

test("diagonal movement uses the first crossed edge", () => {
  const m = fixture();
  m.open();
  m.leave({ x: 110, y: 100 });
  assert.equal(m.visible(), false);
  m.enter("left_center", "row", { x: 99, y: 15 });
  m.advance(OPEN);
  m.leave({ x: 110, y: 31 });
  assert.equal(m.visible(), true);
});

test("entering the card cancels closing; the card has no PR link (RIGHT-CLICK ACTIONS)", () => {
  const m = fixture();
  m.summaries.where.t1 = { repo: "owner/repo", branch: "feature/test" };
  m.shared["pr-flow.branches"] = [{ repo: "owner/repo", branch: "feature/test", url: PR_A, number: 1 }];
  m.open();
  m.leave({ x: 110, y: 15 });
  m.advance(499);
  find(m.card(), "row-surface").handlers.on_hover(true, m.cx);
  m.advance(2000);
  assert.equal(m.visible(), true);
  assert.equal(find(m.card(), "row-pr"), null);
});

test("trigger re-entry and another row invalidate old timer callbacks", () => {
  const m = fixture();
  m.open();
  m.leave({ x: 110, y: 15 });
  const close = m.timers.at(-1);
  m.enter();
  close.callback(m.cx);
  assert.equal(m.visible(), true);
  m.enter("left_center", "other");
  close.callback(m.cx);
  m.advance(OPEN);
  assert.equal(m.visible("left_center", "other"), true);
  assert.equal(m.visible(), false);
});

test("leaving the card allows re-entry and then closes after 500 ms", () => {
  const m = fixture();
  m.open();
  m.leave({ x: 110, y: 15 });
  find(m.card(), "row-surface").handlers.on_hover(true, m.cx);
  find(m.card(), "row-surface").handlers.on_hover(false, m.cx);
  m.advance(499);
  assert.equal(m.visible(), true);
  m.advance(1);
  assert.equal(m.visible(), false);
});

// POINTER GUARD: a card whose hover exit never comes still closes once the pointer is
// outside both the trigger and the card.
const GUARD = 150; // hover-summary.js GUARD_MS
const CARD = { x: 0, y: 30, width: 320, height: 120 }; // the card surface below / beside the trigger
const enterCard = (m, anchor, id = "row") => {
  const surface = find(m.card(anchor, id), `${id}-surface`);
  surface.handlers.on_hover(true, m.cx);
  surface.handlers.on_mouse_move({ position: { x: 50, y: 60 }, bounds: CARD }, m.cx);
};

for (const [anchor, exit] of [["left_center", { x: 110, y: 15 }], ["top_center", { x: 50, y: 40 }]]) {
  test(`${anchor}: a lost card exit closes after the guard and 500 ms`, () => {
    const m = fixture();
    m.open(anchor);
    m.leave(exit, anchor);
    enterCard(m, anchor);
    m.pointer = { x: 600, y: 400 }; // left the card; no on_hover(false) arrives
    m.advance(GUARD + 499);
    assert.equal(m.visible(anchor), true);
    m.advance(1);
    assert.equal(m.visible(anchor), false);
  });

  test(`${anchor}: a pointer resting on the card or back on the trigger keeps it open`, () => {
    const m = fixture();
    m.open(anchor);
    m.leave(exit, anchor);
    enterCard(m, anchor);
    m.pointer = { x: 200, y: 100 };
    m.advance(5000);
    assert.equal(m.visible(anchor), true);
    m.pointer = { x: 50, y: 15 }; // over the trigger, still no events
    m.advance(5000);
    assert.equal(m.visible(anchor), true);
  });
}

for (const [anchor, exit] of [["left_center", { x: 110, y: 15 }], ["top_center", { x: 50, y: 40 }]]) {
  test(`${anchor}: back on the card after the guard's close started keeps it open`, () => {
    const m = fixture();
    m.open(anchor);
    m.leave(exit, anchor);
    enterCard(m, anchor);
    m.pointer = { x: 600, y: 400 };
    m.advance(GUARD + 300); // the guard's close is pending
    m.pointer = { x: 200, y: 100 }; // back on the card, no enter event (GPUI still counts it hovered)
    m.advance(5000);
    assert.equal(m.visible(anchor), true);
    m.pointer = { x: 600, y: 400 }; // and away again: it closes
    m.advance(GUARD + 500);
    assert.equal(m.visible(anchor), false);
  });
}

test("the far edge pixel of the card counts as outside (half-open bounds)", () => {
  const m = fixture();
  m.open("top_center");
  m.leave({ x: 50, y: 40 }, "top_center");
  enterCard(m, "top_center");
  m.pointer = { x: CARD.x + CARD.width, y: 100 };
  m.advance(GUARD + 500);
  assert.equal(m.visible("top_center"), false);
});

test("an inactive window opens no card; the guard stops after close and when another row takes the hover", () => {
  const m = fixture();
  m.enter("top_center");
  m.active = false;
  m.advance(OPEN + 1000);
  assert.equal(m.visible("top_center"), false);
  m.active = true;
  const live = () => m.timers.filter((t) => !t.cancelled).length;
  m.open("top_center");
  m.enter("top_center", "other");
  m.advance(1000);
  assert.equal(m.visible("top_center"), false);
  m.summaries.close();
  m.advance(10000);
  assert.equal(live(), 0);
});

test("a lost trigger exit closes after the guard and 500 ms", () => {
  const m = fixture();
  m.open("top_center");
  m.pointer = { x: 600, y: 400 }; // trigger still flagged hovered
  m.advance(GUARD + 499);
  assert.equal(m.visible("top_center"), true);
  m.advance(1);
  assert.equal(m.visible("top_center"), false);
});

test("an inactive window closes the card at the next guard tick", () => {
  const m = fixture();
  m.open("top_center");
  m.active = false;
  m.advance(GUARD - 1);
  assert.equal(m.visible("top_center"), true);
  m.advance(1);
  assert.equal(m.visible("top_center"), false);
});

test("a space card with a lost exit closes after the guard and 700 ms", () => {
  const m = fixture();
  const render = () => m.summaries.wrap("space", element(), "space:s1", "Space", {});
  const trigger = find(render(), "space-trigger");
  trigger.handlers.on_hover(true, m.cx);
  trigger.handlers.on_mouse_move({ position: { x: 50, y: 15 }, bounds: { x: 0, y: 0, width: 100, height: 30 } }, m.cx);
  m.advance(OPEN);
  assert.ok(find(render(), "space-surface"));
  m.pointer = { x: 600, y: 400 };
  m.advance(GUARD + 699);
  assert.ok(find(render(), "space-surface"));
  m.advance(1);
  assert.equal(find(render(), "space-surface"), null);
});

test("space summary cards retain opening and closing delays", () => {
  const m = fixture();
  const render = () => m.summaries.wrap("space", element(), "space:s1", "Space", {});
  find(render(), "space-trigger").handlers.on_hover(true, m.cx);
  m.advance(OPEN - 1);
  assert.equal(find(render(), "space-surface"), null);
  m.advance(1);
  assert.ok(find(render(), "space-surface"));
  find(render(), "space-trigger").handlers.on_hover(false, m.cx);
  m.advance(699);
  assert.ok(find(render(), "space-surface"));
  m.advance(1);
  assert.equal(find(render(), "space-surface"), null);
});

test("a request before panel render keeps uncached PR details visible while loading", async () => {
  const m = fixture();
  m.request(PR_A);
  assert.equal(find(m.render(), "detail").card.url, PR_A);
  assert.equal(find(m.render(), "detail").card.loading, true);
  assert.equal(m.requests.length, 1);
  await m.resolve(PR_A);
  assert.equal(find(m.render(), "detail").card.pr.title, "PR details");
});

test("command and shared-state arrival order both open details once", async () => {
  for (const commandFirst of [false, true]) {
    const m = fixture();
    if (commandFirst) m.pr.command("show", m.cx);
    m.request(PR_A);
    if (!commandFirst) m.pr.command("show", m.cx);
    m.render();
    m.pr.command("show", m.cx);
    assert.equal(m.pr.url, PR_A);
    assert.equal(m.requests.length, 1);
    await m.resolve(PR_A);
  }
});

test("cached details open without another fetch and clear settings and issue screens", async () => {
  const m = fixture();
  m.pr.openPr(PR_A, m.cx);
  await m.resolve(PR_A);
  m.pr.settingsOpen = true;
  m.pr.issueUrl = "issue";
  m.pr.openPr(PR_A, m.cx);
  assert.equal(m.requests.length, 1);
  assert.equal(m.pr.settingsOpen, false);
  assert.equal(m.pr.issueUrl, null);
  assert.equal(find(m.render(), "detail").card.url, PR_A);
});

test("a cached tooltip request focuses the panel and starts its failed CI log", async () => {
  const m = fixture();
  m.pr.openPr(PR_A, m.cx);
  await m.resolve(PR_A);
  m.pr.back(m.cx);
  const before = m.focuses;
  let synced = 0;
  m.pr.syncLog = () => { synced++; };
  m.request(PR_A);
  m.render();
  assert.equal(m.focuses, before);
  await Promise.all(m.jobs);
  assert.equal(m.focuses, before + 1);
  assert.equal(synced, 1);
  assert.equal(m.requests.length, 1);
});

test("Back before deferred tooltip focus prevents focus theft", async () => {
  const m = fixture();
  m.request(PR_A);
  m.render();
  m.pr.back(m.cx);
  const before = m.focuses;
  await m.resolve(PR_A);
  assert.equal(m.focuses, before);
});

test("unexpected fetch errors are visible even when the tracker has a placeholder", async () => {
  const m = fixture();
  m.tracker.refresh = async () => { throw new Error("Cache unavailable"); };
  m.pr.openPr(PR_A, m.cx);
  await Promise.all(m.jobs);
  assert.equal(find(m.render(), "detail").card.error, "Cache unavailable");
});

test("fetch failure stays on the selected detail screen with an error and Back", async () => {
  const m = fixture();
  m.pr.openPr(PR_A, m.cx);
  m.requests[0].reject(new Error("Access denied"));
  await Promise.all(m.jobs);
  assert.equal(find(m.render(), "detail").card.error, "Access denied");
  assert.ok(find(m.detail(m.pr.current(), {}), "back"));
  m.pr.back(m.cx);
  assert.ok(find(m.render(), "list"));
});

test("an older fetch cannot replace a newer selection or reopen details after Back", async () => {
  const m = fixture();
  m.pr.openPr(PR_A, m.cx);
  m.pr.openPr(PR_B, m.cx);
  m.requests[1].resolve({ url: PR_B, state: "OPEN", title: "B" });
  await Promise.resolve();
  m.requests[0].resolve({ url: PR_A, state: "OPEN", title: "A" });
  await Promise.all(m.jobs);
  assert.equal(find(m.render(), "detail").card.url, PR_B);
  m.pr.back(m.cx);
  assert.ok(find(m.render(), "list"));
  assert.equal(m.pr.url, null);
});

test("Back during loading remains on the list when the fetch completes", async () => {
  const m = fixture();
  m.request(PR_A);
  m.render();
  m.pr.back(m.cx);
  await m.resolve(PR_A);
  assert.ok(find(m.render(), "list"));
});

test("invalid PR requests leave the current selection unchanged", async () => {
  const m = fixture();
  m.pr.openPr(PR_A, m.cx);
  m.request("https://example.com/pull/2");
  m.render();
  assert.equal(m.pr.url, PR_A);
  assert.equal(m.requests.length, 1);
  await m.resolve(PR_A);
});

test("a PR removed during its fetch shows an unavailable error instead of the list", async () => {
  const m = fixture();
  m.pr.openPr(PR_A, m.cx);
  await m.resolve(PR_A, "CLOSED");
  assert.equal(find(m.render(), "detail").card.error, "Pull request is no longer available");
});

test("brief pointer crossings never request summaries or construct cards", () => {
  const m = fixture();
  let requests = 0, cards = 0;
  m.summaries.want = () => requests++;
  const card = m.summaries.card.bind(m.summaries);
  m.summaries.card = (...args) => { cards++; return card(...args); };
  m.enter();
  m.advance(OPEN - 1);
  m.leave({ x: -1, y: 15 });
  m.advance(1000);
  assert.equal(requests, 0);
  assert.equal(cards, 0);
  m.enter();
  m.advance(OPEN);
  assert.equal(requests, 1);
  assert.equal(m.visible(), true);
  assert.equal(cards, 1);
});

test("removing a hovered row cancels opening and refresh timers", () => {
  const m = fixture();
  let requests = 0;
  m.summaries.want = () => requests++;
  m.enter();
  m.summaries.begin({ byAddress: new Map(), bySpace: new Map(), byTerminal: new Map(), panes: [] });
  m.summaries.end();
  m.advance(1000);
  assert.equal(requests, 0);
  m.open();
  assert.equal(requests, 1);
  m.summaries.close();
  m.advance(10000);
  assert.equal(requests, 1);
  assert.equal(m.visible(), false);
});

test("an open card refreshes without reopening", () => {
  const m = fixture();
  let requests = 0;
  m.summaries.want = () => requests++;
  m.open();
  m.advance(2000);
  assert.equal(requests, 2);
  m.leave({ x: -1, y: 15 });
  m.advance(2000);
  assert.equal(requests, 2);
});

test("PR list stays global; details follow tabs without taking focus", async () => {
  const m = fixture();
  m.tab("A");
  m.render();
  m.tab("B");
  assert.ok(find(m.render(), "list"));
  assert.equal(m.contextReads.length, 0);
  m.pr.openPr(PR_A, m.cx);
  await m.resolve(PR_A);
  m.findPr = async () => ({ url: PR_B });
  m.tab("C");
  const before = m.focuses;
  assert.ok(find(m.render(), "pr-context"));
  assert.equal(m.pr.url, null);
  await m.flush();
  assert.equal(m.pr.url, PR_B);
  await m.resolve(PR_B);
  assert.equal(m.focuses, before);
  assert.equal(find(m.render(), "detail").card.url, PR_B);
});

test("same branch in different repositories resolves separately and repeated renders are free", async () => {
  const m = fixture();
  m.tab("A"); m.pr.beginDetails();
  m.tab("B", "feature/test", "owner/repo-b"); m.render();
  for (let i = 0; i < 20; i++) m.render();
  await m.flush();
  assert.equal(m.contextReads.length, 1);
  assert.equal(m.prLookups[0][0].slug, "owner/repo-b");
  m.tab("C", "feature/test", "owner/repo-c"); m.render();
  await m.flush();
  assert.equal(m.prLookups[1][0].slug, "owner/repo-c");
  m.tab("B", "feature/test", "owner/repo-b"); m.render();
  await m.flush();
  assert.equal(m.contextReads.length, 2);
  assert.equal(m.prLookups.length, 2);
});

test("late context results cannot overwrite a new tab or reopen details after Back", async () => {
  const m = fixture(), pending = [];
  m.readContext = (cwd) => new Promise((resolve) => pending.push({ cwd, resolve }));
  m.tab("A"); m.pr.beginDetails();
  m.tab("B"); m.render(); await m.flush();
  m.tab("A"); m.render(); await m.flush();
  pending[1].resolve({ reason: "A has no repository" }); await m.flush();
  pending[0].resolve({ reason: "B has no repository" }); await m.flush();
  assert.equal(m.pr.contextState.reason, "A has no repository");
  m.tab("C"); m.render(); await m.flush();
  m.pr.back(m.cx);
  pending[2].resolve({ reason: "C" }); await m.flush();
  assert.ok(find(m.render(), "list"));
  assert.equal(m.pr.url, null);
});

test("explicit PR selection wins over a pending context lookup", async () => {
  const m = fixture();
  let resolve;
  m.findPr = () => new Promise((done) => { resolve = done; });
  m.tab("A"); m.pr.beginDetails();
  m.tab("B"); m.render(); await m.flush();
  m.pr.openPr(PR_A, m.cx);
  resolve({ url: PR_B }); await m.flush();
  await m.resolve(PR_A);
  assert.equal(m.pr.url, PR_A);
  assert.equal(m.requests.length, 1);
});

test("empty detail distinguishes errors and unsupported contexts, and Back works", async () => {
  for (const kind of ["no-pr", "error", "unsupported", "no-commits", "remote"]) {
    const m = fixture();
    if (kind === "error") m.findPr = async () => { throw new Error("Access denied"); };
    if (kind === "unsupported") m.readContext = async () => ({ reason: "No Git repository in this folder" });
    if (kind === "no-commits") m.readContext = async () => ({ info: { base: "release", commits: 0 } });
    if (kind === "remote") m.readContext = async () => ({ on: "server", info: { commits: 1 } });
    m.tab("A"); m.pr.beginDetails();
    m.tab("B"); m.render(); await m.flush();
    let created = 0;
    m.createPr = async () => { created++; return { url: PR_B }; };
    const view = m.render();
    assert.ok(find(view, "pr-context"));
    find(view, "create-context-pr").handlers.on_click({}, m.cx);
    assert.equal(created, kind === "no-pr" ? 1 : 0);
    m.pr.back(m.cx); await m.flush();
    assert.ok(find(m.render(), "list"));
  }
});

test("creation captures its branch and does not replace another tab's details", async () => {
  const m = fixture();
  let resolve, captured;
  m.createPr = (context, _timer, step) => { captured = context; step("Creating PR…"); return new Promise((done) => { resolve = done; }); };
  m.tab("A"); m.pr.beginDetails();
  m.tab("B"); m.render(); await m.flush();
  m.pr.createContextPr(m.cx);
  m.pr.createContextPr(m.cx);
  assert.equal(captured.root, "B");
  m.tab("C"); m.render(); await m.flush();
  resolve({ url: PR_B }); await m.flush();
  assert.equal(m.pr.url, null);
  assert.equal(m.pr.contextState.root, "C");
  assert.equal(m.requests.length, 0);
});

test("successful creation opens its details and failed creation can be retried", async () => {
  const m = fixture();
  m.tab("A"); m.pr.beginDetails();
  m.tab("B"); m.render(); await m.flush();
  m.createPr = async () => { throw new Error("Push failed"); };
  m.pr.createContextPr(m.cx); await m.flush();
  assert.equal(m.pr.contextState.actionError, "Push failed");
  assert.equal(m.pr.creatingPr, null);
  m.createPr = async () => ({ url: PR_B });
  m.pr.createContextPr(m.cx); await m.flush();
  assert.equal(m.pr.url, PR_B);
  await m.resolve(PR_B);
  assert.equal(find(m.render(), "detail").card.url, PR_B);
});

function actionFixture() {
  const m = { calls: [], shared: {}, notifications: [], steps: [], branch: "feature/test", existing: null, upstream: false, ahead: 1 };
  const env = {
    shared: (key) => m.shared[key], setShared: (key, value) => { m.shared[key] = value; },
    cheapModel: async () => "test-model", cheapEffort: async () => "low", notify: (value) => m.notifications.push(value),
    exec: async (cmd, args, options) => {
      m.calls.push({ cmd, args: Array.from(args), options });
      if (m.override) { const result = await m.override(cmd, args); if (result) return result; }
      const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
      if (cmd === "git") {
        if (args.includes("symbolic-ref")) return ok(m.branch);
        if (args.includes("rev-parse")) return m.upstream ? ok("origin/feature/test") : { code: 1, stdout: "", stderr: "no upstream" };
        if (args.includes("rev-list")) return ok(String(m.ahead));
      }
      if (cmd === "gh" && args[0] === "pr" && args[1] === "list") return ok(JSON.stringify(m.existing ? [m.existing] : []));
      if (cmd === "gh" && args[0] === "pr" && args[1] === "create") return ok(PR_B);
      if (cmd === "gh" && args[0] === "pr" && args[1] === "edit") return ok();
      if (cmd === "sh" && args[1].includes("claude -p")) return ok("Test title\n\nTest description");
      if (cmd === "sh" && args[1].includes("git")) return ok();
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    },
  };
  Object.assign(env, integration("/workspace/_herdr"), env); // INTEGRATION_BRANCHES (pr.js)
  const context = vm.createContext(env);
  for (const file of ["git-operation.js", "pr-flow/gh.js"]) vm.runInContext(source(file), context);
  m.urlUser = vm.runInContext("GH_URL_USER", context);
  vm.runInContext(source("pr-flow/pr.js") + "\nglobalThis.action = performPrAction; globalThis.readContext = readPrContext;", context);
  m.input = { root: "/repo", on: null, branch: "feature/test", repo: { owner: "owner", slug: "owner/repo" }, base: "release" };
  m.timer = { every: () => ({ cancel() {} }) };
  m.action = () => context.action(m.input, m.timer, (label) => m.steps.push(label));
  m.readContext = context.readContext;
  return m;
}

test("shared PR action pushes, generates, and creates without staging or committing", async () => {
  const m = actionFixture();
  const pr = await m.action();
  assert.equal(pr.url, PR_B);
  const push = m.calls.find((c) => c.args.includes("push"));
  assert.deepEqual(push.args.slice(-4), ["push", "-u", "origin", "HEAD"]);
  // GIT ACCOUNT OF THE URL: the push and the base fetch carry the URL user's gh account helper (git-operation.js).
  const fetch = m.calls.find((c) => c.cmd === "sh" && c.args.includes("fetch"));
  for (const c of [push, fetch]) assert.deepEqual(c.args.slice(3, 5), [...m.urlUser]);
  assert.deepEqual(fetch.args.slice(-4), ["fetch", "--quiet", "origin", "release"]);
  for (const c of [push, fetch]) assert.deepEqual([c.options.cwd, c.options.on, c.options.timeout], ["/repo", null, 600_000]);
  const create = m.calls.find((c) => c.cmd === "gh" && c.args[1] === "create");
  assert.ok(create.args.includes("release"));
  // cheapModel at its effort: model $4, effort $5, passed to claude -p only when set.
  const text = m.calls.find((c) => c.cmd === "sh" && c.args[1].includes("claude -p"));
  assert.deepEqual(text.args.slice(-2), ["test-model", "low"]);
  assert.ok(text.args[1].includes('${5:+--effort "$5"}'));
  assert.ok(create.args.includes("feature/test"));
  assert.ok(create.args.includes("Test title"));
  assert.ok(!create.args.includes("--draft"));
  assert.ok(!m.calls.some((c) => c.cmd === "git" && (c.args.includes("commit") || c.args.includes("add"))));
  assert.deepEqual(m.steps, ["Pushing…", "Writing PR…", "Creating PR…"]);
  assert.deepEqual(Object.keys(m.shared["herdr-git.busy"]), []);
});

test("shared PR action uses an existing PR's base and skips push when current", async () => {
  const m = actionFixture();
  m.upstream = true; m.ahead = 0;
  m.existing = { url: PR_A, number: 1, baseRefName: "main" };
  assert.equal((await m.action()).url, PR_A);
  assert.ok(!m.calls.some((c) => c.args.includes("push")));
  assert.ok(m.calls.some((c) => c.cmd === "gh" && c.args[1] === "edit"));
  assert.ok(m.calls.some((c) => c.cmd === "sh" && c.args.at(-1) === "main"));
});

test("shared PR action stops on push/fetch failures or a changed branch and releases its lock", async () => {
  for (const failure of ["push", "fetch", "branch"]) {
    const m = actionFixture();
    if (failure === "branch") m.branch = "feature/other";
    m.override = async (cmd, args) => cmd === "sh" && (failure === "push" ? args.includes("push") : failure === "fetch" && args.includes("fetch"))
      ? { code: 1, stdout: "", stderr: "Rejected" } : null;
    await assert.rejects(m.action(), failure === "branch" ? /branch changed/ : /^Error: Rejected$/);
    assert.ok(!m.calls.some((c) => c.cmd === "gh" && ["create", "edit"].includes(c.args[1])));
    assert.deepEqual(Object.keys(m.shared["herdr-git.busy"]), []);
  }
});

function loginFixture(answer, remembered = {}) {
  const m = actionFixture();
  m.upstream = true; m.ahead = 0;
  m.asked = [];
  m.input.repo = { owner: "Owner", slug: "Owner/repo" };
  m.shared["pr-flow.accounts"] = { other: "x", ...remembered };
  m.logins = [["b", false, "success"], ["a", true, "success"], ["out", false, "error"], ["c", false, "success"]].map(([login, active, state]) => ({ login, active, state }));
  m.override = async (cmd, args) => {
    if (cmd === "gh" && args[0] === "auth") { m.asked.push("logins"); return { code: 0, stderr: "", stdout: JSON.stringify({ hosts: { "github.com": m.logins } }) }; }
    const login = cmd === "sh" && args[1].includes("gh auth token") ? args[3] : cmd === "gh" ? null : undefined;
    if (login === undefined) return null;
    const call = Array.from(args).slice(login ? 4 : 0);
    assert.deepEqual([call[0], call[2 + (call[1] === "edit")], call[3 + (call[1] === "edit")]], ["pr", "-R", "Owner/repo"]);
    m.asked.push(`${login ?? "-"} ${call[1]}`);
    return { code: 0, stdout: call[1] === "list" ? "[]" : PR_B, stderr: "", ...answer(login, call[1]) };
  };
  m.accounts = () => JSON.parse(JSON.stringify(m.shared["pr-flow.accounts"]));
  return m;
}

test("a PR action reads and writes with the GitHub login remembered for the owner", async () => {
  const m = loginFixture(() => ({}), { owner: "b" });
  assert.equal((await m.action()).url, PR_B);
  assert.deepEqual(m.asked, ["b list", "b create"]);
  assert.deepEqual(m.accounts(), { other: "x", owner: "b" });
  const plain = loginFixture(() => ({}));
  await plain.action();
  assert.deepEqual(plain.asked, ["- list", "- create"], "none remembered: gh's active login, which stays unnamed");
  assert.deepEqual(plain.accounts(), { other: "x" });
});

test("a login that cannot read the repo: the others in turn, the active one first; the one that can is remembered and writes", async () => {
  const onlyC = (login) => login === "c" ? {} : { code: 1, stderr: "Could not resolve to a Repository" };
  const m = loginFixture(onlyC);
  await m.action();
  assert.deepEqual(m.asked, ["- list", "logins", "a list", "b list", "c list", "c create"]);
  assert.deepEqual(m.accounts(), { other: "x", owner: "c" });
  const known = loginFixture(onlyC, { owner: "b" });
  await known.action();
  assert.deepEqual(known.asked, ["b list", "logins", "a list", "c list", "c create"], "the remembered one is not asked twice");
  known.shared["pr-flow.accounts"] = { owner: "a" };
  known.asked.length = 0;
  await known.action();
  assert.deepEqual(known.asked, ["a list", "logins", "b list", "c list", "c create"], "each action reads the logins anew");
});

test("the search for a login ends at the first one that can read the repo", async () => {
  const m = loginFixture((login) => login ? {} : { code: 1, stderr: "no access" });
  await m.action();
  assert.deepEqual(m.asked, ["- list", "logins", "a list", "a create"]);
  assert.deepEqual(m.accounts(), { other: "x", owner: "a" });
});

test("no login can read the repo: the first error shows, nothing is written or remembered", async () => {
  for (const [first, text] of [[{ stderr: " first \n", stdout: "out" }, "first"], [{ stderr: "", stdout: " out\n" }, "out"], [{ stderr: "", stdout: "" }, "gh pr list failed"]]) {
    const m = loginFixture((login) => ({ code: 1, ...(login ? { stderr: "later" } : first) }));
    await assert.rejects(m.action(), (error) => error.message === text);
    assert.deepEqual(m.asked, ["- list", "logins", "a list", "b list", "c list"]);
    assert.deepEqual(m.accounts(), { other: "x" });
    assert.deepEqual(Object.keys(m.shared["herdr-git.busy"]), []);
  }
  const m = loginFixture(() => ({ code: 1, stderr: "first" }));
  m.logins = null;
  await assert.rejects(m.action(), /first/);
  assert.deepEqual(m.asked, ["- list", "logins"]);
});

test("a GitHub call that does not run (no gh, a timeout) ends the action at once", async () => {
  for (const [stuck, asked] of [[null, ["- list"]], ["a", ["- list", "logins", "a list"]]]) {
    const m = loginFixture((login) => { if (login === stuck) throw new Error("timed out"); return { code: 1, stderr: "no access" }; });
    await assert.rejects(m.action(), /timed out/);
    assert.deepEqual(m.asked, asked);
    assert.deepEqual(m.accounts(), { other: "x" });
  }
});

test("a failed write is not tried with another login", async () => {
  for (const [failed, text] of [[{ stderr: "must be a collaborator\n" }, "must be a collaborator"], [{ stdout: "said here" }, "said here"], [{ stdout: "" }, "gh pr create failed"]]) {
    const m = loginFixture((_login, what) => what === "list" ? {} : { code: 1, ...failed }, { owner: "b" });
    await assert.rejects(m.action(), (error) => error.message === text);
    assert.deepEqual(m.asked, ["b list", "b create"]);
  }
  const m = loginFixture((_login, what) => what === "list" ? { stdout: JSON.stringify([{ number: 1, url: PR_A, baseRefName: "main" }]) } : { code: 1, stdout: "" }, { owner: "b" });
  await assert.rejects(m.action(), /gh pr edit failed/);
  assert.deepEqual(m.asked, ["b list", "b edit"]);
});

test("shared PR lock prevents duplicate actions across panels", async () => {
  const m = actionFixture();
  let release;
  m.override = async (cmd, args) => cmd === "git" && args.includes("symbolic-ref") && !release
    ? new Promise((resolve) => { release = () => resolve({ code: 0, stdout: m.branch }); }) : null;
  const first = m.action();
  await assert.rejects(m.action(), /already running/);
  release(); await first;
  assert.equal(m.calls.filter((c) => c.cmd === "gh" && c.args[1] === "create").length, 1);
});

test("paused timed refresh does not follow context or issue GitHub calls", async () => {
  const m = fixture();
  m.paused = true;
  m.pr.signature = () => "same";
  let followed = 0, tracked = 0;
  m.pr.followContext = () => { followed++; };
  m.tracker.tick = async () => { tracked++; };
  m.pr.tick(m.cx); await m.flush();
  assert.equal(followed, 0);
  assert.equal(tracked, 0);
  m.paused = false;
  m.pr.tick(m.cx); await m.flush();
  assert.equal(followed, 1);
  assert.equal(tracked, 1);
});

test("context resolution handles local, remote, detached, main, and non-repository folders", async () => {
  for (const kind of ["local", "remote", "detached", "main", "outside"]) {
    const m = actionFixture();
    const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
    m.override = async (cmd, args) => {
      assert.equal(cmd, "git");
      if (args.includes("--show-toplevel")) return kind === "outside" ? { code: 1, stdout: "" } : ok("/repo");
      if (args.includes("get-url")) return ok("git@github.com:owner/repo.git");
      if (args.includes("for-each-ref")) return ok("main\nrelease");
      if (args.includes("refs/remotes/origin/HEAD")) return ok("origin/main");
      if (args.includes("symbolic-ref")) return kind === "detached" ? { code: 1, stdout: "" } : ok(kind === "main" ? "main" : "feature/test");
      if (args.includes("rev-list")) return ok("2");
      return null;
    };
    const context = await m.readContext("/repo/subdir", kind === "remote" ? "server" : null);
    if (kind === "local") {
      assert.equal(context.info.base, "release");
      assert.equal(context.info.commits, 2);
      assert.equal(context.repo.slug, "owner/repo");
    } else assert.ok(context.reason);
    assert.equal(m.calls.filter((c) => c.args.includes("get-url")).length, kind === "outside" ? 0 : 1);
    if (kind === "remote") {
      assert.equal(context.info, null);
      assert.ok(m.calls.every((c) => c.options.on === "server"));
    }
  }
});

test("context resolution names what is missing for a PR", async () => {
  const cases = [
    [{}, null, null, "No folder selected"],
    [{ "--show-toplevel": null }, undefined, undefined, "No Git repository in this folder"],
    [{ "symbolic-ref": null }, null, undefined, "Select a branch to create a PR"],
    [{ "get-url": "https://gitlab.com/owner/repo.git" }, "feature/test", undefined, "No GitHub origin configured"],
    [{ "get-url": null }, "feature/test", undefined, "No GitHub origin configured"],
    [{ "symbolic-ref": "main" }, "main", null, "No PR base for this branch"],
    [{ "rev-list": "0" }, "feature/test", { base: "release", commits: 0 }, "No commits to open a PR with"],
    [{ "rev-list": null }, "feature/test", { base: "release", commits: 0 }, "No commits to open a PR with"],
    [{}, "feature/test", { base: "release", commits: 3 }, null],
    [{ "symbolic-ref": "hotfix/x" }, "hotfix/x", { base: "main", commits: 3 }, null],
  ];
  for (const [i, [answers, branch, info, reason]] of cases.entries()) {
    const m = actionFixture(), git = { "--show-toplevel": "/repo\n", "get-url": "git@github.com:owner/repo.git\n", "for-each-ref": "HEAD\nmain\nrelease\n", "refs/remotes/origin/HEAD": "origin/main\n",
      "symbolic-ref": "feature/test\n", "rev-list": "3\n", ...answers };
    m.override = async (_cmd, args) => { const key = Object.keys(git).find((k) => args.includes(k)); return git[key] === null ? { code: 1, stdout: "", stderr: "fatal" } : { code: 0, stdout: git[key], stderr: "" }; };
    const context = await m.readContext(i ? "/repo/subdir" : "", null);
    assert.deepEqual([context.branch, context.info?.base, context.info?.commits, context.reason], [i ? branch : undefined, info?.base, info?.commits, reason], `case ${i}`);
    if (info) assert.equal(m.calls.find((c) => c.args.includes("rev-list")).args.at(-1), `origin/${info.base}..HEAD`);
    if (i && info !== undefined) assert.deepEqual({ ...context.repo }, { owner: "owner", slug: "owner/repo" }, `case ${i}`);
  }
});

test("expired PR locks recover and an old action cannot release a newer lock", async () => {
  const m = actionFixture(), id = JSON.stringify([null, "/repo"]);
  m.shared["herdr-git.busy"] = { [id]: { token: "interrupted", expiresAt: Date.now() - 1 } };
  assert.equal((await m.action()).url, PR_B);
  const n = actionFixture();
  n.override = async (cmd, args) => {
    if (cmd === "git" && args.includes("symbolic-ref")) {
      n.shared["herdr-git.busy"][id] = { token: "new-owner", expiresAt: Date.now() + 60_000 };
    }
    return null;
  };
  await assert.rejects(n.action(), /expired/);
  assert.equal(n.shared["herdr-git.busy"][id].token, "new-owner");
  assert.ok(!n.calls.some((c) => c.args.includes("push")));
});

test("PANEL OVERLAY: the overlay copy saves its view on close, the next one restores it; a newer hover request wins", async () => {
  const m = fixture();
  m.props = { panelOverlay: true, panelChild: "pr", overlay: "ov1" };
  let text = "";
  m.pr.searchInput = { value: () => text, set_value: (v) => { text = v; } };
  m.pr.issueData = new Map();
  m.pr.gh = { fetchIssue: async () => ({ title: "issue" }) };
  m.request(PR_A);
  m.pr.takeShow(m.cx);
  await m.resolve(PR_A);
  Object.assign(m.pr, { query: "fix", selected: 2, selectedUrl: PR_B, opened: new Set(["checks", "run-42"]) });
  text = "fix";
  m.pr.close();
  const saved = m.shared["herdr.responsive.panel-views"].pr;
  assert.equal(saved.url, PR_A);
  assert.deepEqual([...saved.opened], ["checks", "run-42"]);
  const fresh = () => { Object.assign(m.pr, { url: null, issueUrl: null, query: "", selected: 0, selectedUrl: null, opened: new Set(), detailMode: false, following: false, shownAt: undefined, pendingJobs: undefined }); text = ""; };
  fresh();
  m.pr.resumeView(m.cx);
  assert.equal(m.pr.url, PR_A, "the open PR comes back, its hover request is not taken again");
  assert.equal(m.pr.detailMode, true);
  assert.deepEqual([m.pr.query, text, m.pr.selected, m.pr.selectedUrl], ["fix", "fix", 2, PR_B]);
  assert.deepEqual([...m.pr.opened], ["checks", "run-42"]);
  assert.deepEqual([...m.pr.pendingJobs], [42], "expanded runs load their jobs after the first tick");
  fresh();
  m.request(PR_B, Date.now() + 5);
  m.pr.resumeView(m.cx);
  assert.equal(m.pr.url, PR_B, "a newer hover-card request opens its PR");
  assert.equal(m.pr.query, "fix", "the search text still comes back");
  assert.equal(m.pr.opened.size, 0);
  // Outside the overlay copy nothing is saved or loaded.
  m.props = {};
  m.shared["pr-flow.show"] = null;
  m.shared["herdr.responsive.panel-views"] = { pr: { url: PR_A } };
  fresh();
  m.pr.close();
  assert.deepEqual(JSON.parse(JSON.stringify(m.shared["herdr.responsive.panel-views"])), { pr: { url: PR_A } });
  m.pr.resumeView(m.cx);
  assert.equal(m.pr.url, null);
});

test("CARD NOW TEXT: an open card's pointer rests after 3 minutes with no move", () => {
  const m = fixture();
  m.pointer = { x: 50, y: 15 };
  m.open();
  m.advance(GUARD);
  const moved = m.summaries.hover.movedAt = Date.now() - 3 * 60 * 1000; // the fixture's timers run on its own clock
  m.advance(GUARD);
  assert.equal(m.summaries.hover.movedAt, moved);
  assert.equal(m.summaries.pointerRests(), true);
  m.pointer = { x: 51, y: 15 };
  m.advance(GUARD);
  assert.equal(m.summaries.pointerRests(), false);
  assert.equal(m.visible(), true);
});
