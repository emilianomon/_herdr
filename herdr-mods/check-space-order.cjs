// SPACE ORDER (references/sidebar.md): the Spaces list follows the dragged order (tab-pins.js spaceRanks,
// setSpaceOrder, respaceOrder, adoptSpaceOrder), kept by tab-namer and handed back by a restore (bin/session.py).
const assert = require("node:assert/strict");
const { integration } = require("./integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import .*;.*$/gm, "").replace(/^export (default )?/gm, "");
const DAY = 86400000;

function load(order = null, priority = null, activity = null) {
  const store = { "herdr-spaces.order": order, "herdr-spaces.priority": priority, "herdr-spaces.activity": activity };
  const context = vm.createContext({ ...integration("/w/_herdr"), spaces: () => [], shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; }, run() {}, openOverlay() {} });
  const api = vm.runInContext(`${strip("terminal-icon.js")}\n${strip("tab-pins.js")}\n({ spaceRanks, setSpaceOrder, respaceOrder, adoptSpaceOrder, isTopSpace, spaceOrderList, spacePriorities, setSpacePriority, respacePriorities, spaceGroup, NO_PRIORITY, spaceActivity, markSpaceStops, respaceActivity, loadingSpaces })`, context);
  return { ...api, store };
}
const plain = (v) => JSON.parse(JSON.stringify(v));
const sp = (id, name) => ({ id, name });

test("ranks by id, else by the name of an entry whose id is gone (a restore)", () => {
  const p = load([{ id: "x1", name: "[acme1] a", seen: 1 }, { id: "old", name: "[acme2] b", seen: 1 }]);
  const ranks = p.spaceRanks([sp("x1", "[acme1] a"), sp("new", "[acme2] b"), sp("n3", "[acme3] c")]);
  assert.deepEqual(plain([...ranks]), [["x1", 0], ["new", 1]]);
});

test("a drag saves the open spaces in order, then keeps the entries of spaces not open", () => {
  const p = load([{ id: "g", name: "gone", seen: 5 }, { id: "a", name: "A", seen: 5 }]);
  p.setSpaceOrder(["b", "a"], [sp("a", "A"), sp("b", "B")], 100);
  assert.deepEqual(plain(p.store["herdr-spaces.order"]), [{ id: "b", name: "B", seen: 100 }, { id: "a", name: "A", seen: 100 }, { id: "g", name: "gone", seen: 5 }]);
});

test("respaceOrder re-keys a restored space, drops duplicates and entries gone 30 days, null when nothing changes", () => {
  const now = 100 * DAY;
  const list = [
    { id: "old", name: "S", seen: now - 10 },
    { id: "a", name: "A", seen: now - 10 },
    { id: "a", name: "A", seen: now - 10 },
    { id: "stale", name: "Z", seen: now - 31 * DAY },
    { id: "kept", name: "K", seen: now - 2 * DAY },
  ];
  const p = load(list);
  const next = p.respaceOrder([sp("s2", "S"), sp("a", "A")], now);
  assert.deepEqual(plain(next), [{ id: "s2", name: "S", seen: now }, { id: "a", name: "A", seen: now - 10 }, { id: "kept", name: "K", seen: now - 2 * DAY }]);
  const q = load(plain(next));
  assert.equal(q.respaceOrder([sp("s2", "S"), sp("a", "A")], now + 1000), null);
  assert.equal(load(null).respaceOrder([sp("a", "A")], now), null);
});

test("seen of an open space is refreshed at most daily", () => {
  const p = load([{ id: "a", name: "A", seen: 0 }]);
  assert.equal(p.respaceOrder([sp("a", "A")], 3 * 3600000), null);
  assert.deepEqual(plain(p.respaceOrder([sp("a", "A")], 2 * DAY)), [{ id: "a", name: "A", seen: 2 * DAY }]);
});

test("a restore's order is adopted only when the shared order is empty", () => {
  const p = load(null);
  assert.deepEqual(plain(p.adoptSpaceOrder(["B", "A", "B", 3, ""], [sp("a", "A")], 7)), [{ id: "", name: "B", seen: 7 }, { id: "a", name: "A", seen: 7 }]);
  assert.equal(load([{ id: "a", name: "A", seen: 1 }]).adoptSpaceOrder(["B"], [sp("a", "A")], 7), null);
  assert.equal(p.adoptSpaceOrder(undefined, [], 7), null);
});

test("top group: only the pinned spaces", () => {
  const p = load();
  const pinned = new Set(["p"]);
  assert.equal(p.isTopSpace(sp("h", "_herdr"), pinned), false); // ONLY PINNED ON TOP: "_" spaces only when pinned
  assert.equal(p.isTopSpace(sp("h", "_herdr"), new Set(["h"])), true);
  assert.equal(p.isTopSpace(sp("p", "[acme1] x"), pinned), true);
  assert.equal(p.isTopSpace(sp("o", "[acme2] y"), pinned), false);
});

// SPACE PRIORITIES (references/sidebar.md): P1 ... P5 below the pinned spaces, then the ones with none.
test("priorities by id, else by the name of an entry whose id is gone (a restore); invalid entries ignored", () => {
  const p = load(null, { a: { name: "A", p: 2 }, old: { name: "B", p: 5 }, old2: { name: "B", p: 1 }, bad: { name: "C", p: 9 }, worse: "x" });
  const prio = p.spacePriorities([sp("a", "A"), sp("b2", "B"), sp("c", "C")]);
  assert.deepEqual(plain([...prio]), [["a", 2], ["b2", 5]]);
});

test("setting replaces the space's entry and its old-id twin; null clears it", () => {
  const p = load(null, { old: { name: "A", p: 1 }, k: { name: "K", p: 4 } });
  p.setSpacePriority(sp("a", "A"), 3);
  assert.deepEqual(plain(p.store["herdr-spaces.priority"]), { k: { name: "K", p: 4 }, a: { name: "A", p: 3 } });
  p.setSpacePriority(sp("a", "A"), null);
  assert.deepEqual(plain(p.store["herdr-spaces.priority"]), { k: { name: "K", p: 4 } });
});

test("respacePriorities re-keys a restored space, keeps closed ones, null when nothing changes or nothing is stored", () => {
  const p = load(null, { old: { name: "A", p: 2 }, gone: { name: "G", p: 1 } });
  const next = p.respacePriorities([sp("a", "A")]);
  assert.deepEqual(plain(next), { a: { name: "A", p: 2 }, gone: { name: "G", p: 1 } });
  assert.equal(load(null, plain(next)).respacePriorities([sp("a", "A")]), null);
  assert.equal(load(null, null).respacePriorities([sp("a", "A")]), null);
  assert.deepEqual(plain(load(null, { a: { name: "A", p: 7 } }).respacePriorities([sp("a", "A")])), {}); // an invalid entry is dropped
});

test("groups: pinned first, then P1 ... P5, then no priority", () => {
  const p = load();
  const pinned = new Set(["pin"]);
  const prio = new Map([["pin", 5], ["one", 1], ["five", 5]]);
  const group = (id) => p.spaceGroup(sp(id, id), pinned, prio);
  assert.deepEqual(["pin", "one", "five", "none"].map(group), [0, 1, 5, p.NO_PRIORITY]);
  assert.equal(p.NO_PRIORITY, 6);
});

test("setting a priority never clears another open space with the same name", () => {
  const p = load(null, { a: { name: "same", p: 1 } });
  p.setSpacePriority(sp("b", "same"), 3, [sp("a", "same"), sp("b", "same")]);
  assert.deepEqual(plain(p.store["herdr-spaces.priority"]), { a: { name: "same", p: 1 }, b: { name: "same", p: 3 } });
  p.setSpacePriority(sp("b", "same"), null, [sp("a", "same"), sp("b", "same")]);
  assert.deepEqual(plain(p.store["herdr-spaces.priority"]), { a: { name: "same", p: 1 } });
});

// SPACE ACTIVITY ORDER (references/sidebar.md): the latest loading stop of each space, re-keyed after a restore.
test("activity by id, else by the newest entry of the same name whose id is gone; invalid entries ignored", () => {
  const p = load(null, null, { a: { name: "A", at: 5 }, old1: { name: "B", at: 7 }, old2: { name: "B", at: 9 }, bad: { name: "C", at: "x" }, zero: { name: "D", at: 0 } });
  assert.deepEqual(plain([...p.spaceActivity([sp("a", "A"), sp("b", "B"), sp("c", "C"), sp("d", "D")])]), [["a", 5], ["b", 9]]);
});

test("a stop replaces the space's entry and its closed old-id twin, never an open space of the same name; remote spaces skipped", () => {
  const p = load(null, null, { old: { name: "S", at: 1 }, o: { name: "S", at: 2 }, k: { name: "K", at: 3 } });
  const all = [sp("s", "S"), sp("o", "S"), sp("t", "T"), { id: "m", name: "M", machine: "x" }];
  const set = p.store;
  p.markSpaceStops(new Map([["s", 40], ["t", 0], ["m", 45], ["gone", 46]]), all, 50); // t: no time given = now
  assert.deepEqual(plain(set["herdr-spaces.activity"]), { o: { name: "S", at: 2 }, k: { name: "K", at: 3 }, s: { name: "S", at: 40, seen: 50 }, t: { name: "T", at: 50, seen: 50 } });
  p.markSpaceStops(new Map([["m", 55]]), all, 60); // a remote space only: nothing written
  assert.equal(set["herdr-spaces.activity"].m, undefined);
});

test("respaceActivity re-keys a restored space, drops entries gone 30 days (by seen), null when nothing changes", () => {
  const now = 100 * DAY;
  const p = load(null, null, {
    old: { name: "S", at: now - 1, seen: now - 1 },
    gone: { name: "G", at: now - 40 * DAY, seen: now - 2 * DAY }, // last stop long ago, closed 2 days ago: kept
    stale: { name: "Z", at: now - 31 * DAY, seen: now - 31 * DAY },
  });
  assert.deepEqual(plain(p.respaceActivity([sp("s", "S")], now)), { s: { name: "S", at: now - 1, seen: now }, gone: { name: "G", at: now - 40 * DAY, seen: now - 2 * DAY } });
  assert.equal(load(null, null, { s: { name: "S", at: 5, seen: now - 1 } }).respaceActivity([sp("s", "S")], now), null);
  // seen of an open space is refreshed at most daily
  assert.deepEqual(plain(load(null, null, { s: { name: "S", at: 5, seen: now - 2 * DAY } }).respaceActivity([sp("s", "S")], now)), { s: { name: "S", at: 5, seen: now } });
  assert.equal(load().respaceActivity([sp("s", "S")], now), null);
});

test("remote spaces never take or re-key an activity entry, even with the same name", () => {
  const now = 100 * DAY;
  const p = load(null, null, { old: { name: "_herdr", at: 9, seen: now } });
  const remote = { id: "r1", name: "_herdr", machine: "m" };
  assert.deepEqual(plain([...p.spaceActivity([remote])]), []);
  assert.equal(p.respaceActivity([remote], now), null);
  assert.deepEqual(plain([...p.spaceActivity([remote, sp("l2", "_herdr")])]), [["l2", 9]]);
});

test("loadingSpaces: the latest loading start of each space with a working agent", () => {
  const p = load();
  const list = [
    { space: "a", status: "working", since: 10 }, { space: "a", status: "working", since: 30 }, { space: "a", status: "done", since: 99 },
    { space: "b", status: "working", since: null }, { space: "c", status: "idle", since: 5 }, { status: "working", since: 7 },
  ];
  assert.deepEqual(plain([...p.loadingSpaces(list)]), [["a", 30], ["b", 0]]);
  const aliases = new Map([["orc", ["a", "d"]], ["off", ["e"]]]); // the other spaces that show an Orchestrator's alias row
  const orcs = [{ address: "orc", space: "s", status: "working", since: 20 }, { address: "off", space: "s", status: "done", since: 90 }];
  assert.deepEqual(plain([...p.loadingSpaces([...list, ...orcs], aliases)]), [["a", 30], ["b", 0], ["s", 20], ["d", 20]]);
});
