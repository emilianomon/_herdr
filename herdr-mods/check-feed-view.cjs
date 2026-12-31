// What the Questions and the Feedbacks panel share (feed-view.js; herdr-questions/main.js, herdr-feedbacks/main.js): the frame, the
// filter badges, Later, the text area, the sending layer, a copy's own writes and the open flag of the dialog. At the end
// what only Questions does with a key, a typed text, its stores and a failed scan.
// Run: node --test herdr-mods/check-feed-view.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { integration, element, nodes, find, spaceSquare } = require("./integration-fixture.cjs");

const NOW = 1_800_000_000_000;
const source = (file) => fs.readFileSync(path.join(__dirname, file), "utf8")
  .replace(/^import [\s\S]*?;.*$/gm, "").replace(/^export default /gm, "").replace(/^export /gm, "");
const plain = (x) => JSON.parse(JSON.stringify(x));
const FEEDS = {
  questions: { view: "Questions", files: ["questions.js", "own-writes.js", "feed-view.js", "herdr-questions/main.js"], id: "q", field: (id) => `qrow-${id}-0-2`,
    title: "Questions", none: "Nothing waits on you", filtered: "No questions with these priorities", placeholder: /^Type the answer/, hint: "Something else…",
    card: (id, at) => ({ id, at, kind: "question", where: "one / tab", terminal: id, orc: false,
      questions: [{ text: "Pick?", multi: false, other: true, options: [{ label: "A" }, { label: "B" }] }] }),
    text: (args) => JSON.parse(args[args.indexOf("--answer") + 1]).answers[0].text },
  feedbacks: { view: "Feedbacks", files: ["questions.js", "own-writes.js", "feed-view.js", "card-reader.js", "feedbacks.js", "herdr-feedbacks/main.js"], id: "f", field: (id) => `ffield-${id}`,
    title: "Feedbacks", none: "No warnings", filtered: "No feedbacks with these priorities", placeholder: /^Type your feedback/, hint: "Send feedback about this…",
    card: (id, at) => ({ id, at, terminal: id, space: "s1", where: "one / lead", gone: false, decision: "decision", why: "why", undo: "undo",
      agent: "", links: [], withdrawn: false, feedback: null }),
    text: (args) => args.at(-1).replace("--text=", "") },
};

function open(name, props = { view: "panel" }) {
  const feed = FEEDS[name];
  const m = { feed, shared: {}, late: null, sent: [], calls: [], timers: [], every: [], jobs: [], now: NOW, text: "", at: null, shown: true, wants: null,
    scrolls: [], redraws: 0, after: [], closeButton: element().id("panel-close"), terminals: ["a", "b", "c"].map((address) => ({ address })),
    spaces: [{ id: "s1", name: "one", tabs: [{ id: "c1" }] }, { id: "s2", name: "two", tabs: [{ id: "c2" }] }],
    panes: [{ pane: "p1", tab: "c1", terminal: "a" }, { pane: "p2", tab: "c1", terminal: "b" }, { pane: "p3", tab: "c2", terminal: "c" }],
    answer: async () => ({ code: 0, stdout: JSON.stringify({ ok: true, state: "sent" }) }) };
  const input = { on: (event, fn) => { input[event] = fn; }, value: () => m.text, set_value: (text) => { m.text = text; m.at = null; },
    selected_range: () => ({ start: m.at ?? m.text.length }), focus: () => m.calls.push("field"), release: () => m.calls.push("field freed"),
    set_soft_wrap: (on) => { m.wrap = on; }, set_auto_grow: (...rows) => { m.rows = rows; } };
  const context = vm.createContext({
    View: class {}, div: element, h_flex: element, v_flex: element, image: element, terminalIcon: element, spinner: (...a) => element().id(`${m.pool ? "spin" : "no frames"} ${a}`),
    SpinPool: class { stop() { m.calls.push("spinner freed"); } }, beginSpinners: (pool) => { m.pool = pool; }, Textarea: { new: () => element().id("the-field") },
    TextareaState: { new: (options) => { m.placeholder = options.placeholder; return input; } },
    ScrollHandle: { new: () => ({ scroll_to_item: (row) => m.scrolls.push(row), release: () => m.calls.push("scroll freed") }) },
    ...integration("/w/herdr", {}, "/w/orc"), checking: () => true, runsAgent: () => true, displayProgram: () => null, watchFolder() {},
    Date: class extends Date { static now() { return m.now; } },
    spaces: () => m.spaces, panes: () => m.panes, terminals: () => m.terminals, theme: () => new Proxy({}, { get: (_t, key) => key }), props: () => props, window: () => ({ visible: true }),
    run() {}, closeOverlay: (id) => m.calls.push(`close ${id}`), openNotice: (_run, _panes, notice) => m.calls.push(`open ${notice.terminal}`),
    spacePriorities: () => new Map([["s1", 1]]), spaceIcon: () => null, copyShown: (child) => child === name && m.shown,
    wantsFocus: (child, at) => (child === name && m.wants !== at ? m.wants : null), focusLater: (_cx, fn) => m.after.push(fn),
    panelRoot: (el) => element().id("card").child(el), panelCloseButton: () => m.closeButton, closePanel: () => m.calls.push("card closed"),
    panelCopyClose: () => m.calls.push("copy closed"),
    HoverSummaries: class { fill() {} terminalSummary() { return {}; } close() {} },
    shared: (key) => plain((m.late ?? m.shared)[key] ?? null), setShared: (key, value) => { m.shared[key] = plain(value); },
    exec: async (_command, args) => {
      if (args[1] === "scan") return m.scan ?? { code: 0, stdout: JSON.stringify({ items: m.items }) };
      m.sent.push(args.slice(1));
      const answer = await m.answer();
      if (answer.code === 0) m.items = m.items.filter((card) => card.id !== args[args.indexOf("--id") + 1]);
      return answer;
    },
  });
  spaceSquare(context);
  for (const file of feed.files) vm.runInContext(source(file), context);
  m.cx = { notify: () => { m.redraws += 1; }, stop_propagation() {}, spawn: (fn) => { const job = fn(m.cx); m.jobs.push(job); return job; },
    focus_handle: () => ({ focus: () => m.calls.push(m.drawing ? "view while drawing" : "view"), is_focused: () => true }),
    timer: { after: (ms, fn) => m.timers.push([ms, fn]), every: (ms, fn) => m.every.push([ms, fn]) } };
  m.view = vm.runInContext(`new ${feed.view}()`, context);
  m.flush = async () => { while (m.jobs.length) await Promise.all(m.jobs.splice(0)); };
  m.cards = async (ids, extra) => {
    m.items = ids.map((id, i) => ({ ...feed.card(id, NOW - 9 + i), ...extra }));
    m.shared["herdr-feedbacks.cards"] = { items: m.items, at: (m.seen = (m.seen ?? 0) + 1) };
    if (name === "questions") { m.view.scan(m.cx); await m.flush(); }
  };
  m.elapse = (ms) => { m.now += ms; for (const [, fn] of m.timers.splice(0).filter(([after]) => after <= ms)) fn(m.cx); };
  m.draw = () => {
    m.drawing = true;
    const drawn = m.view.render();
    m.drawing = false;
    for (const fn of m.after.splice(0)) fn(m.cx);
    return drawn;
  };
  m.get = (key) => find(m.draw(), key);
  m.words = (node) => nodes(node).flatMap((n) => n.items).filter((x) => typeof x === "string");
  m.click = (key) => {
    let taken = false;
    m.get(`${feed.id}${key}`).handlers.on_click({}, { ...m.cx, stop_propagation: () => { taken = true; } });
    return taken;
  };
  m.write = (id, ...texts) => { m.click(feed.field(id).slice(1)); m.type(...texts); };
  m.says = (id) => m.words(m.get(feed.field(id)))[1];
  m.key = (key, modifiers = {}) => {
    const e = { stopped: false };
    m.get(`herdr-${name}`).handlers.on_key_down({ key, modifiers }, { ...m.cx, stop_propagation: () => { e.stopped = true; } });
    return e.stopped;
  };
  m.type = (...texts) => { for (const text of texts) { m.text = text; input.change({}, m.cx); } };
  m.input = input;
  m.order = () => nodes(m.draw()).map((n) => String(n.key)).filter((key) => key.startsWith(`${feed.id}item-`)).map((key) => key.slice(6));
  m.cursor = () => [m.view.cursor.item, m.view.cursor.row];
  m.edits = () => Boolean(m.get("the-field"));
  m.view.init({}, m.cx);
  return m;
}
const ready = async (name, props, ids = ["a", "b", "c"]) => { const m = open(name, props); await m.flush(); await m.cards(ids); m.draw(); return m; };
const each = (title, fn) => { for (const name of Object.keys(FEEDS)) test(`${name}: ${title}`, () => fn(name)); };

each("the frame: the title and count, what it says with no card and with none left by the filter", async (name) => {
  const m = open(name), { feed } = m;
  assert.deepEqual([m.placeholder.match(feed.placeholder)?.length, m.rows, m.wrap], [1, [1, 8], true]);
  assert.deepEqual(m.words(m.draw()).slice(0, -1), [feed.title, "reading…"]);
  assert.ok(!m.words(m.draw()).at(-1).includes("Esc"));
  assert.equal(m.get(`${name}-filter`), null, "no badges before the first read");
  await m.flush();
  await m.cards([]);
  assert.ok(m.words(m.get(`${name}-body`)).includes(feed.none));
  assert.ok(!m.words(m.draw()).includes("reading…"));
  await m.cards(["a", "b", "c"]);
  assert.deepEqual([m.draw().key, m.words(m.draw()).slice(0, 2)], ["card", [feed.title, "3"]]);
  assert.ok(m.get("panel-close"));
  m.closeButton = null;
  assert.ok(nodes(m.draw()).every((n) => !n.items.includes(null)));
  assert.equal(m.get(`herdr-${name}`).style.bg[0], "background");
  assert.deepEqual(m.order(), ["a", "b", "c"]);
  m.click("filter-2");
  assert.deepEqual(m.words(m.draw()).slice(0, 2), [feed.title, "3"]);
  assert.ok(m.words(m.get(`${name}-body`)).includes(feed.filtered));
  m.shown = false;
  assert.deepEqual([m.draw().key, m.draw().items], [`herdr-${name}`, []]);
});

each("the filter badges: a count each, several at once, All clears", async (name) => {
  const m = await ready(name), key = `herdr-${name}.filter`;
  const badge = (p) => { const n = m.get(`${m.feed.id}filter-${p}`); return [...m.words(n), n.items[0].style.text_color[0], n.style.bg[0]]; };
  assert.deepEqual(["all", 1, 2, 3, 4, 5, 6].map(badge), [["All", "3", "foreground", "selected"], ["P1", "2", "muted", "chrome"], ["P2", "0", "dim", "chrome"],
    ["P3", "0", "dim", "chrome"], ["P4", "0", "dim", "chrome"], ["P5", "0", "dim", "chrome"], ["No priority", "1", "muted", "chrome"]]);
  assert.equal(m.click("filter-6"), true);
  assert.deepEqual(m.scrolls, name === "questions" ? [1] : []);
  assert.deepEqual([m.order(), m.shared[key], badge("all").at(-1), badge(6).at(-1)], [["c"], [6], "chrome", "selected"]);
  assert.deepEqual(m.cursor(), ["c", -1], "a key meant for the hidden card does nothing");
  m.click("item-c");
  m.click("filter-1");
  assert.deepEqual([m.order(), m.shared[key]], [["a", "b", "c"], [1, 6]]);
  m.click("filter-6");
  assert.deepEqual([m.order(), m.shared[key]], [["a", "b"], [1]]);
  m.click("filter-6");
  m.click("filter-1");
  m.click("filter-all");
  assert.deepEqual([m.order(), m.shared[key], m.cursor()[0], m.calls], [["a", "b", "c"], [], "c", []], "the picked card gives the first place back");
  m.shared[key] = [1];
  m.draw();
  assert.deepEqual(m.cursor(), ["b", -1], "picked in another copy");
});

each("a group per space, with its name and priority", async (name) => {
  const m = await ready(name);
  const groups = nodes(m.draw()).filter((n) => String(n.key).startsWith(`${m.feed.id}group-`)).map((n) => [n.key.slice(7), ...m.words(n)]);
  assert.deepEqual(groups, [["s1", "O", "one", "P1"], ["s2", "T", "two"]]);
});

each("a card's space: by its first pane, else its own, else by the name when one space here has it", async (name) => {
  const m = await ready(name);
  const spaceOf = async (id, extra) => { await m.cards([id], extra); return nodes(m.draw()).find((n) => String(n.key).startsWith(`${m.feed.id}group-`)).key.slice(7); };
  m.spaces.push({ id: "s3", name: "one", machine: "far", tabs: [] }, { id: "s4", name: "two", tabs: [] });
  m.panes = [{ pane: "p0", tab: "c1", terminal: null }, { pane: "p1", tab: "c2", terminal: "a" }, { pane: "p2", tab: "c1", terminal: "a" }];
  assert.deepEqual([await spaceOf("a"), await spaceOf("x"), await spaceOf("x", { space: "s9" }), await spaceOf("x", { space: "s9", where: "two / x" })], ["s2", "s1", "s1", "name:two"]);
  if (name === "feedbacks") assert.equal(await spaceOf("x", { space: "s2" }), "s2");
});

each("the cursor keys: every one scrolls and redraws; the first card stays first only when they picked it", async (name) => {
  let m = await ready(name);
  m.redraws = 0;
  for (const [key, shift] of [["tab"], ["tab"], ["tab", true], ["tab", true]]) assert.equal(m.key(key, { shift }), true);
  assert.deepEqual([m.scrolls, m.redraws, m.cursor()], [[2, 4, 2, 1], 4, ["a", 0]]);
  await m.cards(["z", "a", "b", "c"]);
  assert.deepEqual(m.order(), ["a", "z", "b", "c"]);
  m = await ready(name);
  m.key("l");
  assert.equal(m.scrolls.at(-1), name === "questions" ? 1 : 2);
  await m.cards(["z", "a", "b", "c"]);
  assert.deepEqual(m.order(), ["z", "b", "c", "a"]);
});

each("keys it passes on: with Ctrl or Alt, other Cmd keys, unknown ones, any but the arrows while no card shows", async (name) => {
  const m = await ready(name);
  m.view.cursor = { item: "a", q: 0, row: 0 };
  for (const [key, modifiers] of [["down", { control: true }], ["enter", { alt: true }], ["l", { meta: true }], ["l", { shift: true }], ["x"], ["9"]]) assert.equal(m.key(key, modifiers), false, key);
  assert.deepEqual([m.cursor(), m.order(), m.sent, m.calls, m.edits()], [["a", 0], ["a", "b", "c"], [], [], false]);
  assert.equal(m.key("o", { platform: true }), true);
  assert.deepEqual(m.calls.splice(0), ["open a"]);
  await m.cards(["a"], { gone: name === "feedbacks" });
  m.key("o", { meta: true });
  assert.deepEqual(m.calls, name === "feedbacks" ? [] : ["open a"]);
  await m.cards([]);
  m.scrolls = [];
  assert.deepEqual(["enter", "l", "1", "down"].map((key) => m.key(key)), [false, false, false, true]);
  assert.deepEqual(m.scrolls, []);
});

each("Later, by its button and by L: the card goes to the end, the cursor to the next one on no row", async (name) => {
  const m = await ready(name);
  assert.equal(m.key("l"), true);
  assert.deepEqual([m.order(), m.cursor()], [["b", "c", "a"], ["b", -1]]);
  m.now += 5;
  m.click("later-b");
  assert.deepEqual([m.order(), m.cursor()], [["c", "a", "b"], ["c", -1]]);
  assert.deepEqual(Object.keys(m.shared[`herdr-${name}.later`]), ["a", "b"]);
});

each("a copy's own write counts until it reads back, at most 2 s; another copy's write counts at once", async (name) => {
  const drafts = { questions: { "a|dialog": { terminal: "a", kind: "question", id: "a", questions: null, draft: [{ pick: [], text: "theirs" }], at: NOW } }, feedbacks: { a: "theirs" } };
  for (const [key, act, other, seen, own, theirs] of [
    [`herdr-${name}.drafts`, (m) => { m.write("a", "mine"); m.input.blur({}, m.cx); }, drafts[name], (m) => m.says("a"), "mine", "theirs"],
    [`herdr-${name}.later`, (m) => m.key("l"), { b: { terminal: "b", at: NOW } }, (m) => m.order(), ["b", "c", "a"], ["a", "c", "b"]],
    [`herdr-${name}.filter`, (m) => m.click("filter-6"), [1], (m) => m.order(), ["c"], ["a", "b"]],
  ]) {
    const m = await ready(name), before = plain(m.shared), all = seen(m);
    m.late = before;
    act(m);
    assert.deepEqual(seen(m), own, `${key}: not read back yet`);
    m.now += 1999;
    assert.deepEqual(seen(m), own);
    m.now += 1;
    assert.deepEqual(seen(m), all, `${key}: a lost write is given up`);
    m.late = null;
    assert.deepEqual(seen(m), own);
    m.shared[key] = other;
    m.now += 2000;
    assert.deepEqual(seen(m), theirs);
  }
  let m = await ready(name);
  const before = m.late = plain(m.shared);
  m.key("l");
  m.late = { ...before, [`herdr-${name}.later`]: { b: { terminal: "b", at: NOW } } };
  assert.deepEqual(m.order(), ["a", "c", "b"]);
  m.late = before;
  assert.deepEqual(m.order(), ["a", "b", "c"], "nor does it come back");
  m = await ready(name);
  m.late = plain(m.shared);
  for (const id of ["b", "a"]) { m.write(id, `on ${id}`); m.key("escape"); }
  for (const id of ["b", "a"]) { m.click(`later-${id}`); m.now += 1; }
  m.late = null;
  assert.deepEqual([m.says("a"), m.says("b"), m.order()], ["on a", "on b", ["c", "b", "a"]], "a second write keeps the first");
});

each("the text area: Enter sends the text without the new line it put; an Enter passed on after it does nothing", async (name) => {
  const m = await ready(name);
  m.view.cursor = { item: "a", q: 0, row: name === "questions" ? 2 : 0 };
  assert.equal(m.key("enter"), true);
  assert.deepEqual([m.edits(), m.calls.at(-1), m.text], [true, "field", ""]);
  m.type("one\nand", "one\ntwo", "one\n");
  m.at = 4;
  m.input.submit({ shift: true }, m.cx);
  assert.deepEqual([m.sent, m.edits()], [[], true], "Shift+Enter breaks the line");
  m.at = 4;
  m.input.submit({}, m.cx);
  assert.deepEqual(m.sent.map(m.feed.text), ["one\ntwo"]);
  assert.deepEqual([m.edits(), m.calls.at(-1)], [false, "view"]);
  m.now += 149;
  const cursor = m.cursor();
  assert.equal(m.key("enter"), true);
  assert.deepEqual([m.cursor(), m.sent.length], [cursor, 1]);
  await m.flush();
  assert.ok(!m.order().includes("a"));
});

each("the text area: Enter with no submit event sends the text as it was at that key", async (name) => {
  const m = await ready(name);
  m.click(m.feed.field("a").slice(1));
  m.type("yes");
  assert.equal(m.key("enter"), false);
  assert.deepEqual(m.sent, []);
  m.text = "y\nes";
  m.elapse(60);
  assert.deepEqual(m.sent.map(m.feed.text), ["yes"]);
  const other = await ready(name);
  other.click(other.feed.field("a").slice(1));
  other.type("yes");
  other.key("enter");
  other.type("yes\n");
  other.input.submit({}, other.cx);
  other.write("b", "no");
  other.elapse(60);
  assert.deepEqual([other.sent.length, other.edits()], [1, true], "sent once, and never the next field");
});

each("the text area: which keys leave it, and its text stays", async (name) => {
  const m = await ready(name);
  const edit = (text, at) => { m.click(m.feed.field("a").slice(1)); m.type(text); m.at = at; };
  const field = () => m.get(m.feed.field("a"));
  for (const [key, at, modifiers] of [["up", 7], ["down", 2], ["enter", 2, { shift: true }], ["x", 2], ["l", 2], ["o", 2, { meta: true }]]) {
    edit("one\ntwo", at);
    assert.equal(m.key(key, modifiers), false, key);
    m.elapse(60);
    assert.deepEqual([m.edits(), m.edits(), m.sent], [true, true, []], key);
  }
  m.redraws = 0;
  assert.equal(m.key("escape"), true);
  assert.ok(m.redraws > 0);
  assert.deepEqual([m.edits(), m.calls.at(-1), m.words(field()).includes("two")], [false, "view", true]);
  for (const [key, at, modifiers, to] of [["up", 2, {}, ["a", name === "questions" ? 1 : 0]], ["down", 7, {}, ["b", 0]], ["tab", 2, {}, ["b", 0]], ["tab", 2, { shift: true }, ["c", 0]]]) {
    edit("one\ntwo", at);
    assert.equal(m.key(key, modifiers), true, key);
    assert.deepEqual([m.edits(), m.cursor(), m.words(field()).includes("two")], [false, to, true], key);
  }
});

each("the text area ends with its text kept: a filter picked, its card sent to the end or gone", async (name) => {
  for (const act of [(m) => m.click("filter-1"), (m) => m.click("later-a"), (m) => { m.elapse(600); return m.cards(["b", "c"]); }]) {
    const m = await ready(name);
    m.write("a", "one");
    await act(m);
    assert.deepEqual([m.edits(), m.calls.at(-1)], [false, "view"]);
    await m.cards(["a", "b", "c"]);
    assert.equal(m.says("a"), "one");
  }
});

each("the text area: typed text is kept 600 ms after the last key, and when it loses the keyboard", async (name) => {
  const m = await ready(name), drafts = `herdr-${name}.drafts`;
  const color = () => m.get(m.feed.field("a")).items[1].style.text_color[0];
  assert.deepEqual([m.says("a"), color()], [m.feed.hint, "dim"]);
  m.click(m.feed.field("a").slice(1));
  m.type("on");
  m.now += 300;
  m.type("one");
  assert.deepEqual(m.timers.map(([ms]) => ms), [600, 600]);
  m.now += 599;
  m.timers.shift()[1](m.cx);
  assert.ok(!JSON.stringify(m.shared[drafts] ?? {}).includes("on"));
  m.elapse(600);
  assert.ok(JSON.stringify(m.shared[drafts]).includes('"one"'));
  if (name === "feedbacks") assert.equal(m.get("fsend-a"), null);
  m.type("one more");
  m.redraws = 0;
  m.input.blur({}, m.cx);
  assert.ok(JSON.stringify(m.shared[drafts]).includes('"one more"'));
  assert.deepEqual([m.edits(), color(), m.redraws], [false, "foreground", name === "questions" ? 0 : 1]);
  m.type("one more thing");
  m.elapse(600);
  assert.ok(!JSON.stringify(m.shared[drafts]).includes("thing"), "no card is typed in");
  m.write("a", "last");
  m.view.close();
  m.elapse(600);
  assert.equal(JSON.stringify(m.shared[drafts]).includes("last"), name === "feedbacks", "at its close, never after it");
});

each("the sending layer: over the card while its command runs; it takes the presses and the keys", async (name) => {
  const m = await ready(name);
  let done;
  m.answer = () => new Promise((resolve) => { done = resolve; });
  m.click(m.feed.field("a").slice(1));
  m.type("go");
  m.input.submit({}, m.cx);
  const layer = m.get(`${m.feed.id}sending-a`), taken = [];
  assert.ok(find(layer, `spin herdr-${name},18,#ffffff`));
  for (const press of ["on_click", "on_mouse_down"]) layer.handlers[press]({}, { stop_propagation: () => taken.push(press) });
  assert.deepEqual([taken, m.get(`${m.feed.id}sending-b`), layer.style.bg], [["on_click", "on_mouse_down"], null, ["#0000008c"]]);
  assert.deepEqual(m.words(layer), name === "questions" ? ["Sending…"] : []);
  m.view.cursor = { item: "a", q: 0, row: 0 };
  assert.deepEqual([m.key("l"), m.key("enter")], [false, true], "enter: the one passed on");
  m.now += 200;
  assert.equal(m.key("enter"), false);
  done({ code: 3, stdout: JSON.stringify({ ok: false, error: "refused: it changed" }) });
  await m.flush();
  const card = m.words(m.get(`${m.feed.id}item-a`));
  assert.equal(m.get(`${m.feed.id}sending-a`), null);
  assert.ok(card.includes("refused: it changed") && card.includes("go"), "the text stays");
  assert.equal(m.sent.length, 1);
});

each("the dialog: its open flag, the keyboard at once, and what closes it", async (name) => {
  const key = `herdr-${name}.open`, dialog = { view: "dialog", overlay: "ov1" };
  let m = await ready(name, dialog);
  assert.deepEqual([m.shared[key], m.calls], [{ overlay: "ov1", seen: NOW }, ["view"]]);
  m.elapse(30);
  assert.deepEqual(m.calls.splice(0), ["view", "view"]);
  assert.deepEqual([m.draw().key, m.draw().style.bg[0], m.get("panel-close")], [`herdr-${name}`, "popover", null]);
  assert.ok(nodes(m.draw()).every((n) => !n.items.includes(null)));
  assert.ok(m.words(m.draw()).at(-1).endsWith(" · Esc close"));
  const beat = () => m.every.find(([ms]) => ms === 15000)[1](m.cx);
  m.now = NOW + 15000;
  beat();
  assert.equal(m.shared[key].seen, NOW + 15000);
  m.write("a", "x");
  m.key("escape");
  assert.deepEqual([m.edits(), m.shared[key]?.overlay, m.calls.splice(0)], [false, "ov1", ["field", "view"]], "out of the field first");
  m.key("escape");
  assert.deepEqual([m.shared[key], m.calls], [null, ["close ov1"]]);
  m.view.close();
  assert.deepEqual(m.calls.splice(0).slice(1).sort(), ["field freed", "scroll freed", "spinner freed"]);
  beat();
  assert.equal(m.shared[key], null, "a closed copy says nothing");
  m = await ready(name, dialog);
  m.get(`herdr-${name}`).handlers.on_mouse_down_out({}, m.cx);
  assert.deepEqual([m.shared[key], m.calls.at(-1)], [null, "close ov1"]);
  m = await ready(name, dialog);
  m.shared[key] = { overlay: "ov2", seen: m.now };
  m.every.sort(([a], [b]) => a - b)[0][1](m.cx);
  m.view.close();
  assert.deepEqual([m.shared[key].overlay, m.calls.includes("close ov1")], ["ov2", true], "another copy was opened: this one goes");
  m = await ready(name, dialog);
  m.view.close();
  assert.equal(m.shared[key], null);
  assert.equal(await ready(name, { view: "dialog" }).then((x) => x.shared[key]), undefined, "no dialog, no flag");
});

each("the panel: Esc and an outside press leave it, it takes the keyboard when a key showed it, Open closes its card", async (name) => {
  let m = await ready(name);
  assert.deepEqual([m.key("escape"), m.get(`herdr-${name}`).handlers.on_mouse_down_out, m.calls, m.shared[`herdr-${name}.open`]], [false, undefined, [], undefined]);
  m.wants = 5;
  m.draw();
  m.draw();
  assert.deepEqual(m.calls.splice(0), ["view"]);
  m.wants = 6;
  m.view.render();
  m.shown = false;
  m.draw();
  assert.deepEqual(m.calls.splice(0), [], "hidden again meanwhile");
  m.shown = true;
  assert.equal(m.key("o", { meta: true }), true);
  assert.deepEqual(m.calls.splice(0), ["open a"]);
  m.view.close();
  assert.ok(!m.calls.includes("copy closed"));
  m = await ready(name, { view: "panel", panelOverlay: true, overlay: "ov9" });
  assert.equal(m.shared[`herdr-${name}.open`], undefined);
  m.click("open-b");
  assert.deepEqual(m.calls.splice(0), ["card closed", "open b"]);
  m.view.close();
  assert.ok(m.calls.includes("copy closed"));
});

test("questions: the digits and Space; on no row a key only puts the cursor on one", async () => {
  const m = await ready("questions");
  const press = (row, key) => { m.view.cursor = { item: "a", q: 0, row }; return [m.key(key), m.cursor()[1], m.sent.length]; };
  assert.deepEqual([press(-1, "2"), press(-1, "9"), press(-1, "space"), press(-1, "x")], [[true, 1, 0], [true, 0, 0], [true, 0, 0], [false, -1, 0]]);
  assert.deepEqual([press(0, "3"), press(0, "space"), press(0, "2")], [[false, 0, 0], [true, 0, 0], [true, -1, 1]]);
  assert.deepEqual(JSON.parse(m.sent[0][m.sent[0].indexOf("--answer") + 1]), { answers: [{ pick: [1] }] });
});

test("questions: a card shows its first open question; a text typed there answers that one; the next card then counts as picked", async () => {
  const m = await ready("questions"), [one] = m.feed.card("a").questions;
  await m.cards(["a", "b"], { questions: [one, one] });
  m.click("row-a-0-0");
  for (const [key, shift] of [["tab", true], ["up"]]) {
    m.key("tab");
    m.key(key, { shift });
    assert.deepEqual([m.cursor()[0], m.view.cursor.q], ["a", 1], key);
  }
  m.click("row-a-1-2");
  m.type("text");
  m.input.submit({}, m.cx);
  assert.deepEqual(JSON.parse(m.sent[0][m.sent[0].indexOf("--answer") + 1]).answers, [{ pick: [0] }, { pick: [], text: "text" }]);
  await m.flush();
  await m.cards(["z", "b"]);
  assert.deepEqual(m.order(), ["b", "z"]);
});

test("questions: what leaves the stores: the answered card's text and place, a gone terminal's text, a place long unused", async () => {
  const m = await ready("questions"), drafts = "herdr-questions.drafts", later = "herdr-questions.later", stored = () => [drafts, later].map((key) => Object.keys(m.shared[key]));
  for (const id of ["b", "a"]) { m.write(id, "text"); m.key("escape"); }
  m.shared[drafts]["x|dialog"] = { ...m.shared[drafts]["b|dialog"], terminal: "x" };
  m.shared[later] = { a: { terminal: "a", at: NOW }, x: { terminal: "x", at: NOW, gone: NOW - 86400000 } };
  m.write("a", "go");
  m.input.submit({}, m.cx);
  assert.deepEqual(stored(), [["b|dialog", "a|dialog", "x|dialog"], ["a", "x"]], "all kept until the answer is there");
  await m.flush();
  assert.deepEqual(stored(), [["b|dialog"], []]);
});

test("questions: a failed scan says so above the cards and keeps them", async () => {
  const m = await ready("questions"), first = () => m.words(m.get("questions-body"))[0];
  m.scan = { code: 1, stdout: "" };
  m.view.scan(m.cx);
  await m.flush();
  assert.deepEqual([first(), m.order()], ["scan failed (1)", ["a", "b", "c"]]);
  m.key("tab");
  assert.deepEqual(m.scrolls, [3]);
  m.scan = null;
  m.view.scan(m.cx);
  assert.ok(m.words(m.draw()).includes("reading…"));
  await m.flush();
  assert.deepEqual([first(), m.words(m.draw()).includes("reading…")], ["O", false]);
});

// FIRST STAYS FIRST in the Questions panel: the space of "hi" is P1, the others have no priority.
const ranked = async (ids = ["a", "b", "c"]) => {
  const m = open("questions");
  m.panes = ["hi", "a", "b", "c"].map((terminal, i) => ({ pane: `p${i}`, tab: terminal === "hi" ? "c1" : "c2", terminal }));
  m.list = (...list) => list.map((id) => ({ ...m.feed.card(id, NOW - 900 + "abc".indexOf(id[0])), terminal: id.split("#")[0], where: `${id === "hi" ? "one" : "two"} / tab` }));
  m.scanned = async (...list) => { m.items = m.list(...list); m.view.scan(m.cx); await m.flush(); m.draw(); };
  m.first = { mouse: (id) => m.click(`row-${id}-0-0`), keyboard: () => { m.key("1"); m.key("1"); },
    text: (id) => { m.write(id, "text"); m.input.submit({}, m.cx); } };
  // An answer that waits: `m.arrive(...)` scans meanwhile, `m.done(result)` ends it.
  m.slow = () => { m.answer = () => new Promise((resolve) => { m.done = async (answer = { code: 0, stdout: JSON.stringify({ ok: true }) }) => { resolve(answer); await m.flush(); m.draw(); }; }); };
  m.arrive = async (...list) => { const running = m.jobs.splice(0); await m.scanned(...list); m.jobs.push(...running); };
  await m.flush();
  await m.scanned(...ids);
  return m;
};
const HOW = ["mouse", "keyboard", "text"];

test("questions: the next question after an answer stays first when a higher one comes, by mouse, keyboard and text", async () => {
  for (const how of HOW) {
    const m = await ranked();
    m.click("item-a");
    m.first[how]("a");
    await m.flush();
    assert.deepEqual([m.order(), m.cursor()], [["b", "c"], ["b", -1]], how);
    await m.scanned("b", "c", "hi");
    assert.deepEqual([m.order(), m.cursor()], [["b", "c", "hi"], ["b", -1]], how);
    m.key("down");
    m.key("tab");
    await m.scanned("b", "c", "hi");
    assert.deepEqual(m.order(), ["b", "c", "hi"], `${how}: also after the cursor moves on`);
    await m.scanned("c", "hi");
    assert.deepEqual(m.order(), ["hi", "c"], `${how}: until it leaves the feed`);
  }
});

test("questions: a higher one that comes while the answer is sent goes below the next question, and stays there", async () => {
  for (const how of HOW) {
    const m = await ranked();
    m.slow();
    m.click("item-a");
    m.first[how]("a");
    assert.deepEqual(m.cursor(), ["b", -1], how);
    await m.arrive("a", "b", "c", "hi");
    assert.deepEqual([m.order(), m.cursor()], [["a", "b", "c", "hi"], ["b", -1]], how);
    await m.done();
    assert.deepEqual([m.order(), m.cursor()], [["b", "c", "hi"], ["b", -1]], how);
    m.first.mouse("b");
    await m.done();
    assert.deepEqual([m.order(), m.cursor()], [["c", "hi"], ["c", -1]], how);
    m.first.mouse("c");
    await m.done();
    assert.deepEqual([m.order(), m.cursor()], [["hi"], ["hi", -1]], how);
  }
});

test("questions: a higher one that already waits below the kept first stays below the next question", async () => {
  for (const how of HOW) {
    const m = await ranked();
    m.click("item-a");
    await m.scanned("a", "b", "c", "hi");
    assert.deepEqual(m.order(), ["a", "b", "c", "hi"], how);
    m.first[how]("a");
    assert.deepEqual([m.order(), m.cursor()], [["a", "b", "c", "hi"], ["b", -1]], how);
    await m.flush();
    assert.deepEqual([m.order(), m.cursor()], [["b", "c", "hi"], ["b", -1]], how);
    m.click("item-hi");
    assert.deepEqual([m.order(), m.cursor()[0]], [["b", "c", "hi"], "hi"], "it can be picked there");
  }
});

test("questions: a new one whose space is known only later does not go above the selected first, between scans or with one", async () => {
  for (const [picked, scan, order] of [["a", false, ["a", "b", "hi"]], ["a", true, ["a", "b", "hi"]], ["b", false, ["hi", "a", "b"]], ["b", true, ["hi", "a", "b"]], [null, false, ["hi", "a", "b"]]]) {
    const m = await ranked(["a", "b"]), all = m.panes;
    m.panes = all.filter(({ terminal }) => terminal !== "hi");
    if (picked) m.click(`item-${picked}`);
    const list = m.list;
    m.list = (...ids) => list(...ids).map((q) => (q.id === "hi" ? { ...q, at: NOW, where: "new / tab" } : q));
    await m.scanned("a", "b", "hi");
    assert.deepEqual(m.order(), ["a", "b", "hi"]);
    m.panes = all;
    if (scan) await m.scanned("a", "b", "hi");
    assert.deepEqual([m.order(), m.order()], [order, order], `${picked} ${scan}`);
  }
  for (const known of [true, false]) { // known right after the scan that brings it, before a draw
    const m = await ranked(["a", "b"]), all = m.panes;
    m.panes = all.filter(({ terminal }) => terminal !== "hi");
    m.click("item-a");
    m.items = [...m.list("a", "b"), { ...m.list("hi")[0], where: "new / tab", at: NOW }];
    m.view.scan(m.cx);
    await m.flush();
    if (known) m.panes = all;
    assert.deepEqual(m.order(), ["a", "b", "hi"]);
  }
});

test("questions: a refused answer keeps its question above the next one; a later one goes below both", async () => {
  const m = await ranked();
  m.slow();
  m.click("item-a");
  m.first.mouse("a");
  await m.arrive("a", "b", "c", "hi");
  await m.done(REFUSED);
  assert.deepEqual([m.order(), m.cursor()], [["a", "b", "c", "hi"], ["b", -1]]);
  m.first.mouse("b");
  await m.done();
  assert.deepEqual([m.order(), m.cursor()[0]], [["a", "c", "hi"], "c"]);
  m.first.mouse("a");
  await m.done();
  assert.deepEqual(m.order(), ["c", "hi"]);
});

const REFUSED = { code: 3, stdout: JSON.stringify({ ok: false, error: "refused" }) };

test("questions: the next question keeps the first place when only the answered one held their space above another", async () => {
  for (const how of HOW) {
    const m = await ranked();
    m.spaces.push({ id: "s3", name: "three", tabs: [{ id: "c3" }] });
    m.panes.find(({ terminal }) => terminal === "b").tab = "c3";
    await m.scanned("a", "b", "c");
    assert.deepEqual(m.order(), ["a", "c", "b"]);
    m.click("item-a");
    m.first[how]("a");
    assert.deepEqual([m.order(), m.cursor()], [["a", "c", "b"], ["c", -1]], how);
    await m.flush();
    assert.deepEqual([m.order(), m.cursor()], [["c", "b"], ["c", -1]], how);
  }
});

test("questions: a higher one that comes only after a refused answer, with the refused one there or gone", async () => {
  for (const left of [["a", "b", "c"], ["b", "c"]]) {
    const m = await ranked();
    m.slow();
    m.first.mouse("a");
    await m.done(REFUSED);
    assert.deepEqual([m.order(), m.cursor()], [["a", "b", "c"], ["b", -1]]);
    await m.scanned(...left, "hi");
    assert.deepEqual([m.order(), m.cursor()], [[...left, "hi"], ["b", -1]]);
  }
});

test("questions: a refused first one has its place again once the next one is gone, changed or sent to the end", async () => {
  for (const [act, order, on] of [[(m) => m.scanned("a", "hi"), ["a", "hi"], "a"], [(m) => m.scanned("a", "b#2", "hi"), ["a", "b#2", "hi"], "a"], [(m) => m.click("later-b"), ["a", "hi", "b"], "hi"]]) {
    const m = await ranked(["a", "b"]);
    m.click("item-a");
    await m.scanned("a", "b", "hi");
    m.slow();
    m.first.mouse("a");
    await m.done(REFUSED);
    m.click("item-a");
    await act(m);
    assert.deepEqual([m.order(), m.cursor()[0]], [order, on]);
  }
});

test("questions: one being sent keeps the first place while the cursor is on it: the only one, or gone back to", async () => {
  let m = await ranked(["a"]);
  m.slow();
  m.first.mouse("a");
  await m.arrive("a", "hi");
  assert.deepEqual([m.order(), m.cursor()[0]], [["a", "hi"], "a"]);
  await m.done(REFUSED);
  assert.deepEqual(m.order(), ["a", "hi"]);
  m = await ranked(["a", "b"]);
  m.slow();
  m.first.mouse("a");
  m.key("tab", { shift: true });
  await m.arrive("a", "b", "hi");
  assert.deepEqual([m.order(), m.cursor()[0]], [["a", "b", "hi"], "a"]);
  await m.done();
  assert.deepEqual([m.order(), m.cursor()], [["b", "hi"], ["b", -1]]);
});

test("questions: the only one answered while another comes: that one is selected and stays first", async () => {
  const m = await ranked(["a"]);
  m.slow();
  m.first.mouse("a");
  await m.arrive("a", "b");
  await m.done();
  assert.deepEqual([m.order(), m.cursor()], [["b"], ["b", -1]]);
  await m.scanned("b", "hi");
  assert.deepEqual(m.order(), ["b", "hi"]);
});

test("questions: after an answer a priority change does not push the selected one down either", async () => {
  const m = await ranked();
  m.first.mouse("a");
  await m.flush();
  m.panes.find(({ terminal }) => terminal === "c").tab = "c1";
  await m.scanned("b", "c");
  assert.deepEqual(m.order(), ["b", "c"]);
});

test("questions: a first place an answer gave under a badge ends with that badge, unless it was the first of the whole feed", async () => {
  for (const change of [(m) => m.click("filter-all"), (m) => { m.shared["herdr-questions.filter"] = []; m.scrolls.push(3); }]) {
    let m = await ranked(["a", "b", "c", "hi"]);
    m.click("filter-6");
    m.first.mouse("a");
    await m.flush();
    await m.scanned("b", "c", "hi");
    assert.deepEqual(m.order(), ["b", "c"]);
    change(m);
    assert.deepEqual([m.order(), m.cursor()[0], m.scrolls.at(-1)], [["hi", "b", "c"], "b", 3]);
    await m.scanned("b", "c", "hi");
    assert.deepEqual(m.order(), ["hi", "b", "c"]);
    m = await ranked();
    m.click("filter-6");
    m.first.mouse("a");
    await m.flush();
    await m.scanned("b", "c", "hi");
    change(m);
    assert.deepEqual(m.order(), ["b", "c", "hi"]);
  }
});

test("questions: a first place kept under a badge against a new item stays with another badge; two answers there keep nothing more", async () => {
  let m = await ranked(["a", "b", "hi"]);
  m.click("filter-6");
  m.first.mouse("a");
  await m.flush();
  await m.scanned("b", "hi");
  m.items = [...m.list("b", "hi"), { ...m.list("b")[0], id: "older", at: NOW - 2000 }];
  m.view.scan(m.cx);
  await m.flush();
  m.click("filter-all");
  assert.deepEqual(m.order(), ["b", "older", "hi"]);
  m = await ranked(["a", "b", "c", "hi"]);
  m.click("filter-6");
  m.first.mouse("a");
  await m.flush();
  m.first.mouse("b");
  await m.flush();
  assert.deepEqual(m.order(), ["c"]);
  m.click("filter-all");
  assert.deepEqual(m.order(), ["hi", "c"]);
});

test("questions: an answer gives the first place on also when the head is hidden or being sent itself", async () => {
  let m = await ranked(["a", "b"]);
  const ends = [];
  m.answer = () => new Promise((resolve) => ends.push((ok) => resolve(ok ? { code: 0, stdout: JSON.stringify({ ok }) } : REFUSED)));
  m.first.mouse("a");
  m.first.mouse("b");
  await m.arrive("a", "b", "c", "c#2");
  m.first.mouse("c");
  assert.equal(m.cursor()[0], "c#2");
  ends[2](false);
  await new Promise(setImmediate);
  await m.arrive("a", "b", "c", "c#2", "hi");
  ends[0](true);
  ends[1](true);
  await m.flush();
  assert.deepEqual([m.order(), m.cursor()], [["c", "c#2", "hi"], ["c#2", -1]]);
  m = await ranked();
  m.click("item-a");
  await m.scanned("a", "b", "c", "hi");
  m.panes.find(({ terminal }) => terminal === "c").tab = "c1";
  m.click("filter-1");
  assert.deepEqual(m.order(), ["hi", "c"]);
  m.slow();
  m.first.mouse("hi");
  await m.done(REFUSED);
  m.items = [...m.list("a", "b", "c", "hi"), { ...m.list("hi")[0], id: "older", at: NOW - 2000 }];
  m.view.scan(m.cx);
  await m.flush();
  assert.deepEqual([m.order(), m.cursor()], [["hi", "c", "older"], ["c", -1]]);
});

test("questions: an answered one that a scan still shows, or that comes back after a refusal, goes below the first", async () => {
  for (const back of [async (m) => { m.scan = { code: 0, stdout: JSON.stringify({ items: m.list("a", "b", "c", "hi") }) }; await m.done(); },
    async (m) => { await m.done(REFUSED); await m.scanned("b", "c", "hi"); await m.scanned("a", "b", "c", "hi"); }]) {
    const m = await ranked();
    m.click("item-a");
    await m.scanned("a", "b", "c", "hi");
    m.slow();
    m.first.mouse("a");
    await back(m);
    assert.deepEqual([m.order()[0], m.order().length], ["b", 4]);
  }
});

test("questions: the only one is being sent, a later one is picked: it stays first when a higher one comes", async () => {
  const m = await ranked(["a"]);
  m.slow();
  m.first.mouse("a");
  await m.arrive("a", "b");
  m.click("item-b");
  await m.arrive("a", "b", "hi");
  assert.deepEqual(m.order(), ["a", "b", "hi"]);
  await m.done();
  assert.deepEqual(m.order(), ["b", "hi"]);
});

test("questions: Later on a refused one, then on the kept one: the normal order again, and the next answer gives the place on", async () => {
  const m = await ranked();
  m.slow();
  m.first.mouse("a");
  await m.done(REFUSED);
  m.click("later-a");
  m.now += 1;
  m.click("later-b");
  assert.deepEqual([m.order(), m.view.head], [["c", "a", "b"], null]);
});

test("questions: while an answer is sent, the next question of its terminal goes below the selected one of another space", async () => {
  const m = await ranked(["a", "b"]);
  m.spaces.push({ id: "s3", name: "three", tabs: [{ id: "c3" }] });
  m.panes.find(({ terminal }) => terminal === "b").tab = "c3";
  await m.scanned("a", "b");
  m.slow();
  m.first.mouse("a");
  await m.arrive("a#2", "b");
  assert.deepEqual(m.order(), ["a", "b", "a#2"]);
  const heads = nodes(m.draw()).map((n) => String(n.key)).filter((key) => key.startsWith("qgroup-"));
  assert.deepEqual([heads.length, new Set(heads).size], [3, 3], "a header each, none twice");
  await m.done();
  assert.deepEqual([m.order(), m.cursor()], [["b", "a#2"], ["b", -1]]);
});

test("questions: after the last one of the list the first is selected and stays first", async () => {
  const m = await ranked();
  m.first.mouse("c");
  await m.flush();
  assert.deepEqual([m.order(), m.cursor()], [["a", "b"], ["a", -1]]);
  await m.scanned("a", "b", "hi");
  assert.deepEqual(m.order(), ["a", "b", "hi"]);
});

test("questions: what still goes on top: with the panel untouched, a second one selected, a changed screen, after Later, a priority change", async () => {
  let m = await ranked();
  await m.scanned("a", "b", "c", "hi");
  assert.deepEqual(m.order(), ["hi", "a", "b", "c"], "untouched");
  m = await ranked();
  m.first.mouse("b");
  await m.flush();
  assert.deepEqual(m.cursor(), ["c", -1]);
  await m.scanned("a", "c", "hi");
  assert.deepEqual(m.order(), ["hi", "a", "c"], "the one after an answer is the second");
  m = await ranked();
  m.click("item-a");
  await m.scanned("a", "b", "c", "hi");
  await m.scanned("a#2", "b", "c", "hi");
  assert.deepEqual(m.order(), ["hi", "a#2", "b", "c"], "a changed screen is a new question");
  m = await ranked();
  m.click("item-a");
  await m.scanned("a", "b", "c", "hi");
  m.click("later-a");
  assert.deepEqual(m.order(), ["hi", "b", "c", "a"], "Later gives the place back");
  m = await ranked(["a", "hi"]);
  m.click("item-hi");
  m.panes.find(({ terminal }) => terminal === "a").tab = "c1";
  m.panes.find(({ terminal }) => terminal === "hi").tab = "c2";
  assert.deepEqual(m.order(), ["a", "hi"], "a re-sort with nothing new");
});

test("questions: the kept first and the priority filter: another badge picked and All again, the order is as before", async () => {
  const m = await ranked();
  m.first.mouse("a");
  await m.flush();
  await m.scanned("b", "c", "hi");
  assert.deepEqual(m.order(), ["b", "c", "hi"]);
  m.click("filter-1");
  assert.deepEqual([m.order(), m.cursor()], [["hi"], ["hi", -1]]);
  m.click("filter-all");
  assert.deepEqual(m.order(), ["b", "c", "hi"]);
});
