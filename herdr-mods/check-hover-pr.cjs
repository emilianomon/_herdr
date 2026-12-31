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
  const m = { now: 0, timers: [], shared: {}, pointer: { x: 0, y: 0 } };
  const env = {
    div: element, svg: element, image: element, v_flex: element, h_flex: element,
    HoverCard: { new: (id) => element().id(id) }, Popup: { new: (id, trigger) => element().id(id).child(trigger) },
    View: class {},
    ...integration("/workspace/_herdr"), terminals: () => [], panes: () => [], spaces: () => [], focused: () => null,
    readTextFile: async () => null,
    shared: (key) => m.shared[key], setShared: (key, value) => { m.shared[key] = value; },
    run() {}, theme: () => ({}), props: () => ({}),
    localStorage: { getItem: () => null, setItem() {} },
    window: { mouse_position: () => m.pointer }, appWindow: () => ({ active: m.active ?? true, platform: "macos" }),
  };
  m.cx = {
    notify() {}, stop_propagation() {},
    timer: {
      after(delay, callback) {
        const timer = { at: m.now + delay, callback, cancelled: false, cancel() { this.cancelled = true; } };
        m.timers.push(timer);
        return timer;
      },
      every() {},
    },
    spawn: (callback) => callback(m.cx),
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

  return m;
}

const OPEN = 3000; // CARD AFTER 3 S: a card opens after the pointer rests 3 s (hover-summary.js OPEN_MS)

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

test("entering the card cancels closing", () => {
  const m = fixture();
  m.open();
  m.leave({ x: 110, y: 15 });
  m.advance(499);
  find(m.card(), "row-surface").handlers.on_hover(true, m.cx);
  m.advance(2000);
  assert.equal(m.visible(), true);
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
