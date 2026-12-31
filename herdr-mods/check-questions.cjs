// node --test check-questions.cjs: the QUESTIONS FEED's groups and order, the widget's keyboard rows and answers
// (questions.js).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { element, nodes, find, spaceSquare, squares } = require("./integration-fixture.cjs");

const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import .*;.*$/gm, "").replace(/^export /gm, "");
const context = vm.createContext({ JSON, Date, Math, Map, Set, Object, Number, String, Boolean, Array, Infinity });
vm.runInContext(strip("questions.js") + "\nthis.Q = { OPEN, KINDS, KIND_LABEL, questionChip, carryDraft, questionsOpen, toggleQuestions, groupItems, keepHead, flatItems, rowsOf, emptyDraft, moveCursor, jumpItem, keepCursor, pressRow, confirmText, edgeLine, textBeforeEnter, answerJson, age, spaceOf, tabOf, FILTER, PRIORITY_KEYS, normFilter, toggleFilter, priorityCounts, filterGroups, stepOf, DRAFTS, DRAFT_KEEP_MS, draftSlot, loadDraft, saveDraft, dropDraft, pruneDrafts, LATER, LATER_GONE_MS, normLater, sendLater, dropLater, pruneLater };", context);
const Q = context.Q;
const plain = (x) => JSON.parse(JSON.stringify(x));

const opt = (...labels) => labels.map((label) => ({ label, description: "" }));
const single = (text, ...labels) => ({ id: text, header: "", text, multi: false, other: true, options: opt(...labels) });
const multi = (text, ...labels) => ({ ...single(text, ...labels), multi: true });
const item = (id, kind, where, extra = {}) => ({ id, kind, where, terminal: id.split(":")[0], at: 1000, orc: false,
  questions: [single("Pick?", "A", "B")], ...extra });

test("prioritized spaces first, then Orchestrator groups, then the oldest", () => {
  const items = [
    item("t1:a", "permission", "[acme1] one / [portal] ui", { at: 10 }),
    item("t2:a", "question", "[acme2] two / two", { orc: true, at: 50 }),
    item("t3:a", "plan", "[acme3] three / [server] api", { at: 5 }),
    item("t4:a", "plan", "[acme4] four / [server] api", { at: 1 }),
  ];
  const ids = { "[acme1] one": "s1", "[acme2] two": "s2", "[acme3] three": "s3", "[acme4] four": "s4" };
  const groups = Q.groupItems(items, (i) => ids[Q.spaceOf(i)], new Map([["s3", 2]]));
  assert.deepEqual(plain(groups.map((g) => g.name)), ["[acme3] three", "[acme2] two", "[acme4] four", "[acme1] one"]);
  // inside one priority the Orchestrator's group still leads
  const same = Q.groupItems(items, (i) => ids[Q.spaceOf(i)], new Map([["s2", 1], ["s3", 1]]));
  assert.deepEqual(plain(same.map((g) => g.name)).slice(0, 2), ["[acme2] two", "[acme3] three"]);
});

test("inside a group: the Orchestrator's item, then questions before permissions and plans", () => {
  const items = [
    item("c1:a", "plan", "[acme1] one / [portal] ui", { at: 1 }),
    item("c2:a", "permission", "[acme1] one / [server] api", { at: 2 }),
    item("o:a", "question", "[acme1] one / one", { orc: true, at: 9 }),
    item("c3:a", "question", "[acme1] one / [server] api", { at: 3 }),
  ];
  const [g] = Q.groupItems(items);
  assert.deepEqual(plain(g.items.map((i) => i.id)), ["o:a", "c3:a", "c2:a", "c1:a"]);
});

test("FIRST STAYS FIRST: the head goes first with its group, the rest keeps the normal order", () => {
  const items = [
    item("a:1", "plan", "[acme1] one / [portal] ui", { at: 10 }),
    item("x:1", "question", "[acme2] two / two", { orc: true, at: 50 }),
    item("b:1", "question", "[acme1] one / one", { orc: true, at: 60 }),
    item("c:1", "plan", "[acme3] three / [server] api", { at: 1 }),
  ];
  const ids = { "[acme1] one": "s1", "[acme2] two": "s2", "[acme3] three": "s3" };
  const order = (head) => plain(Q.flatItems(Q.groupItems(items, (i) => ids[Q.spaceOf(i)], new Map(), head)).map((i) => i.id));
  assert.deepEqual(order(null), ["b:1", "a:1", "x:1", "c:1"]);
  assert.deepEqual(order("a:1"), ["a:1", "b:1", "x:1", "c:1"]);
  assert.deepEqual(order("c:1"), ["c:1", "b:1", "a:1", "x:1"]);
  assert.deepEqual(order("gone"), order(null));
});

test("FIRST STAYS FIRST: a head only when a new item would go above the selected first one", () => {
  const flat = (...ids) => ids.map((id) => ({ id }));
  const on = (id) => ({ item: id, q: 0, row: 0 });
  // the selected first widget: a new item that sorts above it pins it
  assert.equal(Q.keepHead(null, flat("x", "a", "b"), on("a"), ["a", "b"]), "a");
  // a new item below it: no pin
  assert.equal(Q.keepHead(null, flat("a", "x", "b"), on("a"), ["a", "b"]), null);
  // the selected widget is not the first one: no pin
  assert.equal(Q.keepHead(null, flat("x", "a", "b"), on("b"), ["a", "b"]), null);
  // a re-sort put another item above it while the new item sorts below: no pin
  assert.equal(Q.keepHead(null, flat("b", "a", "x"), on("a"), ["a", "b"]), null);
  // a re-sort with no new item (a priority change): no pin
  assert.equal(Q.keepHead(null, flat("b", "a"), on("a"), ["a", "b"]), null);
  // the selected first one left the feed: no pin
  assert.equal(Q.keepHead(null, flat("x", "b"), on("a"), ["a", "b"]), null);
  // the head stays while it is in the feed, wherever the cursor is, and goes once it left
  assert.equal(Q.keepHead("a", flat("y", "x", "a", "b"), on("x"), ["a", "x", "b"]), "a");
  assert.equal(Q.keepHead("a", flat("y", "x", "b"), on("x"), ["a", "x", "b"]), null);
  assert.equal(Q.keepHead(null, [], null, []), null);
});

test("FIRST STAYS FIRST: an answer being sent gives the first place to the next one; a space known only now counts as new", () => {
  const flat = (...ids) => ids.map((id) => ({ id }));
  const on = (id) => ({ item: id, q: 0, row: -1 }), set = (...ids) => new Set(ids);
  assert.equal(Q.keepHead(null, flat("x", "a", "b"), on("b"), ["a", "b"], set("a")), "b");
  assert.equal(Q.keepHead(null, flat("x", "a", "b", "c"), on("c"), ["a", "b", "c"], set("a")), null);
  assert.equal(Q.keepHead(null, flat("a", "b", "x"), on("b"), ["a", "b"], set("a")), null, "the one being sent above it is not new");
  assert.equal(Q.keepHead(null, flat("x", "a", "b"), on("a"), ["a", "b"], set("a")), "a", "the cursor went back to it");
  assert.equal(Q.keepHead("a", flat("x", "a", "b"), on("b"), ["a", "b"], set("a")), "b", "a head being sent gives its place on");
  assert.equal(Q.keepHead("a", flat("a", "b", "x"), on("b"), ["a", "b"], set("a")), "a");
  assert.equal(Q.keepHead(null, flat("x", "a"), on("a"), ["a", "x"], set(), set("x")), "a");
  assert.equal(Q.keepHead(null, flat("x", "a"), on("x"), ["a", "x"], set(), set("x")), null);
});

test("FIRST STAYS FIRST: a list of heads goes first in that order; one of another space than the last leaves its group", () => {
  const items = ["a:1", "a:2", "b:1", "b:2", "c:1"].map((id, at) => item(id, "question", `${id[0]} / tab`, { at: at + 1 }));
  const shape = (head) => plain(Q.groupItems(items, (i) => Q.spaceOf(i), new Map([["c", 1]]), head)).map((g) => [g.key, g.priority, g.items.map((i) => i.id)]);
  assert.deepEqual(shape(["b:1"]), shape("b:1"));
  assert.deepEqual(shape([]), shape(null));
  assert.deepEqual(shape(["b:1", "b:2"]), [["b", 6, ["b:1", "b:2"]], ["c", 1, ["c:1"]], ["a", 6, ["a:1", "a:2"]]]);
  assert.deepEqual(shape(["gone", "a:1", "a:2", "b:2"]), [["held:a:2", 6, ["a:1", "a:2"]], ["b", 6, ["b:2", "b:1"]], ["c", 1, ["c:1"]]]);
  assert.deepEqual(shape(["c:1", "b:2"]), [["held:c:1", 1, ["c:1"]], ["b", 6, ["b:2", "b:1"]], ["a", 6, ["a:1", "a:2"]]]);
});

test("rows: options, free text, a multi-select's Next", () => {
  assert.deepEqual(plain(Q.rowsOf(single("x", "A", "B"))).map((r) => r.kind), ["option", "option", "other"]);
  assert.deepEqual(plain(Q.rowsOf(multi("x", "A"))).map((r) => r.kind), ["option", "other", "next"]);
  assert.deepEqual(plain(Q.rowsOf({ options: [], other: true })).map((r) => r.kind), ["other"]);
});

test("arrows walk the shown question's rows, then items at their shown question; Tab jumps items", () => {
  const items = [item("a:1", "question", "s / t", { questions: [single("q1", "A"), single("q2", "B")] }), item("b:1", "plan", "s / u")];
  const step = (i) => (i.id === "a:1" ? 1 : 0); // a:1 shows its 2nd question (its first has an answer)
  // q1 (rows A, other) -> down leaves the item: never into the hidden q2
  let c = Q.moveCursor(items, { item: "a:1", q: 0, row: 1 }, 1, step);
  assert.deepEqual(plain(c), { item: "b:1", q: 0, row: 0 });
  // up from b:1 lands on a:1's shown question (q2: B, other, Previous) at its last row
  assert.deepEqual(plain(Q.moveCursor(items, c, -1, step)), { item: "a:1", q: 1, row: 2 });
  assert.deepEqual(plain(Q.moveCursor(items, { item: "a:1", q: 1, row: 0 }, 1, step)), { item: "a:1", q: 1, row: 1 });
  assert.deepEqual(plain(Q.moveCursor(items, { item: "b:1", q: 0, row: 2 }, 1)), { item: "b:1", q: 0, row: 2 });
  assert.deepEqual(plain(Q.jumpItem(items, c, 1, step)), { item: "a:1", q: 1, row: 0 });
  assert.deepEqual(plain(Q.jumpItem(items, c, 1)), { item: "a:1", q: 0, row: 0 });
});

test("ONE QUESTION AT A TIME: the shown question, the Previous row, answers go after the last", () => {
  const it = item("a:1", "set", "s / t", { questions: [single("q1", "A", "B"), single("q2", "C", "D"), single("q3", "E")] });
  let d = Q.emptyDraft(it);
  assert.equal(Q.stepOf(it, d, null), 0);
  assert.deepEqual(plain(Q.rowsOf(it.questions[0], 0)).map((r) => r.kind), ["option", "option", "other"]);
  assert.deepEqual(plain(Q.rowsOf(it.questions[1], 1)).map((r) => r.kind), ["option", "option", "other", "back"]);
  let r = Q.pressRow(it, d, { item: "a:1", q: 0, row: 1 }); // B
  assert.deepEqual(plain(r.cursor), { item: "a:1", q: 1, row: 0 });
  assert.equal(Q.stepOf(it, r.draft, r.cursor), 1);
  assert.equal(Q.stepOf(it, r.draft, { item: "other", q: 2 }), 1); // cursor elsewhere: the first unanswered
  // Previous: back on q1, on its picked option; nothing sent
  const back = Q.pressRow(it, r.draft, { item: "a:1", q: 1, row: 3 });
  assert.deepEqual(plain(back.cursor), { item: "a:1", q: 0, row: 1 });
  assert.equal(back.submit, false);
  assert.equal(Q.pressRow(it, r.draft, { item: "a:1", q: 1, row: 3 }, true).submit, false); // Space on Previous: nothing
  // a new pick on q1 goes on to the next unanswered after it (q2)
  r = Q.pressRow(it, back.draft, { item: "a:1", q: 0, row: 0 });
  assert.deepEqual(plain(r.cursor), { item: "a:1", q: 1, row: 0 });
  r = Q.pressRow(it, r.draft, { item: "a:1", q: 1, row: 0 });
  assert.equal(r.submit, false);
  r = Q.pressRow(it, r.draft, { item: "a:1", q: 2, row: 0 });
  assert.equal(r.submit, true);
  assert.equal(Q.answerJson(r.draft), JSON.stringify({ answers: [{ pick: [0] }, { pick: [0] }, { pick: [0] }] }));
  assert.equal(Q.stepOf(it, r.draft, null), 2); // every one answered: the last
  assert.equal(Q.stepOf(item("x:1", "question", "s / t"), [], { item: "x:1", q: 5 }), 0);
});

test("UNSENT ANSWERS KEPT: the store saves, reloads, carries, drops and prunes drafts", () => {
  assert.equal(Q.DRAFTS, "herdr-questions.drafts");
  const it = item("o:s1", "set", "s / t", { questions: [single("Keep?", "Yes", "No"), single("Which?", "X", "Y")] });
  const d = [{ pick: [1], text: "" }, { pick: [], text: "" }];
  let store = Q.saveDraft({}, it, d, 1000);
  assert.equal(Q.draftSlot(it), "o|set");
  assert.equal(store["o|set"].terminal, "o");
  assert.deepEqual(plain(Q.loadDraft(store, it)), d);
  assert.deepEqual(plain(Q.loadDraft(JSON.parse(JSON.stringify(store)), it)), d); // as read back from disk
  // a re-published set (new id) takes the answers of the same questions
  const again = item("o:s2", "set", "s / t", { questions: [single("New?", "A"), single("Keep?", "Yes", "No")] });
  assert.deepEqual(plain(Q.loadDraft(store, again)), [{ pick: [], text: "" }, { pick: [1], text: "" }]);
  // the same Orchestrator's dialog has its own slot: its answers never touch the set's
  const perm = item("o:p1", "permission", "s / t", { questions: [single("Keep?", "Yes", "No")] });
  assert.deepEqual(plain(Q.loadDraft(store, perm)), [{ pick: [], text: "" }]);
  store = Q.saveDraft(store, perm, [{ pick: [], text: "why" }], 1500);
  assert.deepEqual(plain(Q.loadDraft(store, it)), d);
  store = Q.saveDraft(store, perm, Q.emptyDraft(perm), 1600); // cleared text: only the dialog's slot goes
  assert.deepEqual(plain(Q.loadDraft(store, it)), d);
  // a dialog keeps answers only for its own id (no carry: same headings and labels come back in other dialogs)
  store = Q.saveDraft(store, perm, [{ pick: [0], text: "" }], 1700);
  assert.deepEqual(plain(Q.loadDraft(store, { ...perm, id: "o:p2" })), [{ pick: [], text: "" }]);
  assert.equal(Q.dropDraft(store, perm)["o|dialog"], undefined);
  assert.deepEqual(plain(Q.loadDraft(Q.dropDraft(store, perm), it)), d);
  // another terminal, nothing stored: empty
  assert.deepEqual(plain(Q.loadDraft(store, item("z:1", "question", "s / t"))), [{ pick: [], text: "" }]);
  assert.deepEqual(plain(Q.loadDraft(null, it)), [{ pick: [], text: "" }, { pick: [], text: "" }]);
  // typed text that is not confirmed yet is kept too; an empty draft removes the entry
  store = Q.saveDraft(store, it, [{ pick: [], text: "half typ" }, { pick: [], text: "" }], 2000);
  assert.equal(store["o|set"].draft[0].text, "half typ");
  assert.equal(Q.saveDraft(store, it, Q.emptyDraft(it))["o|set"], undefined);
  // prune: gone terminals and old entries; an unknown live list drops nothing for terminals; unchanged = same object
  const e = store["o|set"];
  const two = { "o|set": { ...e, at: 5000 }, "g|set": { ...e, terminal: "g", at: 5000 }, "old|set": { ...e, terminal: "old", at: 1 } };
  const now = 5000 + 1000;
  assert.deepEqual(Object.keys(Q.pruneDrafts(two, new Set(["o", "old"]), now)), ["o|set", "old|set"]); // g gone
  assert.deepEqual(Object.keys(Q.pruneDrafts(two, new Set(["o", "old"]), Q.DRAFT_KEEP_MS + 2)), ["o|set"]); // "old" is a week old
  assert.deepEqual(Object.keys(Q.pruneDrafts(two, new Set(), now)).sort(), ["g|set", "old|set", "o|set"]);
  const keep = { "o|set": { ...e, at: now } };
  assert.equal(Q.pruneDrafts(keep, new Set(["o"]), now), keep);
});

test("Enter on a single select picks and goes to the next unanswered question, then submits", () => {
  const it = item("a:1", "question", "s / t", { questions: [single("q1", "A", "B"), multi("q2", "C", "D")] });
  let r = Q.pressRow(it, Q.emptyDraft(it), { item: "a:1", q: 0, row: 1 });
  assert.equal(r.submit, false);
  assert.deepEqual(plain(r.cursor), { item: "a:1", q: 1, row: 0 });
  r = Q.pressRow(it, r.draft, r.cursor); // toggle C
  r = Q.pressRow(it, r.draft, { item: "a:1", q: 1, row: 1 }); // toggle D
  r = Q.pressRow(it, r.draft, { item: "a:1", q: 1, row: 1 }); // untoggle D
  assert.deepEqual(plain(r.draft[1].pick), [0]);
  r = Q.pressRow(it, r.draft, { item: "a:1", q: 1, row: 3 }); // Next
  assert.equal(r.submit, true);
  assert.equal(Q.answerJson(r.draft), JSON.stringify({ answers: [{ pick: [1] }, { pick: [0] }] }));
});

test("Next with nothing picked stays; free text starts editing and its Enter answers", () => {
  const it = item("a:1", "question", "s / t", { questions: [multi("q", "A")] });
  let r = Q.pressRow(it, Q.emptyDraft(it), { item: "a:1", q: 0, row: 2 });
  assert.equal(r.submit, false);
  r = Q.pressRow(it, r.draft, { item: "a:1", q: 0, row: 1 });
  assert.equal(r.edit, true);
  r = Q.confirmText(it, r.draft, { item: "a:1", q: 0, row: 1 }, "  my own  ");
  assert.equal(r.submit, true);
  assert.equal(Q.answerJson(r.draft), JSON.stringify({ answers: [{ pick: [], text: "my own" }] }));
});

test("a free reply item (fallback): one free text row", () => {
  const it = item("a:1", "fallback", "s / t", { questions: [{ id: "0", text: "", multi: false, other: true, options: [] }] });
  assert.equal(Q.pressRow(it, Q.emptyDraft(it), { item: "a:1", q: 0, row: 0 }).edit, true);
  assert.equal(Q.confirmText(it, Q.emptyDraft(it), { item: "a:1", q: 0, row: 0 }, "").submit, false);
});

test("the cursor survives a rescan", () => {
  const items = [item("a:2", "plan", "s / t"), item("b:1", "plan", "s / u")];
  assert.deepEqual(plain(Q.keepCursor(items, { item: "b:1", q: 3, row: 9 })), { item: "b:1", q: 0, row: 2 });
  assert.deepEqual(plain(Q.keepCursor(items, { item: "a:1", q: 0, row: 1 }, ["x:1", "a:1"])), { item: "b:1", q: 0, row: -1 });
  assert.equal(Q.keepCursor([], { item: "a:1" }), null);
  // a moved cursor answers nothing until it is put on a row
  const moved = Q.keepCursor(items, { item: "gone", q: 0, row: 1 }, ["gone"]);
  assert.equal(Q.pressRow(items[0], Q.emptyDraft(items[0]), moved).submit, false);
  assert.deepEqual(plain(Q.moveCursor(items, moved, 1)), { item: moved.item, q: 0, row: 0 });
});

test("the open flag: a second toggle closes, a stale flag opens again", () => {
  const store = {}, closed = [];
  const api = { shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; }, openOverlay: () => "ov1", closeOverlay: (o) => closed.push(o), box: {} };
  assert.equal(Q.toggleQuestions(api), true);
  assert.equal(store[Q.OPEN].overlay, "ov1");
  assert.equal(Q.toggleQuestions(api), false);
  assert.deepEqual(closed, ["ov1"]);
  store[Q.OPEN] = { overlay: "old", seen: Date.now() - 60000 };
  assert.equal(Q.questionsOpen(store[Q.OPEN]), null);
  assert.equal(Q.toggleQuestions(api), true);
});

test("age and where parts", () => {
  assert.equal(Q.age(Date.now() - 5 * 60000), "5m");
  assert.equal(Q.age(0), "");
  assert.equal(Q.tabOf({ where: "[acme1] x / [portal] a / b" }), "[portal] a / b");
});

test("question sets: after questions, a chip per agent, sent only once every question has an answer", () => {
  const items = [
    item("o:r", "permission", "[acme4] four / four", { orc: true, at: 1 }),
    item("o:s", "set", "[acme4] four / four", { orc: true, at: 2 }),
    item("o:q", "question", "[acme4] four / four", { orc: true, at: 3 }),
  ];
  assert.deepEqual(plain(Q.groupItems(items)[0].items.map((i) => i.kind)), ["question", "set", "permission"]);
  assert.equal(Q.KIND_LABEL.set, "Question set");
  assert.equal(Q.questionChip({ agent: "alpha", header: "Q1" }), "alpha · Q1");
  assert.equal(Q.questionChip({ agent: "", header: "Q1" }), "Q1");
  assert.equal(Q.questionChip({}), "");
  const qs = Array.from({ length: 19 }, (_, n) => single(`Q${n + 1}?`, "a", "b"));
  qs[8] = multi("Q9?", "U1", "U2", "U3");
  const set = item("o:s", "set", "[acme4] four / four", { orc: true, questions: qs });
  let d = Q.emptyDraft(set), r;
  for (let n = 0; n < 19; n++) {
    if (n === 8) {
      r = Q.pressRow(set, d, { item: set.id, q: 8, row: 1 }); d = r.draft;
      r = Q.pressRow(set, d, { item: set.id, q: 8, row: 4 }); // Next
    } else r = Q.pressRow(set, d, { item: set.id, q: n, row: 0 });
    d = r.draft;
    assert.equal(r.submit, n === 18, `question ${n + 1}`);
  }
  const sent = JSON.parse(Q.answerJson(d)).answers;
  assert.equal(sent.length, 19);
  assert.deepEqual(sent[8], { pick: [1] });
});

test("a set's typed answers carry to its replacement by question id, text and labels", () => {
  const a = single("Keep?", "Yes", "No"), b = multi("Which?", "X", "Y");
  const old = [a, b], draft = [{ pick: [1], text: "" }, { pick: [0, 1], text: "note" }];
  const changed = { ...b, options: opt("X", "Y", "Z") };
  assert.deepEqual(plain(Q.carryDraft(old, draft, [b, single("New?", "A", "B"), a])),
    [{ pick: [0, 1], text: "note" }, { pick: [], text: "" }, { pick: [1], text: "" }]);
  assert.deepEqual(plain(Q.carryDraft(old, draft, [changed])), [{ pick: [], text: "" }]);
});

test("PRIORITY FILTER: clean values, toggles, All, every one picked = All", () => {
  assert.equal(Q.FILTER, "herdr-questions.filter");
  assert.deepEqual(plain(Q.normFilter([3, 1, 3, 0, 7, "2", 6, 1.5])), [1, 3, 6]);
  assert.deepEqual(plain(Q.normFilter(null)), []);
  assert.deepEqual(plain(Q.toggleFilter([], 2)), [2]);
  assert.deepEqual(plain(Q.toggleFilter([2], 6)), [2, 6]);
  assert.deepEqual(plain(Q.toggleFilter([2, 6], 2)), [6]);
  assert.deepEqual(plain(Q.toggleFilter([2, 6], "all")), []);
  assert.deepEqual(plain(Q.toggleFilter([1, 2, 3, 4, 5], 6)), []);
});

test("PRIORITY FILTER: counts per priority and the shown groups", () => {
  const items = [
    item("a:1", "question", "[acme1] one / x"), item("a:2", "plan", "[acme1] one / y"),
    item("b:1", "question", "[acme2] two / x"), item("c:1", "question", "[acme3] three / x"),
  ];
  const ids = { "[acme1] one": "s1", "[acme2] two": "s2", "[acme3] three": "s3" };
  const groups = Q.groupItems(items, (i) => ids[Q.spaceOf(i)], new Map([["s1", 2], ["s2", 5]]));
  assert.deepEqual(plain(Q.priorityCounts(groups)), { all: 4, 1: 0, 2: 2, 3: 0, 4: 0, 5: 1, 6: 1 });
  assert.deepEqual(plain(Q.filterGroups(groups, []).map((g) => g.name)), ["[acme1] one", "[acme2] two", "[acme3] three"]);
  assert.deepEqual(plain(Q.filterGroups(groups, [6]).map((g) => g.name)), ["[acme3] three"]);
  assert.deepEqual(plain(Q.filterGroups(groups, [2, 6]).map((g) => g.name)), ["[acme1] one", "[acme3] three"]);
  assert.deepEqual(plain(Q.filterGroups(groups, [1])), []);
  // the cursor on a hidden item goes to the shown item that took its place
  const before = Q.flatItems(groups).map((i) => i.id);
  const shown = Q.flatItems(Q.filterGroups(groups, [6]));
  assert.equal(Q.keepCursor(shown, { item: "b:1", q: 0, row: 0 }, before).item, "c:1");
});

test("LATER: sent-back items go after every group, in the order sent back, each run of one space a group", () => {
  const items = [
    item("a:1", "plan", "[acme1] one / x", { at: 10 }), item("a:2", "question", "[acme1] one / y", { at: 20 }),
    item("b:1", "question", "[acme2] two / x", { at: 5 }), item("c:1", "question", "[acme3] three / x", { at: 1 }),
  ];
  const ids = { "[acme1] one": "s1", "[acme2] two": "s2", "[acme3] three": "s3" };
  const prio = new Map([["s1", 1], ["s2", 2]]);
  const grouped = (head, later) => Q.groupItems(items, (i) => ids[Q.spaceOf(i)], prio, head, later);
  const order = (head, later) => plain(Q.flatItems(grouped(head, later)).map((i) => i.id));
  assert.deepEqual(order(null, {}), ["a:2", "a:1", "b:1", "c:1"]);
  // a P1 item goes below the no-priority group; its space shows again over it
  let later = Q.sendLater({}, items[0], 100);
  const g1 = grouped(null, later);
  assert.deepEqual(plain(g1.map((g) => g.name)), ["[acme1] one", "[acme2] two", "[acme3] three", "[acme1] one"]);
  assert.equal(new Set(g1.map((g) => g.key)).size, g1.length);
  assert.equal(g1[3].later, true);
  assert.equal(g1[3].priority, 1);
  // several: the order sent back; a run of one space is one group; a group left empty goes away
  later = Q.sendLater(Q.sendLater(later, items[1], 200), items[2], 300);
  const g2 = grouped(null, later);
  assert.deepEqual(plain(g2.map((g) => [g.name, g.items.map((i) => i.id)])),
    [["[acme3] three", ["c:1"]], ["[acme1] one", ["a:1", "a:2"]], ["[acme2] two", ["b:1"]]]);
  // sent back again: the very end
  assert.deepEqual(order(null, Q.sendLater(later, items[0], 400)), ["c:1", "a:2", "b:1", "a:1"]);
  // a sent-back head is no head; the filter and counts keep the space's priority
  assert.deepEqual(order("a:1", Q.sendLater({}, items[0], 100)), ["a:2", "b:1", "c:1", "a:1"]);
  assert.deepEqual(plain(Q.priorityCounts(g2)), { all: 4, 1: 2, 2: 1, 3: 0, 4: 0, 5: 0, 6: 1 });
  assert.deepEqual(plain(Q.flatItems(Q.filterGroups(g2, [1])).map((i) => i.id)), ["a:1", "a:2"]);
  // dropped: back in its place
  assert.deepEqual(order(null, Q.dropLater(Q.sendLater({}, items[0], 100), "a:1")), order(null, {}));
  assert.deepEqual(plain(Q.normLater({ x: null, y: { at: "1" }, z: { at: 1 } })), { z: { at: 1 } });
  assert.deepEqual(plain(Q.normLater([1])), {});
  // a sent-back widget never becomes nor stays the head: keepHead gets the groups that are not sent back
  const front = (later) => Q.flatItems(grouped(null, later).filter((g) => !g.later));
  const only = Q.sendLater({}, items[0], 100);
  assert.equal(Q.keepHead("a:1", front(only), { item: "a:1", q: 0, row: 0 }, ["a:1", "a:2"]), null);
  assert.equal(Q.keepHead(null, front(only), { item: "a:1", q: 0, row: 0 }, ["a:1", "b:1"]), null);
});

test("LATER: entries go once their item is missing from the scans for a while", () => {
  const store = { "a:1": { terminal: "a", at: 1 }, "b:1": { terminal: "b", at: 2 } };
  assert.equal(Q.pruneLater(store, new Set(["a:1", "b:1"]), 1000), store);
  const missed = Q.pruneLater(store, new Set(["a:1"]), 1000);
  assert.deepEqual(plain(missed), { "a:1": { terminal: "a", at: 1 }, "b:1": { terminal: "b", at: 2, gone: 1000 } });
  assert.equal(Q.pruneLater(missed, new Set(["a:1"]), 1000 + Q.LATER_GONE_MS), missed);
  assert.deepEqual(plain(Q.pruneLater(missed, new Set(["a:1", "b:1"]), 5000)), store);
  assert.deepEqual(plain(Q.pruneLater(missed, new Set(["a:1"]), 1001 + Q.LATER_GONE_MS)), { "a:1": { terminal: "a", at: 1 } });
  assert.deepEqual(plain(Q.pruneLater({ x: null }, new Set(), 1)), {});
  assert.deepEqual(plain(Q.pruneLater(store, new Set(["a:1", "b:1"]), 2 + Q.DRAFT_KEEP_MS)), { "b:1": { terminal: "b", at: 2 } });
  assert.equal(Q.LATER, "herdr-questions.later");
});

test("free text area: Up / Down leave it only from its first / last line; new lines stay in the answer", () => {
  assert.equal(Q.edgeLine("one line", 3, -1), true);
  assert.equal(Q.edgeLine("one line", 3, 1), true);
  const t = "first\nmiddle\nlast";
  assert.equal(Q.edgeLine(t, 2, -1), true);
  assert.equal(Q.edgeLine(t, 2, 1), false);
  assert.equal(Q.edgeLine(t, 8, -1), false);
  assert.equal(Q.edgeLine(t, 8, 1), false);
  assert.equal(Q.edgeLine(t, t.length, -1), false);
  assert.equal(Q.edgeLine(t, t.length, 1), true);
  assert.equal(Q.edgeLine(t, 6, -1), false); // right after the first new line: the second line
  assert.equal(Q.edgeLine("", 0, -1) && Q.edgeLine("", 0, 1), true);
  const it = { id: "a:1", questions: [{ id: "x", text: "Why?", multi: false, other: true, options: [] }] };
  const r = Q.confirmText(it, Q.emptyDraft(it), { item: "a:1", q: 0, row: 0 }, " line one\nline two \n");
  assert.equal(r.submit, true);
  assert.deepEqual(JSON.parse(Q.answerJson(r.draft)), { answers: [{ pick: [], text: "line one\nline two" }] });
});

test("free text area: Enter over a selection keeps the selected text", () => {
  assert.equal(Q.textBeforeEnter("deploy to dev", "deploy to \n", 11), "deploy to dev");
  assert.equal(Q.textBeforeEnter("all of it", "\n", 1), "all of it");
  assert.equal(Q.textBeforeEnter("ab", "ab\n", 3), "ab");
  assert.equal(Q.textBeforeEnter("abcd", "ab\ncd", 3), "abcd");
  assert.equal(Q.textBeforeEnter("old", "one\ntwo\n", 8), "one\ntwo"); // no match with prev: the new line only
  assert.equal(Q.textBeforeEnter("ab", "abc", 3), "abc"); // no new line at the cursor: nothing taken out
  assert.equal(Q.textBeforeEnter("x", "  ab\n  ", 7), "  ab"); // the indent the new line copied goes too
});

// CARD SUMMARIES: the view itself (herdr-questions/main.js) over stub elements, with the summaries it asks for recorded.
function view({ panel = true, summaries = {} } = {}) {
  const m = { shown: true, visible: true, filled: [], sent: [], shared: {}, summaries, jobs: [], panes: [], calls: [] };
  const input = new Proxy({}, { get: (_t, key) => () => (key === "value" ? "" : null) });
  const ctx = vm.createContext({ JSON, Date, Math, Map, Set, Object, Number, String, Boolean, Array, Infinity,
    View: class {}, div: element, image: element, v_flex: element, h_flex: element, Textarea: { new: element }, TextareaState: { new: () => input },
    ScrollHandle: { new: () => input }, HERDR_DIR: "/w/herdr",
    spaces: () => [{ id: "s1", name: "[acme1] one", tabs: [] }, { id: "s2", name: "[acme2] two", tabs: [{ id: "c2" }] }], panes: () => m.panes,
    terminals: () => [{ address: "t1" }, { address: "t2" }], theme: () => ({}), run() {},
    shared: (key) => m.shared[key], setShared: (key, value) => { m.shared[key] = value; },
    props: () => (panel ? { view: "panel" } : { view: "dialog", overlay: "ov1" }), closeOverlay: (id) => m.calls.push(["close", id]), window: () => ({ visible: m.visible }),
    exec: async (_command, args) => { m.sent.push(args); return { code: 0, stdout: JSON.stringify(args[1] === "scan" ? { items: m.items } : { ok: true }) }; },
    terminalIcon: () => null, displayProgram: () => null, spacePriorities: () => new Map([["s1", 1]]), openNotice: (_run, _panes, notice) => m.calls.push(["open", notice.terminal]), spaceIcon: (s, ps) => (ps.length && m.icons?.[s?.id]) || null,
    spinner: element, SpinPool: class { stop() {} }, beginSpinners() {}, copyShown: () => m.shown, panelRoot: (x) => x, panelCopyClose() {},
    panelCloseButton: element, closePanel() {}, wantsFocus: () => null, focusLater() {},
    HoverSummaries: class {
      fill(addresses, _cx, done) { m.filled.push([...addresses]); m.done = done; }
      terminalSummary(address) { return m.summaries[address] ?? { text: "", error: "" }; }
      close() { m.closed = true; }
    } });
  spaceSquare(ctx);
  vm.runInContext(strip("questions.js"), ctx);
  vm.runInContext(strip("own-writes.js"), ctx);
  vm.runInContext(strip("feed-view.js"), ctx);
  const source = fs.readFileSync(path.join(__dirname, "herdr-questions/main.js"), "utf8")
    .replace(/^import [^;]*;.*$/gm, "").replace("export default class Questions", "globalThis.Questions = class Questions");
  vm.runInContext(source, ctx);
  m.cx = { notify() {}, stop_propagation() {}, focus_handle: () => ({ focus() {}, is_focused: () => false }),
    timer: { every() {}, after() {} }, spawn(fn) { const job = fn(m.cx); m.jobs.push(job); return job; } };
  m.items = [item("t1:a", "question", "[acme1] one / invite users"), item("t2:a", "plan", "[acme2] two / tidy menus", { detail: "Plan text" })];
  m.view = new ctx.Questions();
  m.view.init({}, m.cx);
  m.flush = async () => { while (m.jobs.length) await Promise.all(m.jobs.splice(0)); };
  m.scan = async () => { m.view.scan(m.cx); await m.flush(); };
  return m;
}
const words = (n) => (typeof n === "string" ? n : (n?.items ?? []).map(words).filter(Boolean).join(" "));

test("a group's header: the space's icon, else its letter on its color; the letter of the scan's text when the space is not known here", async () => {
  const m = view();
  m.shared["space.colors"] = { s1: "#123456" };
  m.panes = [{ pane: "p3", tab: "c2", terminal: "t3" }];
  m.items = [item("t1:a", "question", "[acme1] one / invite users"), item("t2:a", "question", "old space / tidy menus"), item("t3:a", "question", "zeta / before")];
  await m.scan();
  const headers = () => nodes(m.view.render()).filter((n) => String(n.key ?? "").startsWith("qgroup-")).map((g) => squares(g)[0]);
  assert.deepEqual(headers(), [["#123456", "["], ["#22a99a", "O"], ["#22a99a", "["]]);
  m.icons = { s2: "two.svg" };
  assert.deepEqual(headers(), [["#123456", "["], ["#22a99a", "O"], ["two.svg"]]);
});

test("Open shows the card's terminal; the dialog closes for it, the panel stays", async () => {
  for (const panel of [true, false]) {
    const m = view({ panel });
    await m.scan();
    find(m.view.render(), "qopen-t2:a").handlers.on_click({}, m.cx);
    assert.deepEqual(m.calls, [...(panel ? [] : [["close", "ov1"]]), ["open", "t2"]]);
  }
});

test("CARD SUMMARIES: the summary sits between the tab title and the question; pending and failed keep its place", async () => {
  const m = view({ summaries: { t1: { text: "Let existing users join.", error: "" } } });
  await m.scan();
  const card = () => find(m.view.render(), "qitem-t1:a");
  const line = () => find(card(), "qsummary-t1:a");
  assert.match(words(card()), /invite users.*Later Open Let existing users join\. Pick\?/);
  const height = line().style.min_h[0];
  assert.ok(height > 0);
  m.summaries.t1 = { text: "", error: "" };
  assert.equal(words(line()), "Summarizing…");
  assert.equal(line().style.tooltip, undefined);
  m.summaries.t1 = { text: "", error: "not signed in" };
  assert.equal(words(line()), "No summary");
  assert.equal(line().style.tooltip[0], "not signed in");
  assert.equal(line().style.min_h[0], height);
  assert.match(words(find(m.view.render(), "qitem-t2:a")), /tidy menus.*Open Summarizing… Plan text/);
});

test("CARD SUMMARIES: asked for the shown cards in feed order, after a scan, a filter change and each run", async () => {
  const m = view();
  await m.scan();
  assert.deepEqual(m.filled.at(-1), ["t1", "t2"]);
  m.view.setFilter(6, m.cx);
  assert.deepEqual(m.filled.at(-1), ["t2"]); // the P1 card is filtered out
  const before = m.filled.length;
  m.done(m.cx);
  assert.equal(m.filled.length, before + 1);
  m.shown = false; // the panel is hidden
  m.done(m.cx);
  m.shown = true;
  m.visible = false; // the window is not seen
  m.done(m.cx);
  assert.equal(m.filled.length, before + 1);
  m.visible = true;
  m.view.close();
  m.done(m.cx);
  assert.equal(m.filled.length, before + 1);
  assert.equal(m.closed, true);
});

test("CARD SUMMARIES: the dialog asks for and shows them too, whatever the panel shows", async () => {
  const m = view({ panel: false, summaries: { t1: { text: "Let existing users join.", error: "" } } });
  m.shown = false;
  await m.scan();
  assert.deepEqual(m.filled.at(-1), ["t1", "t2"]);
  assert.match(words(m.view.render()), /Let existing users join\. Pick\?/);
});

test("CARD SUMMARIES: a card with a pending or failed summary is answered as before", async () => {
  for (const summaries of [{}, { t1: { text: "", error: "not signed in" } }]) {
    const m = view({ summaries });
    await m.scan();
    const row = find(m.view.render(), "qrow-t1:a-0-1");
    row.handlers.on_click({}, m.cx);
    await m.flush();
    const answer = m.sent.find((args) => args[1] === "answer");
    assert.deepEqual(plain(answer.slice(2, 6)), ["--terminal", "t1", "--id", "t1:a"]);
    assert.deepEqual(JSON.parse(answer[7]).answers[0].pick, [1]);
  }
});
