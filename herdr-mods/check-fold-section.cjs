const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");

function fixture({ storage = {}, weight = 1.7, folded = false, divider = false, fail = false } = {}) {
  const state = { runs: [], writes: [], fail, storage: { "fold.v1": String(folded), ...storage } };
  state.node = { id: "section", size: typeof weight === "object" ? weight : { weight } };
  state.sidebar = { id: "sidebar", size: { px: 268 }, children: [state.node] };
  const context = {
    layout: () => state.sidebar,
    run: (command, args) => {
      state.runs.push([command, args]);
      if (command === "layout.resize") state.node.size = "weight" in args ? { weight: args.weight } : { px: args.px };
    },
    localStorage: {
      getItem: (key) => { if (state.fail) throw Error("storage unavailable"); return state.storage[key] ?? null; },
      setItem: (key, value) => { if (state.fail) throw Error("storage unavailable"); state.writes.push([key, value]); state.storage[key] = value; },
    },
  };
  vm.createContext(context);
  // fold-section.js imports find from responsive.js: loaded first, as the import brings it.
  const source = ["responsive.js", "fold-section.js"].map((file) => fs.readFileSync(`${__dirname}/${file}`, "utf8")
    .replace(/^import .*;.*\n/gm, "").replace(/export /g, "")).join("\n");
  vm.runInContext(`${source}\nglobalThis.Fold = FoldSection;`, context);
  state.fold = new context.Fold({ node: "section", open: () => ({ weight: 1 }), divider });
  state.cx = { notify() {} };
  return state;
}

test("expanded divider changes save once and survive folding", () => {
  const s = fixture();
  s.fold.fit();
  s.fold.fit();
  assert.deepEqual(s.writes, [["fold.weight", "1.7"]]);
  s.node.size = { weight: 2.3 };
  s.fold.fit();
  s.fold.toggle(s.cx);
  assert.equal(s.node.size.px, 32);
  s.fold.toggle(s.cx);
  assert.equal(s.node.size.weight, 2.3);
  assert.equal(s.storage["fold.weight"], "2.3");
});

test("native expanded weight wins over stale saved weight", () => {
  const s = fixture({ storage: { "fold.weight": "0.4" } });
  s.fold.fit();
  assert.equal(s.node.size.weight, 1.7);
  assert.equal(s.storage["fold.weight"], "1.7");
  assert.equal(s.runs.filter(([command]) => command === "layout.resize").length, 0);
});

for (const divider of [false, true]) {
  test(`collapsed reload restores the expanded weight with divider=${divider}`, () => {
    const s = fixture({ storage: { "fold.weight": "2.1" }, folded: true, weight: { px: divider ? 33 : 32 }, divider });
    s.fold.fit();
    assert.equal(s.writes.length, 0);
    s.fold.toggle(s.cx);
    assert.equal(s.node.size.weight, 2.1);
  });
}

test("invalid stored weights fall back to the default", () => {
  for (const value of ["-1", "0", "Infinity", "NaN", "bad"]) {
    const s = fixture({ storage: { "fold.weight": value }, weight: { px: 32 } });
    s.fold.fit();
    assert.equal(s.node.size.weight, 1);
  }
});

test("storage failures do not break sizing or folding", () => {
  const s = fixture({ fail: true });
  assert.doesNotThrow(() => { s.fold.fit(); s.fold.toggle(s.cx); s.fold.toggle(s.cx); });
  assert.equal(s.node.size.weight, 1.7);
});

test("invalid live weights are never saved", () => {
  for (const weight of [-1, 0, Infinity, NaN]) {
    const s = fixture({ weight });
    s.fold.fit();
    assert.equal(s.node.size.weight, 1);
    assert.equal(s.writes.length, 0);
  }
});

test("a failed write retries after storage recovers", () => {
  const s = fixture({ fail: true });
  s.fold.fit();
  assert.equal(s.writes.length, 0);
  s.fail = false;
  s.fold.fit();
  s.fold.fit();
  assert.deepEqual(s.writes, [["fold.weight", "1.7"]]);
  s.fold.toggle(s.cx);
  const reloaded = fixture({ storage: s.storage, folded: true, weight: { px: 32 } });
  reloaded.fold.toggle(reloaded.cx);
  assert.equal(reloaded.node.size.weight, 1.7);
});
