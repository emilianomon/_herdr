// Checks of the sidebar header's resume button (RESUME LIMITED BUTTON). Run: node --test herdr-mods/herdr-chrome/check-chrome.cjs
const assert = require("node:assert/strict");
const { element, find, nodes } = require("../integration-fixture.cjs");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "main.js"), "utf8").replace(/^import .*;.*$/gm, "").replace("export default ", "");

function header(script) {
  const m = { runs: [], redraws: 0 };
  const context = vm.createContext({ View: class {}, SpinPool: class {}, HERDR_DIR: "/w/herdr",
    div: element, h_flex: element, image: element, svg: element, spinner: () => element("spinner"), beginSpinners() {},
    theme: () => ({}), window: () => null, isPhone: () => false, toggleSidebar() {}, responsiveCommand() {}, nextCommand: () => new Promise(() => {}),
    exec: (file, args, options) => { m.runs.push([file, ...args, options.cwd]); return script(); } });
  vm.runInContext(`${source}\nglobalThis.HerdrChrome = HerdrChrome;`, context);
  const view = new context.HerdrChrome();
  const cx = { notify() { m.redraws++; }, spawn(fn) { fn(cx); } };
  view.init({}, cx);
  const button = () => find(view.render(), "resume-limited");
  m.click = () => button().handlers.on_click({}, cx);
  m.tip = () => button().style.tooltip[0].replace(/\d\d:\d\d/, "HH:MM");
  m.icon = () => nodes(button()).at(-1).asset;
  m.settle = () => new Promise((resolve) => setImmediate(resolve));
  return m;
}

test("a click runs the script once; its result line shows in the tooltip", async () => {
  let end;
  const m = header(() => new Promise((resolve) => {
    end = () => resolve({ code: 0, stdout: "1 resumed · 1 waiting on you\n", stderr: "⚠️ 1 terminal(s) not read: t9\n" });
  }));
  assert.equal(m.tip(), "Resume stopped sessions (usage limits, lost connections)");
  assert.equal(m.icon(), "mods/herdr-chrome/resume.svg");
  m.click();
  m.click();
  assert.deepEqual(m.runs, [["/w/herdr/bin/limit-resume.py", "continue", "--line", "--notify", "/w/herdr"]]);
  assert.deepEqual([m.tip(), m.icon(), m.redraws], ["Resuming stopped sessions…", "spinner", 1]);
  end();
  await m.settle();
  assert.equal(m.tip(), "Resume stopped sessions (usage limits, lost connections) (Last: 1 resumed · 1 waiting on you · HH:MM)");
  assert.deepEqual([m.icon(), m.redraws], ["mods/herdr-chrome/resume.svg", 2]);
  m.click();
  assert.equal(m.runs.length, 2);
});

test("some failed sends (exit 2) still show the result; a run with none shows its last error line, else its exit code", async () => {
  const last = async (script) => { const m = header(script); m.click(); await m.settle(); return /\(Last: (.*) · HH:MM\)$/.exec(m.tip())[1]; };
  assert.equal(await last(async () => ({ code: 2, stdout: "0 resumed · 1 failed\n", stderr: "" })), "0 resumed · 1 failed");
  assert.equal(await last(async () => ({ code: 1, stdout: "", stderr: "first\n⚠️ hc does not answer: nothing scanned\n" })), "⚠️ hc does not answer: nothing scanned");
  assert.equal(await last(async () => ({ code: 3, stdout: "", stderr: "" })), "exit 3");
  assert.equal(await last(async () => { throw new Error("timed out"); }), "failed: timed out");
});
