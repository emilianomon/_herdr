const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const strip = (file) => fs.readFileSync(path.join(__dirname, file), "utf8")
  .replace(/^import .*;.*$/gm, "").replace(/^export default /gm, "").replace(/^export /gm, "");
const source = `${strip("../git-operation.js")}\n;(() => { globalThis.busyFn = anyOperationBusy; })();`;
const flush = () => new Promise((r) => setImmediate(r));

function app(stored = {}) {
  const m = { stored, pid: "42", runs: [], timers: [], logs: [], checking: false, code: 0 };
  m.engine = () => {
    const ctx = vm.createContext({
      View: class {}, div: () => ({}), console: { log: (s) => m.logs.push(s) }, appHome: () => "/home/app folder",
      checking: () => m.checking, shared: (k) => m.stored[k] ?? null, setShared: (k, v) => { m.stored[k] = v; },
      exec: async (cmd, args) => {
        m.runs.push([cmd, ...args]);
        return { code: m.code, stdout: args[1] === "echo $PPID" ? `${m.pid}\n` : "", stderr: m.code ? "no shell" : "" };
      },
    });
    vm.runInContext(source, ctx);
    m.load = async () => {
      vm.runInContext(`(() => { const anyOperationBusy = busyFn; ${strip("main.js")}; globalThis.Mod = MemGuard; })()`, ctx);
      m.mod = new ctx.Mod();
      m.timers = [];
      m.mod.init({}, { timer: { every: (ms, fn) => m.timers.push({ ms, fn }) } });
      await flush();
    };
    return m.load();
  };
  m.touches = () => m.runs.filter((r) => r[2].includes("touch")).length;
  m.log = () => m.runs.filter((r) => r[2].includes("engine.log")).map((r) => r.slice(4));
  return m;
}

test("every minute the guard touches its own file, once per round", async () => {
  const m = app();
  await m.engine();
  assert.equal(m.timers.length, 1);
  assert.equal(m.timers[0].ms, 60000);
  assert.equal(m.touches(), 0);
  m.timers[0].fn();
  assert.equal(m.touches(), 1);
  assert.equal(m.runs.at(-1).at(-1), "/home/app folder/mods/mem-guard/main.js");
});

test("herdr-app check starts nothing", async () => {
  const m = app();
  m.checking = true;
  await m.engine();
  assert.deepEqual([m.timers.length, m.runs.length], [0, 0]);
});

test("a round waits while a Push or PR creation holds its lock, not for an expired one", async () => {
  const m = app();
  await m.engine();
  m.stored["herdr-git.busy"] = { repo: { token: "t", expiresAt: Date.now() + 30000 } };
  m.timers[0].fn();
  assert.equal(m.touches(), 0);
  m.stored["herdr-git.busy"].repo.expiresAt = Date.now() - 1;
  m.timers[0].fn();
  assert.equal(m.touches(), 1);
});

test("the guard's own reload is no new engine; an engine replaced in the same app is logged", async () => {
  const m = app();
  await m.engine();
  await m.load();
  await m.load();
  assert.deepEqual(m.log(), [["/home/app folder/data/mem-guard", "42", "app started"]]);
  await m.engine();
  assert.deepEqual(m.log().at(-1), ["/home/app folder/data/mem-guard", "42", "engine replaced"]);
});

test("three engines within ten minutes pause the guard for an hour; an app start ends the pause", async () => {
  const m = app();
  for (let i = 0; i < 3; i++) await m.engine();
  assert.equal(m.log().at(-1)[2], "engine replaced; paused for 60 min");
  m.timers[0].fn();
  assert.equal(m.touches(), 0);
  const until = m.stored["mem-guard.engine"].pausedUntil;
  assert.ok(until > Date.now() + 3590000 && until <= Date.now() + 3600000);
  m.mod.check(until);
  assert.equal(m.touches(), 1);
  m.pid = "43";
  await m.engine();
  assert.equal(m.log().at(-1)[2], "app started");
  m.timers[0].fn();
  assert.equal(m.touches(), 2);
});

test("an engine replaced by an install during the pause does not end the pause", async () => {
  const old = Date.now() - 660000, pausedUntil = Date.now() + 2900000;
  const m = app({ "mem-guard.engine": { app: "42", starts: [old, old, old], pausedUntil } });
  await m.engine();
  assert.equal(m.stored["mem-guard.engine"].pausedUntil, pausedUntil);
  assert.equal(m.log().at(-1)[2], "engine replaced");
  assert.ok(m.stored["mem-guard.engine"].replacedAt > old);
  m.timers[0].fn();
  assert.equal(m.touches(), 0);
});

test("engines more than ten minutes apart never pause it", async () => {
  const old = Date.now() - 600001;
  const m = app({ "mem-guard.engine": { app: "42", starts: [old, old], pausedUntil: 0 } });
  await m.engine();
  assert.equal(m.stored["mem-guard.engine"].starts.length, 1);
  assert.equal(m.stored["mem-guard.engine"].pausedUntil, 0);
});

test("a failed command is logged and the timer stays", async () => {
  const m = app();
  m.code = 1;
  await m.engine();
  m.timers[0].fn();
  await flush();
  assert.deepEqual(m.logs, ["mem-guard: engine start not recorded: no shell", "mem-guard: check failed: no shell"]);
  assert.equal(m.timers.length, 1);
});
