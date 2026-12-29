const assert = require("node:assert/strict");
const { integration } = require("../integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

function setup(launch = async () => ({ code: 0 }), provider = {}) {
  const overlays = [], executions = [], notifications = [], closed = [];
  let current = null;
  let now = 1000000, visible = [], live = [{ address: "t1" }];
  const sharedState = new Map();
  const statusFiles = new Map();
  const commands = [], closedPanes = [];
  let viewport = null;
  // Open in VS Code / Fork: the platform and the bundle ids mdfind finds (mdfind calls are counted, not in executions).
  let platform = "macos", bundles = ["com.microsoft.VSCode", "com.DanPristupov.Fork"], mdfinds = 0;
  let paneReads = 0;
  function element(arg) {
    const node = { children: [], rows: [], click: null, styles: {}, arg };
    const proxy = new Proxy(node, { get(target, key) {
      if (key === "node") return node;
      if (key === "children") return (list) => { node.rows.push(...list); return proxy; };
      if (key in target) return target[key];
      return (...args) => {
        if (key === "child") node.children.push(args[0]);
        if (key === "when" && args[0]) args[1](proxy);
        if (key === "on_click") node.click = args[0];
        if (key === "id") node.id = args[0];
        if (key === "tooltip") node.tooltipText = args[0];
        node.styles[key] = args;
        return proxy;
      };
    } });
    return proxy;
  }
  // RESPONSIVE MODES: the real helpers (responsive.js) run against these stubs; viewport() reads window.viewport_size.
  const win = Object.assign(() => ({ platform }), { viewport_size: () => viewport });
  const source = [path.join(__dirname, "../responsive.js"), path.join(__dirname, "../terminal-icon.js"), path.join(__dirname, "main.js")]
    .map((file) => fs.readFileSync(file, "utf8")).join("\n")
    .replace(/^import .*;.*\n/gm, "").replace("export default class", "class").replace(/^export /gm, "");
  const api = vm.runInNewContext(`${source}\n({AppLink, askTransfer, onCommand, pollTransfers, transferState, acknowledged, readLinks, readInstalled})`, {
    window: win, settings: () => ({ zoom: 1 }), layout: () => null, run: (name, args) => commands.push([name, args]),
    h_flex: element, beginSpinners() {}, spinner: element, SpinPool: class {}, home: () => "/home/u", console,
    branchOf: async (cwd) => `at ${cwd}`,
    closePane: (id) => closedPanes.push(id),
    View: class {}, ...integration("/repo/herdr", { provider }, "/repo/orchestrator"), div: element, svg: element, image: element, knownAgents: async () => [],
    props: () => current, closeOverlay: overlay => closed.push(overlay), theme: () => theme,
    openOverlay: data => overlays.push(data), exec: async (...args) => {
      if (args[0] === "mdfind") { mdfinds++; return { code: 0, stdout: bundles.some((b) => args[1][0].includes(`'${b}'`)) ? "/opt/apps/x.app\n" : "" }; }
      executions.push(args); return launch();
    },
    notify: data => notifications.push(data),
    readTextFile: async file => statusFiles.get(path.basename(file, ".json")) ?? null,
    panes: () => (paneReads++, visible), terminals: () => live,
    shared: key => sharedState.get(key), setShared: (key, value) => sharedState.set(key, value),
    Date: class extends Date { static now() { return now; } },
  });
  return { ...api, overlays, executions, notifications, closed, sharedState, commands, closedPanes,
    setViewport: value => { viewport = value; },
    setPlatform: value => { platform = value; },
    setBundles: value => { bundles = value; },
    mdfinds: () => mdfinds,
    paneReads: () => paneReads,
    setMode: mode => sharedState.set("herdr.responsive", { mode, short: false, region: "terminal" }),
    setProps: value => { current = value; },
    advance: milliseconds => { now += milliseconds; },
    setStatus: (status, address = "t1") => { statusFiles.set(address, JSON.stringify(status)); },
    setPanes: value => { visible = value; },
    setTerminals: value => { live = value; },
    start: () => {
      api.askTransfer(pane, "codex", true);
      return api.onCommand(overlays.at(-1).props.command.name.replace("app-link.", ""));
    },
  };
}

const theme = { accent: "#fff", working: "#aaa", blocked: "#bbb", dim: "#ccc" };
const pane = { terminal: "t1", app: "claude-code", cwd: "/repo/orchestrator", pane: "p1" };

test("busy and blocked source panes offer handoff", () => {
  for (const status of ["working", "blocked", "idle", "done", "error"]) {
    const api = setup();
    const pill = new api.AppLink().transferPill(theme, { ...pane, status });
    assert.equal(typeof pill.click, "function");
    pill.click({}, { stop_propagation() {} });
    assert.equal([...api.overlays[0].props.handoff.targets].join(","), "codex");
    api.askTransfer({ ...pane, status }, "codex", true);
    assert.match(api.overlays[1].props.detail, /stop this terminal/);
    assert.match(api.overlays[1].props.detail, /same tab in plan mode/);
  }
});

test("active handoff disables the pill and duplicate confirmation", () => {
  const api = setup();
  api.askTransfer(pane, "codex", true);
  const command = api.overlays[0].props.command.name.replace("app-link.", "");
  api.onCommand(command);
  api.onCommand(command);
  api.askTransfer(pane, "codex", true);
  assert.equal(api.executions.length, 1);
  assert.equal(api.overlays.length, 1);
  assert.equal(new api.AppLink().transferPill(theme, pane).click, null);
});

test("superseded confirmations cannot start transfers", () => {
  const api = setup();
  api.askTransfer(pane, "codex", true);
  const old = api.overlays[0].props.command.name.replace("app-link.", "");
  api.askTransfer(pane, "codex", true);
  api.onCommand(old);
  assert.equal(api.executions.length, 0);
});

test("application panes do not offer handoff", () => {
  const api = setup();
  assert.equal(new api.AppLink().transferPill(theme, { ...pane, app: null }), null);
});

test("launcher rejection and nonzero exit clear the running state", async () => {
  for (const launch of [async () => { throw Error("launcher unavailable"); }, async () => ({ code: 1, stderr: "launch failed" })]) {
    const api = setup(launch);
    await api.start();
    assert.equal(api.transferState("t1"), "failed");
    assert.equal(api.notifications.length, 1);
  }
});

test("missing startup progress times out and reports once", async () => {
  const api = setup();
  await api.start();
  api.advance(119000);
  await api.pollTransfers(["t1"]);
  assert.equal(api.transferState("t1"), "running");
  api.advance(2000);
  await api.pollTransfers(["t1"]);
  assert.equal(api.transferState("t1"), "failed");
  api.advance(2000);
  await api.pollTransfers(["t1"]);
  assert.equal(api.notifications.length, 1);
});

test("old attempt status cannot overwrite a new launch or hide a startup timeout", async () => {
  const api = setup();
  api.setStatus({ started: 990, updated: 999, step: "done" });
  await api.start();
  await api.pollTransfers(["t1"]);
  assert.equal(api.transferState("t1"), "running");
  api.advance(121000);
  await api.pollTransfers(["t1"]);
  assert.equal(api.transferState("t1"), "failed");
});

test("current progress acknowledges startup and later failure reaches the UI", async () => {
  const api = setup();
  await api.start();
  api.setStatus({ started: 1000.1, updated: 1001, step: "preflight" });
  await api.pollTransfers(["t1"]);
  api.advance(121000);
  await api.pollTransfers(["t1"]);
  assert.equal(api.transferState("t1"), "running");
  api.setStatus({ started: 1000.1, updated: 1121, step: "failed", message: "bad metadata" });
  api.advance(2000);
  await api.pollTransfers(["t1"]);
  assert.equal(api.transferState("t1"), "failed");
  assert.equal(api.notifications[0].body, "bad metadata");
});


test("failed handoff retains details and retries only after confirmation", async () => {
  const api = setup();
  api.setStatus({ started: 900, updated: 950, step: "failed", failed_step: "preflight", message: "Parent missing", to: "codex" });
  await api.pollTransfers(["t1"]);
  api.advance(120000);
  assert.equal(api.transferState("t1"), "failed");
  const pill = new api.AppLink().transferPill(theme, pane);
  pill.click({}, { stop_propagation() {} });
  assert.equal(api.executions.length, 0);
  assert.equal([...api.overlays[0].props.handoff.targets].join(","), "codex");
  api.askTransfer(pane, "codex", true);
  assert.match(api.overlays[1].props.title, /Retry handoff to Codex/);
  assert.match(api.overlays[1].props.detail, /during preflight: Parent missing/);
  const command = api.overlays[1].props.command.name.replace("app-link.", "");
  await api.onCommand(command);
  await api.onCommand(command);
  assert.equal(api.executions.length, 1);
  assert.equal(api.transferState("t1"), "running");
  api.advance(2000);
  await api.pollTransfers(["t1"]);
  assert.equal(api.transferState("t1"), "running");
});

test("legacy failure opens details and cancellation sends nothing", async () => {
  const api = setup();
  api.setStatus({ updated: 950, step: "failed", message: "Legacy error" });
  await api.pollTransfers(["t1"]);
  new api.AppLink().transferPill(theme, pane).click({}, { stop_propagation() {} });
  api.askTransfer(pane, "codex", true);
  assert.match(api.overlays[1].props.detail, /Legacy error/);
  api.advance(61000);
  await api.onCommand(api.overlays[1].props.command.name.replace("app-link.", ""));
  assert.equal(api.executions.length, 0);
});

test("a menu row closes the menu, then asks to confirm the handoff to that harness", () => {
  const api = setup();
  api.setPanes([pane]);
  api.setProps({ overlay: "o9", handoff: { address: "t1", targets: ["codex"] } });
  const view = new api.AppLink();
  view.init({}, { timer: { every() { throw new Error("the menu popup starts no timers"); } }, spawn() { throw new Error("no listener"); } });
  const menu = view.render();
  const codex = menu.rows.find((row) => row.id === "handoff-to-codex");
  codex.click({}, { stop_propagation() {} });
  assert.deepEqual(api.closed, ["o9"]);
  assert.match(api.overlays[0].props.title, /^Handoff to Codex/);
});

test("a handoff that failed after its target started is finished, not restarted", async () => {
  const api = setup();
  api.setStatus({ started: 900, updated: 950, step: "failed", failed_step: "plan", to: "codex", message: "Plan not verified", prompt: "/repo/herdr/.session/handoffs/t1-x/prompt.txt" });
  await api.pollTransfers(["t1"]);
  const codexPane = { ...pane, app: "codex" };
  const pill = new api.AppLink().transferPill(theme, codexPane);
  assert.match(pill.tooltipText, /Click to retry/);
  pill.click({}, { stop_propagation() {} });
  assert.match(api.overlays[0].props.title, /^Retry handoff to Codex/);
  assert.match(api.overlays[0].props.detail, /prompt\.txt/);
  await api.onCommand(api.overlays[0].props.command.name.replace("app-link.", ""));
  assert.deepEqual([...api.executions[0][1].slice(-3)], ["--terminal", "t1", "--retry"]);
});

test("retry identifies the original log and requires confirmation to resend", async () => {
  const api = setup();
  api.setStatus({ started: 900, updated: 950, step: "failed", failed_step: "continue", to: "codex",
    message: "timeout", delivery: "unknown", attempt_log: "/bundle/attempts.log", prompt: "/bundle/prompt.txt" });
  await api.pollTransfers(["t1"]);
  new api.AppLink().transferPill(theme, { ...pane, app: "codex" }).click({}, { stop_propagation() {} });
  const dialog = api.overlays[0].props;
  assert.match(dialog.title, /Resend continuation to Codex/);
  assert.match(dialog.detail, /attempts\.log/);
  assert.match(dialog.detail, /Delivery is uncertain/);
  assert.equal(api.executions.length, 0);
  await api.onCommand(dialog.command.name.replace("app-link.", ""));
  assert.deepEqual([...api.executions[0][1].slice(-4)], ["--terminal", "t1", "--retry", "--resend"]);
});

test("a start failure that left the shell shows the failed pill and finishes there", async () => {
  const api = setup();
  const shell = { ...pane, app: null, program: { shell: true, name: "zsh" } };
  assert.equal(new api.AppLink().transferPill(theme, shell), null, "no pill on a plain shell");
  api.setPanes([shell]);
  api.setStatus({ started: 900, updated: 950, step: "failed", failed_step: "start", to: "claude", message: "target harness did not start", prompt: "/repo/herdr/.session/handoffs/t1-x/prompt.txt" });
  await api.pollTransfers([]);
  const pill = new api.AppLink().transferPill(theme, shell);
  assert.match(pill.tooltipText, /Click to retry/);
  pill.click({}, { stop_propagation() {} });
  assert.match(api.overlays[0].props.title, /^Retry handoff to Claude/);
  assert.match(api.overlays[0].props.detail, /back at its shell/);
  await api.onCommand(api.overlays[0].props.command.name.replace("app-link.", ""));
  assert.deepEqual([...api.executions[0][1].slice(-3)], ["--terminal", "t1", "--retry"]);
  assert.equal(api.transferState("t1"), "running");
  assert.notEqual(new api.AppLink().transferPill(theme, shell), null, "the pill stays while the finish runs");
});

test("a shell still offers its saved retry after the launcher fails", async () => {
  const api = setup(async () => ({ code: 1, stderr: "wrapper unavailable" }));
  const shell = { ...pane, app: null, program: { shell: true } };
  api.setStatus({ started: 900, updated: 950, step: "failed", failed_step: "start", to: "claude",
    message: "shell busy", attempt_log: "/bundle/attempts.log", prompt: "/bundle/prompt.txt" });
  await api.pollTransfers(["t1"]);
  const clickRetry = () => new api.AppLink().transferPill(theme, shell).click({}, { stop_propagation() {} });
  clickRetry();
  await api.onCommand(api.overlays[0].props.command.name.replace("app-link.", ""));
  clickRetry();
  assert.match(api.overlays[1].props.title, /Retry handoff to Claude/);
  assert.match(api.overlays[1].props.detail, /attempts\.log/);
  assert.match(api.overlays[1].props.detail, /wrapper unavailable/);
});

test("a fresh start failure on a shell finishes with no prompt; a busy program hides the pill", async () => {
  const api = setup();
  const shell = { ...pane, app: null, program: { shell: true } };
  api.setStatus({ started: 900, updated: 950, step: "failed", failed_step: "start", to: "codex", fresh: true, message: "x" });
  await api.pollTransfers(["t1"]);
  new api.AppLink().transferPill(theme, shell).click({}, { stop_propagation() {} });
  assert.match(api.overlays[0].props.detail, /fresh start, no prompt/);
  await api.onCommand(api.overlays[0].props.command.name.replace("app-link.", ""));
  assert.deepEqual([...api.executions[0][1].slice(-3)], ["--terminal", "t1", "--retry"]);
  const other = setup();
  other.setStatus({ started: 900, updated: 950, step: "failed", failed_step: "start", to: "codex", prompt: "/p" });
  await other.pollTransfers(["t1"]);
  assert.equal(new other.AppLink().transferPill(theme, { ...pane, app: null, program: { shell: false, name: "node" } }), null);
});

test("a shell pane is probed once and other shell failures show no pill", async () => {
  const api = setup();
  const shell = { ...pane, app: null };
  api.setPanes([shell]);
  await api.pollTransfers([]);
  api.setStatus({ started: 900, updated: 950, step: "failed", failed_step: "plan", to: "claude", prompt: "/p" });
  api.advance(2000);
  await api.pollTransfers([]);
  assert.equal(api.transferState("t1"), null, "a shell without a known transfer is read only once");
  const fresh = setup();
  fresh.setPanes([shell]);
  fresh.setStatus({ started: 900, updated: 950, step: "failed", failed_step: "plan", to: "claude", prompt: "/p" });
  await fresh.pollTransfers([]);
  assert.equal(fresh.transferState("t1"), "failed");
  assert.equal(new fresh.AppLink().transferPill(theme, shell), null);
});

test("failed target startup requires acknowledgement before a new handoff", async () => {
  const api = setup();
  api.setStatus({ updated: 950, step: "failed", failed_step: "plan", to: "codex", message: "Plan not verified" });
  await api.pollTransfers(["t1"]);
  new api.AppLink().transferPill(theme, { ...pane, app: "codex" }).click({}, { stop_propagation() {} });
  assert.match(api.overlays[0].props.title, /Acknowledge failed handoff/);
  assert.match(api.overlays[0].props.detail, /Plan not verified/);
  await api.onCommand(api.overlays[0].props.command.name.replace("app-link.", ""));
  assert.equal(api.executions.length, 0);
  assert.equal(api.transferState("t1"), null);
  api.advance(2000);
  await api.pollTransfers(["t1"]);
  assert.equal(api.transferState("t1"), null);
  new api.AppLink().transferPill(theme, { ...pane, app: "codex" }).click({}, { stop_propagation() {} });
  assert.equal([...api.overlays[1].props.handoff.targets].join(","), "claude");
  api.askTransfer({ ...pane, app: "codex" }, "claude", true);
  assert.match(api.overlays[2].props.title, /^Handoff to Claude/);
  await api.onCommand(api.overlays[2].props.command.name.replace("app-link.", ""));
  assert.equal(api.executions[0][1].at(-1), "claude");
});

test("recovered reporting warning remains visible after completion", async () => {
  const api = setup();
  await api.start();
  const warning = "Explicit reports go to t3; native parent t0 is unchanged.";
  api.setStatus({ started: 1000.1, updated: 1001, step: "done", message: warning, warnings: [warning] });
  await api.pollTransfers(["t1"]);
  assert.equal(api.notifications[0].body, warning);
  assert.equal(new api.AppLink().transferPill(theme, pane).tooltipText, warning);
});


test("acknowledgement cannot dismiss a newer failure", async () => {
  const api = setup();
  api.setStatus({ started: 900, updated: 950, step: "failed", to: "codex", message: "First" });
  await api.pollTransfers(["t1"]);
  new api.AppLink().transferPill(theme, { ...pane, app: "codex" }).click({}, { stop_propagation() {} });
  const command = api.overlays[0].props.command.name.replace("app-link.", "");
  api.setStatus({ started: 1000, updated: 1001, step: "failed", to: "codex", message: "Second" });
  api.advance(2000);
  await api.pollTransfers(["t1"]);
  await api.onCommand(command);
  assert.equal(api.transferState("t1"), "failed");
  assert.equal(api.executions.length, 0);
});


test("shared polling discovers other panes and redraws each header", async () => {
  const api = setup();
  const other = { ...pane, terminal: "t2", pane: "p2" };
  api.setPanes([pane, other]);
  api.setStatus({ updated: 950, step: "failed", message: "Second pane failed" }, "t2");
  const first = new api.AppLink(), second = new api.AppLink();
  let firstDraws = 0, secondDraws = 0;
  const firstContext = { notify: () => firstDraws++ };
  const secondContext = { notify: () => secondDraws++ };
  first.readTransfer(firstContext, pane);
  await new Promise(resolve => setImmediate(resolve));
  second.readTransfer(secondContext, other);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.transferState("t2"), "failed");
  assert.equal(firstDraws, 1);
  assert.equal(secondDraws, 1);
  api.advance(2000);
  api.setStatus({ updated: 1001, step: "done" }, "t2");
  first.readTransfer(firstContext, pane);
  await new Promise(resolve => setImmediate(resolve));
  second.readTransfer(secondContext, other);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.transferState("t2"), null);
  assert.equal(secondDraws, 2);
});

test("acknowledgements retain hidden live terminals and release closed terminals", async () => {
  const api = setup();
  api.setStatus({ started: 900, updated: 950, step: "failed", to: "codex" });
  await api.pollTransfers(["t1"]);
  new api.AppLink().transferPill(theme, { ...pane, app: "codex" }).click({}, { stop_propagation() {} });
  await api.onCommand(api.overlays[0].props.command.name.replace("app-link.", ""));
  api.setPanes([]);
  api.advance(2000);
  await api.pollTransfers([]);
  assert.equal(api.acknowledged.size, 1);
  api.setTerminals([]);
  api.advance(2000);
  await api.pollTransfers([]);
  assert.equal(api.acknowledged.size, 0);
});

test("the auto-approve button turns plans off and on for its terminal only", () => {
  const api = setup();
  const view = new api.AppLink();
  let redraws = 0;
  const cx = { stop_propagation() {}, notify() { redraws++; } };
  let button = view.autoPlanButton(theme, pane);
  assert.equal(button.id, "ph-auto-plan-p1");
  assert.match(button.tooltipText, /for this terminal: on/);
  api.sharedState.set("herdr-plans.off", ["t9"]);
  button.click({}, cx);
  assert.deepEqual([...api.sharedState.get("herdr-plans.off")], ["t9", "t1"]);
  button = view.autoPlanButton(theme, pane);
  assert.match(button.tooltipText, /for this terminal: off/);
  button.click({}, cx);
  assert.deepEqual([...api.sharedState.get("herdr-plans.off")], ["t9"]);
  assert.equal(redraws, 2);
});

test("the auto-approve button is lit while on and dim while off", () => {
  const api = setup();
  const look = () => {
    const { styles } = new api.AppLink().autoPlanButton(theme, pane), over = [];
    styles.hover[0]({ bg: (color) => over.push(color) });
    return [styles.bg?.[0], styles.text_color[0], over[0]];
  };
  assert.deepEqual(look(), ["#fff1f", "#fff", "#fff33"]);
  api.sharedState.set("herdr-plans.off", ["t1"]);
  assert.deepEqual(look(), [undefined, "#ccc", "#ccc33"]);
  api.sharedState.set("herdr-plans.off", []);
  api.sharedState.set("herdr-plans.auto", false);
  assert.deepEqual(look(), [undefined, "#ccc", "#ccc33"]);
});

test("the header of an Orchestrator has the crown, others none", () => {
  const api = setup();
  const crowns = (cwd, program = { name: "Claude Code", agent: true }) =>
    svgs(header(api, 900, { cwd, program }).root).filter((a) => a.endsWith("/crown.svg")).length;
  assert.equal(crowns("/repo/orchestrator"), 1);
  assert.equal(crowns("/repo/orchestrator", { name: "zsh", shell: true }), 0);
  assert.equal(crowns("/repo/clone-1"), 0);
  api.setTerminals([{ address: "t1", state: "live" }, { address: "t2", state: "live", parent: "t1" }]);
  api.advance(1100);
  assert.equal(crowns("/repo/clone-1"), 1);
});

test("the auto-approve button says when the Spaces heading switch is off; shells get none", () => {
  const api = setup();
  api.sharedState.set("herdr-plans.auto", false);
  const view = new api.AppLink();
  assert.match(view.autoPlanButton(theme, pane).tooltipText, /off for every terminal/);
  assert.equal(view.autoPlanButton(theme, { ...pane, app: null }), null);
  assert.equal(view.autoPlanButton(theme, { ...pane, terminal: null }), null);
});

// RESPONSIVE MODES: the compact pane header (phone mode, or a header narrower than 420 px).
const walk = (el) => !el || typeof el !== "object" || !el.node ? [] : [el.node, ...el.node.children.flatMap(walk), ...el.node.rows.flatMap(walk)];
const byId = (root, id) => walk(root).find((n) => n.id === id);
const svgs = (root) => walk(root).map((n) => n.arg).filter((a) => typeof a === "string" && a.endsWith(".svg"));

function header(api, width, extra = {}) {
  const p = { ...pane, status: "idle", cwd: "/repo/clone-1", ...extra };
  api.setPanes([p]);
  api.setProps({ pane: "p1" });
  const view = new api.AppLink();
  view.hovered = true;
  if (width !== undefined) {
    const root = view.render();
    root.node.styles.on_size_change[0]({ width, height: 30 }, { notify() {} });
  }
  return { view, root: view.render(), p };
}

async function withApp(api) {
  await api.readLinks();
  return api;
}

const registry = { "app-links": [{ path: "/repo/clone-1", url: "http://localhost:5173" }, { path: "/repo/clone-2", url: null }] };

test("a wide header keeps the full name, URL, hover buttons and Handoff words", async () => {
  const api = await withApp(setup(undefined, registry));
  const { root } = header(api, 900);
  const name = walk(root).find((n) => n.styles.max_w && n.styles.font_medium && n.styles.truncate && !n.id);
  assert.equal(name.styles.max_w[0], 260);
  for (const id of ["ph-r-p1", "ph-d-p1", "ph-z-p1", "ph-x-p1"]) assert.ok(byId(root, id), id);
  assert.equal(byId(root, "ph-more-p1"), undefined);
  assert.ok(byId(root, "ph-url-p1").children.includes("localhost:5173"));
  assert.ok(byId(root, "ph-transfer-p1").children.includes("Handoff"));
});

test("a header under 420 px is compact: short name, one ⋯ button, truncated URL, Handoff icon", async () => {
  const api = await withApp(setup(undefined, registry));
  const { root } = header(api, 380);
  const name = walk(root).find((n) => n.styles.max_w && n.styles.font_medium && n.styles.truncate && !n.id);
  assert.equal(name.styles.max_w[0], 120);
  assert.ok(name.styles.min_w && !name.styles.flex_none, "the name shrinks before the buttons on its right are pushed out");
  for (const id of ["ph-r-p1", "ph-d-p1", "ph-z-p1", "ph-x-p1"]) assert.equal(byId(root, id), undefined, id);
  assert.ok(byId(root, "ph-more-p1"));
  const url = byId(root, "ph-url-p1");
  assert.equal(url.styles.max_w[0], 150);
  assert.ok(walk(root).some((n) => n.children.includes("localhost:5173") && n.styles.truncate));
  const pill = byId(root, "ph-transfer-p1");
  assert.ok(!pill.children.includes("Handoff"));
  assert.equal(pill.tooltipText, "Handoff");
  assert.ok(svgs(root).includes("mods/app-link/handoff.svg"));
  assert.ok(byId(root, "ph-auto-plan-p1"), "auto-approve stays");
});

test("under 300 px the URL pill is an icon with the host in its tooltip", async () => {
  const api = await withApp(setup(undefined, registry));
  const { root } = header(api, 280);
  const url = byId(root, "ph-url-p1");
  assert.ok(!url.children.includes("localhost:5173"));
  assert.match(url.tooltipText, /localhost:5173/);
  assert.ok(svgs(root).includes("mods/app-link/link.svg"));
});

test("phone mode makes every header compact; the size change redraws only across a threshold", async () => {
  const api = await withApp(setup(undefined, registry));
  api.setMode("phone");
  const { view, root } = header(api);
  assert.ok(byId(root, "ph-more-p1"));
  let draws = 0;
  const cx = { notify: () => draws++ };
  const resize = (width) => view.render().node.styles.on_size_change[0]({ width, height: 30 }, cx);
  resize(900); resize(880); resize(410); resize(400); resize(290);
  assert.equal(draws, 2);
  api.setMode("wide");
  assert.ok(byId(view.render(), "ph-more-p1"), "still under 300 px");
  resize(900);
  assert.equal(byId(view.render(), "ph-more-p1"), undefined);
});

test("the ⋯ menu lists split, zoom and close; a row closes the menu, then acts on its pane", async () => {
  const api = await withApp(setup(undefined, registry));
  api.setViewport({ width: 150, height: 600 });
  const { root } = header(api, 380);
  byId(root, "ph-more-p1").click({}, { stop_propagation() {} });
  const menu = api.overlays.at(-1);
  assert.equal(menu.kind, "popup");
  assert.equal(menu.width, 120, "fitted to the window");
  assert.equal(menu.props.paneMenu.pane, "p1");
  api.setProps({ overlay: "o3", paneMenu: { pane: "p1" } });
  const popup = new api.AppLink();
  popup.init({}, { timer: { every() { throw new Error("the menu popup starts no timers"); } }, spawn() { throw new Error("no listener"); } });
  const rows = popup.render().rows;
  assert.deepEqual(rows.map((r) => r.id), ["pane-menu-split-right", "pane-menu-split-down", "pane-menu-zoom", "pane-menu-close"]);
  rows[1].click({}, { stop_propagation() {} });
  assert.deepEqual(api.closed, ["o3"]);
  assert.deepEqual(JSON.parse(JSON.stringify(api.commands.at(-1))), ["pane.split", { direction: "down", pane: "p1" }]);
  rows[3].click({}, { stop_propagation() {} });
  assert.deepEqual([...api.closedPanes], ["p1"]);
});

test("confirm dialogs and the Handoff menu fit the window; no viewport keeps their sizes", () => {
  const api = setup();
  api.askTransfer(pane, "codex", true);
  assert.equal(api.overlays[0].width, 420);
  assert.equal(api.overlays[0].height, 190);
  api.setViewport({ width: 390, height: 160 });
  api.askTransfer(pane, "codex", true);
  assert.equal(api.overlays[1].width, 342, "390 less 24 px each side (DIALOG MARGIN)");
  assert.equal(api.overlays[1].height, 120, "at least 120 px");
  new api.AppLink().transferPill(theme, { ...pane, status: "idle" }).click({}, { stop_propagation() {} });
  assert.equal(api.overlays[2].width, 180);
});

test("app-links: a listed folder with no app gets Handoff but no URL; an unlisted folder or no provider gets neither", async () => {
  let api = await withApp(setup(undefined, registry));
  let { root } = header(api, 900, { cwd: "/repo/clone-2/src" });
  assert.equal(byId(root, "ph-url-p1"), undefined);
  assert.ok(byId(root, "ph-transfer-p1"));
  ({ root } = header(api, 900, { cwd: "/repo/other" }));
  assert.equal(byId(root, "ph-url-p1"), undefined);
  assert.equal(byId(root, "ph-transfer-p1"), undefined);
  api = await withApp(setup());
  ({ root } = header(api, 900));
  assert.equal(byId(root, "ph-url-p1"), undefined);
  assert.equal(byId(root, "ph-transfer-p1"), undefined);
  ({ root } = header(api, 900, { cwd: "/repo/orchestrator" }));
  assert.ok(byId(root, "ph-transfer-p1"));
});

test("VS Code and Fork sit left of the auto-approve button, with no branch read needed; shells too; none remote", async () => {
  const api = await withApp(setup(undefined, registry));
  await api.readInstalled();
  for (const width of [900, 380]) {
    const { root } = header(api, width);
    const ids = root.node.children.map((c) => c?.node?.id);
    const [code, fork, auto] = ["ph-vscode-p1", "ph-fork-p1", "ph-auto-plan-p1"].map((id) => ids.indexOf(id));
    assert.ok(code >= 0 && code + 1 === fork && fork + 1 === auto, `order at ${width} px: ${ids}`);
    assert.ok(ids.indexOf(width > 420 ? "ph-x-p1" : "ph-more-p1") < code, `hover buttons first at ${width} px`);
    assert.equal(ids.indexOf("ph-transfer-p1"), auto + 1, `Handoff last at ${width} px`);
    assert.equal(byId(root, "ph-vscode-p1").tooltipText, "Open in VS Code");
    assert.equal(byId(root, "ph-fork-p1").tooltipText, "Open in Fork");
    assert.ok(walk(root).some((n) => n.arg === "mods/git-graph/vscode.svg"));
    assert.ok(walk(root).some((n) => n.arg === "mods/git-graph/icons/fork.svg"));
  }
  let { root } = header(api, 900);
  assert.ok(byId(root, "ph-vscode-p1") && byId(root, "ph-fork-p1"), "both before any branch read");
  ({ root } = header(api, 900, { app: null }));
  assert.ok(byId(root, "ph-vscode-p1") && byId(root, "ph-fork-p1"), "shell panes too");
  assert.equal(byId(root, "ph-auto-plan-p1"), undefined);
  ({ root } = header(api, 900, { terminal: "m1/t1" }));
  assert.equal(byId(root, "ph-vscode-p1") ?? byId(root, "ph-fork-p1"), undefined, "remote terminal");
  ({ root } = header(api, 900, { cwd: null }));
  assert.equal(byId(root, "ph-vscode-p1") ?? byId(root, "ph-fork-p1"), undefined, "no folder");
});

test("a click opens the repo root (else the folder) in VS Code / Fork without focusing the pane", async () => {
  const replies = [{ code: 0, stdout: "/repo/clone-1\n" }, { code: 0 }, { code: 128, stdout: "" }, { code: 1, stderr: "no app" }];
  const api = setup(async () => replies.shift());
  await api.readInstalled();
  const view = new api.AppLink();
  const p = { ...pane, cwd: "/repo/clone-1/src" };
  let stops = 0;
  const cx = { stop_propagation() { stops++; } };
  for (const app of ["vscode", "fork"]) {
    const button = view.openButton(theme, p, app);
    assert.equal(button.styles.on_mouse_down[0], "left");
    button.styles.on_mouse_down[1]({}, cx);
    button.click({}, cx);
    await new Promise((r) => setImmediate(r));
  }
  assert.deepEqual(JSON.parse(JSON.stringify(api.executions)), [
    ["git", ["-C", "/repo/clone-1/src", "rev-parse", "--show-toplevel"]],
    ["open", ["-b", "com.microsoft.VSCode", "/repo/clone-1"]],
    ["git", ["-C", "/repo/clone-1/src", "rev-parse", "--show-toplevel"]],
    ["open", ["-b", "com.DanPristupov.Fork", "/repo/clone-1/src"]],
  ]);
  assert.equal(stops, 4, "press and click both stop at the button (no pane focus)");
  assert.deepEqual(api.notifications.map((n) => n.title), ["Open in Fork failed"]);
});

test("a failed git or open call opens the folder or says it failed", async () => {
  let calls = 0;
  const api = setup(async () => { calls++; if (calls === 1) throw new Error("no git"); if (calls === 4) throw new Error("no open"); return { code: 0 }; });
  await api.readInstalled();
  const view = new api.AppLink();
  const p = { ...pane, cwd: "/repo/plain" };
  const cx = { stop_propagation() {} };
  view.openButton(theme, p, "vscode").click({}, cx);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(JSON.parse(JSON.stringify(api.executions.at(-1))), ["open", ["-b", "com.microsoft.VSCode", "/repo/plain"]]);
  assert.equal(api.notifications.length, 0);
  view.openButton(theme, p, "vscode").click({}, cx);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(api.notifications.map((n) => [n.title, n.body]), [["Open in VS Code failed", "no open"]]);
});

test("only installed apps get a button (mdfind by bundle id, once); none and no mdfind off macOS", async () => {
  const shown = async (bundles, platform = "macos") => {
    const api = await withApp(setup(undefined, registry));
    api.setBundles(bundles);
    api.setPlatform(platform);
    await api.readInstalled();
    await api.readInstalled();
    const { root } = header(api, 900);
    return { ids: ["ph-vscode-p1", "ph-fork-p1"].filter((id) => byId(root, id)), mdfinds: api.mdfinds() };
  };
  assert.deepEqual(await shown(["com.microsoft.VSCode"]), { ids: ["ph-vscode-p1"], mdfinds: 2 });
  assert.deepEqual(await shown(["com.DanPristupov.Fork"]), { ids: ["ph-fork-p1"], mdfinds: 2 });
  assert.deepEqual(await shown([]), { ids: [], mdfinds: 2 });
  const early = setup();
  early.setPlatform(undefined);
  assert.equal(early.readInstalled(), null, "no platform yet: nothing read, nothing kept");
  early.setPlatform("macos");
  await early.readInstalled();
  assert.equal(early.mdfinds(), 2, "read once the platform is known");
  for (const platform of ["linux", "windows"]) {
    assert.deepEqual(await shown(["com.microsoft.VSCode", "com.DanPristupov.Fork"], platform), { ids: [], mdfinds: 0 });
  }
});

function headers(api, panesOf) {
  api.setPanes(panesOf);
  return panesOf.map((p) => {
    const view = new api.AppLink(), h = { view, draws: 0 };
    const cx = { notify: () => h.draws++, spawn() {}, timer: { every: (ms, fn) => { if (ms === 2000) h.timer = () => fn(cx); } } };
    h.tick = () => { api.setProps({ pane: p.pane }); h.timer(); };
    api.setProps({ pane: p.pane });
    view.init({}, cx);
    return h;
  });
}
const settled = () => new Promise((r) => setTimeout(r, 5));

test("a header's timer follows its own pane and redraws only on a change", async () => {
  const api = setup();
  const list = ["p1", "p2", "p3"].map((id, i) => ({ ...pane, pane: id, terminal: `t${i + 1}`, cwd: "/repo/a" }));
  const all = headers(api, list);
  await settled();
  for (const h of all) h.tick();
  await settled();
  const before = all.map((h) => h.draws);
  api.advance(2000);
  api.setPanes(list.map((p) => (p.pane === "p2" ? { ...p, cwd: "/repo/b" } : p)));
  for (const h of all) h.tick();
  await settled();
  assert.deepEqual(all.map((h) => h.view.branch), ["⎇ at /repo/a", "⎇ at /repo/b", "⎇ at /repo/a"]);
  assert.deepEqual(all.map((h, i) => h.draws - before[i]), [0, 1, 0]);
});

test("a clock set back does not hold an old folder", async () => {
  const api = setup();
  const [h] = headers(api, [{ ...pane, cwd: "/repo/a" }]);
  h.tick();
  await settled();
  api.advance(-3600000);
  api.setPanes([{ ...pane, cwd: "/repo/b" }]);
  h.tick();
  await settled();
  assert.equal(h.view.branch, "⎇ at /repo/b");
});

test("the headers' timers share one read of the panes; a new header and every draw read their own", () => {
  const api = setup();
  const all = headers(api, ["p1", "p2", "p3", "p4"].map((id) => ({ ...pane, pane: id, terminal: id })));
  const reads = (fn) => { const before = api.paneReads(); fn(); return api.paneReads() - before; };
  assert.equal(api.paneReads(), 4);
  api.advance(2000);
  assert.equal(reads(() => { for (const h of all) { h.tick(); api.advance(120); } }), 1);
  api.advance(140);
  assert.equal(reads(() => all[0].tick()), 1);
  assert.equal(reads(() => { for (const h of all) h.view.render(); }), 4);
});

test("a draw shows the pane as it is now, also right after a timer read it", () => {
  const api = setup();
  const [h] = headers(api, [{ ...pane, title: "one" }]);
  h.tick();
  api.setPanes([{ ...pane, title: "two" }]);
  const root = h.view.render();
  assert.ok(walk(root).some((n) => n.children.includes("two")));
});

test("a header asks for the installed apps on each tick until the platform is known, then redraws once", async () => {
  const api = setup();
  api.setPlatform(undefined);
  const view = new api.AppLink();
  let draws = 0;
  const cx = { notify() { draws++; } };
  view.readApps(cx);
  assert.equal(view.appsRead, undefined);
  api.setPlatform("macos");
  view.readApps(cx);
  view.readApps(cx);
  await new Promise((r) => setImmediate(r));
  assert.equal(view.appsRead, true);
  assert.equal(api.mdfinds(), 2);
  assert.equal(draws, 1);
});
