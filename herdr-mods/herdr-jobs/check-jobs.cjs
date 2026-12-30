const assert = require("node:assert/strict");
const { integration } = require("../integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

function element() {
  const value = { children: [], handlers: {}, id: null, styles: {} };
  const proxy = new Proxy(value, { get(object, key) {
    if (key === "raw") return object;
    if (key in object && key !== "id" && key !== "children") return object[key];
    return (...args) => {
      if (["text_color", "border_color", "bg"].includes(key) && typeof args[0] !== "string") throw new Error(`Missing theme color: ${key}`);
      if (key === "id") object.id = args[0];
      else if (key === "children") object.children.push(...args[0]);
      else if (["child", "content", "trigger", "decrement_button", "increment_button"].includes(key)) object.children.push(args[0]);
      else if (key === "when" && args[0]) args[1](proxy);
      else if (key.startsWith("on_")) object.handlers[key] = args[0];
      else object.styles[key] = args;
      return proxy;
    };
  }});
  return proxy;
}

function input() {
  let value = "";
  return { set_value(v) { value = v; }, value() { return value; }, on() {}, set_soft_wrap() {}, set_auto_grow() {} };
}

function fixture() {
  const values = {};
  const calls = [];
  const tree = { id: "root", children: [{ id: "jobs", content: { mod: "herdr-jobs" } }] };
  const context = vm.createContext({ console, Date, JSON, Error, View: class {}, div: element, svg: element, v_flex: element, h_flex: element,
    InputState: { new: input }, TextareaState: { new: input }, Input: { new: element }, Textarea: { new: element },
    NumberInput: { new: element }, Popover: { new: id => element().id(id) }, Switch: { new: id => element().id(id) }, Toggle: { new: id => element().id(id) },
    theme: () => Object.fromEntries(["background", "surface", "raised", "hover", "foreground", "muted", "dim", "border", "accent", "ansi1",
      "accent_foreground", "solid", "solid_foreground", "popover", "selected", "input"].map(key => [key, "#abcdef"])), shared: k => values[k], setShared: (k, v) => { values[k] = v; }, props: () => null,
    layout: () => tree, run: (name, args) => calls.push([name, args]), openOverlay: (spec) => calls.push(["openOverlay", spec]), closeOverlay() {},
    settings: () => ({ zoom: 1 }), window: Object.assign(() => null, { viewport_size: () => values.viewport ?? null }),
    ...integration("/repo"), exec: async () => ({ code: 0, stdout: "{}" }) });
  // RESPONSIVE MODES: the real helpers (responsive.js) share the context; values["herdr.responsive"] picks the mode.
  for (const file of ["../responsive.js", "../terminal-icon.js", "controls.js", "form.js", "main.js"]) {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import .*;$/gm, "")
      .replace(/export default class /g, "class ").replace(/export /g, "");
    vm.runInContext(source, context);
  }
  vm.runInContext("globalThis.Form = JobForm; globalThis.Panel = Jobs; globalThis.TICK_MS = TICK_MS", context);
  return { context, values, calls, tree };
}

function byId(node, id) {
  const raw = node?.raw ?? node;
  if (raw?.id === id) return raw;
  for (const child of raw?.children ?? []) { const found = byId(child, id); if (found) return found; }
  return null;
}

function containsText(node, text) {
  return node === text || (node?.raw?.children ?? []).some(child => containsText(child, text));
}

const cx = { notify() {}, stop_propagation() {} };

const models = { claude: [{ id: "model-a", name: "Model A", efforts: ["", "configured"] }], codex: [{ id: "model-b", name: "Model B", efforts: [""] }] };

function removalFixture() {
  const { context, values } = fixture();
  const jobs = ["alpha", "beta"].map(id => ({ id, name: `Daily ${id}`, prompt: "Check", harness: "claude", model: "model-a", effort: "",
    permission: "normal", enabled: true, timeout: 0, timing: { kind: "daily", time: "09:00", zone: "UTC" }, next: [], runtime: {} }));
  const data = { revision: 1, zone: "UTC", models, jobs };
  values["herdr-jobs.data"] = data;
  const panel = new context.Panel();
  panel.init(null, { spawn() {} });
  panel.filter.set_value("daily");
  const requests = [];
  context.exec = async (_python, [_script, ...args]) => {
    if (args[0] === "zones") return { code: 0, stdout: '["UTC"]' };
    requests.push(args);
    assert.equal(args[0], "delete");
    return { code: 0, stdout: JSON.stringify({ ...data, revision: 2, jobs: jobs.filter(job => job.id !== args[2]) }) };
  };
  let pending;
  const events = { notify() {}, stop_propagation() {}, spawn(fn) { pending = fn(events); }, timer: { after() {} } };
  const click = id => byId(panel.render(), id).handlers.on_click(null, events);
  return { context, panel, values, jobs, requests, click, events, settled: () => pending };
}

test("a card click opens its edit form; Run now on the card does not", async () => {
  const { context, panel, jobs, click, settled } = removalFixture();
  const calls = [];
  context.exec = async (_python, [_script, ...args]) => {
    calls.push(args);
    return { code: 0, stdout: JSON.stringify(args[0] === "zones" ? ["UTC"] : { revision: 1, zone: "UTC", models, jobs }) };
  };
  click("job-run-beta");
  await settled();
  assert.equal(panel.form, null);
  assert.deepEqual(calls, [["run", "--id", "beta"]]);
  click("job-beta");
  assert.equal(panel.form.original.id, "beta");
  assert.ok(containsText(panel.render(), "Edit job"));
  assert.ok(byId(panel.render(), "job-run-beta"));
  assert.equal(byId(panel.render(), "refresh-context"), null);
  assert.equal(byId(panel.render(), "show-live"), null);
  click("remove-beta");
  assert.ok(byId(panel.render(), "remove-confirm-beta"));
  click("job-run-beta");
  await settled();
  assert.equal(byId(panel.render(), "remove-confirm-beta"), null);
  assert.equal(panel.form.original.id, "beta");
  assert.deepEqual(calls.filter(([name]) => name === "run"), [["run", "--id", "beta"], ["run", "--id", "beta"]]);
});

test("a card names the active run, else the missed window, else the last run, however long the history", async () => {
  const { context, panel, values } = removalFixture();
  const controller = new context.Panel();
  const run = (id, status) => ({ id, at: 1, status });
  const old = Array.from({ length: 30 }, (_, i) => run(`r${i}`, "failed"));
  const text = async (runtime) => {
    const data = JSON.parse(JSON.stringify(values["herdr-jobs.data"]));
    data.jobs[1].runtime = runtime;
    context.exec = async () => ({ code: 0, stdout: JSON.stringify(data) });
    let job;
    controller.refresh({ notify() {}, spawn(fn) { job = fn({ notify() {} }); } });
    await job;
    return byId(panel.render(), "job-beta").children[1].raw.children[0];
  };
  assert.equal(await text({ history: [...old, run("last", "completed")] }), "Enabled · Last run: Completed");
  assert.equal(await text({ active: "now", history: [run("now", "working"), ...old, run("last", "skipped")] }), "Enabled · Running");
  assert.equal(await text({ active: "gone", history: old }), "Enabled · Last run: Failed");
  assert.match(await text({ pending: 900, history: old }), /^Enabled · Missed window: 1\/1\/1970, 12:15:00\sAM$/);
  assert.equal(await text({ history: [] }), "Enabled · Never run");
  assert.equal(await text({}), "Enabled · Never run");
});

test("Run all and Skip all decide one missed window after the other; an error stops there and stores nothing", async () => {
  for (const [button, action] of [["run-all", "accept"], ["skip-all", "skip"]]) {
    const { context, panel, values, jobs, click, events, settled } = removalFixture();
    for (const job of jobs) job.runtime.pending = 900;
    jobs.push({ ...jobs[0], id: "gamma", runtime: {} });
    panel.mode = "missed";
    const before = values["herdr-jobs.data"], calls = [];
    const answer = JSON.stringify({ ...before, jobs: jobs.map(job => ({ ...job, runtime: {} })) });
    let refused = "beta";
    context.exec = async (_python, [_script, ...args]) => {
      calls.push(args);
      return args[2] === refused ? { code: 1, stdout: '{"error":"Job already has an active run"}' } : { code: 0, stdout: answer };
    };
    const both = [[action, "--id", "alpha"], [action, "--id", "beta"]];
    const press = byId(panel.render(), button).handlers.on_click;
    press(null, events);
    press(null, events);
    await settled();
    assert.deepEqual(calls, both);
    assert.ok(containsText(panel.render(), "Error: Job already has an active run"));
    assert.equal(values["herdr-jobs.data"], before);
    refused = null;
    calls.length = 0;
    click(button);
    await settled();
    assert.deepEqual(calls, both);
    assert.equal(containsText(panel.render(), "Error: Job already has an active run"), false);
    assert.equal(byId(panel.render(), "job-accept-alpha"), null);
    assert.equal(byId(panel.render(), button).handlers.on_click, undefined, "nothing left to decide");
  }
});

test("Save sends the form, shows the new list and closes the form; a refused save keeps the form", async () => {
  const { context, panel, values, jobs, click, events, settled } = removalFixture();
  let draws = 0;
  click("job-beta");
  await settled();
  panel.form.inputs.name.set_value("Renamed");
  panel.preview = [1000];
  events.notify = () => { draws++; };
  const before = values["herdr-jobs.data"], calls = [];
  const list = JSON.stringify({ ...before, revision: 2, jobs: [jobs[0], { ...jobs[1], name: "Renamed" }] });
  let refused = true;
  context.exec = async (_python, [_script, ...args]) => {
    calls.push(args);
    if (refused) return { code: 1, stdout: '{"error":"Jobs changed. Reload before saving."}' };
    return { code: 0, stdout: args[0] === "save" ? '{"id":"beta"}' : list };
  };
  click("save");
  await settled();
  assert.equal(panel.form.inputs.name.value(), "Renamed");
  assert.ok(containsText(panel.render(), "Error: Jobs changed. Reload before saving."));
  assert.equal(draws, 1);
  assert.equal(values["herdr-jobs.data"], before);
  refused = false;
  calls.length = 0;
  click("save");
  await settled();
  assert.deepEqual(calls.map(([name]) => name), ["save", "list"]);
  const sent = JSON.parse(calls[0][2]);
  assert.deepEqual([calls[0][1], sent.id, sent.name, sent.revision], ["--data", "beta", "Renamed", 1]);
  assert.equal(panel.form, null);
  assert.equal(containsText(panel.render(), "Error: Jobs changed. Reload before saving."), false);
  panel.filter.set_value("");
  assert.ok(containsText(byId(panel.render(), "job-beta").children[0], "Renamed"));
});

test("a missed window shows Run and Skip on the card", () => {
  const { panel, jobs } = removalFixture();
  jobs[1].runtime.pending = 900;
  const list = panel.render();
  assert.ok(byId(list, "job-accept-beta"));
  assert.ok(byId(list, "job-skip-beta"));
  assert.equal(byId(list, "job-run-beta"), null);
  assert.ok(byId(list, "job-run-alpha"));
});

test("the form footer offers Run / Skip instead of Run now while a missed window waits", () => {
  const { panel, jobs, click } = removalFixture();
  jobs[1].runtime.pending = 900;
  click("job-beta");
  const form = panel.render();
  assert.ok(byId(form, "job-accept-beta"));
  assert.ok(byId(form, "job-skip-beta"));
  assert.equal(byId(form, "job-run-beta"), null);
});

test("remove from the edit form confirms the named job and keeps the search filter", async () => {
  const { panel, values, requests, click, events, settled } = removalFixture();
  const list = panel.render();
  assert.equal(containsText(list, "⋯"), false);
  assert.equal(containsText(list, "Remove job"), false);
  click("job-beta");
  click("remove-beta");
  assert.ok(byId(panel.render(), "remove-confirm-beta"));
  assert.ok(containsText(panel.render(), "Remove “Daily beta” and its run history?"));
  assert.equal(byId(panel.render(), "remove-confirm-alpha"), null);
  click("remove-cancel-beta");
  assert.deepEqual(requests, []);
  assert.equal(byId(panel.render(), "remove-confirm-beta"), null);
  click("remove-beta");
  const confirm = byId(panel.render(), "remove-confirm-beta").handlers.on_click;
  confirm(null, events);
  confirm(null, events);
  await settled();
  assert.deepEqual(requests, [["delete", "--id", "beta"]]);
  assert.equal(panel.form, null);
  assert.ok(byId(panel.render(), "job-alpha"));
  assert.equal(byId(panel.render(), "job-beta"), null);
  assert.equal(panel.filter.value(), "daily");
});

test("remove from the edit form respects active runs and reports backend errors", async () => {
  const { context, panel, jobs, click, settled } = removalFixture();
  click("job-beta");
  jobs[1].runtime.active = "run-1";
  assert.equal(byId(panel.render(), "remove-beta").handlers.on_click, undefined);
  delete jobs[1].runtime.active;
  click("remove-beta");
  jobs[1].runtime.active = "run-2";
  assert.equal(byId(panel.render(), "remove-confirm-beta").handlers.on_click, undefined);
  delete jobs[1].runtime.active;
  context.exec = async () => ({ code: 1, stdout: '{"error":"Stop the active job first"}' });
  click("remove-confirm-beta");
  await settled();
  assert.match(panel.error, /Stop the active job first/);
  assert.ok(byId(panel.render(), "remove-cancel-beta"));
});

test("a check stores its answer only when it differs, its time included, and asks for no redraw of its own", async () => {
  const { context, values } = removalFixture();
  const controller = new context.Panel(), writes = [], set = context.setShared, before = JSON.stringify(values["herdr-jobs.data"]);
  context.setShared = (key, value) => { writes.push(key); set(key, value); };
  const check = async (checked) => {
    context.exec = async () => ({ code: 0, stdout: JSON.stringify({ ...JSON.parse(before), checked }) });
    let job;
    controller.refresh({ spawn(fn) { job = fn({ notify() { throw new Error("redrawn"); } }); } });
    await job;
    return [values["herdr-jobs.data"].checked, writes.splice(0)];
  };
  assert.deepEqual(await check(undefined), [undefined, []]);
  assert.deepEqual(await check(10), [10, ["herdr-jobs.data"]]);
  assert.deepEqual(await check(10), [10, []]);
  assert.deepEqual(await check(20), [20, ["herdr-jobs.data"]]);
});

test("a delayed poll cannot restore a removed job", async () => {
  const { context, panel, values, click, events, settled } = removalFixture();
  const before = JSON.stringify(values["herdr-jobs.data"]);
  const controller = new context.Panel();
  controller.lastTick = Date.now();
  let finishPoll;
  const remove = context.exec;
  context.exec = async (_python, args) => args[1] === "poll"
    ? new Promise(resolve => { finishPoll = resolve; })
    : remove(_python, args);
  controller.refresh(events);
  const poll = settled();
  click("job-beta");
  click("remove-beta");
  click("remove-confirm-beta");
  await settled();
  finishPoll({ code: 0, stdout: before });
  await poll;
  assert.equal(byId(panel.render(), "job-beta"), null);
});

test("the controller ticks at most once per TICK_MS and polls in between (NO OS BACKGROUND JOBS)", async () => {
  const { context, values } = removalFixture();
  const controller = new context.Panel();
  const actions = [];
  context.exec = async (_python, args, opts) => { actions.push(args[1] + (opts?.timeout ? `@${opts.timeout}` : "")); return { code: 0, stdout: JSON.stringify(values["herdr-jobs.data"]) }; };
  const step = async () => { let job; controller.refresh({ notify() {}, spawn(fn) { job = fn({ notify() {} }); } }); await job; };
  await step();
  await step();
  controller.lastTick = Date.now() - context.TICK_MS;
  await step();
  await step();
  assert.deepEqual(actions, ["tick@180000", "poll", "tick@180000", "poll"]);
});

test("MOD MEMORY GUARD: a replaced script engine never asks again for a missed job the user closed; an app start does", async () => {
  for (const [started, opened] of [[true, 1], [false, 0]]) {
    const { context, values } = removalFixture();
    const controller = new context.Panel(), overlays = [];
    const data = { revision: 9, jobs: [{ id: "j", runtime: { pending: 1 } }] };
    values["herdr-jobs.prompt"] = true;
    Object.assign(context, { openOverlay: (spec) => overlays.push(spec), fitDialog: () => ({}), exec: async () => ({ code: 0, stdout: JSON.stringify({ ...data, app_started: started }) }) });
    const answer = context.exec, actions = [];
    const step = async () => { let job; controller.refresh({ notify() {}, spawn(fn) { job = fn({ notify() {} }); } }); await job; };
    controller.starting = true;
    context.exec = async (_python, args) => { actions.push(args[1]); return { code: 1, stdout: JSON.stringify({ error: "Resource temporarily unavailable" }) }; };
    await step();
    assert.deepEqual([overlays.length, values["herdr-jobs.prompt"]], [0, true]);
    context.exec = async (_python, args) => { actions.push(args[1]); return answer(); };
    await step();
    await step();
    assert.deepEqual(actions, ["bootstrap", "bootstrap", "poll"]);
    assert.equal(overlays.length, opened);
    assert.equal(values["herdr-jobs.prompt"], true);
    assert.deepEqual(JSON.parse(JSON.stringify(values["herdr-jobs.data"])), data);
  }
});

test("a delayed removal response preserves a newer jobs list", async () => {
  const { context, values, jobs, click, settled } = removalFixture();
  let finishRemoval;
  context.exec = () => new Promise(resolve => { finishRemoval = resolve; });
  click("job-beta");
  click("remove-beta");
  click("remove-confirm-beta");
  const newer = { revision: 3, jobs: [{ ...jobs[0], name: "Updated" }] };
  values["herdr-jobs.data"] = newer;
  finishRemoval({ code: 0, stdout: JSON.stringify({ revision: 2, jobs: [jobs[0]] }) });
  await settled();
  assert.equal(values["herdr-jobs.data"], newer);
});

test("the form has no folder and no conversation option", () => {
  const { context } = fixture();
  const form = new context.Form({ zone: "UTC", revision: 4, models }, null, () => {});
  assert.equal(byId(form.render(context.theme()), "fresh-false"), null);
  const payload = form.payload();
  assert.deepEqual(["folder" in payload, "fresh" in payload, payload.enabled], [false, false, true]);
  assert.equal(payload.revision, 4);
  assert.equal(payload.effort, "");
  assert.equal(payload.model, "");
  assert.equal(payload.timing.kind, "daily");
  assert.equal(payload.timing.time, "09:00");
});

test("frequency edits discard fields from other frequency types", () => {
  const { context } = fixture();
  const form = new context.Form({ zone: "UTC", revision: 0, models }, null, () => {});
  form.spec.kind = "cron";
  form.inputs.cron.set_value("*/5 * * * *");
  assert.deepEqual(JSON.parse(JSON.stringify(form.payload().timing)), { kind: "cron", zone: "UTC", cron: "*/5 * * * *" });
});

test("empty props can initialize and render in the native mod checker", () => {
  const { context } = fixture();
  const panel = new context.Panel();
  panel.init(null, { spawn() {} });
  assert.doesNotThrow(() => panel.render());
});

test("list, form and missed-window modes render", () => {
  const { context, values } = fixture();
  const job = { id: "job", name: "Job", folder: "/repo", prompt: "Inspect", model: "model-a", effort: "configured", enabled: true,
    harness: "claude", timing: { zone: "UTC", kind: "daily", time: "09:00" }, next: [1000], runtime: { pending: 900, history: [{ id: "run", at: 500, status: "completed" }] } };
  const data = { models, zone: "UTC", revision: 0, jobs: [job] };
  values["herdr-jobs.data"] = data;
  const panel = new context.Panel(); panel.init(null, { spawn() {} });
  assert.doesNotThrow(() => panel.render());
  panel.form = new context.Form(data, job, () => {});
  assert.doesNotThrow(() => panel.render());
  panel.mode = "missed";
  assert.doesNotThrow(() => panel.render());
});

test("the form has no fallback (NO AUTO HARNESS SWITCH)", () => {
  const { context } = fixture();
  const form = new context.Form({ zone: "UTC", revision: 0, models }, null, () => {});
  assert.equal("fallback" in form.payload(), false);
  assert.equal(byId(form.render(context.theme()), "form-fallback"), null);
});

test("dropdown, segmented controls and weekday chips update the payload", () => {
  const { context } = fixture();
  let changes = 0;
  const form = new context.Form({ zone: "UTC", revision: 0, models }, null, () => { changes += 1; });
  const t = context.theme();
  assert.equal(byId(form.render(t), "primary-model-option-model-a"), null);
  form.openMenu = "primary-model";
  byId(form.render(t), "primary-model-option-model-a").handlers.on_click(null, cx);
  assert.equal(form.openMenu, null);
  byId(form.render(t), "primary-effort-configured").handlers.on_click(null, cx);
  byId(form.render(t), "frequency-weekly").handlers.on_click(null, cx);
  byId(form.render(t), "weekdays-6").handlers.on_change(true, cx);
  byId(form.render(t), "weekdays-1").handlers.on_change(false, cx);
  const payload = JSON.parse(JSON.stringify(form.payload()));
  assert.equal(payload.model, "model-a");
  assert.equal(payload.effort, "configured");
  assert.deepEqual(payload.timing.weekdays, [2, 3, 4, 5, 6]);
  assert.equal(changes, 5);
});

test("an open form takes the refreshed model catalog: its efforts and the save revision", () => {
  const { context, values } = fixture();
  const job = { id: "job", name: "Job", prompt: "x", harness: "claude", model: "model-a", effort: "", enabled: true,
    timing: { kind: "daily", zone: "UTC", time: "09:00" }, next: [], runtime: {} };
  const stale = { revision: 3, zone: "UTC", jobs: [job], models: { claude: [{ id: "model-a", name: "Model A", efforts: [""] }], codex: [] } };
  values["herdr-jobs.data"] = stale;
  const panel = new context.Panel(); panel.init(null, { spawn() {} });
  panel.form = new context.Form(stale, job, () => {});
  assert.equal(byId(panel.render(), "primary-effort-configured"), null);
  values["herdr-jobs.data"] = { ...stale, revision: 4, models };
  byId(panel.render(), "primary-effort-configured").handlers.on_click(null, cx);
  const payload = JSON.parse(JSON.stringify(panel.form.payload()));
  assert.equal(payload.effort, "configured");
  assert.equal(payload.revision, 3);
});

test("custom model keeps a typed effort", () => {
  const { context } = fixture();
  const job = { name: "Job", folder: "/repo", prompt: "x", harness: "claude", model: "vendor/custom-1", effort: "turbo", enabled: true,
    timing: { kind: "once", zone: "UTC", at: "2026-12-01T10:00" } };
  const form = new context.Form({ zone: "UTC", revision: 2, models }, job, () => {});
  const payload = JSON.parse(JSON.stringify(form.payload()));
  assert.equal(form.custom, true);
  assert.equal(payload.effort, "turbo");
  assert.equal(payload.timing.at, "2026-12-01T10:00");
});

test("MANUAL JOBS: no schedule, saved enabled, Save with no next runs, a Manual card", () => {
  const { context, values } = fixture();
  const paused = { id: "m", name: "Probe", prompt: "x", harness: "claude", model: "model-a", effort: "", enabled: false,
    timing: { kind: "daily", zone: "UTC", time: "09:00" }, next: [], runtime: {} };
  const form = new context.Form({ zone: "UTC", revision: 1, models }, paused, () => {});
  const t = context.theme();
  byId(form.render(t), "frequency-manual").handlers.on_click(null, cx);
  const payload = JSON.parse(JSON.stringify(form.payload()));
  assert.deepEqual(payload.timing, { kind: "manual", zone: "UTC" });
  assert.equal(payload.enabled, true);
  const rendered = form.render(t);
  assert.equal(byId(rendered, "enabled"), null, "no Enabled switch");
  assert.equal(byId(rendered, "zone"), null, "no time zone row");
  const manual = { ...paused, enabled: true, timing: { kind: "manual", zone: "UTC" } };
  const data = { revision: 1, zone: "UTC", models, jobs: [manual] };
  values["herdr-jobs.data"] = data;
  const panel = new context.Panel(); panel.init(null, { spawn() {} });
  assert.ok(containsText(panel.render(), "Manual · Never run"));
  assert.ok(containsText(panel.render(), "Next: manual, Run now"));
  panel.form = new context.Form(data, manual, () => {});
  panel.schedulePreview({ timer: { after() { throw new Error("no preview call for a manual job"); } } });
  assert.deepEqual([panel.preview.length, panel.previewError], [0, ""]);
  assert.ok(byId(panel.render(), "save").handlers.on_click, "Save enabled without next runs");
  panel.form.spec.kind = "daily";
  assert.equal(byId(panel.render(), "save").handlers.on_click, undefined, "a schedule with no future run still blocks Save");
});

// RESPONSIVE MODES: the head's × outside wide mode, dropdown popovers inside a narrow panel, the fitted missed dialog.
function jobsPanel(mode) {
  const { context, values, calls } = fixture();
  if (mode) values["herdr.responsive"] = { mode, short: false, region: "panel" };
  values["herdr-jobs.data"] = { revision: 1, zone: "UTC", models, jobs: [] };
  const panel = new context.Panel();
  panel.init(null, { spawn() {} });
  return { context, values, calls, panel };
}

test("the head ends with a × only outside wide mode, in the list and in the form; it hides the panel", () => {
  assert.equal(byId(jobsPanel().panel.render(), "panel-close"), null);
  const { context, values, calls, panel } = jobsPanel("tablet");
  const head = (root) => root.raw.children.find((child) => byId(child, "panel-close"))?.raw;
  let root = panel.render();
  const close = byId(root, "panel-close");
  assert.deepEqual(close.styles.size, [26]);
  assert.equal(head(root).children.at(-1).raw, close, "far right of the head");
  close.handlers.on_click();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), ["layout.hide", { id: "panel" }]);
  panel.form = new context.Form(values["herdr-jobs.data"], null, () => {});
  root = panel.render();
  assert.equal(head(root).children.at(-1).raw, byId(root, "panel-close"));
});

test("a dropdown popover keeps inside a narrow panel outside wide mode; wide keeps 320", () => {
  const theme = new Proxy({}, { get: () => "#abcdef" });
  const width = (context, view) => {
    view.openMenu = "zone";
    const popover = context.dropdown("zone", [["UTC", "UTC", ""]], "UTC", () => {}, theme, view);
    return popover.raw.children.find((child) => child?.raw?.styles?.w)?.raw.styles.w[0];
  };
  const wide = jobsPanel();
  assert.equal(width(wide.context, { panelWidth: 200 }), 320);
  const { context, values, panel } = jobsPanel("phone");
  assert.equal(width(context, { panelWidth: 300 }), 284);
  assert.equal(width(context, {}), 320, "no window: unchanged");
  values.viewport = { width: 250, height: 700 };
  assert.equal(width(context, {}), 226, "not measured yet: the window's width");
  panel.render().raw.handlers.on_size_change({ width: 360, height: 700 });
  panel.form = new context.Form(values["herdr-jobs.data"], null, () => {});
  panel.render();
  assert.equal(panel.form.panelWidth, 360);
  assert.equal(width(context, panel.form), 320);
});

test("the missed-jobs dialog fits the window", async () => {
  const { context, values, calls, panel } = jobsPanel("phone");
  values.viewport = { width: 390, height: 600 };
  const data = { revision: 2, zone: "UTC", models, jobs: [{ id: "a", name: "A", runtime: { pending: 900 }, timing: { zone: "UTC" } }] };
  context.exec = async () => ({ code: 0, stdout: JSON.stringify(data) });
  let job;
  panel.refresh({ spawn: (fn) => { job = fn({ notify() {} }); }, notify() {} });
  await job;
  const opened = calls.find(([name]) => name === "openOverlay")[1];
  assert.deepEqual([opened.width, opened.height], [366, 460], "phone: 12 px each side (DIALOG MARGIN)");
});

test("PANEL OVERLAY: the overlay copy keeps its search and open form, typed text included, for the next overlay copy", () => {
  const { context, panel, values } = removalFixture();
  context.props = () => ({ panelOverlay: true, panelChild: "jobs" });
  const events = { notify() {}, spawn() {}, timer: { after() {} } };
  panel.edit(values["herdr-jobs.data"], values["herdr-jobs.data"].jobs[1], events);
  panel.form.inputs.name.set_value("Daily beta, renamed");
  panel.form.inputs.zoneSearch.set_value("Lis");
  panel.form.values.enabled = false;
  panel.form.spec.weekdays = [1, 3];
  Object.assign(panel, { confirm: "delete", confirmFor: "beta" });
  panel.close();
  const next = new context.Panel();
  next.init(null, events);
  assert.equal(next.filter.value(), "daily");
  assert.equal(next.form.original.id, "beta");
  assert.equal(next.form.inputs.name.value(), "Daily beta, renamed");
  assert.equal(next.form.inputs.zoneSearch.value(), "", "search fields start empty");
  assert.deepEqual([next.form.values.enabled, [...next.form.spec.weekdays], next.confirm, next.confirmFor], [false, [1, 3], "delete", "beta"]);
  // The form keeps the registry revision it was opened with: a job changed since makes Save refuse.
  assert.equal(next.form.payload().revision, 1);
  values["herdr-jobs.data"] = { ...values["herdr-jobs.data"], revision: 5 };
  next.close();
  const later = new context.Panel();
  later.init(null, events);
  assert.equal(later.form.payload().revision, 1, "not the newer revision 5");
  values["herdr-jobs.data"] = { ...values["herdr-jobs.data"], revision: 1 };
  // A job deleted since drops the form; a new-job form comes back as new.
  values["herdr-jobs.data"] = { ...values["herdr-jobs.data"], jobs: values["herdr-jobs.data"].jobs.slice(0, 1) };
  next.close();
  const gone = new context.Panel();
  gone.init(null, events);
  assert.equal(gone.form, null);
  gone.edit(values["herdr-jobs.data"], null, events);
  gone.form.inputs.prompt.set_value("draft");
  gone.close();
  const fresh = new context.Panel();
  fresh.init(null, events);
  assert.deepEqual([fresh.form.original, fresh.form.inputs.prompt.value()], [null, "draft"]);
  // The layout panel copy neither saves nor loads.
  context.props = () => null;
  fresh.close();
  const plain = new context.Panel();
  plain.init(null, events);
  assert.equal(plain.form, null);
});
