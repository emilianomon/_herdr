// node --test check-feedbacks.cjs: ORCHESTRATOR FEEDBACKS: the cards of the feed and their state lines, the one reader
// (feedbacks.js) and the panel (herdr-feedbacks/main.js). The commands behind it: bin/test-feedbacks.py.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { integration, unregistered, element, nodes, find, spaceSquare, squares } = require("./integration-fixture.cjs");

const source = (file) => fs.readFileSync(path.join(__dirname, file), "utf8")
  .replace(/^import [\s\S]*?;.*$/gm, "").replace(/export default /g, "").replace(/^export /gm, "");
const plain = (x) => JSON.parse(JSON.stringify(x));
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const NOW = 1_700_000_000_000;
const card = (id, extra = {}) => ({ id, at: NOW, terminal: "tO", space: "s1", where: "one / lead", gone: false, decision: `decision ${id}`,
  why: "why", undo: "undo", agent: "", links: [], withdrawn: false, feedback: null, ...extra });

const texts = (n) => nodes(n).flatMap((x) => (x.items ?? []).filter((c) => typeof c === "string"));
const cx = () => ({ stop_propagation() {}, notify() {}, spawn: (fn) => fn(cx()), timer: { after() {} }, open_url() {} });

function env(folder = true) {
  const m = { shared: {}, writes: [], execs: [], runs: [], answers: {}, watches: [],
    terminals: [{ address: "tO", state: "live", cwd: "/w/orc", program: { agent: true } }],
    spaces: [{ id: "s1", name: "one", tabs: [{ id: "tab1" }] }], panes: [{ pane: "p1", tab: "tab1", terminal: "tO" }] };
  const context = vm.createContext({
    View: class {}, div: element, h_flex: element, v_flex: element, image: element, terminalIcon: element, spinner: element,
    SpinPool: class { stop() {} }, beginSpinners() {}, ScrollHandle: { new: () => ({ scroll_to_item() {}, release() {} }) },
    Textarea: { new: element },
    TextareaState: { new: () => (m.input = { text: "", on(e, fn) { this[e] = fn; }, value() { return this.text; }, set_value(v) { this.text = v; },
      set_soft_wrap() {}, set_auto_grow() {}, focus() {}, release() {}, selected_range: () => null }) },
    ...(folder ? integration : unregistered)("/w/herdr", {}, "/w/orc"),
    checking: () => false, runsAgent: (t) => Boolean(t.program?.agent), displayProgram: () => null,
    terminals: () => m.terminals, spaces: () => m.spaces, panes: () => m.panes, theme: () => ({}), props: () => ({ view: "panel" }),
    run: (...a) => m.runs.push(a), closeOverlay() {}, openNotice: (_r, _p, n) => m.runs.push(["open", n.terminal]),
    spacePriorities: () => new Map(), spaceIcon: (s, ps) => (ps.length && m.icons?.[s?.id]) || null, copyShown: () => true, wantsFocus: () => 0, focusLater: (_cx, fn) => fn(), panelRoot: (x) => x,
    panelCloseButton: () => null, closePanel() {}, panelCopyClose() {},
    shared: (k) => m.shared[k] ?? null, setShared: (k, v) => { m.writes.push(k); m.shared[k] = v; },
    watchFolder: () => new Promise((resolve) => m.watches.push(resolve)),
    exec: async (cmd, args) => {
      m.execs.push([cmd, ...args]);
      const verb = args[1];
      return cmd === "python3" ? m.answers[verb] ?? { code: 0, stdout: "{}" } : { code: 0, stdout: "" };
    },
  });
  spaceSquare(context);
  vm.runInContext(source("questions.js"), context);
  vm.runInContext(source("own-writes.js"), context);
  vm.runInContext(source("card-reader.js"), context);
  vm.runInContext(source("feedbacks.js"), context);
  vm.runInContext(source("feed-view.js"), context);
  vm.runInContext(source("herdr-feedbacks/main.js"), context);
  m.F = vm.runInContext("({ feedbackItems, feedbackState, toggleFeedbacks, FeedbackReader, Feedbacks, FEEDBACKS_OPEN, FEEDBACK_CARDS, FEEDBACK_DRAFTS, FEEDBACK_LATER, CARD_RETRY_MS })", context);
  m.folder = (on) => { context.hasOrchestrator = () => on; };
  m.cards = (...items) => { m.shared[m.F.FEEDBACK_CARDS] = { items, at: (m.at = (m.at ?? 0) + 1) }; };
  m.answer = (verb, out, code = 0) => { m.answers[verb] = { code, stdout: JSON.stringify(out) }; };
  m.scans = () => m.execs.filter((e) => e[2] === "scan").length;
  m.view = () => {
    const v = new m.F.Feedbacks();
    v.init({}, { ...cx(), focus_handle: () => ({ focus() {}, is_focused: () => m.focused ?? true }), timer: { after() {}, every() {} } });
    return v;
  };
  return m;
}
const click = (node) => node.handlers.on_click({}, cx());

test("a group's header: the space's icon, else its letter on its color; the letter of the saved name when the space is closed", () => {
  const m = env();
  m.shared["space.colors"] = { s1: "ansi4" };
  m.cards(card("a", { where: "before / lead" }), card("b", { terminal: "tX", space: "gone", where: "old space / lead" }));
  const headers = () => nodes(m.view().render()).filter((n) => String(n.key ?? "").startsWith("fgroup-")).map((g) => [...squares(g)[0], texts(g).at(-1)]);
  assert.deepEqual(headers(), [["#5b8def", "O", "one"], ["#22a99a", "O", "old space"]]);
  m.icons = { s1: "one.svg" };
  assert.deepEqual(headers(), [["one.svg", "one"], ["#22a99a", "O", "old space"]]);
});

test("a card taken back stays only while it holds the user's text", () => {
  const { F } = env();
  const cards = { items: [card("a"), card("b", { withdrawn: true }), card("c", { withdrawn: true }), card("d", { withdrawn: true, feedback: { text: "x", state: "held" } }), card("e", { withdrawn: true })] };
  assert.deepEqual(plain(F.feedbackItems(cards, { c: "typed" }, "e").map((c) => c.id)), ["a", "c", "d", "e"]);
  assert.deepEqual(plain(F.feedbackItems(null, null)), []);
});

test("the state lines say what happens to the text", () => {
  const { F } = env();
  const say = (extra) => F.feedbackState(card("a", extra)).map((s) => s.text).join(" ");
  assert.equal(say({}), "");
  assert.match(say({ gone: true }), /has closed\. Feedback you send is kept/);
  assert.match(say({ gone: true, feedback: { state: "held", why: "gone" } }), /has closed\. Held: it is sent once the Orchestrator is back/);
  assert.match(say({ feedback: { state: "held", why: "dialog" } }), /dialog open/);
  assert.match(say({ feedback: { state: "held", why: "hc" } }), /as soon as/);
  assert.match(say({ feedback: { state: "maybe" } }), /may have arrived/);
  assert.match(say({ withdrawn: true }), /Taken back/);
  assert.equal(say({ gone: null }), "", "hc silent is not closed");
});

test("the open flag: a second toggle closes the dialog, a stale flag opens it again", () => {
  const { F } = env();
  const store = {}, opened = [], closed = [];
  const api = { shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; },
    openOverlay: (spec) => `ov${opened.push(plain(spec))}`, closeOverlay: (id) => closed.push(id), box: { width: 800 } };
  F.toggleFeedbacks(api);
  assert.deepEqual(opened, [{ mod: "herdr-feedbacks", kind: "dialog", modal: true, width: 800 }]);
  assert.deepEqual(Object.keys(store), [F.FEEDBACKS_OPEN]);
  assert.equal(store[F.FEEDBACKS_OPEN].overlay, "ov1");
  F.toggleFeedbacks(api);
  assert.equal(store[F.FEEDBACKS_OPEN], null);
  assert.deepEqual(closed, ["ov1"]);
  store[F.FEEDBACKS_OPEN] = { overlay: "old", seen: Date.now() - 45000 };
  F.toggleFeedbacks(api);
  assert.deepEqual([store[F.FEEDBACKS_OPEN].overlay, opened.length, closed.length], ["ov2", 2, 1]);
});

test("the reader scans at the start, on a folder change and when an Orchestrator comes or ends; it writes only a change", async () => {
  const m = env();
  m.answer("scan", { items: [card("a")] });
  const r = new m.F.FeedbackReader(), every = [];
  r.start({ spawn: (fn) => fn({ timer: { after() {} } }), timer: { every: (_ms, fn) => every.push(fn) } });
  await flush();
  assert.equal(m.scans(), 1);
  assert.deepEqual(m.writes, [m.F.FEEDBACK_CARDS]);
  every[0]();
  await flush();
  assert.equal(m.scans(), 1, "no polling");
  m.watches.at(-1)(["/w/herdr/.session/feedbacks/fa.json"]);
  await flush();
  assert.equal(m.scans(), 2);
  assert.equal(m.writes.length, 1, "nothing changed: no write");
  m.terminals = [];
  m.answer("scan", { items: [card("a", { gone: true })] });
  every[0]();
  await flush();
  assert.equal(m.scans(), 3);
  assert.equal(m.shared[m.F.FEEDBACK_CARDS].items[0].gone, true);
});

test("the reader keeps typed text until its card is gone, and the cards when a scan fails", async () => {
  const m = env();
  m.shared[m.F.FEEDBACK_DRAFTS] = { a: "typed", old: "x" };
  m.shared[m.F.FEEDBACK_LATER] = { a: { at: 1 }, old: { at: 2 } };
  m.terminals = [];
  m.answer("scan", { items: [card("a", { gone: true })] });
  const r = new m.F.FeedbackReader();
  r.start({ spawn: (fn) => fn({ timer: { after() {} } }), timer: { every() {} } });
  await flush();
  assert.deepEqual(m.execs.at(-1).slice(2), ["scan", "--keep", "a,old"]);
  assert.deepEqual(plain(m.shared[m.F.FEEDBACK_DRAFTS]), { a: "typed" });
  assert.deepEqual(Object.keys(m.shared[m.F.FEEDBACK_LATER]), ["a"]);
  m.answers.scan = { code: 1, stdout: "Traceback" };
  r.scan();
  await flush();
  assert.equal(m.shared[m.F.FEEDBACK_CARDS].items.length, 1);
  const n = m.scans();
  r.tick(Date.now() + m.F.CARD_RETRY_MS ** 2);
  await flush();
  assert.equal(m.scans(), n + 1, "a failed scan is tried again");
});

test("no Orchestrator folder: nothing is read and no cards stay shown", async () => {
  const m = env(false);
  m.cards(card("a"));
  const r = new m.F.FeedbackReader();
  r.start({ spawn: (fn) => fn(cx()), timer: { every() {} } });
  await flush();
  assert.equal(m.execs.length, 0);
  assert.equal(m.shared[m.F.FEEDBACK_CARDS], null);
});

test("the folder set again scans again", async () => {
  const m = env();
  m.answer("scan", { items: [card("a")] });
  const r = new m.F.FeedbackReader();
  r.start({ spawn: (fn) => fn({ timer: { after() {} } }), timer: { every() {} } });
  await flush();
  m.folder(false);
  r.tick();
  assert.equal(m.shared[m.F.FEEDBACK_CARDS], null);
  m.folder(true);
  r.tick(Date.now() + 10_000);
  await flush();
  assert.equal(m.shared[m.F.FEEDBACK_CARDS].items.length, 1);
});

test("a closed Orchestrator is looked for again while another is live: often at first, then once a minute", async () => {
  const m = env();
  m.answer("scan", { items: [card("a", { gone: true })] });
  const r = new m.F.FeedbackReader();
  r.start({ spawn: (fn) => fn({ timer: { after() {} } }), timer: { every() {} } });
  await flush();
  const t0 = Date.now(), run = async (from, to) => {
    const n = m.scans();
    for (let t = from; t < to; t += 2000) { r.tick(t0 + t); await flush(); }
    return m.scans() - n;
  };
  assert.ok(await run(2000, 60_000) >= 8);
  const later = await run(70_000, 370_000);
  assert.ok(later >= 4 && later <= 6, String(later));
  m.terminals = [];
  await run(370_000, 374_000);
  assert.equal(await run(374_000, 900_000), 0, "none is live: nothing to look for");
});

test("a card shows its parts, and Open only while its Orchestrator is there", () => {
  const m = env();
  m.cards(card("a", { agent: "web-robin", links: [{ label: "", url: "https://git.example/1" }] }), card("b", { gone: true, terminal: "tX", space: "sX", where: "closed space / lead" }));
  const v = m.view(), out = v.render(), all = texts(out);
  for (const s of ["decision a", "Looked obvious because", "To undo", "web-robin", "https://git.example/1", "closed space"]) assert.ok(all.includes(s), s);
  click(find(out, "fopen-a"));
  assert.deepEqual(plain(m.runs), [["open", "tO"]]);
  assert.equal(find(out, "fopen-b").handlers.on_click, undefined);
});

test("sent feedback closes the card; held feedback stays on it with its text", async () => {
  const m = env();
  m.cards(card("a"), card("b"));
  const v = m.view();
  v.render();
  m.shared[m.F.FEEDBACK_DRAFTS] = { a: "stop", b: "wait" };
  m.answer("send", { ok: true, state: "sent" });
  click(find(v.render(), "fsend-a"));
  await flush();
  assert.deepEqual(m.execs.at(-1).slice(2), ["send", "--id", "a", "--text=stop"]);
  assert.equal(find(v.render(), "fitem-a"), null);
  m.answer("send", { ok: true, state: "held", why: "dialog" });
  click(find(v.render(), "fsend-b"));
  await flush();
  const b = find(v.render(), "fitem-b");
  assert.ok(texts(b).includes("wait"));
  assert.ok(texts(b).some((s) => s.includes("dialog open")));
  assert.deepEqual(plain(m.shared[m.F.FEEDBACK_DRAFTS]), {});
});

test("a held text is taken back before it is edited; a refused command keeps the typed text", async () => {
  const m = env();
  m.cards(card("a", { feedback: { text: "wait", state: "held", why: "dialog" } }));
  const v = m.view();
  m.answer("unhold", { ok: true, text: "wait" });
  click(find(v.render(), "ffield-a"));
  await flush();
  assert.equal(v.editing, "a");
  assert.equal(m.input.text, "wait");
  m.input.text = "wait more";
  m.answer("send", { ok: false, error: "refused: card a is closed" }, 3);
  v.confirmTyped(cx(), false);
  await flush();
  assert.ok(texts(find(v.render(), "fitem-a")).includes("refused: card a is closed"));
  assert.deepEqual(plain(m.shared[m.F.FEEDBACK_DRAFTS]), { a: "wait more" });
});

test("a held text that comes back late never takes the field from another card", async () => {
  const m = env();
  m.cards(card("a", { at: NOW - 2, feedback: { text: "wait", state: "held", why: "dialog" } }), card("b", { at: NOW - 1 }));
  const v = m.view();
  m.answer("unhold", { ok: true, text: "wait" });
  click(find(v.render(), "ffield-a"));
  click(find(v.render(), "ffield-b"));
  m.input.text = "for b";
  await flush();
  assert.equal(v.editing, "b");
  assert.equal(m.input.text, "for b");
  v.keepTyped();
  assert.deepEqual(plain(m.shared[m.F.FEEDBACK_DRAFTS]), { a: "wait", b: "for b" });
});

test("a held text that comes back never takes the keyboard from a terminal", async () => {
  const m = env();
  m.cards(card("a", { feedback: { text: "wait", state: "held", why: "dialog" } }));
  const v = m.view();
  m.answer("unhold", { ok: true, text: "wait" });
  click(find(v.render(), "ffield-a"));
  m.focused = false;
  await flush();
  assert.equal(v.editing, null);
  assert.deepEqual(plain(m.shared[m.F.FEEDBACK_DRAFTS]), { a: "wait" });
});

test("the field closes when its card leaves the feed", () => {
  const m = env();
  m.cards(card("a"), card("b"));
  const v = m.view();
  click(find(v.render(), "ffield-a"));
  m.cards(card("b"));
  v.render();
  assert.equal(v.editing, null);
});

test("Dismiss removes the card; Later sends it to the end and the cursor to the next one", async () => {
  const m = env();
  m.cards(card("a", { at: NOW - 3 }), card("b", { at: NOW - 2 }), card("c", { at: NOW - 1 }));
  const v = m.view();
  v.render();
  v.keyDown({ key: "l" }, cx(), v.settle().flat);
  v.render();
  assert.deepEqual(plain(v.order), ["b", "c", "a"]);
  assert.deepEqual(plain(v.cursor), { item: "b", q: 0, row: -1 });
  m.answer("dismiss", { ok: true });
  click(find(v.render(), "fdismiss-b"));
  await flush();
  v.render();
  assert.deepEqual(plain(v.order), ["c", "a"]);
});

test("Enter types in the selected card, never in one that took the place of a gone card", async () => {
  const m = env();
  m.cards(card("a", { at: NOW - 2 }), card("b", { at: NOW - 1 }));
  const v = m.view();
  v.render();
  m.cards(card("b"));
  v.render();
  v.keyDown({ key: "enter" }, cx(), v.settle().flat);
  assert.equal(v.editing, null);
  v.keyDown({ key: "enter" }, cx(), v.settle().flat);
  assert.equal(v.editing, "b");
});
