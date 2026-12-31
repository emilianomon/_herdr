// Modified from herdr-t3-code's t3-limits (Apache-2.0); see NOTICE and UPSTREAM.
// node check-limits.cjs: the mod's parsers, picks and rows against small fixtures and a fake machine.
// No real program runs and nothing reaches the network; every key below is a made-up string.
const assert = require("node:assert/strict");
const { integration, element, nodes, find } = require("../integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const texts = (node) => (typeof node === "string" ? [node] : node && typeof node === "object" ? node.items.flatMap(texts) : []);
const ids = (node) => nodes(node).map((n) => n.key).filter(Boolean);

const NOW = Date.parse("2026-11-03T12:00:00Z");
const HOME = "/Users/me";

// A fake machine: `programs` answer exec by the script they're given; fetch always answers 404 (nothing is sent).
function machine({ found = [], programs = {}, node = "limits", overlay = null, viewport = null } = {}) {
  const m = { now: NOW, store: new Map(), runs: [], fetches: [], execs: [], jobs: [], shared: {}, timers: [], calls: [],
    overlays: [], closed: [], waiters: [], seq: 0, focuses: 0, rendering: false, writes: [], files: new Map(), viewport };
  const env = {
    // _herdr responsive.js: the layout and the window (fit); no window = no clamping.
    layout: () => ({ id: "root", children: [{ id: "sidebar", size: { px: 268 } }] }),
    // globalThis.window is herdr's window() in the vm: viewport_size hangs on it.
    window: Object.assign(() => ({ platform: "macos" }), { viewport_size: () => m.viewport }), settings: () => ({ zoom: 1 }),
    View: class {}, div: element, svg: element, image: element, v_flex: element, h_flex: element,
    Popover: { new: (id) => element().id(id) }, Popup: { new: (id, trigger) => element().id(id).child(trigger) }, ...integration("/w/_herdr"),
    Input: { new: () => element() },
    InputState: { new: () => {
      const st = { text: "", handlers: {} };
      return { on: (ev, fn) => { st.handlers[ev] = fn; return true; }, value: () => st.text, set_value: (v) => { st.text = v; },
        focus: () => {}, set_selected_range: () => {}, st };
    } },
    focused: () => ({ space: "sp1" }),
    shared: (k) => m.shared[k] ?? null, setShared: (k, v) => { m.shared[k] = JSON.parse(JSON.stringify(v)); },
    Date: class extends Date { static now() { return m.now; } },
    localStorage: { getItem: (k) => m.store.get(k) ?? null, setItem: (k, v) => m.store.set(k, String(v)) },
    theme: () => ({ foreground: "#fff", muted: "#aaa", dim: "#888", border: "#333", hover: "#222", chrome: "#111", popover: "#000", blocked: "#f0a33a", ansi3: "#f2c14e" }),
    // SUBSCRIPTIONS TAB: while m.asSubs, the copy being built or drawn is the Settings dialog's (m.openSubs).
    props: () => (m.asSubs ? { role: "subscriptions", overlay: "ov-subs" } : overlay ?? (node ? { node } : {})),
    openOverlay: (spec) => { m.overlays.push(JSON.parse(JSON.stringify(spec))); return `ov${m.overlays.length}`; },
    closeOverlay: (id) => { m.closed.push(id); },
    nextCommand: () => new Promise((resolve) => m.waiters.push(resolve)),
    home: () => HOME, checking: () => false,
    run: (...a) => m.runs.push(a),
    // As herdr's: a write replaces a file only when `expected` is its current text (null: the file must not exist).
    readTextFile: async (p) => m.files.get(p) ?? null,
    writeTextFile: async (p, text, expected) => {
      if ((m.files.get(p) ?? null) !== expected) throw new Error("stale snapshot");
      m.files.set(p, text);
      m.writes.push({ path: p, text });
      return null;
    },
    exec: async (cmd, args) => {
      m.execs.push([cmd, ...args]);
      m.calls.push({ at: m.now, script: [cmd, ...args].join(" ") });
      const script = [cmd, ...args].join(" ");
      if (script.includes("command -v \"$p\"")) return { code: 0, stdout: found.join("\n"), stderr: "" };
      for (const [needle, answer] of Object.entries(programs)) {
        if (script.includes(needle)) {
          const result = typeof answer === "function" ? await answer(m, script) : answer;
          if (result instanceof Error) throw result;
          return { code: 0, stderr: "", ...result };
        }
      }
      return { code: 1, stdout: "", stderr: "" };
    },
    fetch: async (url, opts = {}) => {
      m.fetches.push({ url, opts });
      const r = { status: 404 };
      return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body, text: async () => JSON.stringify(r.body) };
    },
  };
  // _herdr fold-section.js is inlined as an import would bring it.
  const src = ["../responsive.js", "../fold-section.js", "../settings-frame.js", "account-dialog.js", "main.js"].map((f) => fs.readFileSync(path.join(__dirname, f), "utf8")).join("\n")
    .replace(/^import [\s\S]*?;\r?\n/gm, "").replace(/^export (const|function|class) /gm, "$1 ").replace("export default class", "globalThis.Mod = class");
  const ctx = vm.createContext(env);
  vm.runInContext(src, ctx, { filename: "t3-limits/main.js" });
  const cx = {
    notify() { m.notified = true; }, stop_propagation() {},
    focus_handle: () => ({ focus() { if (m.rendering) throw new Error("FocusHandle.focus() cannot run during render or layout"); m.focuses++; } }),
    spawn: (fn) => m.jobs.push(fn(cx)),
    timer: { every: (ms, fn) => { const timer = { ms, fn, next: m.now + ms }; m.timers.push(timer); return timer; },
      after: (ms, fn) => { const timer = { ms, fn, next: m.now + ms, once: true }; m.timers.push(timer); return timer; } },
  };
  m.ctx = ctx;
  m.cx = cx;
  m.start = async () => {
    m.mod = new ctx.Mod();
    m.mod.init({}, cx);
    await m.settle();
  };
  // Every fake answers at once, so a few turns of the event loop finish all work.
  m.settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  m.advance = async (ms) => {
    m.now += ms;
    for (const timer of [...m.timers]) {
      if (timer.next > m.now || timer.done) continue;
      if (timer.once) { timer.done = true; timer.fn(cx); continue; }
      timer.next += (Math.floor((m.now - timer.next) / timer.ms) + 1) * timer.ms;
      timer.fn(cx);
    }
    await m.settle();
  };
  // SUBSCRIPTIONS TAB: the Settings dialog's copy on the same machine: it reads the usage.json the block wrote and runs
  // the account actions. openSubs() makes it m.mod; the block stays m.block.
  m.openSubs = async () => {
    m.block ??= m.mod;
    m.asSubs = true;
    try { m.mod = m.subs = new ctx.Mod(); m.subs.init({}, cx); } finally { m.asSubs = false; }
    await m.settle();
    return m.subs;
  };
  m.render = () => {
    m.asSubs = Boolean(m.subs) && m.mod === m.subs;
    m.rendering = true;
    try { return (m.tree = m.mod.render(cx)); } finally { m.asSubs = m.rendering = false; }
  };
  m.section = (p) => find(m.render(), `limits-subs-${p}`);
  // A card is drawn only while open: this opens it (no read) and returns it.
  m.card = (key) => { m.mod.openKey = key; return find(m.render(), `limits-card-${key}`); };
  m.rows = () => plain(ids(m.render())).filter((k) => /^limits-[a-z]+$/.test(k) && k !== "limits-head").map((k) => k.slice(7));
  m.click = (id) => { m.render(); const n = find(m.tree, id); assert.ok(n, `missing ${id}`); n.handlers.on_click({}, cx); };
  // A choice from an account dialog, as account-dialog.js request() sends it; the command reaches every copy.
  m.request = async (r) => {
    m.shared["t3-limits.request"] = { seq: `s${++m.seq}`, at: m.now, ...r };
    for (const w of m.waiters.splice(0)) w("request");
    await m.settle();
  };
  m.lastOverlay = () => m.overlays.at(-1);
  // A row's ⋯ menu, drawn in the tab: [cmd, enabled] per item.
  m.menuItems = () => {
    const menu = find(m.render(), "limits-acct-menu");
    return menu ? menu.items.map((row) => [row.key.slice("limits-acct-menu-".length), Boolean(row.handlers.on_click)]) : null;
  };
  m.openChange = (provider, open) => find(m.tree, `limits-${provider}-pop`).handlers.on_open_change(open, cx);
  m.isOpen = (provider) => find(m.render(), `limits-${provider}-pop`).style.open[0];
  return m;
}
// Values made inside the vm are compared as plain data (its arrays have their own prototype).
const plain = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const fns = new Proxy(machine().ctx, { get: (ctx, k) => (typeof ctx[k] === "function" ? (...a) => plain(ctx[k](...a)) : ctx[k]) });

// get_usage's reply as the Claude CLI sends it: percents 0-100, ISO resets.
const CLAUDE_USAGE = {
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 12, resets_at: "2026-11-03T15:00:00Z" },
    seven_day: { utilization: 71, resets_at: "2026-11-05T06:59:59.6+00:00" },
    seven_day_opus: null,
    model_scoped: [{ display_name: "Fable", utilization: 3, resets_at: "2026-11-05T06:59:59Z" }, { display_name: 7 }],
    spend: { enabled: true, used: { amount_minor: 2500, currency: "USD", exponent: 2 }, limit: { amount_minor: 10000, currency: "USD", exponent: 2 } },
  },
};
const claudeStdout = (usage) => [
  JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "init", response: { account: { email: "someone@example.com" } } } }),
  JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "usage", response: usage } }),
].join("\n");

// account/rateLimits/read's result, as codex app-server answers.
const CODEX_RESULT = {
  rateLimits: { limitId: "codex", planType: "plus", primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1793700000 }, secondary: { usedPercent: 92, windowDurationMins: 10080, resetsAt: 1794000000 } },
  rateLimitsByLimitId: { codex: { limitId: "codex", planType: "prolite", primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 1793844431 }, secondary: null } },
};
const ROLLOUT_LINE = JSON.stringify({ timestamp: "2026-10-30T11:52:49.302Z", type: "event_msg", payload: { type: "token_count", rate_limits: {
  limit_id: "codex", plan_type: "plus", primary: { used_percent: 55.5, window_minutes: 300, resets_at: 1793760000 }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: 1794000000 } } } });

test("Claude: 5h, weekly, a model's weekly and monthly spend, as T3 labels them", () => {
  const ws = fns.claudeWindows(CLAUDE_USAGE);
  assert.deepEqual(ws.map((w) => [w.id, w.label, w.used]), [
    ["five_hour", "5h", 12], ["seven_day", "Weekly", 71], ["seven_day_fable", "Weekly · Fable", 3], ["monthly_spend", "Monthly spend", 25]]);
  assert.equal(ws[1].resetsAt, Date.parse("2026-11-05T06:59:59.6Z"));
  assert.equal(ws[3].resetsAt, null);
  assert.equal(fns.claudeWindows({ rate_limits_available: false }), null, "an API key has no subscription windows");
  // Spend in two currencies falls back to extra usage.
  const mixed = { ...CLAUDE_USAGE.rate_limits, five_hour: null, seven_day: null, model_scoped: [],
    spend: { enabled: true, used: { amount_minor: 1, currency: "USD", exponent: 2 }, limit: { amount_minor: 2, currency: "EUR", exponent: 2 } },
    extra_usage: { is_enabled: true, used_credits: 30, monthly_limit: 40 } };
  assert.deepEqual(fns.claudeWindows({ rate_limits_available: true, rate_limits: mixed }).map((w) => w.used), [75]);
});

test("Claude: an answer from Claude Code's snapshot is marked; its snapshot maps like the endpoint's answer", () => {
  assert.equal(fns.claudeReply(claudeStdout({ rate_limits_available: true, rate_limits: null })), "claude-snapshot");
  assert.equal(fns.claudeReply(claudeStdout({ rate_limits_available: false })), null);
  const now = Date.parse("2026-11-03T12:00:00Z");
  const cfg = (over = {}) => ({ account: "u1", cache: { fetchedAtMs: now - 1000, accountUuid: "u1", utilization: {
    ...CLAUDE_USAGE.rate_limits, model_scoped: undefined,
    limits: [{ kind: "weekly_scoped", percent: 4, resets_at: "2026-11-05T06:59:59Z", scope: { model: { display_name: "Fable" } } }] }, ...over } });
  assert.deepEqual(fns.claudeSnapshotWindows(cfg(), now).windows.map((w) => [w.id, w.used]),
    [["five_hour", 12], ["seven_day", 71], ["seven_day_fable", 4], ["monthly_spend", 25]]);
  assert.equal(fns.claudeSnapshotWindows(cfg(), now).at, now - 1000);
  assert.equal(fns.claudeSnapshotWindows(cfg({ accountUuid: "u2" }), now), null, "another account's snapshot");
  assert.equal(fns.claudeSnapshotWindows(cfg({ fetchedAtMs: now - 11 * 60000 }), now), null, "too old");
  assert.equal(fns.claudeSnapshotWindows({ account: null, cache: cfg().cache }, now), null, "no login");
  assert.equal(fns.claudeSnapshotWindows(null, now), null);
});

test("Claude: only the get_usage answer is read from the stream; an error reply throws", () => {
  assert.equal(fns.claudeReply(claudeStdout(CLAUDE_USAGE)).length, 4);
  const err = JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: "usage", error: "get_usage is not supported" } });
  assert.throws(() => fns.claudeReply(err), /not supported/);
  assert.throws(() => fns.claudeReply(""), /did not answer/);
});

test("Codex: the main allowance by its id, window lengths, plans and model limits", () => {
  assert.deepEqual(fns.codexReply(CODEX_RESULT).map((w) => [w.id, w.label, w.used, w.resetsAt]), [["primary", "Weekly", 1, 1793844431000]]);
  assert.deepEqual(fns.codexReply({ rateLimits: CODEX_RESULT.rateLimits }).map((w) => w.label), ["5h", "Weekly"]);
  // No window length: paid plans mean 5h and weekly, Free and Go a month.
  assert.deepEqual(fns.codexWindows({ planType: "plus", primary: { usedPercent: 3 }, secondary: { usedPercent: 4 } }).map((w) => w.label), ["5h", "Weekly"]);
  assert.deepEqual(fns.codexWindows({ planType: "free", primary: { usedPercent: 3 } }).map((w) => w.label), ["Monthly"]);
  assert.deepEqual(fns.codexWindows({ limitId: "gpt-5-codex-max", primary: { usedPercent: 99 } }), [], "a model's own limit isn't the allowance");
  assert.deepEqual(fns.codexWindows({ individualLimit: { remainingPercent: 30, resetsAt: 1794000000 } }).map((w) => [w.label, w.used]), [["Monthly credit limit", 70]]);
});

test("Codex: a rollout's token_count line reads as the same windows", () => {
  assert.deepEqual(fns.codexRollout(ROLLOUT_LINE).map((w) => [w.label, w.used, w.mins]), [["5h", 55.5, 300], ["Weekly", 20, 10080]]);
  assert.equal(fns.codexRollout(JSON.stringify({ type: "response_item", payload: { type: "message" } })), null);
});

test("the tightest window is the most used, and a window past its reset counts as empty", () => {
  const ws = [fns.win("a", "5h", 95, NOW - 1000, 300), fns.win("b", "Weekly", 60, NOW + 86400000, 10080), fns.win("c", "Monthly", 20, NaN)];
  assert.equal(fns.tightest(ws, NOW).id, "b");
  assert.equal(fns.tightest(ws, NOW - 2000).id, "a");
  assert.equal(fns.tightest([], NOW), null);
  assert.equal(fns.win("x", "x", 140, NaN).used, 100);
});

test("reset times: T3's 2d 4h / 4h 12m / 12m, now, and the exact time", () => {
  assert.equal(fns.duration(2 * 86400000 + 4 * 3600000 + 5 * 60000), "2d 4h");
  assert.equal(fns.duration(4 * 3600000 + 12 * 60000 + 30000), "4h 12m");
  assert.equal(fns.duration(12 * 60000), "12m");
  assert.equal(fns.resetsIn(fns.win("a", "a", 1, NOW - 1), NOW), "now");
  assert.equal(fns.resetsIn(fns.win("a", "a", 1, NaN), NOW), "");
  const at = new Date(2026, 10, 5, 7, 59).getTime();
  assert.equal(fns.exactTime(at), "Thu Nov 5, 07:59");
});

test("chip countdown: the largest unit only", () => {
  const at = (ms) => fns.win("a", "a", 1, NOW + ms);
  assert.equal(fns.chipTime(at(2 * 86400000 + 4 * 3600000), NOW), "2d");
  assert.equal(fns.chipTime(at(4 * 3600000 + 12 * 60000), NOW), "4h");
  assert.equal(fns.chipTime(at(12 * 60000), NOW), "12m");
  assert.equal(fns.chipTime(at(-1), NOW), "now");
  assert.equal(fns.chipTime(fns.win("a", "a", 1, NaN), NOW), "");
  assert.equal(fns.chipTime(null, NOW), "");
});

test("account row parts: the reset countdown in place of the window tag, the tag only without a reset time", () => {
  const ws = [fns.win("five_hour", "5h", 12, NOW + 3 * 3600000, 300), fns.win("seven_day", "Weekly", 71, NOW + 42 * 3600000, 10080)];
  assert.deepEqual(fns.accountParts(ws, NOW), [{ tag: "3h", used: 12 }, { tag: "1d", used: 71 }]);
  const unknown = [fns.win("five_hour", "5h", 12, NaN, 300), fns.win("seven_day", "Weekly", 71, NaN, 10080), fns.win("m", "Monthly", 90, NaN, 43200)];
  assert.deepEqual(fns.accountParts(unknown, NOW), [{ tag: "5h", used: 12 }, { tag: "mo", used: 90 }]);
  assert.deepEqual(fns.accountParts([fns.win("five_hour", "5h", 12, NOW - 1, 300)], NOW), [{ tag: "now", used: 0 }, null]);
});

test("rows: real numbers for Claude and Codex; a provider with no window has no row", async () => {
  const m = machine({
    found: ["claude", "codex"],
    programs: { "get_usage": { stdout: claudeStdout(CLAUDE_USAGE) }, "account/rateLimits/read": { stdout: JSON.stringify({ id: 2, result: CODEX_RESULT }) } },
  });
  await m.start();
  assert.deepEqual(m.rows(), ["claude", "codex"], "_herdr's harness order: Claude, Codex");
  const claude = texts(find(m.tree, "limits-claude"));
  assert.ok(claude.includes("71%"), claude.join("|"));
  assert.ok(texts(find(m.tree, "limits-codex")).includes("1%"));
  assert.equal(m.fetches.length, 0, "Claude and Codex are read through their CLIs: nothing is sent");
  // The card lists every window with its exact reset.
  const card = texts(m.card("claude")).join("|");
  assert.match(card, /Weekly · Fable/);
  assert.match(card, /Resets in 3h 0m · /);
  assert.ok(texts(find(m.tree, "limits-sum-claude-5h")).includes("12%"));
  assert.ok(texts(find(m.tree, "limits-sum-claude")).includes("71%"));
  assert.deepEqual(claude.filter((x) => /^(5h|7d)$/.test(x)), [], "the countdowns replace the 5h / 7d tags");
  assert.deepEqual(texts(find(m.tree, "limits-sum-claude-5h")), ["3h", "12%"], "the 5h part: its countdown, then its use");
  assert.deepEqual(texts(find(m.tree, "limits-sum-claude")), ["1d", "71%"], "the 7d part: its countdown, then its use");
  assert.match(texts(find(m.tree, "limits-codex")).join("|"), /^\d+[dhm]\|1%$/, "Codex: its countdown, then its use");
  assert.ok(!claude.includes("1d 18h"), "the full reset time only in the card");
  assert.deepEqual(plain(m.runs), [["layout.hide", { id: "limits" }], ["layout.show", { id: "limits" }], ["layout.resize", { id: "limits", px: 32 + 1 }]]);
  assert.ok(!texts(m.tree).includes("no data"));
});

test("a chip part with no reset time keeps its window tag", async () => {
  const rl = CLAUDE_USAGE.rate_limits;
  const usage = { ...CLAUDE_USAGE, rate_limits: { ...rl, five_hour: { ...rl.five_hour, resets_at: null }, seven_day: { ...rl.seven_day, resets_at: null } } };
  const m = machine({ found: ["claude"], programs: { "get_usage": { stdout: claudeStdout(usage) } } });
  await m.start();
  m.render();
  assert.deepEqual(texts(find(m.tree, "limits-sum-claude-5h")), ["5h", "12%"]);
  assert.deepEqual(texts(find(m.tree, "limits-sum-claude")), ["7d", "71%"]);
});

test("a Claude reply without a 5h window has no 5h chip part", async () => {
  const usage = { ...CLAUDE_USAGE, rate_limits: { ...CLAUDE_USAGE.rate_limits, five_hour: null } };
  const m = machine({ found: ["claude"], programs: { "get_usage": { stdout: claudeStdout(usage) } } });
  await m.start();
  m.render();
  assert.equal(find(m.tree, "limits-sum-claude-5h"), null);
  assert.ok(texts(find(m.tree, "limits-claude")).includes("71%"));
  assert.ok(!texts(find(m.tree, "limits-claude")).includes("5h"));
  assert.deepEqual(plain(m.runs.at(-1)), ["layout.resize", { id: "limits", px: 32 + 1 }]);
});

test("with no windows anywhere the strip draws nothing and its block is hidden", async () => {
  const m = machine({ found: ["claude", "codex"], programs: { "get_usage": { stdout: claudeStdout({ rate_limits_available: false }) } } });
  await m.start();
  assert.deepEqual(m.rows(), []);
  assert.deepEqual(m.tree.items, [], "an empty element, not a heading");
  assert.deepEqual(plain(m.runs), [["layout.hide", { id: "limits" }]]);
  const bar = machine({ found: ["claude"], node: null });
  await bar.start();
  assert.deepEqual(bar.render().items, []);
  assert.equal(bar.runs.length, 0);
});

test("the heading has no fold: a click on a chip opens its provider's card", async () => {
  const m = machine({ found: ["claude", "codex"], programs: BOTH });
  await m.start();
  m.render();
  assert.equal(find(m.tree, "limits-head").handlers.on_click, undefined);
  assert.equal(m.isOpen("claude"), false);
  assert.equal(find(m.tree, "limits-card-claude"), null, "a closed card is not built");
  m.openChange("claude", true);
  assert.equal(m.isOpen("claude"), true);
  assert.ok(texts(find(m.tree, "limits-card-claude")).includes("Weekly · Fable"));
  m.now += 1000;
  m.openChange("codex", true);
  assert.deepEqual([m.isOpen("claude"), m.isOpen("codex")], [false, true]);
});

test("a chip, the cost badge and a top bar row light up while their card is open; a closed card is not built", async () => {
  const programs = { ...BOTH, "agent-costs.py": { stdout: JSON.stringify(COSTS) } };
  for (const [node, anchor, keys] of [["limits", "bottom_right", ["claude", "codex", "cost"]], [null, "top_left", ["claude-5h", "claude", "codex"]]]) {
    const m = machine({ found: ["claude", "codex"], node, programs });
    await m.start();
    const card = (key) => `limits-card-${key === "claude-5h" ? "claude" : key}`;
    const parts = (key) => {
      const pop = find(m.render(), `limits-${key}-pop`), [trigger, content] = pop.items;
      const style = {}, chain = { bg: (color) => { style.bg = color; return chain; } };
      trigger.style.hover[0](chain);
      return [trigger.key, pop.style.anchor[0], pop.style.open[0], trigger.style.bg?.[0] ?? null, style.bg, trigger.style.role[0], Boolean(trigger.style.cursor_pointer), content.key];
    };
    const asked = [];
    m.mod.refresh = (_cx, provider) => asked.push(provider);
    m.mod.readCosts = () => asked.push("cost");
    for (const key of keys) {
      const id = key === "cost" ? "limits-cost-total" : `limits-${key}`;
      assert.deepEqual(parts(key), [id, anchor, false, null, "#222", "button", true, null]);
      m.openChange(key, true);
      assert.deepEqual(parts(key), [id, anchor, true, "#222", "#222", "button", true, card(key)]);
      assert.deepEqual(keys.filter((k) => parts(k)[2]), [key], "one card at a time");
      m.openChange(key, false);
      assert.deepEqual(parts(key).slice(2, 4), [false, null]);
      assert.deepEqual(asked.splice(0), [key === "claude-5h" ? "claude" : key], "read again as it opens");
      m.now += 1000;
    }
  }
});

test("a failed Codex read keeps the last good windows, retries in one minute, and a top bar does not resize", async () => {
  const m = machine({ found: ["codex"], node: null, programs: { "account/rateLimits/read": { stdout: JSON.stringify({ id: 2, result: CODEX_RESULT }) } } });
  await m.start();
  const cached = JSON.parse(m.store.get("cache"));
  assert.equal(cached.codex.windows[0].used, 1);
  m.mod.state.codex.nextAt = 0;
  m.ctx.exec = async () => { throw new Error("boom"); };
  m.mod.refresh(m.cx);
  await m.settle();
  const s = m.mod.state.codex;
  assert.equal(s.windows[0].used, 1);
  assert.equal(s.failures, 1);
  assert.equal(s.nextAt, NOW + 60000);
  assert.ok(texts(m.render()).includes("1%"));
  assert.equal(m.runs.length, 0);
});

test("usage readings are not published to shared state (no auto harness switch)", async () => {
  const m = machine({ found: ["claude"], programs: { "get_usage": { stdout: claudeStdout(CLAUDE_USAGE) } } });
  await m.start();
  assert.ok(m.mod.state.claude.checkedAt, "the read ran");
  assert.deepEqual(Object.keys(m.shared), [], "nothing published");
});

test("Codex falls back to the newest rollout when the app-server doesn't answer", async () => {
  const m = machine({ found: ["codex"], programs: { "account/rateLimits/read": { stdout: "" }, "rollout-": { stdout: ROLLOUT_LINE + "\n" } } });
  await m.start();
  assert.deepEqual(plain(m.mod.state.codex.windows).map((w) => w.used), [55.5, 20]);
});

test("rows follow _herdr's harness order with every provider present", async () => {
  const m = machine({
    found: ["grok", "codex", "claude"], programs: { "get_usage": { stdout: claudeStdout(CLAUDE_USAGE) }, "account/rateLimits/read": { stdout: JSON.stringify({ id: 2, result: CODEX_RESULT }) } },
  });
  m.store.set("cache", JSON.stringify({ grok: { windows: [], checkedAt: NOW } }));
  await m.start();
  assert.deepEqual(m.rows(), ["claude", "codex"], "Grok is no harness: no row, no read");
  assert.ok(!m.calls.some((c) => c.script.includes("grok")) && m.fetches.length === 0);
});

const BOTH = { "get_usage": { stdout: claudeStdout(CLAUDE_USAGE) }, "account/rateLimits/read": { stdout: JSON.stringify({ id: 2, result: CODEX_RESULT }) } };

test("a second click on the open row closes its card; another row switches; Esc closes", async () => {
  const m = machine({ found: ["claude", "codex"], programs: BOTH });
  await m.start();
  m.render();
  m.openChange("claude", true);
  assert.equal(m.isOpen("claude"), true);
  // The same press: the card's outside close lands first, then the trigger asks to open again.
  m.openChange("claude", false);
  m.openChange("claude", true);
  assert.equal(m.isOpen("claude"), false);
  // A press later opens it again; the trigger's own toggle closes it.
  m.now += 1000;
  m.openChange("claude", true);
  assert.equal(m.isOpen("claude"), true);
  m.openChange("claude", false);
  assert.equal(m.isOpen("claude"), false);
  // Another row while one is open, in either order of reports.
  m.now += 1000;
  m.openChange("claude", true);
  m.openChange("codex", true);
  m.openChange("claude", false);
  assert.deepEqual([m.isOpen("claude"), m.isOpen("codex")], [false, true]);
  m.openChange("codex", false); // Esc or a press outside
  assert.equal(m.isOpen("codex"), false);
});

test("every card links to the Subscriptions tab and has no API cost; the tab has each provider's Accounts", async () => {
  const m = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { stdout: JSON.stringify(COSTS) } } });
  await m.start();
  m.render();
  m.openChange("codex", true);
  const codex = m.card("codex"), words = texts(codex);
  assert.ok(!words.includes("+ Add account") && !words.includes("Accounts") && words.includes("Subscriptions…"));
  for (const key of ["claude", "codex"]) {
    const card = texts(m.card(key)).join("|");
    assert.ok(!card.includes("Estimated API cost") && !card.includes("$"), `${key} card: no cost`);
  }
  // SETTINGS DIALOG: the link closes the card and opens Settings at the Subscriptions tab, centered over a dim.
  m.card("claude");
  m.click("limits-subs-link-claude");
  assert.equal(m.mod.openKey, null);
  assert.deepEqual([m.lastOverlay().mod, m.lastOverlay().kind, m.lastOverlay().props.role], ["t3-limits", "dialog", "subscriptions"]);
  await m.openSubs();
  for (const p of ["claude", "codex"]) {
    const section = m.section(p), all = texts(section);
    assert.ok(all.includes("+ Add account") && all.includes("Accounts") && !all.includes("Default"), p);
    assert.ok(!plain(ids(section)).some((k) => /^limits-(add|use|remove)-/.test(k)), "no T3 saved accounts");
  }
  // Codex accounts come from agent-account.py; CC Switch stays Claude's.
  const lists = plain(m.execs).filter((e) => e[0] === "python3" && e.includes("list")).map((e) => e.slice(1).join(" "));
  assert.ok(lists.includes("/w/_herdr/bin/claude-account.py list") && lists.includes("/w/_herdr/bin/agent-account.py codex list"));
});

// Local change: Claude's stored accounts (bin/claude-account.py). A is live (the CLI's own home), B parked in its folder.
const ACCT_DIR = (id) => `${HOME}/.config/herdr-app/data/t3-limits/accounts/claude/${id}`;
const ACCOUNTS = { ok: true, liveKey: "ua:o", unknownLive: null, ccSwitch: 0, accounts: [
  { id: "aaaaaaaaaaaa", label: "Work", key: "ua:o", dir: ACCT_DIR("aaaaaaaaaaaa"), live: true, readDir: null, pending: false },
  { id: "bbbbbbbbbbbb", label: "Side", key: "ub:o", dir: ACCT_DIR("bbbbbbbbbbbb"), live: false, readDir: ACCT_DIR("bbbbbbbbbbbb"), pending: false },
] };
const usageOf = (five, week) => claudeStdout({ rate_limits_available: true, rate_limits: {
  five_hour: { utilization: five, resets_at: "2026-11-03T15:00:00Z" }, seven_day: { utilization: week, resets_at: "2026-11-05T06:59:59Z" } } });
function accountMachine(list = ACCOUNTS, { liveProbe = () => ({ stdout: usageOf(8, 47) }), node } = {}) {
  const answers = { list: () => ({ stdout: JSON.stringify(list) }) };
  const programs = {
    "claude-account.py": (m, script) => {
      const cmd = script.split("claude-account.py ")[1].split(" ")[0];
      return answers[cmd] ? answers[cmd](script) : { stdout: JSON.stringify({ ok: true }) };
    },
    // The parked account is read with its own folder as the probe's argument.
    "get_usage": (_m, script) => script.endsWith(ACCT_DIR("bbbbbbbbbbbb")) ? { stdout: usageOf(2, 12) } : liveProbe(),
  };
  const m = machine({ found: ["claude"], programs, node });
  m.answers = answers;
  return m;
}
// Account actions and lists; the reset reads (RESET CREDITS) are reads, counted by their own tests.
// Answers for the rotation status, the ACCOUNT FEATURES switches and other scripts, before the machine's own.
function featurePrograms(m, programs) {
  const exec = m.ctx.exec;
  m.ctx.exec = async (cmd, args) => {
    const script = [cmd, ...args].join(" ");
    for (const [needle, answer] of Object.entries(programs)) if (script.includes(needle)) { m.execs.push([cmd, ...args]); return { code: 0, stderr: "", ...answer() }; }
    return exec(cmd, args);
  };
}
const accountCalls = (m) => plain(m.execs).map((e) => e.join(" ")).filter((s) => s.includes("claude-account.py")).map((s) => s.split("claude-account.py ")[1])
  .filter((c) => !c.startsWith("resets "));

test("Claude's sidebar chip keeps saved accounts reachable without active usage", async () => {
  const noUsage = { stdout: claudeStdout({ rate_limits_available: false }) };
  let finish;
  const m = accountMachine(ACCOUNTS, { liveProbe: () => new Promise((resolve) => { finish = resolve; }) });
  await m.start();
  const chip = find(m.render(), "limits-claude");
  assert.deepEqual(texts(chip), ["—"]);
  assert.deepEqual(chip.style.accessibility_label, ["Claude Code: usage unavailable"]);
  assert.deepEqual(plain(m.runs.at(-1)), ["layout.resize", { id: "limits", px: 33 }]);
  m.openChange("claude", true);
  const card = find(m.render(), "limits-card-claude");
  assert.ok(texts(card).includes("Reading…") && find(card, "limits-subs-link-claude"));
  finish(noUsage);
  await m.settle();
  assert.ok(texts(find(m.render(), "limits-card-claude")).includes("No limits to read."));
  assert.equal(m.calls.filter(({ script }) => script.includes("get_usage") && script.endsWith(" sh ")).length, 1);

  const bar = accountMachine(ACCOUNTS, { liveProbe: () => noUsage, node: null });
  await bar.start();
  assert.deepEqual(bar.render().items, []);
});

test("Claude restores active usage on the next scheduled check after a slow empty reply", async () => {
  let finish;
  let probes = 0;
  const m = accountMachine(ACCOUNTS, { liveProbe: () => {
    if (++probes === 1) return new Promise((resolve) => { finish = resolve; });
    return { stdout: usageOf(8, 47) };
  } });
  await m.start();
  await m.advance(2000);
  finish({ stdout: claudeStdout({ rate_limits_available: false }) });
  await m.settle();
  m.card("claude");
  await m.advance(58000);
  assert.equal(probes, 2);
  assert.deepEqual(texts(find(m.render(), "limits-sum-claude-5h")).slice(-1), ["8%"]);
  assert.deepEqual(texts(find(m.tree, "limits-sum-claude")).slice(-1), ["47%"]);
  assert.ok(m.isOpen("claude"));
  assert.equal(m.runs.filter(([cmd]) => cmd === "layout.hide").length, 1);
});

test("opening Claude while a scheduled round lists accounts shares the scheduled usage read", async () => {
  let finishList;
  const m = accountMachine();
  await m.start();
  const list = m.answers.list;
  m.answers.list = () => new Promise((resolve) => { finishList = resolve; });
  await m.advance(60000);
  m.render();
  m.openChange("claude", true);
  m.answers.list = list;
  finishList(list());
  await m.settle();
  assert.equal(m.calls.filter(({ script }) => script.includes("get_usage") && script.endsWith(" sh ")).length, 2);
  assert.deepEqual(accountCalls(m), ["list", "list"]);
});

test("accounts: the chip is the live account; each parked account is read in its own folder", async () => {
  const m = accountMachine();
  await m.start();
  assert.deepEqual(plain(m.mod.state.claude.windows.map((w) => w.used)), [8, 47]);
  assert.deepEqual(plain(m.mod.state["claude@bbbbbbbbbbbb"].windows.map((w) => w.used)), [2, 12]);
  const probes = plain(m.execs).filter((e) => e.join(" ").includes("get_usage"));
  assert.equal(probes.length, 2);
  assert.ok(probes.some((e) => e.at(-1) === ACCT_DIR("bbbbbbbbbbbb")) && probes.some((e) => e.at(-1) === ""));
  assert.ok(probes.every((e) => e[2].includes('export CLAUDE_CONFIG_DIR="$1"')));
  const chip = texts(find(m.render(), "limits-claude"));
  assert.ok(chip.includes("8%") && chip.includes("47%") && !chip.includes("12%"));
  // SUBSCRIPTIONS TAB: the rows show the numbers the block wrote to usage.json.
  await m.openSubs();
  const section = m.section("claude"), words = texts(section);
  assert.ok(words.includes("Work") && words.includes("Side") && words.includes("Active") && words.includes("12%"));
  assert.ok(find(section, "limits-acct-use-bbbbbbbbbbbb") && !find(section, "limits-acct-use-aaaaaaaaaaaa"));
  assert.equal(plain(m.execs).filter((e) => e.join(" ").includes("get_usage")).length, 2, "the tab reads nothing itself");
  // Only folders under the store are read: anything else in the list is ignored.
  const odd = JSON.parse(JSON.stringify(ACCOUNTS));
  odd.accounts[1].readDir = "/tmp/elsewhere";
  const m2 = accountMachine(odd);
  await m2.start();
  assert.equal(plain(m2.execs).filter((e) => e.join(" ").includes("get_usage")).length, 1);
});

test("accounts: opening the card reads the live account now, a parked one only when due", async () => {
  const m = accountMachine();
  await m.start();
  const probes = (dir) => m.calls.filter((c) => c.script.includes("get_usage") && c.script.endsWith(` sh ${dir}`)).length;
  const parked = ACCT_DIR("bbbbbbbbbbbb");
  Object.assign(m.mod.state["claude@bbbbbbbbbbbb"], { failures: 1, nextAt: m.now + 3600000 });
  await m.advance(60000);
  m.render();
  m.openChange("claude", true);
  await m.settle();
  assert.equal(probes(parked), 1, "parked account in backoff is not read again");
  assert.equal(m.calls.filter((c) => c.script.includes("get_usage")).length, 3, "the live account is read again");
});

test("accounts: a parked account that reads fine is read on the next tick even when its read ended after its own tick", async () => {
  const m = accountMachine();
  await m.start();
  const parked = ACCT_DIR("bbbbbbbbbbbb");
  const probes = () => m.calls.filter((c) => c.script.includes("get_usage") && c.script.endsWith(` sh ${parked}`)).length;
  // A read that finished 700 ms after its tick is due 700 ms after the next one.
  m.mod.state["claude@bbbbbbbbbbbb"].nextAt = m.now + 60700;
  await m.advance(60000);
  assert.equal(probes(), 2, "read on the tick, not one tick later");
});

test("accounts: Use switches; the numbers swap at once and the Usage block reads Claude again", async () => {
  const after = JSON.parse(JSON.stringify(ACCOUNTS));
  after.accounts[0] = { ...after.accounts[0], live: false, readDir: ACCT_DIR("aaaaaaaaaaaa") };
  after.accounts[1] = { ...after.accounts[1], live: true, readDir: null };
  const m = accountMachine();
  m.answers.switch = () => { m.answers.list = () => ({ stdout: JSON.stringify(after) }); return { stdout: JSON.stringify({ ok: true, switched: true }) }; };
  await m.start();
  await m.openSubs();
  const probes = () => m.calls.filter((c) => c.script.includes("get_usage") && c.script.endsWith(" sh ")).length;
  const before = probes();
  m.click("limits-acct-use-bbbbbbbbbbbb");
  assert.equal(m.mod.acct.claude.busy, "switch:bbbbbbbbbbbb");
  await m.settle();
  assert.ok(accountCalls(m).includes("switch bbbbbbbbbbbb"));
  assert.equal(m.mod.state["claude@aaaaaaaaaaaa"].windows[0].used, 8);
  assert.equal(m.mod.acct.claude.busy, null);
  assert.ok(texts(m.section("claude")).includes("Active"));
  assert.ok(find(m.render(), "limits-acct-use-aaaaaaaaaaaa"));
  assert.equal(m.shared["t3-limits.accounts-seq"].provider, "claude", "the tab asks the block to read again");
  assert.equal(probes(), before, "the tab reads nothing itself");
  assert.deepEqual(plain(m.shared["t3-limits.accounts-seq"].swaps), [{ provider: "claude", from: "aaaaaaaaaaaa", to: "bbbbbbbbbbbb", removed: null }]);
  await m.advance(2000);
  assert.equal(probes(), before + 1, "the block reads the live account again");
  assert.equal(m.block.state["claude@aaaaaaaaaaaa"].windows[0].used, 8, "the block swaps the readings too (the chip)");
  assert.equal(m.block.state["claude@bbbbbbbbbbbb"], undefined);
  await m.advance(2000);
  assert.equal(probes(), before + 1, "once per request");
});

// ACCOUNTS IN SYNC: the card's quick switch and the Subscriptions tab.
test("accounts in sync: the card's quick switch and the tab switch the same accounts and show each other's actions", async () => {
  const swapped = JSON.parse(JSON.stringify(ACCOUNTS));
  swapped.accounts[0] = { ...swapped.accounts[0], live: false, readDir: ACCT_DIR("aaaaaaaaaaaa") };
  swapped.accounts[1] = { ...swapped.accounts[1], live: true, readDir: null };
  const m = accountMachine();
  await m.start();
  const card = m.card("claude"), words = texts(card);
  assert.ok(["Accounts", "Work", "Side", "Active", "Use", "8%"].every((w) => words.includes(w)), words.join("|"));
  assert.ok(!words.includes("+ Add account") && !find(card, "limits-acct-menu-bbbbbbbbbbbb"), "only the quick switch");
  await m.openSubs();
  // Use on the card while the tab is open: the tab shows the switch running, then the new live account.
  let finish;
  m.answers.switch = () => new Promise((done) => { finish = () => { m.answers.list = () => ({ stdout: JSON.stringify(swapped) });
    done({ stdout: JSON.stringify({ ok: true, switched: true }) }); }; });
  m.mod = m.block;
  m.click("limits-quick-use-bbbbbbbbbbbb");
  m.mod = m.subs;
  await m.advance(2000);
  assert.ok(texts(m.section("claude")).includes("Switching…"), "the tab shows the card's switch");
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  assert.ok(m.subs.busyOf("claude"), "the tab's actions wait for it");
  m.subs.acctMenu = null;
  finish();
  await m.settle();
  await m.advance(2000);
  assert.ok(find(m.section("claude"), "limits-acct-use-aaaaaaaaaaaa"), "the tab lists the new live account at once");
  assert.ok(!texts(m.section("claude")).includes("Switching…"));
  // Use in the tab while the block's round runs: the card shows it without waiting for the round.
  m.answers.switch = () => { m.answers.list = () => ({ stdout: JSON.stringify(ACCOUNTS) }); return { stdout: JSON.stringify({ ok: true, switched: true }) }; };
  m.block.busy = true;
  m.click("limits-acct-use-aaaaaaaaaaaa");
  await m.settle();
  await m.advance(2000);
  m.mod = m.block;
  assert.ok(find(m.card("claude"), "limits-quick-use-bbbbbbbbbbbb"), "the card lists the tab's switch");
});

test("accounts in sync: a copy that closes mid-action no longer holds the other copy", async () => {
  const m = accountMachine();
  await m.start();
  await m.openSubs();
  m.answers.switch = () => new Promise(() => {});
  m.click("limits-acct-use-bbbbbbbbbbbb");
  assert.equal(m.block.busyOf("claude"), "switch:bbbbbbbbbbbb");
  m.subs.close();
  assert.equal(m.block.busyOf("claude"), null);
});

test("accounts in sync: a switch made outside both (a rotation round) reaches an open tab; a copy with no accounts closes", async () => {
  const swapped = JSON.parse(JSON.stringify(ACCOUNTS));
  swapped.accounts[0] = { ...swapped.accounts[0], live: false, readDir: ACCT_DIR("aaaaaaaaaaaa") };
  swapped.accounts[1] = { ...swapped.accounts[1], live: true, readDir: null };
  const m = accountMachine();
  await m.start();
  await m.openSubs();
  assert.ok(find(m.section("claude"), "limits-acct-use-bbbbbbbbbbbb"));
  m.answers.list = () => ({ stdout: JSON.stringify(swapped) });
  await m.advance(60000);
  await m.advance(2000);
  assert.ok(find(m.section("claude"), "limits-acct-use-aaaaaaaaaaaa"), "the tab lists the switch the block's round found");
  assert.doesNotThrow(() => new m.ctx.Mod().close(), "an account dialog or rotation-runner copy keeps no accounts");
});

// Local change: subscription rotation (bin/account-rotate.py).
test("rotation: each save writes every reading with its account; a live key read before a switch is left out", async () => {
  const m = accountMachine();
  await m.start();
  const last = () => JSON.parse(m.writes.filter((w) => w.path.endsWith("/t3-limits/usage.json")).at(-1).text);
  const snap = last();
  assert.equal(snap.readings.claude.account, "aaaaaaaaaaaa");
  assert.equal(snap.readings["claude@bbbbbbbbbbbb"].account, "bbbbbbbbbbbb");
  assert.deepEqual(plain(snap.readings.claude.windows.map((w) => w.used)), [8, 47]);
  delete m.mod.state.claude.account;
  m.mod.save();
  await m.settle();
  assert.ok(!last().readings.claude && last().readings["claude@bbbbbbbbbbbb"]);
});

test("rotation: usage.json is replaced on every save, not only created once", async () => {
  const m = accountMachine();
  m.files.set(`${HOME}/.config/herdr-app/data/t3-limits/usage.json`, JSON.stringify({ writtenAt: 1, readings: {} }));
  await m.start();
  const writes = () => m.writes.filter((w) => w.path.endsWith("/t3-limits/usage.json"));
  const first = writes().length;
  assert.ok(first >= 1);
  m.now += 1000;
  m.mod.save();
  m.mod.save();
  await m.settle();
  assert.ok(writes().length > first);
  assert.equal(JSON.parse(m.files.get(`${HOME}/.config/herdr-app/data/t3-limits/usage.json`)).writtenAt, m.now);
});

// Local change: get_usage answered from Claude Code's own snapshot (rate_limits null).
const FROM_SNAPSHOT = { stdout: claudeStdout({ rate_limits_available: true, rate_limits: null }) };
const claudeConfig = (m, { account = "uuid-a", owner = "uuid-a", age = 30000 } = {}) => ({ stdout: JSON.stringify({ account, cache: {
  fetchedAtMs: m.now - age, accountUuid: owner, utilization: {
    five_hour: { utilization: 2, resets_at: "2026-11-03T15:00:00Z" }, seven_day: { utilization: 87, resets_at: "2026-11-05T06:59:59Z" },
    extra_usage: { is_enabled: false }, spend: { used: { amount_minor: 0, currency: "USD", exponent: 2 }, limit: null, enabled: false },
    limits: [{ kind: "session", percent: 2 }, { kind: "weekly_scoped", percent: 5, resets_at: "2026-11-05T06:59:59Z", scope: { model: { display_name: "Fable" } } }],
  } } }) });

test("Claude: an answer from Claude Code's snapshot reads the snapshot, dated when it was fetched", async () => {
  let config = (m) => claudeConfig(m);
  const m = accountMachine(ACCOUNTS, { liveProbe: () => FROM_SNAPSHOT });
  const exec = m.ctx.exec;
  m.ctx.exec = async (cmd, args) => [cmd, ...args].join(" ").includes("cachedUsageUtilization") ? { code: 0, stderr: "", ...config(m) } : exec(cmd, args);
  await m.start();
  const s = m.mod.state.claude;
  assert.deepEqual(plain(s.windows.map((w) => [w.label, w.used])), [["5h", 2], ["Weekly", 87], ["Weekly · Fable", 5]]);
  assert.equal(s.checkedAt, m.now - 30000);
  assert.equal(s.error, null);
  assert.ok(!texts(m.card("claude")).includes("No limits to read."));
  // Another account's snapshot, or one too old: the last numbers stay, with the error.
  for (const next of [(m) => claudeConfig(m, { owner: "uuid-b" }), (m) => claudeConfig(m, { age: 11 * 60000 }), () => ({ stdout: "" })]) {
    config = next;
    await m.advance(60000);
    assert.deepEqual(plain(m.mod.state.claude.windows.map((w) => w.used)), [2, 87, 5]);
    assert.match(m.mod.state.claude.error, /without its limits/);
    assert.equal(m.mod.state.claude.failures, 0, "no broken login: no backoff");
    assert.equal(m.mod.state.claude.nextAt, m.now + 60000, "read again on the one-minute schedule");
  }
  // A real answer again: read at the next minute.
  config = (m) => claudeConfig(m, { age: 1000 });
  await m.advance(60000);
  assert.equal(m.mod.state.claude.error, null);
  assert.equal(m.mod.state.claude.checkedAt, m.now - 1000);
  assert.ok(!texts(m.card("claude")).includes("No limits to read."));
});

test("Claude: a snapshot older than the windows shown keeps them", async () => {
  const m = accountMachine(ACCOUNTS);
  let probe = () => ({ stdout: usageOf(8, 47) });
  const exec = m.ctx.exec;
  m.ctx.exec = async (cmd, args) => {
    const script = [cmd, ...args].join(" ");
    if (script.includes("cachedUsageUtilization")) return { code: 0, stderr: "", ...claudeConfig(m, { age: 90000 }) };
    if (script.includes("get_usage") && script.endsWith(" sh ")) return { code: 0, stderr: "", ...probe() };
    return exec(cmd, args);
  };
  await m.start();
  const at = m.mod.state.claude.checkedAt;
  probe = () => FROM_SNAPSHOT;
  await m.advance(60000);
  assert.equal(m.mod.state.claude.checkedAt, at);
  assert.deepEqual(plain(m.mod.state.claude.windows.map((w) => w.used)), [8, 47]);
  // A card open right after a read reuses it, though the data is older than CLICK_GAP.
  m.mod.state.claude.checkedAt = m.now - 5 * 60000;
  const probes = () => m.execs.filter((e) => e.join(" ").includes("get_usage") && e.join(" ").endsWith(" sh ")).length;
  const before = probes();
  m.mod.refresh(m.cx, "claude", { ifStale: true });
  await m.settle();
  assert.equal(probes(), before);
});

test("rotation: the tab shows the Auto rotate switch with its last decision and flips it", async () => {
  const m = accountMachine();
  const status = (enabled) => ({ stdout: JSON.stringify({ runner: { lastTick: m.now - 60000 }, providers: { claude: {
    enabled, decision: { action: "alert", reason: "Work 5h 99%, no free account" },
    lastSwitch: { from: "bbbbbbbbbbbb", to: "aaaaaaaaaaaa", at: m.now - 600000, reason: "Side 5h 99%" } } } }) });
  let on = true;
  featurePrograms(m, { "account-rotate.py status": () => status(on),
    "account-rotate.py feature claude enabled off": () => { on = false; return { stdout: "{}" }; },
    "features.py json": () => ({ stdout: JSON.stringify({ claude: { enabled: on }, codex: {} }) }) });
  await m.start();
  await m.openSubs();
  const words = texts(m.section("claude")).join(" ");
  assert.equal(texts(find(m.tree, "limits-feature-claude-enabled-btn"))[0], "On");
  assert.ok(words.includes("Rotated to Work 10m ago: Side 5h 99%") && words.includes("Work 5h 99%, no free account"), words);
  m.mod.accounts.codex.accounts = otherList("codex").accounts;
  m.mod.rotation.providers.codex = { enabled: true, decision: { action: "wait", reason: "both accounts at 99%" } };
  const codex = texts(m.section("codex")).join(" ");
  assert.ok(codex.includes("both accounts at 99%") && !codex.includes("Rotated to Work"), "each provider's own line");
  m.click("limits-feature-claude-enabled-btn");
  await m.settle();
  assert.ok(plain(m.execs).some((e) => e.join(" ").includes("account-rotate.py feature claude enabled off")));
  m.render();
  assert.equal(texts(find(m.tree, "limits-feature-claude-enabled-btn"))[0], "Off");
  assert.ok(!texts(m.section("claude")).join(" ").includes("Rotated to Work"), "no decision line while off");
});

test("subscriptions: the tab takes the keyboard as it opens, and its first frame draws the whole header", async () => {
  const m = accountMachine();
  await m.start();
  const before = m.focuses, opening = m.openSubs();
  assert.equal(m.focuses, before + 1, "init() takes the keyboard, so Esc closes the dialog before a click");
  const first = m.render();
  assert.ok(["herdr-settings-esc", "herdr-settings-tab-orchestrator", "herdr-settings-tab-subscriptions"].every((id) => find(first, id)));
  assert.ok(!find(first, "limits-acct-aaaaaaaaaaaa"), "drawn before the accounts are read");
  await opening;
  assert.ok(find(m.render(), "limits-acct-aaaaaaaaaaaa"));
  assert.equal(m.focuses, before + 1, "a redraw never takes the keyboard");
});

// ACCOUNT FEATURES: every switch starts off (features.py json answers false or nothing), with the terms note above.
test("subscriptions: every automatic feature shows Off until turned on; the terms note leads the tab", async () => {
  const m = accountMachine();
  featurePrograms(m, { "features.py json": () => ({ stdout: JSON.stringify({ claude: {}, codex: {} }) }) });
  await m.start();
  await m.openSubs();
  const tree = m.render();
  assert.ok(texts(tree).some((x) => x.includes("against that provider's terms")));
  const switches = plain(ids(tree)).filter((k) => /^limits-feature-.*-btn$/.test(k));
  assert.deepEqual(switches, ["claude-enabled", "claude-resume", "claude-resetCredits", "claude-ccSwitch", "claude-approveMoves",
    "codex-enabled", "codex-resume", "codex-resetCredits"].map((k) => `limits-feature-${k}-btn`));
  assert.ok(switches.every((k) => texts(find(tree, k))[0] === "Off"));
  // Manual management works with every switch off.
  assert.ok(find(tree, "limits-acct-use-bbbbbbbbbbbb") && find(tree, "limits-acct-add-btn"));
  // SETTINGS DIALOG: the frame's tabs; Orchestrator closes this dialog and opens herdr-settings.
  m.click("herdr-settings-tab-orchestrator");
  assert.deepEqual(plain(m.closed), ["ov-subs"]);
  assert.deepEqual([m.lastOverlay().mod, m.lastOverlay().kind], ["herdr-settings", "dialog"]);
});

test("rotation: the block runs one detached tick at start and every minute (NO OS BACKGROUND JOBS)", async () => {
  const m = accountMachine();
  await m.start();
  const ticks = () => plain(m.execs).filter((e) => e[0] === "/bin/sh" && e.join(" ").includes("nohup python3 -B \"$1\" tick --spaced"));
  assert.equal(ticks().length, 1);
  assert.ok(ticks()[0].includes("/w/_herdr/bin/account-rotate.py") && ticks()[0].at(-1).endsWith("/t3-limits/rotation/runner.err"));
  await m.advance(60000);
  assert.equal(ticks().length, 2);
});

test("rotation: the work-side runner copy only ticks (spaced by the script) and publishes nothing", async () => {
  const m = machine({ overlay: { role: "rotation-runner" } });
  await m.start();
  const ticks = () => plain(m.execs).filter((e) => e.join(" ").includes("nohup python3 -B \"$1\" tick --spaced"));
  assert.equal(ticks().length, 1);
  assert.equal(m.execs.length, 1, "no usage reads, no status");
  assert.equal(m.timers.length, 1);
  await m.advance(60000);
  assert.equal(ticks().length, 2);
  assert.deepEqual(Object.keys(m.shared), []);
});

test("an account request whose command reached another copy still runs once", async () => {
  const m = accountMachine();
  await m.start();
  await m.openSubs();
  const captures = () => accountCalls(m).filter((c) => c === "capture").length;
  m.shared["t3-limits.request"] = { provider: "claude", cmd: "capture", seq: "s1", at: m.now };
  await m.advance(2000);
  await m.settle();
  assert.equal(m.shared["t3-limits.request"].done, true);
  assert.equal(captures(), 1, "the request ran");
  await m.advance(2000);
  await m.settle();
  assert.equal(captures(), 1, "not twice");
});

test("rotation: a last round older than 5 min shows in the tab", async () => {
  const m = accountMachine();
  const status = { stdout: JSON.stringify({ runner: { lastTick: m.now - 12 * 60000 }, providers: { claude: { enabled: true, decision: { action: "stay", reason: "no free account's weekly window ends sooner" } } } }) };
  featurePrograms(m, { "account-rotate.py status": () => status });
  await m.start();
  await m.openSubs();
  assert.ok(texts(m.section("claude")).join(" ").includes("Auto rotate last ran 12m ago"), texts(m.section("claude")).join(" "));
});

test("rotation: no round at all for 5 min shows in the tab", async () => {
  const m = accountMachine();
  const status = { stdout: JSON.stringify({ runner: { lastTick: null }, providers: { claude: { enabled: true, decision: { action: "stay", reason: "no free account's weekly window ends sooner" } } } }) };
  featurePrograms(m, { "account-rotate.py status": () => status });
  await m.start();
  await m.openSubs();
  assert.ok(!texts(m.section("claude")).join(" ").includes("Auto rotate has not run yet"));
  m.mod.startedAt -= 6 * 60000;
  assert.ok(texts(m.section("claude")).join(" ").includes("Auto rotate has not run yet"), texts(m.section("claude")).join(" "));
});

test("accounts: a failed switch shows its error in the row", async () => {
  const m = accountMachine();
  m.answers.switch = () => ({ code: 1, stdout: JSON.stringify({ ok: false, error: "Side is signed out or its sign-in expired: Sign in again" }) });
  await m.start();
  await m.openSubs();
  m.click("limits-acct-use-bbbbbbbbbbbb");
  await m.settle();
  assert.ok(texts(m.section("claude")).some((s) => s.startsWith("Side is signed out")));
});

test("accounts: a row's ⋯ opens its menu over the tab; its choices rename, reorder and remove", async () => {
  const m = accountMachine();
  await m.start();
  await m.openSubs();
  const section = m.section("claude");
  assert.ok(!find(section, "limits-acct-manage") && !find(section, "limits-acct-remove-aaaaaaaaaaaa"), "no inline actions");
  assert.equal(m.menuItems(), null, "closed");
  const opened = m.overlays.length;
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  assert.deepEqual(m.menuItems(), [["rename", true], ["login", true], ["up", false], ["down", true], ["deactivate", true], ["remove", true]],
    "drawn in the tab; live: Remove enabled; first: no Up");
  assert.equal(m.overlays.length, opened, "no Herdr overlay for the menu");
  // Remove… opens the confirm dialog over the tab.
  m.click("limits-acct-menu-remove");
  const confirm = m.lastOverlay();
  assert.deepEqual([confirm.kind, confirm.props.role, confirm.props.mode, confirm.props.title], ["dialog", "acct-dialog", "confirm", "Remove Work?"]);
  assert.equal(confirm.props.detail, "Side becomes the active Claude Code account first, then this login is deleted on this machine. Nothing is revoked.");
  assert.equal(m.menuItems(), null);
  m.click("limits-acct-menu-bbbbbbbbbbbb");
  assert.deepEqual(m.menuItems(), [["rename", true], ["login", true], ["up", true], ["down", false], ["deactivate", true], ["remove", true]],
    "parked: no Use a reset… while Reset credits is off");
  m.click("limits-acct-menu-remove");
  assert.ok(m.lastOverlay().props.detail.startsWith("Deletes its saved login on this machine"));
  // Move down runs at once from the menu.
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  m.click("limits-acct-menu-down");
  await m.settle();
  assert.equal(m.menuItems(), null, "a chosen item closes the menu");
  await m.request({ provider: "claude", id: "bbbbbbbbbbbb", cmd: "rename", label: " Personal " });
  m.answers.remove = () => {
    m.answers.list = () => ({ stdout: JSON.stringify({ ...ACCOUNTS, accounts: ACCOUNTS.accounts.slice(0, 1) }) });
    return { stdout: JSON.stringify({ ok: true }) };
  };
  await m.request({ provider: "claude", id: "bbbbbbbbbbbb", cmd: "remove" });
  assert.deepEqual(accountCalls(m).filter((c) => c !== "list"),
    ["move aaaaaaaaaaaa down", "rename bbbbbbbbbbbb Personal", "remove bbbbbbbbbbbb"]);
  assert.equal(m.mod.state["claude@bbbbbbbbbbbb"], undefined);
  // A request seen before, one too old, or for an account not in the list does nothing.
  const seen = m.shared["t3-limits.request"];
  m.waiters.shift()?.("request");
  await m.settle();
  await m.request({ provider: "claude", id: "aaaaaaaaaaaa", cmd: "down", at: m.now - 60000 });
  await m.request({ provider: "claude", id: "cccccccccccc", cmd: "rename", label: "X" });
  assert.equal(accountCalls(m).filter((c) => c !== "list").length, 3, `ignored after ${seen.seq}`);
  // While another action runs, a choice is refused with a note under its row.
  m.mod.acct.claude.busy = "switch:x";
  await m.request({ provider: "claude", id: "aaaaaaaaaaaa", cmd: "rename", label: "New" });
  assert.match(m.mod.acct.claude.errors.aaaaaaaaaaaa, /Another account action is running/);
});

test("accounts: removing the live account hands over to the next one, or signs out", async () => {
  const after = { ...ACCOUNTS, liveKey: "ub:o", accounts: [{ ...ACCOUNTS.accounts[1], live: true, readDir: null }] };
  const m = accountMachine();
  m.answers.remove = () => {
    m.answers.list = () => ({ stdout: JSON.stringify(after) });
    return { stdout: JSON.stringify({ ok: true, removed: true, switchedTo: "bbbbbbbbbbbb", signedOut: false }) };
  };
  await m.start();
  await m.openSubs();
  // A next account whose read failed (likely signed out) is not promised.
  const kept = m.mod.state["claude@bbbbbbbbbbbb"];
  m.mod.state["claude@bbbbbbbbbbbb"] = { ...kept, windows: [], error: "signed out" };
  m.render();
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  m.click("limits-acct-menu-remove");
  assert.match(m.lastOverlay().props.detail, /^No other account can take over: Claude Code is signed out on this machine/);
  m.mod.state["claude@bbbbbbbbbbbb"] = kept;
  await m.request({ provider: "claude", id: "aaaaaaaaaaaa", cmd: "remove" });
  assert.ok(accountCalls(m).includes("remove aaaaaaaaaaaa"));
  assert.equal(m.mod.state["claude@bbbbbbbbbbbb"], undefined, "the new live account's numbers moved to the chip");
  assert.ok(m.mod.state.claude?.windows?.length, "the chip stays");
  m.answers.remove = () => ({ stdout: JSON.stringify({ ok: true, removed: true, switchedTo: null, signedOut: true,
    warning: "running Claude Code sessions need /login once their token expires" }) });
  await m.request({ provider: "claude", id: "bbbbbbbbbbbb", cmd: "remove" });
  assert.ok(accountCalls(m).includes("remove bbbbbbbbbbbb"));
  assert.ok(m.mod.acct.claude.errors[""].startsWith("Removed; running Claude Code sessions"));
});

test("accounts: a parked account that never read shows its error and a Sign in link in the tab", async () => {
  const m = accountMachine();
  m.ctx.exec = ((exec) => async (cmd, args) => ([cmd, ...args].join(" ").endsWith(ACCT_DIR("bbbbbbbbbbbb"))
    ? (m.execs.push([cmd, ...args]), { code: 1, stdout: "", stderr: "Not logged in" }) : exec(cmd, args)))(m.ctx.exec);
  await m.start();
  assert.ok(m.mod.state["claude@bbbbbbbbbbbb"].error && !m.mod.state["claude@bbbbbbbbbbbb"].checkedAt);
  const snap = JSON.parse(m.writes.filter((w) => w.path.endsWith("/t3-limits/usage.json")).at(-1).text);
  assert.ok(snap.errors["claude@bbbbbbbbbbbb"]);
  assert.equal(snap.readings["claude@bbbbbbbbbbbb"], undefined, "the rotation still sees no reading");
  await m.openSubs();
  assert.ok(texts(m.section("claude")).some((x) => x.startsWith("Could not read: ")));
  assert.ok(find(m.render(), "limits-acct-signin-bbbbbbbbbbbb"));
});

test("accounts: + Add account opens a name dialog; its name runs add, then claude auth login in the new folder", async () => {
  const m = accountMachine();
  const dir = ACCT_DIR("cccccccccccc");
  m.answers.add = () => ({ stdout: JSON.stringify({ ok: true, id: "cccccccccccc", dir }) });
  m.answers.register = () => ({ code: 1, stdout: JSON.stringify({ ok: false, error: "not signed in yet: finish the login in its tab" }) });
  await m.start();
  await m.openSubs();
  m.click("limits-acct-add-btn");
  const dialog = m.lastOverlay();
  assert.deepEqual([dialog.kind, dialog.props.role, dialog.props.mode, dialog.props.cmd, dialog.props.provider, dialog.props.title],
    ["dialog", "acct-dialog", "input", "add", "claude", "Add Claude Code account"]);
  await m.request({ provider: "claude", id: null, cmd: "add", label: "Third" });
  assert.ok(accountCalls(m).includes("add --label Third"));
  const tab = m.runs.find((r) => r[0] === "tab.new");
  assert.deepEqual(plain(tab[1].argv), ["env", "-u", "CLAUDE_SECURESTORAGE_CONFIG_DIR", `CLAUDE_CONFIG_DIR=${dir}`, "claude", "auth", "login"]);
  assert.equal(tab[1].space, "sp1");
  assert.ok(m.mod.acct.claude.waiting.has("cccccccccccc"));
  // The Usage block waits for the login too, so closing the dialog does not lose it.
  assert.deepEqual(plain(m.shared["t3-limits.accounts-seq"].logins), [{ provider: "claude", id: "cccccccccccc" }]);
  await m.advance(2000);
  assert.ok(m.block.acct.claude.waiting.has("cccccccccccc"));
  // The login tab's check (every few seconds) takes the login once it is there.
  m.answers.register = () => ({ stdout: JSON.stringify({ ok: true, id: "cccccccccccc" }) });
  await m.advance(4000);
  assert.ok(accountCalls(m).includes("register cccccccccccc"));
  assert.ok(!m.mod.acct.claude.waiting.has("cccccccccccc"));
  assert.ok(!m.block.acct.claude.waiting.has("cccccccccccc"));
});

test("accounts: a login of an account already stored shows on the section; rename and move read nothing again", async () => {
  const m = accountMachine();
  const dir = ACCT_DIR("cccccccccccc");
  m.answers.add = () => ({ stdout: JSON.stringify({ ok: true, id: "cccccccccccc", dir }) });
  m.answers.register = () => ({ code: 1, stdout: JSON.stringify({ ok: false, error: "Already added: Side" }) });
  await m.start();
  await m.openSubs();
  await m.request({ provider: "claude", cmd: "add", label: "Again" });
  await m.advance(4000);
  assert.equal(m.mod.acct.claude.errors[""], "Already added: Side");
  assert.ok(texts(m.section("claude")).includes("Already added: Side"));
  const probes = () => m.calls.filter((c) => c.script.includes("get_usage")).length;
  const before = probes();
  await m.request({ provider: "claude", id: "aaaaaaaaaaaa", cmd: "down" });
  await m.request({ provider: "claude", id: "aaaaaaaaaaaa", cmd: "rename", label: "Main" });
  assert.equal(probes(), before);
});

test("accounts: the tab and the block both wait for a login; one register takes it, the other copy takes its outcome", async () => {
  for (const [first, then, check] of [
    // An account already stored: the first register drops the new one; a second would find no account.
    [{ ok: false, error: "Already added: Side" }, { ok: false, error: "no account cccccccccccc" },
      (m) => [m.subs, m.block].forEach((c) => assert.equal(c.acct.claude.errors[""], "Already added: Side"))],
    // A login taken into the live slot: a second register would find the folder empty and wait for 10 minutes.
    [{ ok: true }, { ok: false, error: "not signed in yet" },
      (m) => [m.subs, m.block].forEach((c) => assert.equal(c.acct.claude.waiting.size, 0, "no copy keeps waiting"))],
  ]) {
    const m = accountMachine();
    m.answers.add = () => ({ stdout: JSON.stringify({ ok: true, id: "cccccccccccc", dir: ACCT_DIR("cccccccccccc") }) });
    let calls = 0;
    m.answers.register = () => { const r = calls++ === 0 ? first : then; return { code: r.ok ? 0 : 1, stdout: JSON.stringify(r) }; };
    await m.start();
    await m.openSubs();
    await m.request({ provider: "claude", cmd: "add", label: "Again" });
    await m.advance(12000);
    assert.equal(calls, 1, "one register for the login");
    check(m);
  }
});

test("accounts: a live login that is not stored gets its own row (Save, Remove); CC Switch import only when there is one", async () => {
  const m = accountMachine({ ...ACCOUNTS, unknownLive: { key: "uc:o", email: "c@example.com" }, ccSwitch: 2 });
  await m.start();
  await m.openSubs();
  let card = m.section("claude");
  assert.ok(find(card, "limits-acct-live") && texts(find(card, "limits-acct-live")).includes("c@example.com"));
  m.click("limits-acct-menu-live");
  assert.deepEqual(m.menuItems(), [["capture", true], ["remove", true]]);
  m.click("limits-acct-menu-capture");
  await m.settle();
  m.render();
  m.click("limits-acct-import");
  await m.settle();
  m.render();
  m.click("limits-acct-menu-live");
  m.click("limits-acct-menu-remove");
  assert.match(m.lastOverlay().props.detail, /^Side becomes the active Claude Code account first/, "a stored account takes over");
  assert.equal(m.lastOverlay().props.key, "uc:o", "the dialog names the login it would remove");
  await m.request({ provider: "claude", id: "live", key: "uc:o", cmd: "remove" });
  assert.deepEqual(accountCalls(m).filter((c) => c !== "list"), ["capture", "import-cc-switch", "remove-live uc:o"]);
  const plainM = accountMachine();
  await plainM.start();
  await plainM.openSubs();
  card = plainM.section("claude");
  assert.ok(!find(card, "limits-acct-live") && !find(card, "limits-acct-import"));
});

const drawnRow = (root, id) => {
  const row = find(root, id);
  if (!row) return null;
  const [dot, name, ...rest] = row.items;
  return [dot.style.bg[0], name.style.text_color[0], texts(name)[0], ...rest.map((el) => {
    if (el.key) return el.key;
    const [cell] = el.items;
    return [texts(cell)[0], cell.key, cell.style.text_color[0], Boolean(cell.handlers.on_click)];
  })];
};
const rowBox = (root, id) => nodes(root).find((n) => n.items.some((c) => c?.key === id));
const linesBelow = (root, id) => rowBox(root, id).items.slice(1).map(texts);
const STATES = { ...ACCOUNTS, accounts: [...ACCOUNTS.accounts,
  { id: "cccccccccccc", label: "New", key: null, dir: ACCT_DIR("cccccccccccc"), live: false, readDir: ACCT_DIR("cccccccccccc"), pending: true },
  { id: "dddddddddddd", label: "Broken", key: "ud:o", dir: ACCT_DIR("dddddddddddd"), live: false, readDir: ACCT_DIR("dddddddddddd"), pending: false }] };
async function rowMachine(list) {
  const m = accountMachine(list);
  m.answers.register = () => ({ code: 1, stdout: JSON.stringify({ ok: false, error: "not signed in yet" }) });
  await m.start();
  await m.openSubs();
  return m;
}

test("account rows: what each state shows in the tab", async () => {
  const m = await rowMachine(STATES);
  m.mod.state["claude@dddddddddddd"] = { windows: null, error: "signed out" };
  const work = ["#d97757", "#fff", "Work", "limits-acct-usage-claude", ["Active", null, "#aaa", false], "limits-acct-menu-pop-aaaaaaaaaaaa"];
  const other = (id, label, status) => ["#333", "#aaa", label, `limits-acct-usage-claude@${id}`, status, `limits-acct-menu-pop-${id}`];
  let tab = m.section("claude");
  assert.deepEqual(drawnRow(tab, "limits-acct-aaaaaaaaaaaa"), work);
  assert.deepEqual(drawnRow(tab, "limits-acct-bbbbbbbbbbbb"), other("bbbbbbbbbbbb", "Side", ["Use", "limits-acct-use-bbbbbbbbbbbb", "#aaa", true]));
  assert.deepEqual(drawnRow(tab, "limits-acct-cccccccccccc"), ["#333", "#aaa", "New", "limits-acct-menu-pop-cccccccccccc"], "no numbers and no Use before its sign-in");
  assert.deepEqual(drawnRow(tab, "limits-acct-dddddddddddd"), other("dddddddddddd", "Broken", ["Use", "limits-acct-use-dddddddddddd", "#aaa", true]));
  assert.deepEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"].map((id) => linesBelow(tab, `limits-acct-${id}`)),
    [[], [], [["Waiting for sign-in in its tab…"]], [["Could not read: signed out", "Sign in"]]]);
  assert.ok(find(tab, "limits-acct-signin-dddddddddddd").handlers.on_click);
  assert.deepEqual(plain(rowBox(tab, "limits-acct-bbbbbbbbbbbb").style.gap), [2]);
  assert.ok(find(tab, "limits-acct-bbbbbbbbbbbb").items[3].style.justify_end, "Use at the right edge of its column");
  assert.equal(find(tab, "limits-acct-live"), null);

  m.mod.acct.claude.busy = "switch:bbbbbbbbbbbb";
  m.mod.acct.claude.waiting.add("bbbbbbbbbbbb");
  Object.assign(m.mod.acct.claude.errors, { aaaaaaaaaaaa: "not moved", bbbbbbbbbbbb: "locked" });
  tab = m.section("claude");
  assert.deepEqual(drawnRow(tab, "limits-acct-aaaaaaaaaaaa"), work);
  assert.deepEqual(drawnRow(tab, "limits-acct-bbbbbbbbbbbb"), other("bbbbbbbbbbbb", "Side", ["Switching…", null, "#888", false]));
  assert.deepEqual(drawnRow(tab, "limits-acct-dddddddddddd")[4], ["Use", "limits-acct-use-dddddddddddd", "#888", false], "off while another action runs");
  assert.ok(!find(tab, "limits-acct-signin-dddddddddddd").handlers.on_click);
  assert.deepEqual(linesBelow(tab, "limits-acct-aaaaaaaaaaaa"), [["not moved"]]);
  assert.deepEqual(linesBelow(tab, "limits-acct-bbbbbbbbbbbb"), [["Waiting for sign-in in its tab…"], ["locked"]]);
  const error = rowBox(tab, "limits-acct-bbbbbbbbbbbb").items.at(-1);
  assert.deepEqual([error.style.text_color[0], error.style.pl[0]], ["#f0a33a", 12]);
});

test("account rows: the card shows the signed-in accounts with Active or Use, and no menu", async () => {
  const m = await rowMachine(STATES);
  m.mod = m.block;
  const work = ["#d97757", "#fff", "Work", "limits-acct-usage-claude", ["Active", null, "#aaa", false]];
  let card = m.card("claude");
  assert.deepEqual(plain(ids(find(card, "limits-quick-claude"))).filter((id) => /^limits-quick-(?!use-)/.test(id)),
    ["limits-quick-claude", "limits-quick-aaaaaaaaaaaa", "limits-quick-bbbbbbbbbbbb", "limits-quick-dddddddddddd"], "not the one still waiting for its sign-in");
  assert.deepEqual(drawnRow(card, "limits-quick-aaaaaaaaaaaa"), work);
  assert.deepEqual(drawnRow(card, "limits-quick-bbbbbbbbbbbb"),
    ["#333", "#aaa", "Side", "limits-acct-usage-claude@bbbbbbbbbbbb", ["Use", "limits-quick-use-bbbbbbbbbbbb", "#aaa", true]]);
  assert.deepEqual(linesBelow(card, "limits-quick-bbbbbbbbbbbb"), []);
  assert.equal(rowBox(card, "limits-quick-bbbbbbbbbbbb").style.gap, undefined);

  m.mod.acct.claude.busy = "switch:bbbbbbbbbbbb";
  m.mod.acct.claude.errors.bbbbbbbbbbbb = "locked";
  card = m.card("claude");
  assert.deepEqual(drawnRow(card, "limits-quick-aaaaaaaaaaaa"), work);
  assert.deepEqual(drawnRow(card, "limits-quick-bbbbbbbbbbbb")[4], ["Switching…", null, "#888", false]);
  assert.deepEqual(drawnRow(card, "limits-quick-dddddddddddd")[4], ["Use", "limits-quick-use-dddddddddddd", "#888", false]);
  assert.deepEqual(linesBelow(card, "limits-quick-bbbbbbbbbbbb"), [["locked"]]);
  const error = rowBox(card, "limits-quick-bbbbbbbbbbbb").items.at(-1);
  assert.deepEqual([error.style.text_color[0], error.style.pl[0]], ["#f0a33a", 12]);
});

const [WORK, SIDE] = ACCOUNTS.accounts, off = (a) => ({ ...a, deactivated: true });
const listOf = (...accounts) => ({ ...ACCOUNTS, liveKey: accounts.find((a) => a.live)?.key ?? null, accounts });

test("deactivated accounts: a dimmed row with Activate in the tab, nothing on the card", async () => {
  const m = await rowMachine(listOf(WORK, off(SIDE), STATES.accounts[2]));
  const tab = m.section("claude");
  assert.deepEqual(drawnRow(tab, "limits-acct-bbbbbbbbbbbb"),
    ["#333", "#888", "Side", "limits-acct-usage-claude@bbbbbbbbbbbb", ["Deactivated", null, "#888", false], "limits-acct-menu-pop-bbbbbbbbbbbb"]);
  assert.deepEqual(plain(find(tab, "limits-acct-aaaaaaaaaaaa").items[3].style.w), plain(find(tab, "limits-acct-bbbbbbbbbbbb").items[3].style.w));
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  m.click("limits-acct-menu-remove");
  assert.match(m.lastOverlay().props.detail, /^No other account can take over/);
  m.click("limits-acct-menu-cccccccccccc");
  assert.deepEqual(m.menuItems().map(([cmd]) => cmd), ["rename", "login", "remove"], "not before its sign-in");
  m.click("limits-acct-menu-bbbbbbbbbbbb");
  assert.deepEqual(m.menuItems().map(([cmd]) => cmd), ["rename", "login", "up", "down", "activate", "remove"]);
  m.click("limits-acct-menu-activate");
  await m.settle();
  assert.ok(accountCalls(m).includes("activate bbbbbbbbbbbb"));
  m.mod = m.block;
  const card = m.card("claude");
  assert.ok(find(card, "limits-quick-aaaaaaaaaaaa") && !find(card, "limits-quick-bbbbbbbbbbbb"));
});

test("deactivated accounts: they are still read, and alone they keep no chip", async () => {
  const m = accountMachine(listOf(off(SIDE)), { liveProbe: () => ({ stdout: claudeStdout({ rate_limits_available: false }) }) });
  await m.start();
  assert.equal(m.mod.state["claude@bbbbbbbbbbbb"].windows[0].used, 2);
  assert.equal(find(m.render(), "limits-claude"), null);
});

test("deactivated accounts: one signed in outside Herdr is Active and can be activated", async () => {
  const m = await rowMachine(listOf(off(WORK), SIDE));
  assert.deepEqual(drawnRow(m.section("claude"), "limits-acct-aaaaaaaaaaaa")[4], ["Active", null, "#aaa", false]);
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  assert.ok(m.menuItems().some(([cmd]) => cmd === "activate"));
  m.mod = m.block;
  assert.ok(find(m.card("claude"), "limits-quick-aaaaaaaaaaaa"));
});

test("deactivating the active account shows the next one at once; a refusal and a warning show on its row", async () => {
  const m = await rowMachine(ACCOUNTS);
  const deactivate = async (answer) => {
    m.answers.deactivate = () => answer;
    m.click("limits-acct-menu-aaaaaaaaaaaa");
    m.click("limits-acct-menu-deactivate");
    await m.settle();
  };
  await deactivate({ code: 1, stdout: JSON.stringify({ ok: false, error: "No other account can take over: Work stays active" }) });
  assert.deepEqual(linesBelow(m.section("claude"), "limits-acct-aaaaaaaaaaaa"), [["No other account can take over: Work stays active"]]);
  assert.equal(m.mod.state.claude.windows[0].used, 8);
  m.answers.list = () => ({ stdout: JSON.stringify(listOf(off({ ...WORK, live: false, readDir: WORK.dir }), { ...SIDE, live: true, readDir: null })) });
  await deactivate({ stdout: JSON.stringify({ ok: true, switchedTo: SIDE.id, warning: "sessions keep it" }) });
  assert.deepEqual([m.mod.state.claude.windows[0].used, m.mod.state["claude@aaaaaaaaaaaa"].windows[0].used], [2, 8]);
  assert.deepEqual(linesBelow(m.section("claude"), "limits-acct-aaaaaaaaaaaa"), [["Deactivated; sessions keep it"]]);
  assert.equal(drawnRow(m.section("claude"), "limits-acct-bbbbbbbbbbbb")[4][0], "Active");
  await m.advance(2000);
  assert.ok(!find(m.block.render(m.cx), "limits-quick-aaaaaaaaaaaa"));
});

test("deactivating an account that rotation just made live keeps every reading on its own row", async () => {
  const third = { ...SIDE, id: "dddddddddddd", key: "ud:o", label: "Third" };
  const m = await rowMachine(listOf(WORK, SIDE, third));
  const parked = { ...WORK, live: false, readDir: WORK.dir };
  m.answers.list = () => ({ stdout: JSON.stringify(listOf(parked, off(SIDE), { ...third, live: true, readDir: null })) });
  m.answers.deactivate = () => ({ stdout: JSON.stringify({ ok: true, switchedTo: third.id }) });
  m.click("limits-acct-menu-bbbbbbbbbbbb");
  m.click("limits-acct-menu-deactivate");
  await m.settle();
  assert.deepEqual(["claude@aaaaaaaaaaaa", "claude@bbbbbbbbbbbb"].map((k) => m.mod.state[k]?.windows[0].used), [8, 2]);
});

test("account rows: a live login that is not stored is Active in the tab and on the card", async () => {
  for (const [email, label] of [["c@example.com", "c@example.com"], [null, "Current login"]]) {
    const parked = ACCOUNTS.accounts.slice(1), m = await rowMachine({ ...ACCOUNTS, liveKey: "uc:o", unknownLive: { key: "uc:o", email }, accounts: parked });
    const row = ["#d97757", "#fff", label, "limits-acct-usage-claude", ["Active", null, "#aaa", false]];
    assert.deepEqual(drawnRow(m.section("claude"), "limits-acct-live"), [...row, "limits-acct-menu-pop-live"]);
    m.mod = m.block;
    assert.deepEqual(drawnRow(m.card("claude"), "limits-quick-live"), row);
    m.mod.accounts.claude.accounts = [];
    assert.equal(find(m.card("claude"), "limits-quick-claude"), null, "no stored account: nothing to switch");
  }
});

test("accounts: the menu's Rename opens the name dialog; its Save renames; the menu takes keys and closes; its Save renames and the card comes back", async () => {
  const m = accountMachine();
  await m.start();
  await m.openSubs();
  m.click("limits-acct-menu-bbbbbbbbbbbb");
  m.click("limits-acct-menu-rename");
  const rename = m.lastOverlay();
  assert.deepEqual([rename.kind, rename.props.mode, rename.props.cmd, rename.props.title, rename.props.value, rename.props.id],
    ["dialog", "input", "rename", "Rename Side", "Side", "bbbbbbbbbbbb"]);
  await m.request({ provider: "claude", id: "bbbbbbbbbbbb", cmd: "rename", label: "Personal" });
  assert.ok(accountCalls(m).includes("rename bbbbbbbbbbbb Personal"));
  // The menu: Esc closes it; a press outside closes it and the same press on ⋯ doesn't reopen it.
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  find(m.render(), "limits-acct-menu").handlers.on_key_down({ key: "escape" }, m.cx);
  assert.equal(m.menuItems(), null);
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  find(m.render(), "limits-acct-menu").handlers.on_mouse_down_out({}, m.cx);
  m.render();
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  assert.equal(m.menuItems(), null, "the press that closed it doesn't reopen it");
  m.now += 1000;
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  assert.ok(m.menuItems());
  // ↓ moves to the next enabled item (Up is off on the first row), Enter runs it.
  const keys = (k) => find(m.render(), "limits-acct-menu").handlers.on_key_down({ key: k }, m.cx);
  keys("down");
  keys("down");
  assert.equal(m.mod.menuAt, 3, "skips the disabled Move up");
  keys("enter");
  await m.settle();
  assert.ok(accountCalls(m).includes("move aaaaaaaaaaaa down"));
  // A menu whose row goes away (e.g. the account was removed elsewhere) closes.
  m.click("limits-acct-menu-bbbbbbbbbbbb");
  m.answers.list = () => ({ stdout: JSON.stringify({ ...ACCOUNTS, accounts: ACCOUNTS.accounts.slice(0, 1) }) });
  await m.mod.loadAccounts("claude");
  assert.equal(m.mod.acctMenu, null);
  m.answers.list = () => ({ stdout: JSON.stringify(ACCOUNTS) });
  await m.mod.loadAccounts("claude");
  // An account dialog closes the menu.
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  m.click("limits-acct-menu-rename");
  assert.equal(m.mod.acctMenu, null);
});

test("accounts: the dialog types a name or confirms; its choice goes to the block once", async () => {
  // A confirm dialog ignores an Enter that arrives right after it opens (a held Enter from the menu).
  const confirm = machine({ overlay: { role: "acct-dialog", overlay: "ov3", provider: "claude", id: "aaaaaaaaaaaa", mode: "confirm", cmd: "remove", title: "Remove Work?", detail: "D" } });
  await confirm.start();
  assert.equal(confirm.execs.length + confirm.timers.length, 0, "a dialog copy reads nothing and starts no timers");
  const key = (k) => confirm.render().handlers.on_key_down({ key: k }, confirm.cx);
  key("enter");
  assert.equal(confirm.shared["t3-limits.request"], undefined, "too soon: nothing sent");
  confirm.now += 500;
  key("enter");
  assert.equal(confirm.shared["t3-limits.request"].cmd, "remove");
  // An empty name sends nothing; a name goes to the block as a request and the "request" command.
  const dialog = machine({ overlay: { role: "acct-dialog", overlay: "ov2", provider: "claude", id: "aaaaaaaaaaaa", mode: "input", cmd: "rename", title: "Rename Work", value: "Work" } });
  await dialog.start();
  dialog.mod.part.text = "  ";
  dialog.render();
  assert.ok(!find(dialog.tree, "limits-acct-dialog-ok").handlers.on_click);
  dialog.mod.part.text = "Personal ";
  dialog.render();
  dialog.click("limits-acct-dialog-ok");
  const req = dialog.shared["t3-limits.request"];
  assert.deepEqual([req.provider, req.id, req.cmd, req.label, req.at], ["claude", "aaaaaaaaaaaa", "rename", "Personal", NOW]);
  assert.deepEqual(plain(dialog.runs), [["t3-limits.request"]]);
  assert.deepEqual(dialog.closed, ["ov2"]);
});

// Local change: Codex accounts (bin/agent-account.py): the same card, each parked account read in its own home.
const HOME_DIR = (p, id) => `${HOME}/.config/herdr-app/data/t3-limits/accounts/${p}/${id}`;
const otherList = (p) => ({ ok: true, liveKey: "a", unknownLive: null, ccSwitch: 0, blocked: null, accounts: [
  { id: "aaaaaaaaaaaa", label: "Work", key: "a", dir: HOME_DIR(p, "aaaaaaaaaaaa"), live: true, readDir: null, pending: false },
  { id: "bbbbbbbbbbbb", label: "Side", key: "b", dir: HOME_DIR(p, "bbbbbbbbbbbb"), live: false, readDir: HOME_DIR(p, "bbbbbbbbbbbb"), pending: false },
] });
const otherCalls = (m, p) => plain(m.execs).map((e) => e.join(" ")).filter((s) => s.includes(`agent-account.py ${p} `)).map((s) => s.split(`agent-account.py ${p} `)[1]);
const codexOf = (primary, secondary) => JSON.stringify({ id: 2, result: { rateLimits: { limitId: "codex", planType: "plus",
  primary: { usedPercent: primary, windowDurationMins: 300, resetsAt: 1793720000 }, secondary: { usedPercent: secondary, windowDurationMins: 10080, resetsAt: 1794000000 } } } });

test("Codex accounts: parked ones read in their own CODEX_HOME; Use swaps; + Add account runs codex login there", async () => {
  const answers = { list: () => ({ stdout: JSON.stringify(otherList("codex")) }) };
  const parked = HOME_DIR("codex", "bbbbbbbbbbbb");
  const m = machine({ found: ["codex"], programs: {
    "agent-account.py codex": (m, script) => {
      const cmd = script.split("agent-account.py codex ")[1].split(" ")[0];
      return answers[cmd] ? answers[cmd](script) : { stdout: JSON.stringify({ ok: true }) };
    },
    "account/rateLimits/read": (m, script) => ({ stdout: script.endsWith(` sh ${parked}`) ? codexOf(3, 30) : codexOf(60, 81) }),
  } });
  await m.start();
  await m.advance(60000);
  assert.deepEqual(plain(m.mod.state.codex.windows.map((w) => w.used)), [60, 81]);
  assert.deepEqual(plain(m.mod.state["codex@bbbbbbbbbbbb"].windows.map((w) => w.used)), [3, 30]);
  const reads = plain(m.execs).filter((e) => e.join(" ").includes("account/rateLimits/read"));
  assert.ok(reads.every((e) => e[2].includes('export CODEX_HOME="$1"')));
  await m.openSubs();
  let card = m.section("codex");
  // Both rows: the usage column and the status column have fixed widths, the parts left-aligned in them.
  for (const id of ["codex", "codex@bbbbbbbbbbbb"]) {
    const col = find(card, `limits-acct-usage-${id}`);
    assert.deepEqual(plain(col.style.w), [116]);
    const [short, shortUse, long, longUse] = texts(col);
    assert.deepEqual([shortUse, longUse], id === "codex" ? ["60%", "81%"] : ["3%", "30%"]);
    assert.ok([short, long].every((x) => /^(\d+[dhm]|now)$/.test(x)), `countdowns, not tags: ${short} ${long}`);
  }
  assert.ok(texts(card).includes("Active") && find(card, "limits-acct-use-bbbbbbbbbbbb"));
  const after = otherList("codex");
  after.accounts[0] = { ...after.accounts[0], live: false, readDir: HOME_DIR("codex", "aaaaaaaaaaaa") };
  after.accounts[1] = { ...after.accounts[1], live: true, readDir: null };
  answers.switch = () => { answers.list = () => ({ stdout: JSON.stringify(after) }); return { stdout: JSON.stringify({ ok: true, switched: true, warning: "running Codex sessions keep the old account until they restart" }) }; };
  m.click("limits-acct-use-bbbbbbbbbbbb");
  assert.equal(m.mod.acct.codex.busy, "switch:bbbbbbbbbbbb");
  await m.settle();
  assert.ok(otherCalls(m, "codex").includes("switch bbbbbbbbbbbb"));
  assert.equal(m.mod.state["codex@aaaaaaaaaaaa"].windows[0].used, 60);
  card = m.section("codex");
  assert.ok(texts(card).some((x) => x.startsWith("Switched; running Codex sessions")));
  // + Add account: codex login in the new folder, in a tab of the focused space.
  const dir = HOME_DIR("codex", "cccccccccccc");
  answers.add = () => ({ stdout: JSON.stringify({ ok: true, id: "cccccccccccc", dir }) });
  answers.register = () => ({ code: 1, stdout: JSON.stringify({ ok: false, error: "not signed in yet: finish the login in its tab" }) });
  find(m.section("codex"), "limits-acct-add-btn").handlers.on_click({}, m.cx);
  assert.deepEqual([m.lastOverlay().props.provider, m.lastOverlay().props.title], ["codex", "Add Codex account"]);
  await m.request({ provider: "codex", cmd: "add", label: "Third" });
  assert.ok(otherCalls(m, "codex").includes("add --label Third"));
  const tab = m.runs.find((r) => r[0] === "tab.new");
  assert.deepEqual(plain(tab[1].argv), ["env", `CODEX_HOME=${dir}`, "codex", "login"]);
  assert.equal(tab[1].name, "codex login");
  assert.ok(m.mod.acct.codex.waiting.has("cccccccccccc") && !m.mod.acct.claude.waiting.size);
  // A folder outside the store is never read or signed in to.
  const odd = otherList("codex");
  odd.accounts[1].readDir = "/tmp/elsewhere";
  answers.list = () => ({ stdout: JSON.stringify(odd) });
  await m.mod.loadAccounts("codex");
  assert.deepEqual(plain(m.mod.parked("codex")), []);
  m.mod.login("codex", { id: "dddddddddddd", dir: HOME_DIR("claude", "dddddddddddd") }, m.cx);
  assert.equal(m.runs.filter((r) => r[0] === "tab.new").length, 1, "another provider's folder: no login tab");
});

test("Codex accounts: a failing parked account backs off; the live one keeps its one-minute schedule", async () => {
  const parked = HOME_DIR("codex", "bbbbbbbbbbbb");
  const m = machine({ found: ["codex"], programs: {
    "agent-account.py codex list": { stdout: JSON.stringify(otherList("codex")) },
    "account/rateLimits/read": (m, script) => ({ stdout: script.endsWith(` sh ${parked}`) ? "" : codexOf(60, 81) }),
  } });
  await m.start();
  for (let i = 0; i < 4; i++) await m.advance(60000);
  const reads = (dir) => m.calls.filter((c) => c.script.includes("account/rateLimits/read") && c.script.endsWith(` sh ${dir}`)).map((c) => c.at - NOW);
  assert.deepEqual(reads(""), [0, 60000, 120000, 180000, 240000]);
  assert.deepEqual(reads(parked), [0, 120000], "after a failure: 2 minutes, then 4");
  assert.equal(m.mod.state["codex@bbbbbbbbbbbb"].failures, 2);
});

test("an Add from one provider's section runs for that provider only for that card's provider only", async () => {
  const m = machine({ found: ["claude", "codex"], programs: BOTH });
  await m.start();
  await m.openSubs();
  find(m.section("codex"), "limits-acct-add-btn").handlers.on_click({}, m.cx);
  assert.equal(m.lastOverlay().props.provider, "codex");
  await m.request({ provider: "codex", cmd: "add", label: "Mine" });
  const adds = plain(m.execs).map((e) => e.join(" ")).filter((x) => x.includes(" add --label Mine"));
  assert.deepEqual(adds, ["python3 /w/_herdr/bin/agent-account.py codex add --label Mine"]);
});

// Local change: RESET CREDITS (Codex's rateLimitResetCredits) and AUTO RESUME (bin/account-rotate.py).
const codexResetsOf = (primary, secondary, n, credits = null) => {
  const r = JSON.parse(codexOf(primary, secondary));
  r.result.rateLimitResetCredits = { availableCount: n, credits };
  return JSON.stringify(r);
};

test("resets: codexResets counts the credits and finds the first to expire", () => {
  assert.equal(fns.codexResets({}), null);
  assert.deepEqual(fns.codexResets({ rateLimitResetCredits: { availableCount: 2, credits: null } }), { available: 2, expiresAt: null });
  assert.deepEqual(fns.codexResets({ rateLimitResetCredits: { availableCount: 3, credits: [
    { id: "a", status: "available", expiresAt: 300 }, { id: "b", status: "redeemed", expiresAt: 100 },
    { id: "c", status: "available", expiresAt: 200 }, { id: "d", status: "available", expiresAt: null }] } }), { available: 3, expiresAt: 200000 });
});

// RESET CREDITS shows only while its switch is on (ACCOUNT FEATURES).
const RESETS_ON = { claude: { resetCredits: true }, codex: { resetCredits: true } };

test("resets: the tab shows the live Codex account's resets; Use a reset… confirms, runs it, reads again and resumes; Use a reset… confirms, runs it, reads again and resumes", async () => {
  const parked = HOME_DIR("codex", "bbbbbbbbbbbb");
  let left = 2;
  const m = machine({ found: ["codex"], programs: {
    "agent-account.py codex list": { stdout: JSON.stringify(otherList("codex")) },
    "agent-account.py codex reset": () => { left--; return { stdout: JSON.stringify({ ok: true, account: "live", outcome: "reset", available: left }) }; },
    "account-rotate.py resume": { stdout: "{}" },
    "account/rateLimits/read": (m, script) => ({ stdout: script.endsWith(` sh ${parked}`)
      ? codexResetsOf(3, 30, 0) : codexResetsOf(100, 81, left, [{ id: "x", status: "available", expiresAt: 1800000000 }]) }),
  } });
  featurePrograms(m, { "features.py json": () => ({ stdout: JSON.stringify(RESETS_ON) }) });
  await m.start();
  await m.openSubs();
  let card = m.section("codex");
  assert.ok(texts(find(card, "limits-resets-codex")).includes("Resets: 2 available"));
  assert.ok(find(card, "limits-reset-btn-codex").handlers.on_click, "enabled while a reset is available");
  m.click("limits-reset-btn-codex");
  const dialog = m.lastOverlay();
  assert.deepEqual([dialog.props.mode, dialog.props.cmd, dialog.props.id, dialog.props.confirm, dialog.props.tone],
    ["confirm", "reset", "aaaaaaaaaaaa", "Use reset", "normal"], "the live account by its id: a switch before the confirm spends nothing of another");
  assert.match(dialog.props.detail, /^Use one of 2 free rate limit resets on Work\? Its usage windows start again now\. The first expires /);
  assert.equal(otherCalls(m, "codex").filter((c) => c.startsWith("reset")).length, 0, "nothing used before the confirm");
  const reads = () => m.calls.filter((c) => c.script.includes("account/rateLimits/read") && c.script.endsWith(" sh ")).length;
  const before = reads();
  await m.request({ provider: "codex", id: "aaaaaaaaaaaa", cmd: "reset" });
  await m.settle();
  assert.deepEqual(otherCalls(m, "codex").filter((c) => c.startsWith("reset")), ["reset aaaaaaaaaaaa"]);
  await m.advance(2000);
  assert.ok(reads() > before, "the block reads it again at once");
  assert.ok(plain(m.execs).some((e) => /account-rotate\.py resume codex --json --since \d+$/.test(e.join(" "))), "AUTO RESUME runs for Codex, readings before the reset not counted");
  await m.advance(5000);
  card = m.section("codex");
  assert.ok(texts(card).includes("Reset done: the usage windows start again"));
  assert.ok(texts(find(card, "limits-resets-codex")).includes("Resets: 1 available"));
  // The parked row's ⋯: its own count; none left, the item is off.
  m.click("limits-acct-menu-bbbbbbbbbbbb");
  assert.deepEqual(m.menuItems().find(([cmd]) => cmd === "reset"), ["reset", false]);
  assert.ok(texts(find(m.render(), "limits-acct-menu")).includes("Use a reset (0)…"));
  // None on the live account either: the button is off.
  left = 0;
  m.block.refresh(m.cx, "codex");
  await m.settle();
  await m.mod.loadSnapshot();
  card = m.section("codex");
  assert.ok(texts(find(card, "limits-resets-codex")).includes("No resets available"));
  assert.ok(!find(card, "limits-reset-btn-codex").handlers.on_click);
});

test("resets: a parked account's reset runs for that account and reads it again; no resume", async () => {
  const parked = HOME_DIR("codex", "bbbbbbbbbbbb");
  const m = machine({ found: ["codex"], programs: {
    "agent-account.py codex list": { stdout: JSON.stringify(otherList("codex")) },
    "agent-account.py codex reset": { stdout: JSON.stringify({ ok: true, account: "bbbbbbbbbbbb", outcome: "nothingToReset", available: 1 }) },
    "account/rateLimits/read": (m, script) => ({ stdout: script.endsWith(` sh ${parked}`) ? codexResetsOf(3, 30, 1) : codexOf(10, 20) }),
  } });
  featurePrograms(m, { "features.py json": () => ({ stdout: JSON.stringify(RESETS_ON) }) });
  await m.start();
  await m.openSubs();
  assert.equal(find(m.section("codex"), "limits-resets-codex"), null, "a read without resets shows no row");
  m.click("limits-acct-menu-bbbbbbbbbbbb");
  assert.deepEqual(m.menuItems().find(([cmd]) => cmd === "reset"), ["reset", true]);
  m.click("limits-acct-menu-reset");
  assert.equal(m.lastOverlay().props.id, "bbbbbbbbbbbb");
  const reads = () => m.calls.filter((c) => c.script.endsWith(` sh ${parked}`)).length;
  const before = reads();
  await m.request({ provider: "codex", id: "bbbbbbbbbbbb", cmd: "reset" });
  await m.settle();
  assert.deepEqual(otherCalls(m, "codex").filter((c) => c.startsWith("reset")), ["reset bbbbbbbbbbbb"]);
  assert.deepEqual(plain(m.shared["t3-limits.accounts-seq"].due), ["codex@bbbbbbbbbbbb"]);
  await m.advance(2000);
  assert.ok(reads() > before, "the block reads that account again at once");
  assert.ok(!plain(m.execs).some((e) => e.join(" ").includes("account-rotate.py resume")));
  assert.ok(texts(m.section("codex")).includes("Nothing to reset: no window is at a limit"));
});

// Claude's resets: bin/claude-account.py resets <id|live> (the usage endpoint's cedar_ember part).
const claudeResets = (counts) => (script) => {
  const who = script.split("claude-account.py resets ")[1];
  const n = counts[who];
  return n instanceof Error ? { code: 1, stdout: JSON.stringify({ ok: false, error: n.message }) }
    : { stdout: JSON.stringify({ ok: true, account: who, available: n, expiresAt: n ? 1804564740000 : null, kinds: n ? ["Fable reset"] : [] }) };
};

test("resets: the tab shows each Claude account's resets, under the section and on parked rows", async () => {
  const counts = { aaaaaaaaaaaa: 1, bbbbbbbbbbbb: 0 };
  const m = accountMachine();
  m.answers.resets = claudeResets(counts);
  featurePrograms(m, { "features.py json": () => ({ stdout: JSON.stringify(RESETS_ON) }) });
  await m.start();
  await m.openSubs();
  let card = m.section("claude");
  assert.ok(texts(find(card, "limits-resets-claude")).includes("Resets: 1 available"));
  assert.ok(find(card, "limits-reset-btn-claude").handlers.on_click, "on while a reset is available");
  assert.deepEqual(plain(m.block.state["claude@bbbbbbbbbbbb"].resets), { available: 0, expiresAt: null }, "each parked account is checked too");
  m.click("limits-acct-menu-bbbbbbbbbbbb");
  assert.deepEqual(m.menuItems().find(([cmd]) => cmd === "reset"), ["reset", false]);
  assert.ok(texts(find(m.render(), "limits-acct-menu")).includes("Use a reset (0)…"));
  // Asked at most every 15 minutes per account, though usage is read every minute.
  const asks = () => plain(m.execs).filter((e) => e.join(" ").endsWith("claude-account.py resets aaaaaaaaaaaa")).length;
  const first = asks();
  for (let i = 0; i < 10; i++) await m.advance(60000);
  assert.equal(asks(), first, "not asked again within 15 minutes");
  // A failed ask keeps the last count of the same account.
  counts.aaaaaaaaaaaa = new Error("usage endpoint answered 500");
  for (let i = 0; i < 6; i++) await m.advance(60000);
  assert.ok(asks() > first);
  card = m.section("claude");
  assert.ok(texts(find(card, "limits-resets-claude")).includes("Resets: 1 available"), "kept after a failed ask");
});

test("resets: while the switch is off no count is kept; turning it on asks the block for every Claude account at once", async () => {
  let features = { claude: {}, codex: {} };
  const m = accountMachine();
  m.answers.resets = (script) => (features.claude.resetCredits ? claudeResets({ aaaaaaaaaaaa: 2, bbbbbbbbbbbb: 1 })(script)
    : { stdout: JSON.stringify({ ok: true, account: script.split("claude-account.py resets ")[1], available: 0, off: true }) });
  featurePrograms(m, {
    "features.py json": () => ({ stdout: JSON.stringify(features) }),
    "account-rotate.py feature claude resetCredits on": () => { features = { ...features, claude: { resetCredits: true } }; return { stdout: "{}" }; },
  });
  await m.start();
  await m.openSubs();
  assert.equal(m.block.state.claude.resets, undefined, "an off answer is not a count of 0");
  assert.equal(find(m.section("claude"), "limits-resets-claude"), null);
  const asks = () => plain(m.execs).filter((e) => e.join(" ").endsWith("claude-account.py resets aaaaaaaaaaaa")).length;
  const before = asks();
  await m.advance(60000);
  assert.equal(asks(), before, "an off answer still waits its 15 minutes");
  m.click("limits-feature-claude-resetCredits-btn");
  await m.settle();
  assert.deepEqual(plain(m.shared["t3-limits.accounts-seq"].ask).sort(), ["claude", "claude@bbbbbbbbbbbb"]);
  assert.deepEqual(plain(m.shared["t3-limits.accounts-seq"].fast), [], "asked once, not on every read");
  await m.advance(2000);
  await m.mod.loadSnapshot();
  assert.ok(asks() > before, "asked at once");
  assert.ok(texts(find(m.section("claude"), "limits-resets-claude")).includes("Resets: 2 available"));
});

test("accounts: a swap the block takes after it already read the new live account keeps that reading", async () => {
  const m = accountMachine();
  await m.start();
  const b = m.mod;
  b.state.claude = { ...b.state.claude, account: "bbbbbbbbbbbb", windows: [{ tag: "5h", pct: 3 }] };
  b.state["claude@bbbbbbbbbbbb"] = { windows: [{ tag: "5h", pct: 90 }], account: "bbbbbbbbbbbb" };
  const before = plain(b.state["claude@aaaaaaaaaaaa"] ?? null);
  b.swapReadings("claude", { from: "aaaaaaaaaaaa", to: "bbbbbbbbbbbb", removed: null });
  assert.equal(b.state.claude.windows[0].pct, 3, "the fresh live reading stays");
  assert.deepEqual(plain(b.state["claude@aaaaaaaaaaaa"] ?? null), before, "the old account does not get the new one's numbers");
});

test("accounts: two actions before the block's check are both taken (an untaken bump is merged)", async () => {
  const m = accountMachine();
  await m.start();
  await m.openSubs();
  m.subs.due = new Set(["claude@bbbbbbbbbbbb"]);
  m.subs.bump("claude");
  m.subs.bump("codex", [], ["codex"]);
  const b = plain(m.shared["t3-limits.accounts-seq"]);
  assert.equal(b.provider, null, "two providers: the block reads all");
  assert.deepEqual([b.due, b.ask], [["claude@bbbbbbbbbbbb"], ["codex"]]);
  await m.advance(2000);
  assert.equal(m.shared["t3-limits.accounts-taken"], b.seq);
  m.subs.bump("claude");
  assert.deepEqual(plain(m.shared["t3-limits.accounts-seq"].due), [], "a taken bump is not merged again");
});

test("resets: none known shows no Claude row; another account's count is never shown after a switch", async () => {
  const counts = { aaaaaaaaaaaa: new Error("not signed in"), bbbbbbbbbbbb: new Error("network") };
  const m = accountMachine();
  m.answers.resets = claudeResets(counts);
  featurePrograms(m, { "features.py json": () => ({ stdout: JSON.stringify(RESETS_ON) }) });
  await m.start();
  await m.openSubs();
  assert.equal(find(m.section("claude"), "limits-resets-claude"), null, "a failed first ask shows no row, never a wrong 0");
  counts.aaaaaaaaaaaa = 3;
  m.block.state.claude.resetsReadAt = 0;
  await m.advance(60000);
  await m.mod.loadSnapshot();
  assert.ok(texts(find(m.section("claude"), "limits-resets-claude")).includes("Resets: 3 available"));
  // Side becomes live: the live row's count is Side's, asked by its id, never Work's 3.
  m.answers.list = () => ({ stdout: JSON.stringify({ ...ACCOUNTS, liveKey: "ub:o", accounts: ACCOUNTS.accounts.map((a) => ({ ...a,
    live: a.id === "bbbbbbbbbbbb", readDir: a.id === "bbbbbbbbbbbb" ? null : a.dir })) }) });
  await m.advance(60000);
  await Promise.all([m.mod.loadAccounts("claude"), m.mod.loadSnapshot()]);
  assert.equal(find(m.section("claude"), "limits-resets-claude"), null, "Work's count is not shown for Side");
  assert.ok(plain(m.execs).some((e) => e.join(" ").endsWith("claude-account.py resets bbbbbbbbbbbb")));
  counts.bbbbbbbbbbbb = 2;
  m.block.state.claude.resetsReadAt = 0;
  await m.advance(60000);
  await m.mod.loadSnapshot();
  assert.ok(texts(find(m.section("claude"), "limits-resets-claude")).includes("Resets: 2 available"), "Side's own count");
});

test("resets: Use a reset… on Claude confirms, then opens Claude Code's /limit-reset in that account's folder", async () => {
  const m = accountMachine();
  m.answers.resets = claudeResets({ aaaaaaaaaaaa: 1, bbbbbbbbbbbb: 2 });
  featurePrograms(m, { "features.py json": () => ({ stdout: JSON.stringify(RESETS_ON) }) });
  await m.start();
  await m.openSubs();
  m.click("limits-reset-btn-claude");
  const dialog = m.lastOverlay();
  assert.deepEqual([dialog.props.mode, dialog.props.cmd, dialog.props.id, dialog.props.confirm], ["confirm", "reset", "aaaaaaaaaaaa", "Open /limit-reset"]);
  assert.match(dialog.props.detail, /^Work has 1 free limit reset\. The first expires .+ Claude Code's \/limit-reset opens in a new tab/);
  assert.equal(plain(m.runs).filter(([cmd]) => cmd === "tab.new").length, 0, "nothing opened before the confirm");
  await m.request({ provider: "claude", id: "aaaaaaaaaaaa", cmd: "reset" });
  const tab = plain(m.runs).find(([cmd]) => cmd === "tab.new");
  assert.deepEqual(tab[1].argv, ["env", "-u", "CLAUDE_CONFIG_DIR", "-u", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "claude", "/limit-reset"], "the live login");
  assert.ok(!plain(m.execs).some((e) => /claude-account\.py reset /.test(e.join(" "))), "nothing used by Herdr itself");
  assert.deepEqual(plain(m.shared["t3-limits.accounts-seq"].fast), ["claude"]);
  await m.advance(2000);
  assert.ok(m.block.state.claude.resetsFastUntil > m.now, "the block asks again on every read for a while");
  // A parked account: its own folder.
  m.click("limits-acct-menu-bbbbbbbbbbbb");
  assert.deepEqual(m.menuItems().find(([cmd]) => cmd === "reset"), ["reset", true]);
  m.click("limits-acct-menu-reset");
  await m.request({ provider: "claude", id: "bbbbbbbbbbbb", cmd: "reset" });
  assert.deepEqual(plain(m.runs).filter(([cmd]) => cmd === "tab.new").at(-1)[1].argv,
    ["env", "-u", "CLAUDE_SECURESTORAGE_CONFIG_DIR", `CLAUDE_CONFIG_DIR=${ACCT_DIR("bbbbbbbbbbbb")}`, "claude", "/limit-reset"]);
});

test("resets: the confirm dialog names the account, how many resets it has and when the first expires", async () => {
  const m = machine({ found: ["claude", "codex"], programs: BOTH });
  await m.start();
  await m.openSubs();
  m.mod.features = RESETS_ON;
  const at = NOW + 86400000, first = ` The first expires ${fns.exactTime(at)}.`;
  const opens = " Claude Code's /limit-reset opens in a new tab; choose and confirm the reset there.";
  const words = { claude: ["Open /limit-reset", "Use a Claude Code reset?"], codex: ["Use reset", "Use a Codex reset?"] };
  const stored = { accounts: ACCOUNTS.accounts, unknownLive: null }, unstored = { accounts: [], unknownLive: { key: "uc:o", email: "c@example.com" } };
  for (const [p, accounts, id, available, expiresAt, detail] of [
    ["claude", stored, "aaaaaaaaaaaa", 1, null, `Work has 1 free limit reset.${opens}`],
    ["claude", stored, "aaaaaaaaaaaa", 3, at, `Work has 3 free limit resets.${first}${opens}`],
    ["claude", unstored, "live:uc:o", 1, at, `c@example.com has 1 free limit reset.${first}${opens}`],
    ["claude", { accounts: [], unknownLive: null }, "live", 1, null, `the live account has 1 free limit reset.${opens}`],
    ["codex", stored, "aaaaaaaaaaaa", 1, null, "Use one of 1 free rate limit reset on Work? Its usage windows start again now."],
    ["codex", stored, "aaaaaaaaaaaa", 2, at, `Use one of 2 free rate limit resets on Work? Its usage windows start again now.${first}`],
    ["codex", unstored, "live:uc:o", 2, null, "Use one of 2 free rate limit resets on c@example.com? Its usage windows start again now."],
  ]) {
    Object.assign(m.mod.accounts[p], accounts);
    m.mod.state[p] = { windows: [], resets: { available, expiresAt }, resetsReadFor: id };
    m.click(`limits-reset-btn-${p}`);
    const shown = m.lastOverlay().props;
    assert.deepEqual([shown.provider, shown.id, shown.mode, shown.cmd, shown.tone], [p, id, "confirm", "reset", "normal"]);
    assert.deepEqual([shown.confirm, shown.title, shown.detail], [...words[p], detail]);
  }
  const opened = m.overlays.length;
  m.mod.state.codex.resets.available = 0;
  m.mod.resetDialog("codex", "live:uc:o", "c@example.com");
  assert.equal(m.overlays.length, opened, "none left: no dialog");
});

test("resets: a subscription in backoff still gets its reset check within every hour", async () => {
  const claude = accountMachine();
  await claude.start();
  const cParked = ACCT_DIR("bbbbbbbbbbbb");
  const cProbes = () => claude.calls.filter((c) => c.script.includes("get_usage") && c.script.endsWith(` sh ${cParked}`)).length;
  Object.assign(claude.mod.state["claude@bbbbbbbbbbbb"], { failures: 9, nextAt: claude.now + 10 * 3600000 });
  for (let i = 0; i < 57; i++) await claude.advance(60000);
  assert.equal(cProbes(), 1, "no read while in backoff before the hour");
  await claude.advance(60000);
  assert.equal(cProbes(), 2, "read 58 minutes after the last try: a late or skipped tick still lands inside the hour");

  const parked = HOME_DIR("codex", "bbbbbbbbbbbb");
  const codex = machine({ found: ["codex"], programs: {
    "agent-account.py codex list": { stdout: JSON.stringify(otherList("codex")) },
    "account/rateLimits/read": (m, script) => ({ stdout: script.endsWith(` sh ${parked}`) ? "" : codexOf(60, 81) }),
  } });
  await codex.start();
  for (let i = 0; i < 180; i++) await codex.advance(60000);
  const at = codex.calls.filter((c) => c.script.includes("account/rateLimits/read") && c.script.endsWith(` sh ${parked}`)).map((c) => c.at - NOW);
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  assert.ok(gaps.length >= 3 && gaps.every((g) => g <= 3600000), `every gap within the hour: ${gaps}`);
});

test("auto resume: the switch shows with any number of accounts, flips, and its line says what it did, flips, and its line says what it did", async () => {
  let on = true;
  const status = () => ({ stdout: JSON.stringify({ runner: { lastTick: NOW }, providers: {
    claude: { enabled: true, resume: { enabled: on, last: { at: NOW - 240000, count: 2, names: ["heron", "otter"] }, waiting: 1, nextReset: NOW + 7200000 } },
    codex: { enabled: true, resume: { enabled: true, last: null, waiting: 0, nextReset: null } } } }) });
  const m = machine({ found: ["claude", "codex"], programs: { ...BOTH, "account-rotate.py status": status,
    "account-rotate.py feature claude resume off": () => { on = false; return { stdout: "{}" }; },
    "features.py json": () => ({ stdout: JSON.stringify({ claude: { resume: on }, codex: { resume: true } }) }) } });
  await m.start();
  await m.openSubs();
  let words = texts(m.section("claude")).join(" ");
  assert.equal(texts(find(m.tree, "limits-feature-claude-resume-btn"))[0], "On");
  assert.ok(!words.includes("Rotated to") && !words.includes("Auto rotate last ran"), "no accounts: no rotation line");
  assert.ok(words.includes("Auto resumed 2 sessions 4m ago · 1 session waits for a free account (limit resets in 2h 0m)"), words);
  assert.equal(texts(find(m.tree, "limits-feature-codex-resume-btn"))[0], "On");
  m.click("limits-feature-claude-resume-btn");
  await m.settle();
  assert.ok(plain(m.execs).some((e) => e.join(" ").includes("account-rotate.py feature claude resume off")));
  words = texts(m.section("claude")).join(" ");
  assert.equal(texts(find(m.tree, "limits-feature-claude-resume-btn"))[0], "Off");
  assert.ok(!words.includes("Auto resumed"), words);
});

test("auto resume: a live login that is not stored is named by its key in the snapshot", async () => {
  const list = { ...otherList("codex"), accounts: [], liveKey: "k-live", unknownLive: { key: "k-live", email: "me@example.com" } };
  const m = machine({ found: ["codex"], programs: { "agent-account.py codex list": { stdout: JSON.stringify(list) },
    "account/rateLimits/read": { stdout: codexOf(10, 20) } } });
  await m.start();
  m.mod.refresh(m.cx, "codex");
  await m.settle();
  const snap = JSON.parse(m.writes.filter((w) => w.path.endsWith("/t3-limits/usage.json")).at(-1).text);
  assert.deepEqual([snap.readings.codex.login, snap.readings.codex.account], ["k-live", undefined]);
});

// Local change: API-equivalent costs from bin/agent-costs.py, in the heading badge's cost card (the provider cards show none).
const MONTH = {
  claude: { total: 3175.79, unpriced: ["claude-new-9"], models: [
    { model: "claude-opus-5-5", cost: 3019.39, input: 500_000, output: 90_000_000, cache_write: 700_000_000, cache_read: 2_000_000_000 },
    { model: "claude-sonnet-5-5", cost: 156.22 }, { model: "claude-haiku-5-5", cost: 0.004 },
    { model: "claude-new-9", cost: 0, input: 1500, output: 500, cache_write: 0, cache_read: 0 }] },
  codex: { total: 175.4, unpriced: [], models: [
    { model: "gpt-6-astra", cost: 75.63 }, { model: "gpt-5.6-sol", cost: 54.01 }, { model: "gpt-6.1-sol", cost: 43.18 },
    { model: "gpt-6-sol", cost: 1 }, { model: "gpt-6-luna", cost: 0.5 }, { model: "gpt-6.1-terra", cost: 0.25 }] },
};
const COSTS = { since: "2026-10-04T12:00:00Z", days: 30, windows: { "30d": MONTH } };
test("costs: the cost card shows totals, a row per harness and the top models of each; cards and rows show none", async () => {
  const m = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { stdout: JSON.stringify(COSTS) } } });
  await m.start();
  m.render();
  const run = plain(m.execs).find((e) => e.join(" ").includes("agent-costs.py"));
  assert.deepEqual(run, ["python3", "/w/_herdr/bin/agent-costs.py", "--days", "30"]);
  const body = texts(m.card("cost")).join("|");
  assert.match(body, /Estimated API cost\|Last 24 hours\|—\|Last 7 days\|—\|Last 30 days\|\$3,351\.19/);
  assert.match(body, /By harness\|24h\|7d\|30d\|Claude Code\|—\|—\|\$3,176\|Codex\|—\|—\|\$175/);
  assert.match(body, /claude-opus-5-5\|\$3,019\.39\|claude-sonnet-5-5\|\$156\.22\|claude-haiku-5-5\|<\$0\.01/);
  // Six Codex models: four, then the rest as Other.
  assert.match(body, /gpt-6-sol\|\$1\.00\|Other\|\$0\.75/);
  assert.match(body, /No price: claude-new-9/);
  assert.ok(!body.includes("$0.00"), "an unpriced model has no $0.00 line");
  for (const key of ["claude", "codex"]) assert.ok(!texts(m.card(key)).some((x) => x.includes("$")));
  assert.ok(!texts(find(m.tree, "limits-claude")).some((x) => x.includes("$")), "chips carry no cost");
  assert.ok(JSON.parse(m.store.get("costs")).data.windows["30d"].claude, "kept between starts");
  const runs = () => plain(m.execs).filter((e) => e.join(" ").includes("agent-costs.py")).length;
  await m.advance(59999);
  assert.equal(runs(), 1);
  await m.advance(1);
  assert.equal(runs(), 2);
});
test("costs: the heading badge leads the line and sums every provider's cost", async () => {
  const m = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { stdout: JSON.stringify(COSTS) } } });
  await m.start();
  const badge = find(m.render(), "limits-cost-total");
  assert.deepEqual(texts(badge), ["$3,351.19"]);
  assert.equal(badge.style.tooltip[0], "Estimated API cost · last 30 days: $3,351.19 · Claude Code $3,175.79 · Codex $175.40");
  const head = find(m.tree, "limits-head");
  assert.equal(head.items[0], find(m.tree, "limits-cost-slot"), "first in the heading");
  assert.ok(!texts(head).includes("Usage"), "no Usage label");
  assert.equal(find(m.tree, "limits-cost-slot").style.flex_shrink[0], 1000);
  const one = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { stdout: JSON.stringify({ windows: { "30d": { claude: MONTH.claude } } }) } } });
  await one.start();
  assert.deepEqual(texts(find(one.render(), "limits-cost-total")), ["$3,175.79"]);
  const none = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": new Error("python3 missing") } });
  await none.start();
  assert.equal(find(none.render(), "limits-cost-total"), null);
});
test("costs: a failed run keeps the last answer; nothing shows without one", async () => {
  const m = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": new Error("python3 missing") } });
  await m.start();
  m.render();
  assert.equal(m.card("cost"), null, "no badge, no card");
  const run = plain(m.execs).find((e) => e.join(" ").includes("agent-costs.py"));
  assert.deepEqual(run.slice(-3), ["/w/_herdr/bin/agent-costs.py", "--days", "30"]);
  const kept = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { code: 1, stdout: "" } } });
  kept.store.set("costs", JSON.stringify({ data: COSTS, checkedAt: NOW - 60 * 60000 }));
  await kept.start();
  kept.render();
  assert.match(texts(kept.card("cost")).join("|"), /Claude Code\|—\|—\|\$3,176/);
  // Malformed data draws nothing.
  const bad = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { stdout: JSON.stringify({ windows: { "30d": { claude: { total: "x", models: 3 } } } }) } } });
  await bad.start();
  bad.render();
  assert.equal(bad.card("cost"), null);
  const bare = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { code: 1, stdout: "" } } });
  bare.store.set("costs", JSON.stringify({ data: MONTH, checkedAt: NOW }));
  await bare.start();
  bare.render();
  assert.equal(bare.card("cost"), null, "a stored answer without its periods counts as none");
  assert.ok(plain(bare.execs).some((e) => e.join(" ").includes("agent-costs.py")), "and is read again at once");
});


test("scheduled Codex and cost reads stay at one minute despite latency and failures", async () => {
  const programs = { ...BOTH, "agent-costs.py": { stdout: JSON.stringify(COSTS) } };
  const m = machine({ found: ["claude", "codex"], programs });
  const codexReply = programs["account/rateLimits/read"];
  programs["account/rateLimits/read"] = async () => { await Promise.resolve(); m.now += 700; return codexReply; };
  await m.start();
  await m.advance(60000 - (m.now - NOW));
  programs["account/rateLimits/read"] = new Error("unavailable");
  programs["agent-costs.py"] = new Error("unavailable");
  await m.advance(120000 - (m.now - NOW));
  await m.advance(60000);
  const starts = (name) => m.calls.filter((c) => c.script.includes(name)).map((c) => c.at - NOW);
  assert.deepEqual(starts("account/rateLimits/read"), [0, 60000, 120000, 180000]);
  assert.deepEqual(starts("agent-costs.py"), [0, 60000, 120000, 180000]);
  assert.equal(m.mod.state.codex.failures, 2);
  assert.equal(m.mod.state.codex.windows[0].used, 1);
  assert.equal(m.mod.costs.data.windows["30d"].claude.total, MONTH.claude.total);
  assert.equal(m.mod.costBusy, false);
});

test("the reset countdowns are drawn again at least once a minute, whatever the reads do", async () => {
  const hang = () => new Promise(() => {}), fail = new Error("unavailable");
  const costs = { stdout: JSON.stringify(COSTS) };
  for (const node of ["limits", null]) {
    for (const programs of [{ ...BOTH, "agent-costs.py": costs }, { get_usage: fail, "account/rateLimits/read": fail, "agent-costs.py": fail },
      { ...BOTH, "agent-costs.py": hang }, { get_usage: hang, "account/rateLimits/read": hang, "agent-costs.py": costs }]) {
      const m = machine({ found: ["claude", "codex"], node, programs });
      await m.start();
      for (let i = 0; i < 3; i++) {
        m.notified = false;
        await m.advance(60000);
        assert.equal(m.notified, true, `minute ${i + 1}`);
      }
    }
  }
});

test("slow providers do not block Codex; overlapping Codex and cost checks are skipped", async () => {
  let endClaude, endCodex, endCost;
  const programs = { ...BOTH, "get_usage": () => new Promise((r) => { endClaude = r; }),
    "account/rateLimits/read": () => new Promise((r) => { endCodex = r; }),
    "agent-costs.py": () => new Promise((r) => { endCost = r; }) };
  const m = machine({ found: ["claude", "codex"], programs });
  await m.start();
  await m.advance(60000);
  const count = (name) => m.calls.filter((c) => c.script.includes(name)).length;
  assert.equal(count("account/rateLimits/read"), 1);
  assert.equal(count("agent-costs.py"), 1);
  endCodex(BOTH["account/rateLimits/read"]);
  endCost({ stdout: JSON.stringify(COSTS) });
  programs["account/rateLimits/read"] = BOTH["account/rateLimits/read"];
  programs["agent-costs.py"] = { stdout: JSON.stringify(COSTS) };
  await m.settle();
  await m.advance(60000);
  assert.equal(count("account/rateLimits/read"), 2);
  assert.equal(count("agent-costs.py"), 2);
  assert.equal(count("get_usage"), 1);
  endClaude(BOTH.get_usage);
  await m.settle();
  await m.advance(3600000);
  assert.equal(count("account/rateLimits/read"), 3);
  assert.equal(count("agent-costs.py"), 3);
});

test("Claude retains failure backoff while Codex uses the fixed schedule", async () => {
  const programs = { ...BOTH, "get_usage": new Error("unavailable") };
  const m = machine({ found: ["claude", "codex"], programs });
  await m.start();
  await m.advance(60000);
  const reads = m.execs.filter((e) => e.join(" ").includes("account/rateLimits/read"));
  assert.equal(reads.length, 2);
  assert.equal(m.mod.state.claude.failures, 1);
  assert.equal(m.mod.state.claude.nextAt, NOW + 120000);
});

test("opening Codex reads it at once while the scheduled Claude read is in flight", async () => {
  let finishClaude;
  let claudeReads = 0;
  let codexReads = 0;
  const claudeResult = { stdout: usageOf(8, 47) };
  const m = machine({
    found: ["claude", "codex"],
    programs: { "get_usage": () => {
      if (++claudeReads > 1) return new Promise((resolve) => { finishClaude = resolve; });
      m.now += 2000;
      return claudeResult;
    }, "account/rateLimits/read": () => (++codexReads, { stdout: JSON.stringify({ id: 2, result: CODEX_RESULT }) }) },
  });
  await m.start();
  // Codex in backoff: the scheduled round skips it, so only the card open reads it.
  Object.assign(m.mod.state.codex, { failures: 1, nextAt: m.now + 3600000 });
  const before = codexReads;
  await m.advance(58000);
  assert.equal(claudeReads, 2);
  m.render();
  m.openChange("codex", true);
  await m.settle();
  assert.equal(codexReads, before + 1, "Codex reads on its own, not after the Claude round");
  assert.equal(m.mod.state.codex.failures, 0);
  finishClaude(claudeResult);
  await m.settle();
  assert.equal(codexReads, before + 1);
});

test("costs: tokenShort keeps a cell short", () => {
  const cases = [[0, "0"], [-5, "0"], [NaN, "0"], [999, "999"], [1500, "1.5K"], [10_000, "10K"], [150_000, "150K"],
    [999_600, "1M"], [9_100_000, "9.1M"], [2_200_000_000, "2.2B"], [3e12, "3T"]];
  for (const [n, text] of cases) assert.equal(fns.tokenShort(n), text, String(n));
});

test("costs: the cost card shows input, output and total tokens per period, priced or not, all harnesses added", async () => {
  const result = { ...COSTS, windows: {
    "24h": { claude: { total: 0, models: [], unpriced: [] }, codex: { total: 0, models: [], unpriced: [] } },
    "30d": { claude: MONTH.claude, codex: { total: 1, unpriced: [], models: [{ model: "gpt-6-sol", cost: 1, input: 20_000_000, output: 1_000_000, cache_write: 0, cache_read: 0 }] } },
  } };
  const m = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { stdout: JSON.stringify(result) } } });
  await m.start();
  const body = texts(m.card("cost")).join("|");
  // 30d input: 0.5M + 700M + 2,000M + 1,500 (unpriced) + 20M; output 90M + 500 + 1M.
  assert.match(body, /By harness.*\|Tokens\|24h\|7d\|30d\|Input\|0\|—\|2.7B\|Output\|0\|—\|91M\|Total\|0\|—\|2.8B\|Percentile\|P0\|—\|P99\.4\|Models · last 30 days/);
  const card = m.card("cost");
  assert.equal(find(card, "limits-cost-percentile-30d").style.tooltip[0], "Top 0.53% of developers");
  assert.equal(find(card, "limits-cost-percentile-24h").style.tooltip[0], "Top 100% of developers");
  assert.equal(find(card, "limits-cost-percentile-7d"), null);
  assert.match(find(card, "limits-cost-percentile-label").style.tooltip[0], /^Jellyfish, Q1 2026 · 12,000 developers · median 51M, P90 380M tokens \/ month · 24h and 7d scaled to 30 days$/);
  const tokens = fns.tokensOf(result.windows["30d"]);
  assert.deepEqual(tokens, { input: 2_720_501_500, output: 91_000_500, total: 2_811_502_000 });
  assert.equal(fns.tokensOf(null), null);
  assert.equal(fns.tokensOf({ claude: { models: "x" } }), null);
  const none = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { stdout: JSON.stringify({ ...result, windows: { "30d": { claude: { total: 1, unpriced: [], models: [{ model: "m", cost: 1, input: -3, output: "x" }] } } } }) } } });
  await none.start();
  assert.match(texts(none.card("cost")).join("|"), /Tokens\|24h\|7d\|30d\|Input\|—\|—\|0\|Output\|—\|—\|0\|Total\|—\|—\|0\|Percentile\|—\|—\|P0/);
  const p90 = (days) => ({ codex: { total: 1, unpriced: [], models: [{ model: "m", cost: 1, input: 381e6 * days / 30, output: 0 }] } });
  const even = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { stdout: JSON.stringify({ windows: { "24h": p90(1), "7d": p90(7), "30d": p90(30) } }) } } });
  await even.start();
  assert.match(texts(even.card("cost")).join("|"), /Percentile\|P90\|P90\|P90/, "each period scaled to 30 days");
});

test("costs: the developer percentile fits the benchmark's median and 90th percentile, scaled to 30 days", () => {
  const near = (a, b, tol = 1e-4) => assert.ok(Math.abs(a - b) < tol, `${a} vs ${b}`);
  near(fns.peerTop(51e6, 30), 0.5);
  near(fns.peerTop(380e6, 30), 0.1);
  near(fns.peerTop(51e6 / 30, 1), 0.5);
  near(fns.peerTop(51e6 * 7 / 30, 7), 0.5);
  assert.equal(fns.peerTop(0, 30), 1);
  assert.equal(fns.peerTop(NaN, 30), null);
  assert.equal(fns.peerTop("1", 30), null);
  assert.equal(fns.peerTop(1e9, 0), null);
  near(fns.normalTail(0), 0.5, 1e-7);
  near(fns.normalTail(-1.2815516), 0.9, 1e-6);
  near(fns.normalTail(4) / 3.167124e-5, 1, 1e-5);
  const cases = [[1, "P0"], [0.5, "P50"], [0.1, "P90"], [0.0101, "P98"], [0.01, "P99"], [0.005, "P99.5"], [0.001, "P99.9"], [0.0005, "P99.95"],
    [3e-5, "P99.99"], [1e-9, "P99.99"], [0, "P99.99"], [null, "—"]];
  for (const [top, text] of cases) assert.equal(fns.percentileShort(top), text, String(top));
  const shares = [[1, "100"], [0.123, "12"], [0.0052, "0.52"], [3.1e-5, "0.0031"], [1e-9, "<0.0001"], [0, "0"]];
  for (const [top, text] of shares) assert.equal(fns.topShare(top), text, String(top));
});

test("cost periods show combined and provider totals with zero and missing data distinguished", async () => {
  const result = { ...COSTS, windows: {
    "24h": { claude: { total: 10, models: [], unpriced: [] }, codex: { total: 0, models: [], unpriced: [] } },
    "7d": { claude: { total: 100, models: [], unpriced: [] }, codex: { total: 50, models: [], unpriced: [] } },
    "30d": MONTH,
  } };
  const m = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { stdout: JSON.stringify(result) } } });
  await m.start();
  const body = (key) => texts(m.card(key)).join("|");
  assert.match(body("cost"), /Last 24 hours\|\$10.00\|Last 7 days\|\$150.00\|Last 30 days\|\$3,351.19/);
  assert.match(body("cost"), /Claude Code\|\$10\.00\|\$100\|\$3,176\|Codex\|\$0\.00\|\$50\.00\|\$175/);
  assert.match(body("cost"), /No price: claude-new-9/);
  m.openChange("cost", true);
  assert.equal(m.isOpen("cost"), true);
  m.openChange("codex", true);
  assert.equal(m.isOpen("cost"), false);
  assert.equal(m.isOpen("codex"), true);
  m.openChange("cost", true);
  m.openChange("cost", false);
  assert.equal(m.isOpen("cost"), false);
  const badge = find(m.render(), "limits-cost-total");
  const provider = find(m.tree, "limits-codex");
  for (const prop of ["h", "px", "gap", "rounded", "role", "cursor_pointer"]) assert.deepEqual(badge.style[prop], provider.style[prop]);
  assert.equal(typeof badge.style.hover[0], "function");
  assert.equal(badge.items.length, 2);
});


test("failed and malformed cost refreshes preserve the last valid report", async () => {
  const programs = { ...BOTH, "agent-costs.py": { stdout: JSON.stringify(COSTS) } };
  const m = machine({ found: ["claude", "codex"], programs });
  await m.start();
  const before = plain(m.mod.costs);
  for (const result of [{ code: 1, stdout: "" }, { stdout: "{}" }, { stdout: "not json" }, { stdout: JSON.stringify(MONTH) }]) {
    programs["agent-costs.py"] = result;
    await m.advance(60000);
    assert.deepEqual(plain(m.mod.costs), before);
    assert.equal(m.mod.costBusy, false);
  }
});

// _herdr RESPONSIVE MODES: the cards, menus and dialogs fitted to the window.
test("the cost card is 300 px and fits a narrow window; provider cards open bottom right", async () => {
  const m = machine({ found: ["claude", "codex"], programs: { ...BOTH, "agent-costs.py": { stdout: JSON.stringify(COSTS) } } });
  await m.start();
  m.render();
  assert.equal(find(m.tree, "limits-claude-pop").style.anchor[0], "bottom_right");
  assert.ok(find(m.tree, "limits-cost-slot") && find(m.tree, "limits-codex"));
  assert.deepEqual(plain(m.card("cost").style.w), [300]);
  m.viewport = { width: 280, height: 640 };
  assert.deepEqual(plain(m.card("cost").style.w), [256], "the cost card fits a narrow window");
});

test("a narrow window fits the cards, the account menu and the dialogs; no window keeps their sizes", async () => {
  const m = accountMachine();
  await m.start();
  m.render();
  m.openChange("claude", true);
  assert.deepEqual(plain(find(m.render(), "limits-card-claude").style.w), [330]);
  m.viewport = { width: 320, height: 640 };
  assert.deepEqual(plain(find(m.render(), "limits-card-claude").style.w), [296], "320 less 12 px on each side");
  m.viewport = null;
  m.click("limits-subs-link-claude");
  assert.deepEqual([m.lastOverlay().width, m.lastOverlay().height], [720, 560], "SETTINGS DIALOG");
  await m.openSubs();
  m.click("limits-acct-add-btn");
  assert.deepEqual([m.lastOverlay().width, m.lastOverlay().height], [420, 190]);
  m.viewport = { width: 320, height: 640 };
  m.click("limits-acct-menu-aaaaaaaaaaaa");
  assert.deepEqual(plain(find(m.render(), "limits-acct-menu").style.w), [170], "a menu that fits keeps its width");
  m.mod.acctMenu = null;
  m.click("limits-acct-add-btn");
  assert.deepEqual([m.lastOverlay().width, m.lastOverlay().height], [272, 190], "320 less 24 px on each side (DIALOG MARGIN)");
  // The account rows keep their fixed usage and status columns; the name truncates.
  const row = find(m.render(), "limits-acct-aaaaaaaaaaaa");
  assert.ok(row.items.some((c) => c?.style?.truncate), "the name truncates");
  assert.deepEqual(plain(find(m.tree, "limits-acct-usage-claude").style.w), [116]);
});
