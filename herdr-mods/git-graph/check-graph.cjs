const assert = require("node:assert/strict");
const { integration, element, nodes: descendants, find } = require("../integration-fixture.cjs");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

// RESPONSIVE MODES: a file that imports from ./responsive.js gets the real helpers (herdr-mods/responsive.js), built in
// its own scope with only the imported names (git.js has its own `fit`, update.js its own `state`). Defaults stand in for
// the Herdr calls they make; a test sets shared "herdr.responsive" and window.viewport_size to pick a mode and a window.
const RESPONSIVE = fs.readFileSync(path.join(__dirname, "../responsive.js"), "utf8").replace(/^import [\s\S]*?;\n/gm, "").replace(/export /g, "");
const responsiveEnv = () => ({ shared: () => undefined, setShared() {}, layout: () => null, run() {}, settings: () => ({}), window: () => null });

function load(file, names, env = {}) {
  const raw = fs.readFileSync(path.join(__dirname, file), "utf8");
  const wanted = /^import \{([^}]*)\} from "\.\/responsive\.js";/m.exec(raw)?.[1];
  const source = raw.replace(/^import [\s\S]*?;[^\n]*\n/gm, "").replace(/export /g, "");
  const helpers = wanted ? `const {${wanted}} = (() => {\n${RESPONSIVE}\nreturn {${wanted}};\n})();\n` : "";
  return vm.runInNewContext(`${helpers}${source}\n({${names}})`, wanted ? { ...responsiveEnv(), ...env } : env);
}


function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-push-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, "repo"), origin = path.join(temp, "origin.git");
  fs.mkdirSync(root);
  const m = { root, origin, temp, calls: [], shared: {}, stages: [], generated: 0 };
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test" };
  m.exec = async (program, args, options) => {
    m.calls.push({ program, args: [...args], timeout: options?.timeout });
    const override = m.override && await m.override(program, args, options);
    if (override) return override;
    const r = spawnSync(program, args, { cwd: options.cwd, env, encoding: "utf8" });
    return { code: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || String(r.error ?? "") };
  };
  m.git = (...args) => {
    const r = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  m.git("init", "--initial-branch=feature/test");
  m.git("init", "--bare", origin);
  m.git("remote", "add", "origin", origin);
  m.write = (name, value) => fs.writeFileSync(path.join(root, name), value);
  m.context = () => ({ root, on: null, current: "feature/test", head: fs.existsSync(path.join(root, ".git/refs/heads/feature/test")) ? m.git("rev-parse", "HEAD") : null });
  const shared = { shared: (key) => m.shared[key], setShared: (key, value) => { m.shared[key] = value; } };
  m.lock = load("../git-operation.js", "acquireOperation,operationBusy,operationId,GH_URL_USER", shared);
  m.beats = [];
  m.timer = { every: (ms, beat) => { const task = { ms, beat, cancelled: false, cancel() { this.cancelled = true; } }; m.beats.push(task); return task; } };
  m.gitHelpers = load("git.js", "READ,parseStatus");
  const push = load("push.js", "runPush,pendingOrigin,pipelineFor", { ...integration("/w/herdr", {}, "/w/orchestrator"), ...m.lock, READ: m.gitHelpers.READ });
  m.generate = async () => { m.generated++; return "✨ feature: add test content"; };
  m.push = (extra = {}) => push.runPush(m.context(), { exec: m.exec, generate: (...args) => m.generate(...args), timer: m.timer, progress: (step) => m.stages.push(step), ...extra });
  m.pending = () => push.pendingOrigin((args) => m.exec("git", args, { cwd: root }), "feature/test", m.context().head, { root, on: null });
  m.pushModule = push;
  return m;
}

test("first commit stages untracked files, generates once, commits and pushes", async (t) => {
  const m = fixture(t);
  m.write("new file.txt", "one\n");
  await m.push();
  assert.equal(m.generated, 1);
  assert.equal(m.git("status", "--porcelain"), "");
  assert.equal(m.git("rev-parse", "HEAD"), m.git("rev-parse", "origin/feature/test"));
  assert.deepEqual(m.stages, ["Staging", "Generating", "Committing", "Pushing"]);
  assert.equal(await m.pending(), 0);
});

// LONG PUSHES: Herdr's exec stops a program after 30 s by default; large files need the 10-min cap.
test("push stages, commits and pushes with the long exec timeout", async (t) => {
  const m = fixture(t);
  m.write("big.bin", "x".repeat(1024));
  await m.push();
  const call = (name) => m.calls.find((c) => c.args.includes(name));
  for (const name of ["add", "commit", "push"]) assert.equal(call(name)?.timeout, 600000, name);
});

test("mixed tracked and staged changes are included in one commit", async (t) => {
  const m = fixture(t);
  m.write("a", "one\n"); await m.push();
  m.write("a", "two\n"); m.write("b", "new\n"); m.git("add", "b");
  await m.push();
  assert.equal(m.git("show", "HEAD:a"), "two");
  assert.equal(m.git("show", "HEAD:b"), "new");
  assert.equal(m.git("rev-list", "--count", "HEAD"), "2");
});

test("staged-only changes skip staging and clean retries skip generation and commit", async (t) => {
  const m = fixture(t);
  m.write("a", "one"); m.git("add", "-A");
  await m.push(); await m.push();
  assert.equal(m.generated, 1);
  assert.equal(m.calls.filter((c) => c.args[0] === "add").length, 0);
  assert.equal(m.git("rev-list", "--count", "HEAD"), "1");
});

test("a failed push retries without creating a duplicate commit", async (t) => {
  const m = fixture(t);
  m.write("a", "one");
  m.override = async (program, args) => program === "sh" && args.includes("push") ? { code: 1, stdout: "", stderr: "network unavailable" } : null;
  await assert.rejects(m.push(), /network unavailable/);
  assert.equal(await m.pending(), 1);
  const head = m.context().head;
  m.override = null; await m.push();
  assert.equal(m.context().head, head);
  assert.equal(m.generated, 1);
  // GIT ACCOUNT OF THE URL: every network call carries the URL user's gh account helper.
  const network = m.calls.filter((c) => c.program === "sh" && ["push", "ls-remote", "fetch"].some((op) => c.args.includes(op)));
  assert.ok(network.length && network.every((c) => c.args.slice(3, 5).join("\0") === m.lock.GH_URL_USER.join("\0")));
});

test("generation and commit failures preserve staged work", async (t) => {
  const m = fixture(t);
  m.write("a", "one"); m.generate = async () => { throw new Error("generation unavailable"); };
  await assert.rejects(m.push(), /generation unavailable/);
  assert.equal(m.context().head, null);
  assert.ok(m.git("diff", "--cached", "--stat").includes("a"));
  m.generate = async () => { m.generated++; return "🧹 chore: add content"; };
  m.override = async (program, args) => program === "git" && args[0] === "commit" ? { code: 1, stdout: "", stderr: "hook rejected commit" } : null;
  await assert.rejects(m.push(), /hook rejected/);
  m.override = null; await m.push();
  assert.equal(m.generated, 2);
});

test("index changes during generation stop the commit; the retry generates a new message", async (t) => {
  const m = fixture(t); m.write("a", "one");
  m.generate = async () => { m.generated++; m.write("b", "two"); m.git("add", "b"); return "🧹 chore: add a"; };
  await assert.rejects(m.push(), /staged changes changed/);
  assert.equal(m.context().head, null);
  m.generate = async () => { m.generated++; return "🧹 chore: add both files"; };
  await m.push(); assert.equal(m.generated, 2);
});

test("branch changes during generation stop before committing", async (t) => {
  const m = fixture(t); m.write("a", "one");
  m.generate = async () => { m.git("symbolic-ref", "HEAD", "refs/heads/feature/other"); return "🧹 chore: add a"; };
  await assert.rejects(m.push(), /branch, HEAD, or origin changed/);
  assert.ok(!m.calls.some((c) => c.args[0] === "commit"));
});

test("an active Git operation blocks staging", async (t) => {
  const m = fixture(t); m.write("a", "one");
  fs.mkdirSync(path.join(m.root, ".git/rebase-merge"));
  await assert.rejects(m.push(), /active Git operation/);
  assert.ok(!m.calls.some((c) => c.args[0] === "add"));
});

test("missing origin, multiple push URLs, and detached HEAD cannot stage", async (t) => {
  const m = fixture(t); m.write("a", "one");
  m.git("remote", "remove", "origin");
  await assert.rejects(m.push());
  m.git("remote", "add", "origin", m.origin);
  m.git("config", "--add", "remote.origin.pushurl", m.origin);
  m.git("config", "--add", "remote.origin.pushurl", m.origin + "-other");
  await assert.rejects(m.push(), /exactly one/);
  assert.ok(!m.calls.some((c) => c.args[0] === "add"));
  await assert.rejects(m.pushModule.runPush({ root: m.root, current: null }, { exec: m.exec }), /named branch/);
});

test("shared locking excludes another Git action and releases on failure", async (t) => {
  const m = fixture(t); m.write("a", "one");
  const lock = m.lock.acquireOperation(m.context(), m.timer);
  await assert.rejects(m.push(), /already running/);
  lock.release(); await m.push();
  assert.equal(m.lock.operationBusy(m.context()), false);
  assert.ok(m.beats.every((task) => task.cancelled));
});

test("a lock whose holder stops beating frees itself after its lease", async (t) => {
  const m = fixture(t); m.write("a", "one");
  m.lock.acquireOperation(m.context(), m.timer);
  const held = () => m.shared["herdr-git.busy"][m.lock.operationId(m.context())];
  assert.ok(held().expiresAt - Date.now() <= 30_000);
  held().expiresAt = Date.now() + 1;
  m.beats[0].beat({ timer: m.timer });
  assert.ok(held().expiresAt - Date.now() > 25_000);
  held().expiresAt = Date.now() - 1;
  assert.equal(m.lock.operationBusy(m.context()), false);
  await m.push();
  assert.equal(m.lock.operationBusy(m.context()), false);
});

test("an old action whose lock expired cannot release or renew the newer one", async (t) => {
  const m = fixture(t); m.write("a", "one");
  const locks = () => m.shared["herdr-git.busy"], id = m.lock.operationId(m.context());
  const old = m.lock.acquireOperation(m.context(), m.timer);
  locks()[id].expiresAt = Date.now() - 1;
  const newer = m.lock.acquireOperation(m.context(), m.timer), token = locks()[id].token;
  assert.throws(() => old.renew(), /expired/);
  old.release();
  assert.equal(locks()[id].token, token);
  newer.release();
  assert.equal(m.lock.operationBusy(m.context()), false);
});

test("Push targets origin even when another remote is the upstream", async (t) => {
  const m = fixture(t); m.write("a", "one"); await m.push();
  m.git("remote", "add", "other", path.join(m.temp, "missing.git"));
  m.git("config", "branch.feature/test.remote", "other");
  m.write("a", "two"); await m.push();
  assert.equal(m.git("config", "branch.feature/test.remote"), "origin");
  assert.equal(m.git("rev-parse", "HEAD"), m.git("rev-parse", "origin/feature/test"));
});

test("non-fast-forward offers reconciliation, which merges then pushes", async (t) => {
  const m = fixture(t); m.write("base", "one"); await m.push();
  const base = m.context().head;
  m.write("remote", "remote\n"); m.git("add", "-A"); m.git("commit", "-m", "remote work"); m.git("push", "origin", "HEAD");
  m.git("reset", "--hard", base);
  m.write("local", "local\n");
  let rejected;
  await assert.rejects(m.push(), (error) => { rejected = error; return error.reconcile === true; });
  assert.equal(rejected.context.head, m.context().head);
  m.override = async (program, args) => {
    if (program === "git" && args.includes("refs/remotes/origin/feature/test")) fs.writeFileSync(path.join(m.root, ".git/FETCH_HEAD"), `${base}\t\twrong fetch\n`);
    return null;
  };
  await m.push({ reconcile: true });
  assert.equal(m.git("show", "HEAD:remote"), "remote");
  assert.equal(m.git("show", "HEAD:local"), "local");
  assert.equal(m.git("rev-parse", "HEAD"), m.git("rev-parse", "origin/feature/test"));
});

test("reconciliation conflicts leave the merge intact and block a later Push", async (t) => {
  const m = fixture(t); m.write("a", "base\n"); await m.push();
  const base = m.context().head;
  m.write("a", "remote\n"); m.git("add", "-A"); m.git("commit", "-m", "remote work"); m.git("push", "origin", "HEAD");
  m.git("reset", "--hard", base); m.write("a", "local\n");
  await assert.rejects(m.push(), (error) => error.reconcile);
  await assert.rejects(m.push({ reconcile: true }), /conflict/i);
  assert.ok(fs.existsSync(path.join(m.root, ".git/MERGE_HEAD")));
  await assert.rejects(m.push(), /Resolve merge conflicts in a before pushing/);
  // FINISH THE MERGE: fixed in the file but not added, the next Push stages it and commits the merge.
  m.write("a", "both\n");
  const generated = m.generated;
  await m.push();
  assert.equal(m.generated, generated);
  assert.equal(m.git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3);
  assert.equal(m.git("log", "-1", "--format=%s"), "🧹 chore: merge origin/feature/test into feature/test");
  assert.equal(m.git("rev-parse", "HEAD"), m.git("rev-parse", "origin/feature/test"));
  assert.ok(!fs.existsSync(path.join(m.root, ".git/MERGE_HEAD")));
});

// A branch `other` from the first push, with `a` changed on both sides; returns its merge output.
function diverge(m, ours = "ours\n", theirs = "theirs\n") {
  m.write("a", "base\n");
  return m.push().then(() => {
    m.git("checkout", "-q", "-b", "other");
    m.write("a", theirs); m.write("b", "only theirs\n"); m.git("add", "-A"); m.git("commit", "-qm", "theirs");
    m.git("checkout", "-q", "feature/test");
    m.write("a", ours); m.git("add", "-A"); m.git("commit", "-qm", "ours");
  });
}
const merging = (m) => spawnSync("git", ["merge", "--no-commit", "--no-ff", "other"], { cwd: m.root, encoding: "utf8" });

test("Push commits an uncommitted, resolved merge with a merge message and no generation", async (t) => {
  const m = fixture(t); await diverge(m, "same\n", "same\n");
  assert.equal(merging(m).status, 0);
  m.write("c", "my own fix\n");
  await m.push();
  assert.equal(m.generated, 1);
  assert.deepEqual(m.stages.slice(-3), ["Staging", "Committing merge", "Pushing"]);
  assert.equal(m.git("log", "-1", "--format=%s"), "🧹 chore: merge other into feature/test");
  assert.equal(m.git("show", "HEAD:b"), "only theirs");
  assert.equal(m.git("show", "HEAD:c"), "my own fix");
  assert.equal(m.git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3);
  assert.equal(m.git("rev-parse", "HEAD"), m.git("rev-parse", "origin/feature/test"));
});

test("a merge whose tree equals HEAD still gets its merge commit", async (t) => {
  const m = fixture(t); await diverge(m);
  assert.notEqual(merging(m).status, 0);
  m.git("checkout", "--ours", "--", "a"); m.git("rm", "-q", "--cached", "b"); fs.rmSync(path.join(m.root, "b")); m.git("add", "a");
  await m.push();
  assert.equal(m.git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3);
  assert.equal(m.git("rev-parse", "HEAD"), m.git("rev-parse", "origin/feature/test"));
});

test("Push stops on conflict markers left in a file, staged or not, and on a deleted side", async (t) => {
  const m = fixture(t); await diverge(m);
  assert.notEqual(merging(m).status, 0);
  await assert.rejects(m.push(), /Resolve merge conflicts in a before pushing/);
  assert.ok(fs.existsSync(path.join(m.root, ".git/MERGE_HEAD")));
  m.git("add", "a");
  await assert.rejects(m.push(), /Conflict markers remain in a/);
  assert.equal(m.git("rev-list", "--count", "HEAD"), "2");
  m.write("a", "fixed\n");
  await m.push();
  assert.equal(m.git("show", "HEAD:a"), "fixed");

  const d = fixture(t); d.write("a", "base\n"); await d.push();
  d.git("checkout", "-q", "-b", "other"); d.git("rm", "-q", "a"); d.git("commit", "-qm", "drop a");
  d.git("checkout", "-q", "feature/test"); d.write("a", "changed\n"); d.git("commit", "-qam", "change a");
  assert.notEqual(merging(d).status, 0);
  await assert.rejects(d.push(), /Resolve merge conflicts in a before pushing/);
});

test("Push leaves binary, -merge and big-marker conflicts for the user", async (t) => {
  const m = fixture(t);
  m.write(".gitattributes", "lock.txt -merge\nbig.txt conflict-marker-size=12\n");
  m.write("img.bin", "a\0base"); m.write("lock.txt", "base\n"); m.write("big.txt", "base\n"); await m.push();
  m.git("checkout", "-q", "-b", "other");
  m.write("img.bin", "a\0theirs"); m.write("lock.txt", "theirs\n"); m.write("big.txt", "theirs\n"); m.git("commit", "-qam", "theirs");
  m.git("checkout", "-q", "feature/test");
  m.write("img.bin", "a\0ours"); m.write("lock.txt", "ours\n"); m.write("big.txt", "ours\n"); m.git("commit", "-qam", "ours");
  assert.notEqual(merging(m).status, 0);
  await assert.rejects(m.push(), /Resolve merge conflicts in big\.txt, img\.bin, lock\.txt before pushing/);
  assert.equal(m.git("ls-files", "--unmerged").split("\n").length, 9);
});

test("Push finishes a resolved cherry-pick with a generated message; a rebase still stops it", async (t) => {
  const m = fixture(t); await diverge(m);
  const pick = m.git("rev-parse", "other");
  assert.notEqual(spawnSync("git", ["cherry-pick", pick], { cwd: m.root, encoding: "utf8" }).status, 0);
  assert.ok(fs.existsSync(path.join(m.root, ".git/CHERRY_PICK_HEAD")));
  m.write("a", "picked\n");
  await m.push();
  assert.equal(m.generated, 2);
  assert.ok(!fs.existsSync(path.join(m.root, ".git/CHERRY_PICK_HEAD")));
  assert.equal(m.git("show", "HEAD:a"), "picked");
  m.git("checkout", "-q", "other"); m.write("a", "theirs again\n"); m.git("commit", "-qam", "again"); m.git("checkout", "-q", "feature/test");
  assert.notEqual(spawnSync("git", ["cherry-pick", "other"], { cwd: m.root, encoding: "utf8" }).status, 0);
  m.git("checkout", "HEAD", "--", "a");
  await assert.rejects(m.push(), /cherry-pick in progress is empty/);
  assert.ok(fs.existsSync(path.join(m.root, ".git/CHERRY_PICK_HEAD")));
  m.git("cherry-pick", "--skip");
  fs.mkdirSync(path.join(m.root, ".git/rebase-merge"));
  m.write("a", "more\n");
  await assert.rejects(m.push(), /Finish the active Git operation \(rebase-merge\)/);
});

// GH013 RECUT: the ruleset refuses the branch; Push cuts <branch>-v2 from the target it holds, as one commit.
function gh013(m, refused = "feature/test") {
  m.override = async (program, args) => {
    if (program === "sh" && args.includes("push") && args.includes(`HEAD:refs/heads/${refused}`))
      return { code: 1, stdout: `To origin\n!\tHEAD:refs/heads/${refused}\t[remote rejected] (push declined due to repository rule violations)\nDone\n`,
        stderr: "remote: error: GH013: Repository rule violations found for refs/heads/feature/test.\nremote: - Commits must have verified signatures.\n" };
    return null;
  };
}

test("a GH013 refusal recuts the work onto <branch>-v2 from the target and pushes it", async (t) => {
  const m = fixture(t); m.write("a", "base\n"); await m.push();
  m.git("push", "-q", "origin", "HEAD:refs/heads/release");
  m.git("checkout", "-q", "-b", "rel", "HEAD"); m.write("r", "release work\n"); m.git("add", "-A"); m.git("commit", "-qm", "unsigned release work");
  m.git("push", "-q", "origin", "HEAD:refs/heads/release"); m.git("fetch", "-q", "origin");
  m.git("checkout", "-q", "feature/test"); m.git("branch", "-qD", "rel");
  m.write("a", "mine\n"); m.git("commit", "-qam", "my work");
  m.git("merge", "-q", "--no-edit", "origin/release");
  m.write("b", "more\n");
  const tree = () => m.git("rev-parse", "HEAD^{tree}");
  gh013(m);
  await assert.rejects(m.push(), /commit signing is off/);
  assert.equal(m.git("branch", "--list", "feature/test-v*"), "");
  const key = path.join(m.temp, "sign");
  assert.equal(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]).status, 0);
  m.git("config", "gpg.format", "ssh"); m.git("config", "user.signingkey", `${key}.pub`); m.git("config", "commit.gpgsign", "true");
  const ranges = [];
  m.generate = async (input) => { m.generated++; ranges.push(input.range ?? null); return "✨ feature: add work"; };
  const made = [];
  const result = await m.pushModule.runPush(m.context(), { exec: m.exec, generate: m.generate, timer: m.timer, progress: (s) => m.stages.push(s), made });
  assert.equal(result.branch, "feature/test-v2");
  // REVIEW COMMIT NOTE: the recut commit on the new branch (the old branch's commit was made by the refused Push above).
  assert.deepEqual(made.map((c) => c.branch), ["feature/test-v2"]);
  assert.equal(made[0].sha, m.git("rev-parse", "HEAD"));
  assert.equal(JSON.stringify(result.recut), JSON.stringify({ from: "feature/test", target: "release" }));
  assert.equal(m.git("branch", "--show-current"), "feature/test-v2");
  assert.equal(m.git("rev-parse", "HEAD^"), m.git("rev-parse", "origin/release"));
  assert.equal(m.git("rev-list", "--count", "origin/release..HEAD"), "1");
  assert.match(m.git("cat-file", "commit", "HEAD"), /^gpgsig /m);
  assert.equal(m.git("show", "HEAD:b"), "more"); assert.equal(m.git("show", "HEAD:a"), "mine"); assert.equal(m.git("show", "HEAD:r"), "release work");
  assert.equal(m.git("rev-parse", "HEAD"), m.git("--git-dir", m.origin, "rev-parse", "refs/heads/feature/test-v2"));
  assert.equal(m.git("config", "branch.feature/test-v2.remote"), "origin");
  assert.equal(ranges.at(-1)[0], m.git("rev-parse", "origin/release"));
  assert.equal(ranges.at(-1)[1], tree());
  assert.notEqual(m.git("rev-parse", "feature/test"), m.git("rev-parse", "HEAD"));
  assert.equal(m.git("status", "--porcelain"), "");
  m.git("push", "-q", "origin", "HEAD:refs/heads/feature/test-v3");
  m.git("checkout", "-q", "feature/test");
  m.write("c", "again\n");
  const again = await m.pushModule.runPush(m.context(), { exec: m.exec, generate: m.generate, timer: m.timer, progress() {} });
  assert.equal(again.branch, "feature/test-v4");
});

test("a GH013 refusal without the target in the branch stops with the error", async (t) => {
  const m = fixture(t); m.write("a", "base\n"); await m.push();
  m.git("checkout", "-q", "-b", "rel"); m.write("r", "release\n"); m.git("add", "-A"); m.git("commit", "-qm", "release");
  m.git("push", "-q", "origin", "HEAD:refs/heads/release"); m.git("fetch", "-q", "origin");
  m.git("checkout", "-q", "feature/test"); m.write("a", "mine\n");
  gh013(m);
  await assert.rejects(m.push(), /GH013[\s\S]*merge the branch's target/);
  assert.equal(m.git("branch", "--show-current"), "feature/test");
  assert.equal(m.git("branch", "--list", "feature/test-v*"), "");
});

test("commit formatting survives the move", () => {
  const { cleanMessage } = load("commit-message.js", "cleanMessage");
  assert.equal(cleanMessage("feat: Add files.", "feature/test"), "✨ feature: add files");
  assert.equal(cleanMessage("fix: Repair output", "hotfix/test"), "🚑 hotfix: repair output");
  assert.ok(!cleanMessage("fix: repair output\n\nCo-Authored-By: Codex <bot@test>", "feature/test").includes("Codex"));
});

// CHEAP EFFORT: the commit message runs cheapModel at its effort; the GH013 recut range follows it.
test("commit message generation passes cheapModel effort and keeps the recut range", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commit-effort-"));
  const bin = path.join(dir, "bin"), repo = path.join(dir, "repo");
  fs.mkdirSync(bin); fs.mkdirSync(repo);
  fs.writeFileSync(path.join(bin, "claude"), '#!/bin/sh\ncat > "$IN_OUT"\nprintf "%s\\n" "$@" > "$ARGS_OUT"\necho "feat: add file"\n', { mode: 0o755 });
  const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: repo });
  git("init", "-q"); fs.writeFileSync(path.join(repo, "a.txt"), "a\n"); git("add", "a.txt"); git("commit", "-qm", "init");
  const base = git("rev-parse", "HEAD").stdout.toString().trim();
  fs.writeFileSync(path.join(repo, "a.txt"), "a\nb\n"); git("add", "a.txt");
  const tree = git("write-tree").stdout.toString().trim();
  const argsOut = path.join(dir, "args"), inOut = path.join(dir, "in");
  let effort = "low";
  const exec = async (cmd, args, opts) => {
    const r = spawnSync(cmd, args, { cwd: opts.cwd, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ARGS_OUT: argsOut, IN_OUT: inOut } });
    return { code: r.status, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };
  const { generateMessage } = load("commit-message.js", "generateMessage",
    { exec, cheapModel: async () => "test-model", cheapEffort: async () => effort });
  const argv = () => fs.readFileSync(argsOut, "utf8").trim().split("\n");
  assert.equal(await generateMessage({ root: repo, on: null, branch: "feature/x" }), "✨ feature: add file");
  assert.deepEqual(argv().slice(0, 4), ["-p", "--model", "test-model", "--effort"]);
  assert.equal(argv()[4], "low");
  effort = "";
  await generateMessage({ root: repo, on: null, branch: "feature/x" });
  assert.ok(!argv().includes("--effort"));
  effort = "low";
  await generateMessage({ root: repo, on: null, branch: "feature/x", range: [base, tree] });
  assert.ok(argv().includes("--effort"));
  const input = fs.readFileSync(inOut, "utf8");
  assert.ok(!input.includes("### Status") && input.includes("+b"), input);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("unchanged origin counts reuse bounded cache and ref changes invalidate it", async () => {
  const { pendingOrigin } = load("push.js", "pendingOrigin", { ...integration("/w/herdr", {}, "/w/orchestrator"), READ: [] });
  let target = null, counts = 0, resolves = 0;
  const git = async (args) => {
    if (args.includes("rev-parse")) { resolves++; return { code: target ? 0 : 1, stdout: target ?? "" }; }
    counts++; return { code: 0, stdout: "3" };
  };
  const ctx = { root: "/repo", on: "machine" };
  for (let i = 0; i < 4; i++) assert.equal(await pendingOrigin(git, "feature/test", "head", ctx), 3);
  assert.equal(counts, 1); assert.equal(resolves, 4);
  target = "remote-head"; await pendingOrigin(git, "feature/test", "head", ctx);
  assert.equal(counts, 2);
  await pendingOrigin(git, "feature/test", "new-head", ctx);
  assert.equal(counts, 3);
  for (let i = 0; i < 65; i++) await pendingOrigin(git, "feature/test", `head-${i}`, ctx);
  await pendingOrigin(git, "feature/test", "head", ctx);
  assert.equal(counts, 69);
});

test("uncommitted files are sorted by full path, untracked files included", () => {
  const { parseStatus } = load("git.js", "parseStatus");
  const files = parseStatus(" M src/z/index.ts\0 D src/m/old.ts\0?? src/a/new.ts\0?? src/m/index.ts\0");
  assert.deepEqual(Array.from(files, (f) => f.path), ["src/a/new.ts", "src/m/index.ts", "src/m/old.ts", "src/z/index.ts"]);
  assert.deepEqual(Array.from(files, (f) => f.status), ["A", "A", "D", "M"]);
});

// The gh calls after a push: `reads` = the logins that can read the repo ("" = the active one).
function pushLogins(reads, hosts = [{ login: "one", state: "success", active: true }, { login: "old", state: "error" }, { login: "two", state: "success" }]) {
  const m = { tried: [], lists: 0, reads };
  const { pipelineFor } = load("push.js", "pipelineFor", { ...integration("/w/herdr", {}, "/w/orchestrator"), READ: [] });
  const exec = async (cmd, args) => {
    if (cmd === "gh" && args[0] === "auth") { m.lists++; return hosts ? { code: 0, stdout: JSON.stringify({ hosts: { "github.com": hosts } }) } : { code: 1, stdout: "" }; }
    const login = cmd === "sh" ? args[3] : "";
    m.tried.push(login);
    return m.reads.includes(login) ? { code: 0, stdout: JSON.stringify([{ url: `run-${login}` }]) } : { code: 1, stdout: "", stderr: "not found" };
  };
  m.push = (owner = "Acme") => pipelineFor({ origin: `git@github.com:${owner}/server.git`, branch: "fix", head: "h", root: "/r" }, exec);
  return m;
}

test("a push reads GitHub with the active login, else each other one; the one that can read the owner's repos comes first next time", async () => {
  const m = pushLogins(["two"]);
  assert.equal((await m.push()).url, "run-two");
  assert.deepEqual([m.tried, m.lists], [["", "two"], 1], "never the active login twice, nor a signed-out one");
  assert.equal((await m.push("acme")).url, "run-two");
  assert.deepEqual([m.tried, m.lists], [["", "two", "two"], 1]);
  m.reads = ["", "one"]; m.tried = [];
  assert.equal((await m.push()).url, "run-one", "the remembered login lost its access");
  assert.deepEqual(m.tried, ["two", "one"]);
  m.tried = [];
  await m.push("other");
  assert.deepEqual(m.tried, [""], "another owner starts at the active login");
});

test("a push whose logins cannot read the repo says so", async () => {
  for (const hosts of [undefined, null]) assert.equal((await pushLogins([], hosts).push()).message, "Pushed · Actions lookup unavailable");
});

// PUSH RUNNER: push-runner.js with the stubs of env (runPush, pipelineFor, exec, notify); its job registry is its own.
function runnerModule(env = {}) {
  return load("push-runner.js", "makeJob, pushJob, queueJob, runJob, watchJob, unwatchJob, failJob, PushRunner", {
    div: element, exec: async () => ({ code: 1, stdout: "", stderr: "" }), notify() {}, generateMessage: async () => "m", READ: [], HERDR_DIR: "/h",
    runPush: async () => { throw new Error("runPush not stubbed"); }, pipelineFor: async () => null, acquireOperation: () => ({ release() {} }),
    operationId: ({ root, on }) => JSON.stringify([on ?? null, root]), ...env });
}

function dialogModule(env = {}) {
  const scrolled = [], stored = {};
  const base = { shared: (key) => stored[key], setShared: (key, value) => { stored[key] = value; }, settings: () => ({ zoom: 1 }), VirtualListScrollHandle: { new: () => ({ scroll_to_item: (i) => scrolled.push(i), release() {} }) },
    READ: [], diffArgs: () => [], diffAllArgs: () => ["all"], diffContent: (...a) => load("git.js", "diffContent", { exports: {} }).diffContent(...a),
    InputState: { new: () => searchState() }, exec: async () => ({ code: 0, stdout: "@@ -1 +1 @@" }), syntaxColors: () => ({}), rowSpans: () => null, highlighter: () => null,
    notify() {}, generateMessage: async () => "m", runPush: async () => { throw new Error("runPush not stubbed"); }, pipelineFor: async () => ({}), ...env };
  const view = load("../diff-view.js", "FilesSplit, filesColumn, diffPane, DiffSelection, diffRows, PAINT_ROWS, STACK_BELOW", base);
  const runner = env.runner ?? runnerModule(base);
  return { ...load("diff-dialog.js", "DiffDialog", { ...base, ...view, ...runner, ...env }), runner, scrolled, stored };
}

function diffDialog(env = {}, spec = {}) {
  const { DiffDialog, ...rest } = dialogModule(env), d = new DiffDialog(), jobs = [];
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }) };
  cx.spawn = (fn) => jobs.push(fn({ ...cx, sleep: async () => {} }));
  d.init(cx, { root: "/repo", head: "a", base: null, heading: "Uncommitted changes", files: [{ path: "a" }, { path: "b" }, { path: "c" }], index: 1,
    act: (fn) => (_e, cx) => fn(cx), footer: (_t, wrap, edit) => element().id("footer").flex_wrap(wrap).child(edit), ...spec });
  return { d, cx, jobs, ...rest };
}

function searchState() {
  const handlers = {}, state = { text: "", focused: 0, handlers };
  Object.assign(state, { on: (event, fn) => { handlers[event] = fn; }, value: () => state.text, set_value: (v) => { state.text = v; },
    focus: () => { state.focused++; }, type: (v, cx) => { state.text = v; handlers.change({}, cx); } });
  return state;
}

test("diffAllArgs reads the listed files' changes with no context lines and literal paths", () => {
  const { diffAllArgs } = load("git.js", "diffAllArgs", { exports: {} }), base = "b".repeat(40);
  const args = (from) => ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U0", "--src-prefix=a/", "--dst-prefix=b/",
    from, "--", ":(literal)a b", ":(literal)*.ts"];
  assert.deepEqual([...diffAllArgs(null, ["a b", "*.ts"])], args("HEAD"));
  assert.deepEqual([...diffAllArgs(base, ["a b", "*.ts"])], args(base));
});

test("diffContent keeps each file's added and removed lines, lowercase, never headers or quoted paths", () => {
  const { diffContent } = load("git.js", "diffContent", { exports: {} });
  const patch = ["diff --git a/src/a b.ts b/src/a b.ts", "--- a/src/a b.ts", "+++ b/src/a b.ts", "@@ -1 +1 @@", "-Old Line", "+New Line",
    'diff --git "a/q\\"x" "b/q\\"x"', "@@ -0,0 +1 @@", "+quoted", "diff --git a/bin.png b/bin.png", "Binary files differ",
    "diff --git a/other b/other", "@@ -0,0 +1 @@", "+unlisted", "diff --git a/big b/big", "@@ -0,0 +1,2 @@", "+0123456789", "+abc"].join("\n");
  const out = diffContent(patch, new Set(["src/a b.ts", "bin.png", 'q"x', "big"]), 8);
  assert.deepEqual([...out.keys()], ["src/a b.ts", "bin.png", "big"]);
  assert.equal(out.get("src/a b.ts"), "old line");
  assert.equal(out.get("bin.png"), "");
  assert.equal(out.get("big"), "01234567");
  assert.equal(diffContent(patch, new Set(["src/a b.ts"])).get("src/a b.ts"), "old line\nnew line");
});

test("the file search filters by path and by changed lines, and moves the selection to a match", async () => {
  const patch = ["diff --git a/src/api.ts b/src/api.ts", "@@ -1 +1 @@", "+const Token = 1", "diff --git a/docs/readme.md b/docs/readme.md", "@@ -1 +1 @@", "-Hello"].join("\n");
  const calls = [];
  const { d, cx, jobs, scrolled } = diffDialog({ exec: async (_p, args) => { calls.push(args); return { code: 0, stdout: args[0] === "all" ? patch : "@@ -1 +1 @@" }; } },
    { files: [{ path: "src/api.ts" }, { path: "docs/readme.md" }, { path: "src/ui.ts" }], index: 2 });
  d.search.type("SRC/", cx);
  assert.deepEqual(d.shown, [0, 2]);
  assert.equal(d.index, 2);
  assert.equal(d.searchNote(), "2 of 3 · searching diffs…");
  await Promise.all(jobs);
  assert.equal(calls.filter((a) => a[0] === "all").length, 1);
  d.search.type("token", cx);
  assert.deepEqual(d.shown, [0]);
  assert.equal(d.index, 0);
  assert.equal(scrolled.at(-1), 0);
  assert.equal(d.searchNote(), "1 of 3");
  d.search.type("hello", cx);
  assert.deepEqual(d.shown, [1]);
  d.search.type("nothing here", cx);
  assert.deepEqual(d.shown, []);
  assert.equal(d.index, 1);
  assert.equal(calls.filter((a) => a[0] === "all").length, 1);
});

test("the file search reads untracked files, which the patch does not hold", async () => {
  const calls = [];
  const { d, cx, jobs } = diffDialog({ exec: async (program, args) => {
    calls.push([program, ...args]);
    if (program === "sh") return { code: 1, stdout: ["print('Needle')", "bin\0ary", ""].join(args[2]) };
    return { code: 0, stdout: "" };
  } }, { files: [{ path: "a" }, { path: "new.py", untracked: true }, { path: "x.zip", untracked: true }, { path: "dump.sql", add: 90000 }], index: 0 });
  d.search.type("needle", cx);
  await Promise.all(jobs);
  assert.deepEqual(d.shown, [1]);
  assert.equal(d.indexing, "done");
  const sh = calls.filter((c) => c[0] === "sh");
  assert.equal(sh.length, 1);
  assert.match(sh[0][2], /head -c 400000 -- "\$f"/);
  assert.deepEqual(sh[0].slice(4), ["new.py", "x.zip"]);
  assert.equal(d.content.get("dump.sql"), "");
  assert.equal(calls.filter((c) => c[0] === "git" && c[1] === "all").length, 1);
  assert.equal(d.content.get("x.zip"), "");
});

test("a failed patch read leaves the name filter", async () => {
  const calls = [];
  const { d, cx, jobs } = diffDialog({ exec: async (_p, args) => { calls.push(args[0]); return args[0] === "all" ? { code: 1, stdout: "", stderr: "bad" } : { code: 0, stdout: "@@ -1 +1 @@\n+md" }; } },
    { files: [{ path: "a.ts" }, { path: "b.md" }], index: 0 });
  const before = calls.length;
  d.search.type(".md", cx);
  await Promise.all(jobs);
  assert.deepEqual(d.shown, [1]);
  assert.equal(d.searchNote(), "1 of 2 · names only");
  assert.deepEqual(calls.slice(before).filter((a) => a === "all"), ["all"]);
  assert.equal(calls.slice(before).filter((a) => a !== "all").length, 1);
});

test("up and down walk only the shown files and keep the keyboard in the search", () => {
  const { d, cx } = diffDialog({}, { files: [{ path: "a.ts" }, { path: "b.md" }, { path: "c.ts" }, { path: "d.ts" }], index: 0 });
  let focused = 0;
  d.handle = { focus: () => { focused++; } };
  d.content = new Map();
  d.searchFocused = true;
  d.setQuery(".ts", cx);
  d.step(1, cx); assert.equal(d.index, 2);
  d.step(1, cx); assert.equal(d.index, 3);
  d.step(1, cx); assert.equal(d.index, 0);
  d.step(-1, cx); assert.equal(d.index, 3);
  assert.equal(focused, 0);
});

test("the file list shows the search, its count and clear button, or the no-match note", () => {
  const { d, cx } = diffDialog(dialogUi);
  assert.ok(!nodeIds(d).includes("git-diff-search-clear"));
  d.content = new Map();
  d.search.type("zzz", cx);
  const ids = nodeIds(d), text = nodeTexts(d).join("\n");
  assert.ok(ids.includes("git-diff-search-clear"));
  assert.ok(!ids.includes("git-diff-files"));
  assert.match(text, /No files match/);
  assert.match(text, /0 of 3/);
});

test("esc clears the search, with none it is the Review's; cmd+f and / focus the search", () => {
  const { d, cx } = diffDialog();
  const key = (k, mods = {}) => d.keyDown({ key: k, modifiers: mods }, { ...cx, stop_propagation() {} });
  d.content = new Map();
  d.search.type("b", cx);
  assert.deepEqual(d.shown, [1]);
  assert.ok(key("escape"));
  assert.equal(d.query, "");
  assert.equal(d.search.value(), "");
  assert.deepEqual(d.shown, [0, 1, 2]);
  assert.ok(!key("escape"));
  key("f", { platform: true });
  key("/");
  assert.equal(d.search.focused, 2);
  key("f", { platform: true, shift: true }); // Cmd+Shift+F: the Feedbacks
  assert.equal(d.search.focused, 2);
  d.searchFocused = true;
  key("/");
  assert.equal(d.search.focused, 2);
});

test("the shown diff gets syntax colors in batches after it loads", async () => {
  const syntax = load("../syntax.js", "highlighter, rowSpans");
  const stdout = `@@ -1,600 +1,600 @@\n${Array.from({ length: 600 }, () => "+const a = 1").join("\n")}`;
  const { d, jobs } = diffDialog({ ...syntax, exec: async () => ({ code: 0, stdout }) },
    { files: [{ path: "a.ts" }], index: 0, commit: { hash: "h", parents: ["p"], uncommitted: false } });
  await jobs[0];
  const diff = d.diffs.get("a.ts");
  assert.equal(diff.paint, null);
  assert.equal(syntax.rowSpans(diff.rows[600])[0].kind, "keyword");
});

test("up and down step through the dialog's files, wrapping, and keep the row in view", () => {
  const { d, cx, scrolled } = diffDialog();
  assert.equal(d.index, 1);
  d.step(1, cx); assert.equal(d.index, 2);
  d.step(1, cx); assert.equal(d.index, 0);
  d.step(-1, cx); assert.equal(d.index, 2);
  assert.deepEqual(scrolled, [1, 2, 0, 2]);
});

test("key repeat loads one diff at a time, then only the file it stopped on", async () => {
  const pending = {}, read = [];
  const { d, cx, jobs } = diffDialog({ readTextFile: (path) => { read.push(path); return new Promise((r) => { pending[path] = r; }); } },
    { files: [{ path: "a", untracked: true }, { path: "b", untracked: true }, { path: "c", untracked: true }], index: 0 });
  d.step(1, cx); d.step(1, cx);
  assert.equal(jobs.length, 1);
  pending["/repo/a"]("old data"); await new Promise(setImmediate);
  pending["/repo/c"]("new data"); await jobs[0];
  assert.equal(jobs.length, 1);
  assert.deepEqual(read, ["/repo/a", "/repo/c"]);
  assert.deepEqual([...d.diffs.get("c").rows].map((r) => `${r.kind}${r.text}`), ["@@@ -0,0 +1 @@", "+new data"]);
  d.step(-2, cx); d.step(2, cx);
  assert.equal(jobs.length, 1);
});

test("the diff cache drops the oldest files past its row budget, never the shown one", () => {
  const { d } = diffDialog();
  const big = { rows: Array.from({ length: 20000 }, () => ({ text: "x" })) };
  d.diffs = new Map([["a", big], ["c", big], ["b", big]]);
  d.trim();
  assert.deepEqual([...d.diffs.keys()], ["b"]);
});

test("Open in VS Code opens a folder, or a file as the folder's tab, and says when it cannot", async () => {
  const bench = (codes = {}, apps = "/A/Code.app\n") => {
    const calls = [], notes = [];
    const exec = async (bin, args) => {
      const name = bin.split("/").pop(), code = codes[name] ?? 0;
      calls.push([name, ...args]);
      if (code === "throws") throw new Error(`no ${name}`);
      return { code, stdout: name === "mdfind" ? apps : "", stderr: code ? `${name} failed` : "" };
    };
    return { calls, notes, ...load("../open-vscode.js", "openInVSCode", { exec, notify: (n) => notes.push(plain(n)) }) };
  };
  const app = ["open", "-b", "com.microsoft.VSCode"], lookup = ["mdfind", "kMDItemCFBundleIdentifier == 'com.microsoft.VSCode'"];
  let b = bench();
  await b.openInVSCode("/repo");
  assert.deepEqual(b.calls, [[...app, "/repo"]]);
  b = bench();
  await b.openInVSCode("/repo", "src/a.js");
  assert.deepEqual(b.calls, [["test", "-e", "/repo/src/a.js"], lookup, ["code", "/repo", "/repo/src/a.js"]]);
  assert.deepEqual(b.notes, []);
  b = bench({ test: 1 });
  await b.openInVSCode("/repo", "gone.js");
  assert.deepEqual([b.calls, b.notes], [[["test", "-e", "/repo/gone.js"]], [{ title: "Not in the working tree", body: "gone.js", level: "warning" }]]);
  for (const [codes, apps, asked] of [[{ code: 1 }, undefined, true], [{ code: "throws" }, undefined, true], [{}, "", false], [{ mdfind: 1 }, undefined, false], [{ test: "throws" }, "", false]]) {
    b = bench(codes, apps);
    await b.openInVSCode("/repo", "a.js");
    assert.deepEqual(b.calls.slice(2), [...(asked ? [["code", "/repo", "/repo/a.js"]] : []), [...app, "/repo", "/repo/a.js"]]);
  }
  b = bench({ open: 1 });
  await b.openInVSCode("/repo");
  assert.deepEqual(b.notes, [{ title: "Open in VS Code failed", body: "open failed", level: "error" }]);
});

test("dragging the divider resizes the file list within its limits and saves the width", () => {
  const { d, cx, stored } = diffDialog();
  const stop = { ...cx, stop_propagation() {} };
  const split = d.split;
  split.total = 1000;
  assert.equal(split.clamp(split.width), 280);
  split.start({ click_count: 1, position: { x: 500 } }, stop);
  split.move({ position: { x: 620 } }, cx);
  assert.equal(split.width, 400);
  assert.equal(stored["git-graph.diff-files-width"], undefined);
  split.move({ position: { x: 2000 } }, cx);
  assert.equal(split.width, 700);
  split.move({ position: { x: 0 } }, cx);
  assert.equal(split.width, 160);
  split.move({ position: { x: 600 } }, cx);
  split.end(cx);
  assert.equal(split.drag, null);
  assert.equal(stored["git-graph.diff-files-width"], 380);
  split.move({ position: { x: 900 } }, cx);
  assert.equal(split.width, 380);
});

test("the saved file list width is read on open and a double-click resets it", () => {
  const stored = { "git-graph.diff-files-width": 420 };
  const { d, cx } = diffDialog({ shared: (key) => stored[key], setShared: (key, value) => { stored[key] = value; } });
  assert.equal(d.split.width, 420);
  let redraws = 0;
  d.split.start({ click_count: 2, position: { x: 0 } }, { ...cx, notify: () => redraws++, stop_propagation() {} });
  assert.equal(redraws, 1);
  assert.equal(d.split.width, 280);
  assert.equal(stored["git-graph.diff-files-width"], 280);
  assert.equal(d.split.drag, null);
});

const nodeIds = (d) => descendants(d.render()).map((n) => n.key).filter(Boolean);
const nodeTexts = (d) => descendants(d.render()).flatMap((n) => n.items).filter((x) => typeof x === "string");
const stubButton = (_t, id, text, _primary, action, disabled) => typeof text === "string" ? element().id(id).on_click(action).child(disabled ? `${text} (off)` : text)
  : element().id(id).on_click(action).child(text).child(disabled ? "(off)" : "");
const dialogUi = { div: element, h_flex: element, v_flex: element, image: element, svg: element, Input: { new: element }, v_virtual_list: element, Scrollbar: { vertical: element },
  theme: () => ({}), agentButton: stubButton };

const PUSH = { ctx: { root: "/repo", on: null, current: "feature/x", head: "a" }, enabled: true };

test("the diff dialog's Edit button reads Diff in the Edit view", () => {
  const { d, cx } = diffDialog(dialogUi), label = () => find(d.render(), "git-diff-raw").items[0];
  assert.equal(label(), "Edit");
  d.toggleMode(cx);
  assert.equal(label(), "Diff");
});

test("the diff dialog header has the heading, VS Code and, right of it, Fork, opening the repo root", () => {
  const calls = [];
  const { d } = diffDialog({ ...dialogUi, openInVSCode: (root, file) => calls.push(["vscode", root, file]), openInFork: (root) => calls.push(["fork", root]) });
  const ids = nodeIds(d);
  assert.ok(ids.includes("graph-diff-vscode") && ids.indexOf("graph-diff-vscode") < ids.indexOf("graph-diff-fork"));
  clickId(d, "graph-diff-vscode", {});
  clickId(d, "graph-diff-fork", {});
  assert.deepEqual(calls, [["vscode", "/repo", "b"], ["fork", "/repo"]]);
  assert.ok(!ids.includes("graph-diff-fetch"), "no Fetch icon in the header");
  // REVIEW HEADING: the Review dialog's mode, highlighted, no file name.
  const headed = diffDialog({ ...dialogUi }, { heading: "Diff from feature/x to origin/release" }).d;
  assert.ok(nodeIds(headed).includes("graph-diff-heading"));
  assert.ok(nodeTexts(headed).includes("Diff from feature/x to origin/release") && !nodeTexts(headed).includes("b"), "no file name");
});

function fakeCode(text) {
  const code = { value: () => text, handlers: {}, on: (event, handler) => { code.handlers[event] = handler; }, release() { code.released = true; } };
  return code;
}

function editDialog(env = {}, spec = {}) {
  const disk = { "/repo/b": "x\r\ny" };
  return diffDialog({ ...dialogUi, ...load("git.js", "rawArgs", { exports: {} }), Editor: { new: element }, MAX_EDIT: 400000, newEditor: (text) => fakeCode(text),
    readTextFile: async (path) => disk[path] ?? null, ...env }, spec);
}

const clickId = (d, id, cx) => find(d.render(), id).handlers.on_click({}, cx);

// PUSH RUNNER: the Push runs in the runner copy, so the Review dialog closes while it runs; one
// opened again follows it; a Push no shown dialog follows ends in a macOS notification.
function runnerBench(extra = {}) {
  const execs = [], notes = [], beats = [], spawned = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const env = { ...dialogUi, notify: (n) => notes.push(n.title),
    exec: async (program, args) => { execs.push([program, ...args]); return { code: 0, stdout: "", stderr: "" }; },
    runPush: async (ctx, o) => { o.progress("Generating"); await gate; if (extra.fail) throw new Error(extra.fail); return { root: ctx.root, on: null, branch: "feature/x" }; },
    pipelineFor: async () => ({ message: "Pushed · GitHub Actions" }) };
  const runner = runnerModule(env);
  const timer = { every: (ms, fn) => { const task = { ms, fn, cancel() { this.cancelled = true; } }; beats.push(task); return task; } };
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }), timer };
  cx.spawn = (fn) => spawned.push(fn({ ...cx }));
  const tickAll = () => beats.filter((b) => !b.cancelled).forEach((b) => b.fn(cx));
  return { env, runner, cx, timer, beats, spawned, execs, notes, release, tickAll };
}

test("PUSH RUNNER: the runner runs a queued Push; its end is a notification only when no shown dialog follows it", async () => {
  for (const [follow, told] of [[null, [["Pushed", "feature/x · Pushed · GitHub Actions"]]], [() => false, [["Pushed", "feature/x · Pushed · GitHub Actions"]]], [() => true, []]]) {
    const b = runnerBench(), job = b.runner.makeJob(PUSH.ctx);
    new b.runner.PushRunner().init(b.cx);
    assert.equal(b.runner.queueJob(job), true);
    assert.deepEqual([b.runner.pushJob(PUSH.ctx) === job, job.pinned], [true, false], "the repo's running job; the runner runs it: nothing holds the dialog");
    if (follow) b.runner.watchJob(job, follow);
    b.tickAll();
    assert.equal(job.state.label, "Generating");
    b.release();
    await Promise.all(b.spawned);
    assert.deepEqual([b.runner.pushJob(PUSH.ctx), job.pushed, b.notes], [null, true, ["Pushed"]]);
    assert.deepEqual(b.execs.filter(([program]) => program === "sh").map((x) => x.slice(-2)), told);
  }
});

test("PUSH RUNNER: a runner that goes tells of a failed job no shown dialog follows; a followed one is not told", () => {
  const b = runnerBench(), pr = new b.runner.PushRunner();
  pr.init(b.cx);
  const [alone, shown, ended] = ["/a", "/b", "/c"].map((root) => b.runner.makeJob({ ...PUSH.ctx, root }));
  for (const job of [alone, shown, ended]) assert.equal(b.runner.queueJob(job), true);
  b.runner.watchJob(shown, () => true);
  b.runner.failJob(ended, "ended before");
  pr.close();
  const stopped = "The push runner stopped; check the branch, then push again";
  assert.deepEqual([alone, shown, ended].map((job) => [job.state.busy, job.state.error]), [[false, stopped], [false, stopped], [false, "ended before"]]);
  assert.deepEqual(b.execs.map((x) => x.slice(-2)), [["Push failed", `feature/x: ${stopped}`]]);
  assert.equal(b.runner.queueJob(b.runner.makeJob(PUSH.ctx)), false, "a closed runner takes no job");
});

// PUSH RUNNER: a pinned job its copy drops ends as failed and a late end of it is ignored.
test("PUSH RUNNER: a failed pinned job stays failed", async () => {
  const b = runnerBench();
  const ends = [];
  const job = b.runner.makeJob(PUSH.ctx);
  assert.equal(b.runner.queueJob(job), false, "no runner: pinned");
  b.runner.runJob(job, b.cx, () => ends.push("end"));
  b.runner.failJob(job, "The Review closed during the Push");
  assert.equal(b.runner.pushJob(PUSH.ctx), null, "a failed job is no longer the repo's running job");
  b.release();
  await Promise.all(b.spawned);
  assert.deepEqual(ends, [], "the late end of a failed job is ignored");
  assert.equal(job.pushed, false);
  assert.match(job.state.error, /Review closed/);
});

// REVIEW COMMIT NOTE: runPush lists each commit it makes (sha, branch, subject), also when its push fails after it.
test("REVIEW COMMIT NOTE: runPush records its commit and a finished merge, never a push alone", async (t) => {
  const m = fixture(t);
  m.write("a", "one");
  m.override = async (program, args) => program === "sh" && args.includes("push") ? { code: 1, stdout: "", stderr: "network unavailable" } : null;
  const made = [];
  await assert.rejects(m.push({ made }), /network unavailable/);
  assert.equal(JSON.stringify(made), JSON.stringify([{ sha: m.git("rev-parse", "HEAD"), branch: "feature/test", subject: "✨ feature: add test content" }]));
  m.override = null;
  const retry = [];
  await m.push({ made: retry });
  assert.deepEqual(retry, [], "a push of commits already made records none");
  const merged = fixture(t); await diverge(merged, "same\n", "same\n");
  assert.equal(merging(merged).status, 0);
  const mergeMade = [];
  await merged.push({ made: mergeMade });
  assert.deepEqual(mergeMade.map((c) => [c.sha, c.subject]), [[merged.git("rev-parse", "HEAD"), "🧹 chore: merge other into feature/test"]]);
});

test("REVIEW COMMIT NOTE: a reconcile records its merge commit, not a fast-forward", async (t) => {
  const m = fixture(t); m.write("base", "one"); await m.push();
  const base = m.context().head;
  m.write("remote", "remote\n"); m.git("add", "-A"); m.git("commit", "-m", "remote work"); m.git("push", "origin", "HEAD");
  m.git("reset", "--hard", base);
  m.write("local", "local\n");
  await assert.rejects(m.push(), (error) => error.reconcile === true);
  const made = [];
  await m.push({ reconcile: true, made });
  assert.deepEqual(made.map((c) => [c.sha, c.branch, c.subject]), [[m.git("rev-parse", "HEAD"), "feature/test", "🧹 chore: merge origin into current branch"]]);
  const ff = fixture(t); ff.write("base", "one"); await ff.push();
  const start = ff.context().head;
  ff.write("remote", "remote\n"); ff.git("add", "-A"); ff.git("commit", "-m", "remote work"); ff.git("push", "origin", "HEAD");
  ff.git("reset", "--hard", start);
  const ffMade = [];
  await ff.pushModule.runPush({ ...ff.context(), head: start }, { exec: ff.exec, generate: ff.generate, timer: ff.timer, progress() {}, reconcile: true, made: ffMade });
  assert.deepEqual(ffMade, [], "a fast-forward makes no commit");
});

test("REVIEW COMMIT NOTE: a job that made a commit tells its Review space's Orchestrator, pushed or failed", async () => {
  const SHA = "a".repeat(40), RUN = "https://example.test/actions/runs/1";
  const bench = (opts) => {
    const execs = [], spawned = [];
    const runner = runnerModule({
      exec: async (program, args) => { execs.push([program, ...args]); return { code: 0, stdout: "", stderr: "" }; },
      runPush: async (ctx, o) => {
        if (opts.commit) o.made.push({ sha: SHA, branch: "feature/x", subject: "✨ feature: add x" });
        if (opts.fail) throw new Error("offline");
        return { ...ctx, branch: "feature/x", head: SHA, ...(opts.recut ? { recut: { from: "feature/w", target: "release" } } : {}) };
      },
      pipelineFor: async () => ({ message: "Pushed · GitHub Actions", url: RUN }) });
    const cx = { notify() {}, timer: null };
    cx.spawn = (fn) => spawned.push(fn(cx));
    const job = runner.makeJob({ root: "/repo", on: null, current: "feature/x", head: "b", ...(opts.space ? { space: opts.space } : {}) });
    runner.runJob(job, cx, () => {});
    return Promise.all(spawned).then(() => execs.filter(([program, , verb]) => program === "python3" && verb === "commit-note"));
  };
  const [pushed] = await bench({ commit: true, space: "sp1" });
  assert.deepEqual(pushed.slice(0, 5), ["python3", "/h/bin/review-chat.py", "commit-note", "--space", "sp1"]);
  assert.equal(pushed[5], "--json");
  assert.deepEqual(JSON.parse(pushed[6]), { root: "/repo", commits: [{ sha: SHA, branch: "feature/x", subject: "✨ feature: add x" }], pushed: true, run: RUN, recut: null });
  const [failed] = await bench({ commit: true, space: "sp1", fail: true });
  assert.deepEqual([JSON.parse(failed[6]).pushed, JSON.parse(failed[6]).run], [false, null], "a commit whose push failed still counts");
  const [recut] = await bench({ commit: true, space: "sp1", recut: true });
  assert.deepEqual(JSON.parse(recut[6]).recut, { from: "feature/w", target: "release" });
  assert.deepEqual(await bench({ commit: false, space: "sp1" }), [], "a push with no commit: no note");
  assert.deepEqual(await bench({ commit: true }), [], "a job with no Review space: no note");
});

test("MOD MEMORY GUARD: a Push job holds its own lock until its commit note is sent, and never the repo's", async () => {
  const stored = {}, spawned = [];
  const lock = load("../git-operation.js", "acquireOperation, anyOperationBusy, operationBusy, operationId", { shared: (k) => stored[k], setShared: (k, v) => { stored[k] = v; } });
  let sent;
  const runner = runnerModule({ acquireOperation: lock.acquireOperation, operationId: lock.operationId,
    exec: () => new Promise((resolve) => { sent = () => resolve({ code: 0, stdout: "", stderr: "" }); }),
    runPush: async (ctx, o) => { o.made.push({ sha: "a", branch: "b", subject: "s" }); return ctx; } });
  const cx = { notify() {}, timer: { every: () => ({ cancel() {} }) } };
  cx.spawn = (fn) => spawned.push(fn(cx));
  const job = runner.makeJob({ root: "/repo", on: null, space: "sp1" });
  runner.runJob(job, cx, () => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([job.pushed, job.state.busy], [true, false]);
  assert.equal(lock.anyOperationBusy(Date.now()), true, "the note is still on its way");
  assert.equal(lock.operationBusy(job.ctx), false, "the repo is free for the next action");
  sent();
  await Promise.all(spawned);
  assert.equal(lock.anyOperationBusy(Date.now()), false);
});

test("the file editor takes its language from the file's ending; the caller says read-only and the last options", () => {
  const { newEditor } = load("../code-editor.js", "newEditor", { EditorState: { new: (options) => ({ ...options }) }, theme: () => "dark",
    settings: () => ({ font_family: "Mono" }), syntaxColors: (t) => `colors of ${t}` });
  assert.deepEqual(newEditor("a", "src/app.tsx", true), { language: "js", readonly: true, value: "a", font_family: "Mono", font_size: 12, syntax: "colors of dark" });
  assert.deepEqual(["b.vue", "c.py", "Makefile"].map((path) => newEditor("", path, false).language), ["html", "py", "txt"]);
  const { readonly, font_size, folding } = newEditor("", "note.md", false, { font_size: 14, folding: false });
  assert.deepEqual([readonly, font_size, folding], [false, 14, false]);
});

test("Edit shows the whole file read-only: the working tree's, a deleted file's last version", async () => {
  const base = "1".repeat(40), note = "Read-only · deleted file, last version", opened = [];
  const env = { newEditor: (...args) => { opened.push(args); return fakeCode(args[0]); },
    exec: async (_p, args) => (args[0] !== "show" ? { code: 0, stdout: "@@ -1 +1 @@" } : args[1].startsWith("3") ? { code: 128, stdout: "" } : { code: 0, stdout: `shown ${args[1]}` }) };
  const open = async (spec) => {
    const m = editDialog(env, spec);
    clickId(m.d, "git-diff-raw", m.cx);
    await Promise.all(m.jobs);
    const { code, error } = m.d.raw;
    return [code?.value() ?? error, Boolean(code) && descendants(m.d.render()).some((n) => n.asset === code), nodeTexts(m.d).filter((x) => x.startsWith("Read-only"))];
  };
  const gone = (from) => open({ files: [{ path: "b", status: "D" }], index: 0, base: from });
  assert.deepEqual(await open(), ["x\r\ny", true, []]);
  assert.deepEqual(await gone(null), ["shown HEAD:b", true, [note]]);
  assert.deepEqual(await gone(base), [`shown ${base}:b`, true, [note]]);
  assert.deepEqual(await gone("3".repeat(40)), ["This file is not in this version", false, [note]]);
  assert.deepEqual(opened.map(([, path, readonly, options]) => [path, readonly, { ...options }]), Array(3).fill(["b", true, { soft_wrap: true }]));
});

test("Edit says why it cannot show a file, and reads it again when it opens once more", async () => {
  let text = "a\0b";
  const { d, cx, jobs } = editDialog({ readTextFile: async () => { if (text instanceof Error) throw text; return text; } });
  const shown = async () => { d.toggleMode(cx); d.toggleMode(cx); await Promise.all(jobs); return nodeTexts(d); };
  d.toggleMode(cx);
  assert.ok((await shown()).includes("Binary file"));
  text = null;
  assert.ok((await shown()).includes("This file is not in this version"));
  text = "x".repeat(400001);
  assert.ok((await shown()).includes("Large file (over 400 KB) · open it in VS Code"));
  text = new Error("no access");
  assert.ok((await shown()).includes("Can't open this file: no access"));
  text = "fine";
  await shown();
  assert.equal(d.raw.code.value(), "fine");
});

test("clicking through files in Edit mode keeps one file read in flight and opens only the last", async () => {
  const pending = {}, read = [], opened = [];
  const { d, cx, jobs } = editDialog({ newEditor: (text) => { opened.push(text); return fakeCode(text); },
    readTextFile: (path) => { read.push(path); return new Promise((r) => { pending[path] = r; }); } });
  d.toggleMode(cx);
  d.select(2, cx); d.select(0, cx);
  assert.deepEqual(read, ["/repo/b"]);
  pending["/repo/b"]("old"); await new Promise(setImmediate);
  pending["/repo/a"]("last"); await Promise.all(jobs);
  assert.deepEqual(read, ["/repo/b", "/repo/a"]);
  assert.equal(d.raw.path, "a");
  assert.equal(d.raw.code.value(), "last");
  assert.deepEqual(opened, ["last"]);
});

test("Edit mode leaves the arrows to the editor while it has the keyboard; the next file opens in Edit too", async () => {
  const { d, cx, jobs } = editDialog({ readTextFile: async (path) => path });
  let stopped = 0;
  const kx = { ...cx, stop_propagation() { stopped++; } };
  d.toggleMode(cx);
  await Promise.all(jobs);
  const { code } = d.raw;
  code.handlers.focus();
  d.keyDown({ key: "down" }, kx);
  assert.deepEqual([stopped, d.index], [0, 1]);
  code.handlers.blur();
  d.keyDown({ key: "down" }, kx);
  await Promise.all(jobs);
  assert.deepEqual([stopped, d.index, code.released, d.raw.code.value()], [1, 2, true, "/repo/c"]);
});

test("Diff again takes the keyboard back and loads a diff not seen yet; Edit again keeps the open file", async () => {
  const read = [];
  const { d, cx, jobs } = editDialog({ readTextFile: async (path) => { read.push(path); return path; } });
  let focused = 0;
  await Promise.all(jobs);
  d.toggleMode(cx);
  d.select(2, cx);
  await Promise.all(jobs);
  d.handle = { focus() { focused++; } };
  const { code } = d.raw;
  assert.deepEqual([d.showingRaw(), d.diffs.has("c"), code.value()], [true, false, "/repo/c"]);
  d.toggleMode(cx);
  await Promise.all(jobs);
  assert.deepEqual([d.mode, d.showingRaw(), focused, d.diffs.has("c")], ["diff", false, 1, true]);
  d.toggleMode(cx);
  await Promise.all(jobs);
  assert.deepEqual([d.showingRaw(), d.raw.code === code, read], [true, true, ["/repo/b", "/repo/c"]]);
});

// RESPONSIVE MODES: the panel's ×, the phone toolbar, fitted overlays and the stacked diff dialog.
const modeEnv = (mode, extra = {}) => ({ shared: (key) => (key === "herdr.responsive" ? { mode, short: false, region: "terminal" } : undefined), ...extra });
const graphUi = { div: element, h_flex: element, v_flex: element, image: element, svg: element, available: () => false, icon: (name) => name };

test("a narrow diff dialog stacks the file list under a Files bar; a pick folds it; the footer wraps", () => {
  const { d, cx } = diffDialog({ ...dialogUi });
  d.split.total = 1000;
  let ids = nodeIds(d);
  assert.ok(ids.includes("git-diff-resize") && !ids.includes("git-diff-files-bar"), "the side split stays when wide");
  const wraps = () => find(d.render(), "footer").style.flex_wrap[0];
  assert.equal(wraps(), false);
  d.split.total = 500;
  let nodes = descendants(d.render());
  ids = nodes.map((n) => n.key);
  assert.ok(ids.includes("git-diff-files-bar") && !ids.includes("git-diff-resize"));
  assert.ok(nodes.some((n) => n.items.includes("Files ▾")) && nodes.some((n) => n.items.includes("Loading diff…")));
  assert.equal(wraps(), true, "the footer buttons wrap");
  nodes.find((n) => n.key === "git-diff-files-bar").handlers.on_click({}, cx);
  nodes = descendants(d.render());
  assert.ok(nodes.some((n) => n.items.includes("Files ▴")) && !nodes.some((n) => n.items.includes("Loading diff…")));
  nodes.find((n) => n.handlers.on_item_click).handlers.on_item_click("0:a", cx);
  assert.equal(d.split.listOpen, false);
  assert.equal(d.index, 0);
  d.keyDown({ key: "f", modifiers: { platform: true } }, { ...cx, stop_propagation() {} });
  assert.equal(d.split.listOpen, true, "⌘F opens the list to reach the search");
});

// REVIEW DIALOG (references/panels.md): the space row's Review lists each project's uncommitted files (against HEAD).
test("REVIEW DIALOG: a review base replaces HEAD in the diff, search and raw reads; a bad base is refused", () => {
  const g = load("git.js", "diffArgs, diffAllArgs, rawArgs, reviewFilesArgs, joinFilesZ", { exports: {} });
  const base = "c".repeat(40);
  assert.deepEqual([...g.diffArgs(base, "a")], ["diff", "--no-color", "--no-ext-diff", "--no-textconv", base, "--", "a"]);
  assert.equal(g.diffAllArgs(base, ["a"]).includes(base), true);
  assert.equal(g.diffAllArgs(base, ["a"]).includes("HEAD"), false);
  assert.deepEqual([...g.rawArgs(base, { path: "a", status: "D" })], ["show", `${base}:a`]);
  assert.equal(g.rawArgs(base, { path: "a", status: "M" }), null);
  assert.deepEqual([...g.diffArgs(null, "a")].at(-3), "HEAD");
  assert.throws(() => g.diffArgs("--output=x", "a"), /Invalid commit identity/);
  assert.throws(() => g.reviewFilesArgs("HEAD"), /Invalid commit identity/);
  assert.deepEqual([...g.reviewFilesArgs(base).status], ["-c", "diff.autoRefreshIndex=true", "diff", "-z", "--no-renames", "--no-ext-diff", base, "--name-status"]);
  const z = g.joinFilesZ("M\0a b\0A\0say \"hi\".txt\0D\0tab\tx\0", "1\t2\ta b\0-\t-\tsay \"hi\".txt\0");
  assert.deepEqual(JSON.parse(JSON.stringify(z)), [{ path: "a b", status: "M", add: 1, del: 2, binary: false },
    { path: 'say "hi".txt', status: "A", add: 0, del: 0, binary: true }, { path: "tab\tx", status: "D", add: 0, del: 0 }]);
});

// GIT ACCOUNT OF THE URL: the real helper args of git-operation.js.
const urlUser = () => load("../git-operation.js", "GH_URL_USER", { shared: () => null, setShared() {} }).GH_URL_USER;

function reviewModule(env = {}) {
  const g = load("git.js", "READ, STATUS, parseStatus, joinFilesZ, reviewFilesArgs, objectId", { exports: {} });
  const push = load("push.js", "pendingOrigin, LONG", { ...integration("/w/herdr", {}, "/w/orchestrator"), READ: g.READ, acquireOperation() {} });
  return load("review.js", "reviewFolders, loadProject, pushSpec, reviewProjects, ReviewDialog, reviewMain, reviewOpen, REVIEW, REVIEW_STEP, REVIEW_PUSH, REVIEW_BEAT_MS, REVIEW_FRESH_MS, FETCH", { ...g, ...push, ...integration("/w/herdr", {}, "/w/orchestrator"),
    acquireOperation: () => ({ release() {} }), operationBusy: () => false, GH_URL_USER: urlUser(), image: element,
    div: element, svg: element, v_flex: element, h_flex: element, theme: () => ({}), closeOverlay() {}, props: () => ({}), spaces: () => [], panes: () => [],
    exec: async () => ({ code: 1, stdout: "", stderr: "" }), readTextFile: async () => "{}", DiffDialog: class {},
    runPush: async () => ({ root: "/b", branch: "feature/x" }), pipelineFor: async () => null, generateMessage: async () => "m",
    agentButton: (_t, id, text, _primary, action, disabled) => element().id(id).on_click(disabled ? undefined : action).child(text),
    CHAT_ROOT: "/w/.review-chat", writeTextFile: async () => null, run() {}, spinner: () => element(), notify() {},
    startChat: async () => ({ error: "not stubbed" }), refitReview() {}, dialogRect: () => null,
    SpinPool: class { stop() { this.stopped = true; } }, beginSpinners() {},
    ...(env.runner ?? runnerModule({ runPush: env.runPush ?? (async () => ({ root: "/b", branch: "feature/x" })), pipelineFor: async () => null, notify: env.notify ?? (() => {}) })), ...env });
}

function reviewRepo(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-review-"))); // git prints real paths (/private/var)
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.test" };
  const sh = (cwd, ...args) => { const r = spawnSync("git", args, { cwd, env, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const origin = path.join(temp, "origin"), root = path.join(temp, "repo-1");
  fs.mkdirSync(origin);
  sh(origin, "init", "-q", "-b", "release");
  fs.writeFileSync(path.join(origin, "kept.txt"), "kept\n");
  fs.writeFileSync(path.join(origin, "gone.txt"), "gone\n");
  sh(origin, "add", ".");
  sh(origin, "commit", "-qm", "base");
  sh(temp, "clone", "-q", origin, root);
  sh(root, "switch", "-qc", "feature/x");
  fs.writeFileSync(path.join(root, "committed.txt"), "new\n");
  sh(root, "add", ".");
  sh(root, "commit", "-qm", "work");
  fs.appendFileSync(path.join(origin, "kept.txt"), "target moved\n");
  sh(origin, "commit", "-qam", "target moved");
  sh(root, "fetch", "-q");
  fs.writeFileSync(path.join(root, "kept.txt"), "kept\nedited\n");
  fs.rmSync(path.join(root, "gone.txt"));
  fs.writeFileSync(path.join(root, "untracked.txt"), "u\n");
  fs.writeFileSync(path.join(root, 'say "hi".txt'), "q\n");
  sh(root, "add", "--", 'say "hi".txt');
  const git = async (args, cwd) => { const r = spawnSync("git", args, { cwd, env, encoding: "utf8" }); return { code: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" }; };
  return { root, temp, git, sh };
}

test("REVIEW DIALOG: a project lists its uncommitted files; with none, its branch's diff against origin/<target>", async (t) => {
  const { root, git, sh } = reviewRepo(t);
  const { loadProject } = reviewModule();
  const p = await loadProject(root, null, git);
  assert.equal(p.branch, "feature/x");
  assert.equal(p.mode, "uncommitted");
  assert.equal(p.heading, "Uncommitted changes");
  assert.equal(p.base, sh(root, "rev-parse", "HEAD"));
  // committed.txt (a commit over origin/release) is not listed while files are uncommitted.
  assert.deepEqual(JSON.parse(JSON.stringify(p.files.map((f) => [f.path, f.status, Boolean(f.untracked)]))),
    [["gone.txt", "D", false], ["kept.txt", "M", false], ['say "hi".txt', "A", false], ["untracked.txt", "A", true]]);
  assert.equal(p.files.find((f) => f.path === "kept.txt").add, 1);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "all");
  const clean = await loadProject(root, null, git);
  assert.equal(clean.mode, "branch");
  assert.equal(clean.target, "release");
  assert.equal(clean.heading, "Diff from feature/x to origin/release");
  assert.equal(clean.base, sh(root, "merge-base", "HEAD", "origin/release"));
  assert.notEqual(clean.base, sh(root, "rev-parse", "origin/release")); // the target's later commit is not the branch's change
  assert.deepEqual(JSON.parse(JSON.stringify(clean.files.map((f) => [f.path, f.status]))),
    [["committed.txt", "A"], ["gone.txt", "D"], ["kept.txt", "M"], ['say "hi".txt', "A"], ["untracked.txt", "A"]]);
  assert.equal(clean.push.enabled, true, "commits not on origin: Push on");
  sh(root, "push", "-q", "origin", "feature/x");
  assert.equal((await loadProject(root, null, git)).push.enabled, false, "nothing to push: Push off");
  // A source branch with no origin ref falls back to release; no target at all: nothing listed.
  assert.equal((await loadProject(root, "nope", git)).target, "release");
  sh(root, "remote", "remove", "origin");
  const local = await loadProject(root, null, git);
  assert.equal(local.target, null);
  assert.equal(local.mode, "uncommitted");
  assert.equal(local.files.length, 0);
});

// NO COMMITS YET: a repo with no commit lists every file of its working tree, Push off.
test("REVIEW DIALOG: a repo with no commits lists every file whole; Push off", async (t) => {
  const { temp, git } = reviewRepo(t);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const sh = (cwd, ...args) => { const r = spawnSync("git", args, { cwd, env, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
  const { loadProject } = reviewModule();
  const root = path.join(temp, "unborn");
  fs.mkdirSync(path.join(root, "dir"), { recursive: true });
  sh(root, "init", "-q", "-b", "master");
  const empty = await loadProject(root, null, git);
  assert.equal(empty.error, undefined);
  assert.equal(empty.files.length, 0);
  assert.equal(empty.push.enabled, false);
  for (const f of ["a.txt", "dir/b.txt", "c.txt", "gone.txt"]) fs.writeFileSync(path.join(root, f), `${f}\n`);
  sh(root, "add", "--", "c.txt", "gone.txt");
  fs.rmSync(path.join(root, "gone.txt"));
  sh(root, "remote", "add", "origin", path.join(temp, "origin"));
  const p = await loadProject(root, null, git);
  assert.equal(p.error, undefined);
  assert.equal(p.branch, "master");
  assert.equal(p.head, null);
  assert.equal(p.base, null);
  assert.equal(p.mode, "uncommitted");
  assert.equal(p.heading, "No commits yet");
  assert.deepEqual(JSON.parse(JSON.stringify(p.files.map((f) => [f.path, f.status, f.untracked]))),
    [["a.txt", "A", true], ["c.txt", "A", true], ["dir/b.txt", "A", true]]);
  assert.equal(p.push.ctx.current, "master");
  assert.equal(p.push.enabled, false, "no commit yet: Push off, even with origin and files");
});

// STAT-ONLY REWRITES: a file rewritten with the same content (a sync tool that rewrites
// its skill files) is not listed, even through READ (diff.autoRefreshIndex=false); a mode change still is.
test("REVIEW DIALOG: a file rewritten with the same content is not listed; a mode change is", async (t) => {
  const { root, git, sh } = reviewRepo(t);
  const { READ } = load("git.js", "READ", { exports: {} });
  const read = (args, cwd) => git([...READ, ...args], cwd);
  const { loadProject } = reviewModule();
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "all");
  const kept = path.join(root, "kept.txt"), text = fs.readFileSync(kept, "utf8");
  fs.rmSync(kept);
  fs.writeFileSync(kept, text);
  const later = new Date(Date.now() + 60000);
  fs.utimesSync(kept, later, later);
  fs.chmodSync(path.join(root, "committed.txt"), 0o755);
  const p = await loadProject(root, null, read);
  assert.equal(p.mode, "uncommitted");
  assert.deepEqual(JSON.parse(JSON.stringify(p.files.map((f) => [f.path, f.status]))), [["committed.txt", "M"]]);
  fs.chmodSync(path.join(root, "committed.txt"), 0o644);
  fs.rmSync(kept);
  fs.writeFileSync(kept, text);
  fs.utimesSync(kept, new Date(Date.now() + 120000), new Date(Date.now() + 120000));
  const clean = await loadProject(root, null, read);
  assert.equal(clean.mode, "branch", "only rewrites left: nothing uncommitted");
});

// PUSH (Review): each project tab carries the Push spec, by the Git panel's rule.
test("REVIEW DIALOG: a project carries its Push: on with origin and changes, off without origin or on a detached HEAD", async (t) => {
  const { root, git, sh } = reviewRepo(t);
  const { loadProject } = reviewModule();
  const p = await loadProject(root, "release", git);
  assert.equal(p.source, "release");
  assert.deepEqual(JSON.parse(JSON.stringify(p.push.ctx)), { root, on: null, current: "feature/x", head: p.head });
  assert.equal(p.push.enabled, true);
  sh(root, "switch", "-q", "--detach");
  const detached = await loadProject(root, null, git);
  assert.equal(detached.push.ctx.current, null);
  assert.equal(detached.push.enabled, false);
  sh(root, "switch", "-q", "feature/x");
  sh(root, "remote", "remove", "origin");
  const local = await loadProject(root, null, git);
  assert.equal(local.push.enabled, false, "no origin: Push off, still shown");
});

const plain = (value) => JSON.parse(JSON.stringify(value));
// The real git, but the commands holding one of the given words (their arguments joined) answer after their own number of
// turns, with the given answer when there is one (an Error rejects).
const turns = async (n) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };
const lateGit = (git, rules) => async (args, cwd) => {
  const rule = rules.find((x) => `${args.join(" ")} @${cwd}`.includes(x.words));
  if (!rule) return git(args, cwd);
  await turns(rule.after ?? 0);
  if (rule.answer instanceof Error) throw rule.answer;
  return rule.answer ? { code: 0, stdout: "", stderr: "", ...rule.answer } : git(args, cwd);
};

test("REVIEW DIALOG: a read that fails keeps its message while others still run or fail later", async (t) => {
  const { root, git, sh } = reviewRepo(t);
  const { loadProject, reviewProjects } = reviewModule();
  const lost = [], onLost = (e) => lost.push(String(e));
  process.on("unhandledRejection", onLost);
  t.after(() => process.off("unhandledRejection", onLost));
  const later = [{ words: "remote @", after: 6, answer: new Error("remote timed out") }, { words: "rev-list", after: 7, answer: new Error("count timed out") }];
  const failed = await loadProject(root, "release", lateGit(git, [{ words: "--numstat", answer: { code: 128, stderr: "fatal: bad index\n" } }, ...later]));
  assert.deepEqual(plain(failed), { root, label: "repo-1", branch: "feature/x", head: sh(root, "rev-parse", "HEAD"), base: sh(root, "rev-parse", "HEAD"),
    files: [], more: 0, error: "fatal: bad index", source: "release" });
  const quiet = await loadProject(root, null, lateGit(git, [{ words: "--name-status", after: 2, answer: { code: 1 } }, ...later]));
  assert.equal(quiet.error, "git diff failed");
  const tab = async (rules) => plain(await reviewProjects({ tabs: [] }, [], { folders: [{ path: root }] }, lateGit(git, rules), [], []));
  for (const words of ["--numstat", "--name-status", "status --porcelain", "HEAD^{commit}"])
    assert.deepEqual(await tab([{ words, after: 1, answer: new Error("git timed out") }, ...later]),
      [{ root, label: "repo-1", branch: "", files: [], more: 0, error: "git timed out" }], words);
  const unread = await loadProject(root, null, lateGit(git, [{ words: "status --porcelain", after: 2, answer: { code: 128, stdout: "?? half.txt\0", stderr: "fatal: locked" } }]));
  assert.deepEqual(plain(unread.files.map((f) => f.path)), ["gone.txt", "kept.txt", 'say "hi".txt'], "a status that fails lists no untracked file");
  assert.equal(unread.push.dirty, 0);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "all");
  const base = sh(root, "merge-base", "HEAD", "origin/release");
  const branch = await loadProject(root, null, lateGit(git, [{ words: `${base} --numstat`, answer: { code: 128, stderr: "fatal: no base" } }, ...later]));
  assert.equal(branch.error, "fatal: no base");
  assert.equal(branch.target, "release");
  assert.equal(branch.base, sh(root, "rev-parse", "HEAD"));
  await turns(12);
  assert.deepEqual(lost, []);
});

test("REVIEW DIALOG: the reads of a project that need nothing of each other run side by side, each once", async (t) => {
  const { root, git, sh } = reviewRepo(t);
  const { loadProject } = reviewModule();
  const counted = async () => {
    const calls = [];
    let now = 0, most = 0;
    await loadProject(root, "release", async (args, cwd) => {
      calls.push(args.join(" "));
      most = Math.max(most, ++now);
      await turns(1);
      now--;
      return git(args, cwd);
    });
    assert.equal(new Set(calls).size, calls.length);
    return [calls.length, most];
  };
  assert.deepEqual(await counted(), [7, 5]);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "all");
  assert.deepEqual(await counted(), [10, 5]);
});

test("REVIEW DIALOG: the files show with Push off when its reads fail; a repo with no commits and no status keeps its message", async (t) => {
  const { root, temp, git, sh } = reviewRepo(t);
  const { loadProject } = reviewModule();
  for (const answer of [new Error("remote timed out"), { code: 128 }]) {
    const p = await loadProject(root, null, lateGit(git, [{ words: "remote @", after: 3, answer }]));
    assert.equal(p.files.length, 4);
    assert.equal(p.push.enabled, false);
    assert.deepEqual([p.push.ctx.root, p.push.ctx.on, p.push.ctx.current, p.push.ctx.head], [root, null, "feature/x", p.head]);
  }
  assert.equal((await loadProject(root, null, lateGit(git, [{ words: "rev-list", answer: new Error("count timed out") }]))).push.enabled, true, "changed files are enough");
  const unborn = path.join(temp, "unborn");
  fs.mkdirSync(unborn);
  sh(unborn, "init", "-q", "-b", "master");
  fs.writeFileSync(path.join(unborn, "a.txt"), "a\n");
  const none = await loadProject(unborn, null, lateGit(git, [{ words: "status --porcelain", after: 2, answer: { code: 128, stderr: "fatal: locked" } }]));
  assert.deepEqual(plain(none), { root: unborn, label: "unborn", branch: "master", head: null, files: [], more: 0, error: "No commits yet", source: null });
  const off = await loadProject(unborn, null, lateGit(git, [{ words: "remote @", after: 3, answer: new Error("remote timed out") }]));
  assert.deepEqual(plain(off.files.map((f) => f.path)), ["a.txt"]);
  assert.deepEqual([off.push.enabled, off.push.ctx.current, off.push.ctx.head], [false, "master", null]);
});

test("REVIEW DIALOG: a clean branch compares with the first of its targets origin has; one with no common commit lists nothing", async (t) => {
  const { root, temp, git, sh } = reviewRepo(t);
  const { loadProject } = reviewModule();
  const origin = path.join(temp, "origin");
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "all");
  sh(origin, "branch", "topic", "release~1");
  sh(origin, "branch", "main", "release");
  sh(origin, "switch", "-q", "--orphan", "other");
  sh(origin, "commit", "-q", "--allow-empty", "-m", "own history");
  sh(root, "fetch", "-q");
  const read = async (source) => { const p = await loadProject(root, source, git); return [p.mode, p.target, p.heading, p.files.length, p.error, p.base === p.head]; };
  const base = "Diff from feature/x to origin/";
  assert.deepEqual(await read("topic"), ["branch", "topic", `${base}topic`, 5, undefined, false]);
  for (const source of [null, "gone", "-x", "a..b", "a b"]) assert.deepEqual(await read(source), ["branch", "release", `${base}release`, 5, undefined, false], String(source));
  assert.deepEqual(await read("other"), ["uncommitted", "other", "Uncommitted changes", 0, undefined, true], "no common commit: nothing listed, no other target tried");
  sh(root, "switch", "-q", "--detach");
  assert.deepEqual((await read(null))[2], `Diff from ${sh(root, "rev-parse", "HEAD").slice(0, 8)} to origin/release`);
  sh(root, "update-ref", "-d", "refs/remotes/origin/release");
  assert.deepEqual((await read(null))[1], "main");
  sh(root, "update-ref", "-d", "refs/remotes/origin/main");
  assert.deepEqual(await read(null), ["uncommitted", null, "Uncommitted changes", 0, undefined, true]);
});

test("REVIEW DIALOG: a space's projects come from its space-info folders and its terminals, once per repo, no Orchestrator folder outside an Orchestrator space", async (t) => {
  const { root, temp, git } = reviewRepo(t);
  const { reviewFolders, reviewProjects } = reviewModule();
  fs.mkdirSync(path.join(root, "sub"));
  const orc = path.join(temp, "orchestrator");
  fs.mkdirSync(orc);
  spawnSync("git", ["init", "-q"], { cwd: orc });
  const space = { id: "s1", name: "[acme1] x", tabs: [{ id: "t1" }, { id: "t2" }] };
  const ps = [{ tab: "t1", cwd: path.join(root, "sub") }, { tab: "t2", cwd: orc }, { tab: "other", cwd: "/elsewhere" }];
  const info = { folders: [{ path: `${root}/`, target: "release" }, { path: "relative" }] };
  const { folders, sources } = reviewFolders(space, ps, info);
  assert.deepEqual([...folders], [root, path.join(root, "sub"), orc]);
  assert.equal(sources.get(root), "release");
  assert.deepEqual([...reviewFolders(space, ps, null).folders], [path.join(root, "sub"), orc]);
  const projects = await reviewProjects(space, ps, info, git, orc, ["orchestrator"]);
  assert.deepEqual(JSON.parse(JSON.stringify(projects.map((p) => p.label))), ["repo-1"]);
  const own = await reviewProjects({ ...space, name: "Orchestrator" }, ps, null, git, orc, ["orchestrator"]);
  assert.deepEqual(JSON.parse(JSON.stringify(own.map((p) => p.label).sort())), ["orchestrator", "repo-1"]);
  const none = await reviewProjects({ ...space, name: "work" }, ps, null, git, [], []);
  assert.deepEqual(JSON.parse(JSON.stringify(none.map((p) => p.label).sort())), ["orchestrator", "repo-1"]);
});

test("REVIEW DIALOG: the tabs keep the order of the folders, whichever answers first; a folder git cannot read is left out", async (t) => {
  const { root, temp, git, sh } = reviewRepo(t);
  const { reviewProjects } = reviewModule();
  const second = path.join(temp, "repo-2"), space = { id: "s1", name: "work", tabs: [{ id: "t1" }] };
  sh(temp, "clone", "-q", path.join(temp, "origin"), second);
  for (const dir of ["a", "b"]) fs.mkdirSync(path.join(root, dir));
  const tabs = async (folders, rules, homes = []) => {
    const at = (x) => path.join(temp, x);
    const info = { folders: folders.map(([x, target]) => ({ path: at(x), ...(target ? { target } : {}) })) };
    const found = await reviewProjects(space, [{ tab: "t1", cwd: at("repo-2") }], info, lateGit(git, rules.map((r) => ({ ...r, words: `--show-toplevel @${at(r.at)}` }))), homes.map(at), []);
    return plain(found.map((p) => [p.label, p.source]));
  };
  assert.deepEqual(await tabs([["repo-1/a", "release"], ["repo-1/b", "main"]], [{ at: "repo-1/a", after: 5 }, { at: "repo-1/b", after: 2 }]), [["repo-1", "release"], ["repo-2", null]]);
  assert.deepEqual(await tabs([["repo-1/a", "release"], ["repo-2", "main"], ["repo-1", "other"]], [{ at: "repo-2", after: 4 }]), [["repo-1", "other"], ["repo-2", "main"]]);
  assert.deepEqual(await tabs([["repo-1/b", "release"], ["repo-1/a", "main"]], [{ at: "repo-1/b", after: 1, answer: new Error("cannot start git") }]), [["repo-1", "main"], ["repo-2", null]]);
  assert.deepEqual(await tabs([["origin/none"], ["repo-1/a", "x"]], [{ at: "repo-1/a", after: 3 }], ["repo-1"]), [["repo-2", null]], "the Orchestrator folder has no tab here");
});

// The real diff views in the real Review, driven through the handlers it draws: a tab with three files, one with one file and
// one with none. press: the key goes to the shown view first (from "strip": not), then to the Review, until one stops it.
function drawnReview(env = {}, { panel = false } = {}) {
  const store = {}, closed = [], id = "a".repeat(40), jobs = [];
  const ui = { ...dialogUi, Editor: { new: element }, shared: (key) => store[key] ?? null, setShared: (key, value) => { store[key] = value; },
    props: () => (panel ? { view: "panel" } : { space: "s1", overlay: "ov" }), spaces: () => [{ id: "s1", name: "work", tabs: [], active: true }],
    layout: () => ({ id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", active: "review" }] }] }),
    ...env, closeOverlay: (overlay) => closed.push(overlay) };
  const { DiffDialog, runner } = dialogModule(ui), { ReviewDialog } = reviewModule({ ...ui, DiffDialog, runner });
  const d = new ReviewDialog();
  const cx = { notify() {}, focus_handle: () => ({ focus() {}, is_focused: () => false }), write_to_clipboard() {},
    timer: { every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) } };
  cx.spawn = (fn) => jobs.push(fn({ ...cx, sleep: async () => {} }));
  d.init(cx);
  d.gen++;
  d.projects = [["one", ["a", "b", "c"]], ["two", ["z"]], ["three", []]].map(([label, files]) => ({ root: `/${label}`, label, head: id, base: id, branch: "feature/x",
    mode: "uncommitted", target: null, heading: "Uncommitted changes", more: 0, files: files.map((file) => ({ path: file, status: "M", add: 1, del: 0 })),
    push: { ctx: { root: `/${label}`, on: null, current: "feature/x", head: id }, dirty: files.length, enabled: true } }));
  d.state = "ready";
  d.show(0, cx);
  const press = (key, from = "view", modifiers = {}) => {
    let stopped = false;
    const tree = d.render(cx), kx = { ...cx, stop_propagation: () => { stopped = true; } };
    for (const at of from === "strip" ? ["git-graph-review"] : ["git-graph-diff", "git-graph-review"]) if (!stopped) find(tree, at).handlers.on_key_down({ key, modifiers }, kx);
    return stopped;
  };
  return { d, cx, jobs, closed, store, press, view: () => d.views.get(d.at),
    beside: () => find(d.render(cx), "git-graph-review").handlers.on_mouse_down_out({}, cx), click: (at) => find(d.render(cx), at).handlers.on_click({}, cx) };
}

test("REVIEW DIALOG: Esc clears the file filter, then closes the dialog once; a press beside closes it; the other keys act once", () => {
  for (const from of ["view", "strip"]) {
    const r = drawnReview();
    r.view().search.type("b", r.cx);
    assert.deepEqual([r.press("escape", from), r.view().query, r.closed.length], [true, "", 0], "the filter first");
    assert.deepEqual([r.press("down", from), r.view().index], [true, 2]);
    assert.deepEqual([r.press("up", from), r.view().index], [true, 1]);
    assert.deepEqual([r.press("x", from), r.press("c", from, { platform: true })], [false, false], "not its keys, nothing selected");
    r.view().raw = { path: "b", file: r.view().files[1], code: fakeCode("b"), focused: true };
    r.view().mode = "raw";
    assert.deepEqual([r.press("down", from), r.view().index], [false, 1], "the editor keeps its keys");
    assert.deepEqual([r.press("escape", from), r.closed], [true, ["ov"]], "Esc closes, also from the editor");
    assert.deepEqual([r.press("]", from, { control: true }), r.d.at], [true, 1]);
    r.beside();
    assert.deepEqual(r.closed, ["ov", "ov"]);
  }
  const r = drawnReview();
  r.d.show(2, r.cx);
  assert.deepEqual([r.press("escape", "strip"), r.press("down", "strip"), r.closed], [true, false, ["ov"]], "a tab with no files");
  r.beside();
  assert.equal(r.closed.length, 2);
  r.d.close();
  r.beside();
  assert.equal(r.closed.length, 2, "closed already");
});

test("PANEL VIEWS: Esc in the contained Review clears the filter, closes nothing and goes no further", () => {
  for (const from of ["view", "strip"]) {
    const r = drawnReview({}, { panel: true });
    r.view().search.type("b", r.cx);
    assert.deepEqual([r.press("escape", from), r.view().query], [true, ""]);
    assert.equal(r.press("escape", from), true);
    assert.deepEqual(r.closed, []);
    assert.equal(find(r.d.render(r.cx), "git-graph-review").handlers.on_mouse_down_out, undefined);
  }
});

test("REVIEW DIALOG: one diff dialog per project tab, Ctrl+] / [ switch, other keys go to the shown tab, the outside press closes", async () => {
  const made = [], closed = [];
  class DiffDialog {
    init(_cx, spec) { this.spec = spec; this.handle = { focus() {} }; made.push(this); }
    keyDown(e) { (this.keys ??= []).push(e.key); }
    close() { closed.push(this.spec.root); }
    render() { return element(); }
  }
  const files = [{ path: "a", status: "M", add: 1, del: 0 }];
  const store = {};
  const { ReviewDialog } = reviewModule({ DiffDialog, props: () => ({ space: "s1", overlay: "ov" }),
    spaces: () => [{ id: "s1", name: "work", tabs: [] }], closeOverlay: (id) => closed.push(`overlay:${id}`),
    shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; } });
  const d = new ReviewDialog(), jobs = [];
  const cx = { notify() {}, stop_propagation() {}, focus_handle: () => ({ focus() {} }), spawn: (fn) => jobs.push(fn), timer: { every() {} } };
  d.init(cx);
  assert.equal(d.state, "loading");
  d.projects = [{ root: "/a", label: "a", files: [], more: 0, target: "release" }, { root: "/b", label: "b", head: "h", base: "c".repeat(40), files, more: 0 }];
  d.state = "ready";
  d.show(1, cx);
  assert.equal(made.length, 1);
  assert.equal(made[0].spec.base, "c".repeat(40));
  d.keyDown({ key: "]", modifiers: { platform: true, shift: true } }, cx); // Herdr's global tab.next: not the dialog's
  assert.equal(d.at, 1);
  assert.equal(made[0].spec.key, "p1-");
  d.keyDown({ key: "down", modifiers: {} }, cx); // a key with the focus on the tab strip goes to the shown dialog
  assert.deepEqual(made[0].keys, ["]", "down"]);
  d.keyDown({ key: "]", modifiers: { control: true } }, cx);
  assert.equal(d.at, 0); // wraps; the empty project makes no dialog
  assert.equal(made.length, 1);
  d.outside();
  assert.deepEqual(closed, ["overlay:ov"]);
  d.keyDown({ key: "[", modifiers: { control: true } }, cx);
  assert.equal(d.at, 1);
  d.outside();
  d.close();
  assert.deepEqual(closed, ["overlay:ov", "overlay:ov", "/b"]);
});

// The footer of both kinds of tab in the real Review: "files" (uncommitted files, so a diff view) and "empty" (none), each with a
// commit to push. The clock moves by pass(ms); a fetch (net) and a Push (pushes) run until the test ends them. foot(): the shown
// tab's footer as text: "! error", then its buttons, "(…)" one that is off, "*" one with a spinner.
const KINDS = ["files", "empty"];
const flush = () => turns(12);
function footerBench({ runner: running = true } = {}) {
  const b = { store: {}, clock: { now: 1_000_000_000 }, net: [], pushes: [], told: [], runs: [], reads: [], closed: [], hidden: false, space: "s1",
    repos: Object.fromEntries(KINDS.map((kind) => [`/${kind}`, { head: "a".repeat(40), files: kind === "files" ? ["a", "b"] : [], ahead: 1 }])) };
  const beats = [], ok = (stdout) => ({ code: 0, stdout, stderr: "" });
  const time = { Date: { now: () => b.clock.now }, shared: (key) => b.store[key] ?? null, setShared: (key, value) => { b.store[key] = value; } };
  const git = (args, root) => {
    const repo = b.repos[root], has = (word) => args.includes(word), each = (line) => ok(repo.files.map(line).join(""));
    if (has("--show-toplevel")) return ok(`${root}\n`);
    if (has("--abbrev-ref")) { b.reads.push(root); return repo.broken ? { code: 128, stdout: "", stderr: "" } : ok(`${repo.head}\nfeature/x\n`); }
    if (has("symbolic-ref")) return ok(`${repo.branch ?? "feature/x"}\n`);
    if (has("status")) return repo.broken ? { code: 128, stdout: "", stderr: "" } : each((f) => ` M ${f}\0`);
    if (has("--name-status")) return each((f) => `M\0${f}\0`);
    if (has("--numstat")) return each((f) => `1\t0\t${f}\0`);
    if (has("remote")) return ok("origin\n");
    if (has("rev-list")) return ok(`${repo.ahead}\n`);
    if (has("merge-base")) return { code: 128, stdout: "", stderr: "" };
    return ok(has("HEAD") ? `${repo.head}\n` : "@@ -1 +1 @@\n");
  };
  const lock = load("../git-operation.js", "operationId, operationBusy, acquireOperation", time);
  const env = { ...dialogUi, ...load("agent-button.js", "agentButton", { h_flex: element }), theme: () => ({ solid: "solid" }), ...time, ...lock, Editor: { new: element }, props: () => b.props,
    spaces: () => ["s1", "s2"].map((id) => ({ id, name: id, tabs: id === "s1" ? [{ id: "t1" }] : [], active: id === b.space })), panes: () => KINDS.map((kind) => ({ tab: "t1", cwd: `/${kind}` })),
    layout: () => ({ id: "root", children: [{ id: "panel", hidden: b.hidden, children: [{ id: "panel-body", active: "review" }] }] }),
    closeOverlay: (id) => b.closed.push(id), run: (name) => b.runs.push(name),
    exec: async (program, args, { cwd } = {}) => {
      if (program === "git") { await b.repos[cwd].gate; return git(args, cwd); }
      if (program === "env") return new Promise((resolve) => b.net.push({ root: cwd, end: (error = "") => { resolve({ code: error ? 128 : 0, stdout: "", stderr: error }); return flush(); } }));
      b.told.push(args.slice(-2));
      return ok("");
    },
    runPush: (ctx, { timer, reconcile, progress, made }) => new Promise((resolve, reject) => {
      const held = lock.acquireOperation(ctx, timer), end = (fn, value) => { held.release(); fn(value); return b.pass(120); };
      b.pushes.push({ ctx: plain(ctx), reconcile, made, step: progress, done: () => end(resolve, { root: ctx.root, on: null, branch: "feature/x" }),
        fail: (message, more) => end(reject, Object.assign(new Error(message), more)) });
    }) };
  const { DiffDialog, runner } = dialogModule(env), { ReviewDialog } = reviewModule({ ...env, DiffDialog, runner });
  const context = (copy) => {
    const at = (ms, fn, every) => { const beat = { ms, fn, every, copy, at: b.clock.now + ms, cancel() { beats.splice(beats.indexOf(beat), 1); } }; beats.push(beat); return beat; };
    const cx = { notify() { copy.redraws++; }, stop_propagation() {}, focus_handle: () => ({ focus() {}, is_focused: () => false }),
      timer: { every: (ms, fn) => at(ms, () => fn(cx), true), after: (ms, fn) => at(ms, () => fn(cx)) }, spawn: (fn) => { fn({ ...cx, sleep: async () => {} }); } };
    return cx;
  };
  b.pass = async (ms) => {
    for (const until = b.clock.now + ms;;) {
      const beat = beats.filter((x) => !x.copy.gone && x.at <= until).sort((x, y) => x.at - y.at)[0];
      b.clock.now = beat ? beat.at : until;
      if (!beat) return flush();
      if (beat.every) beat.at += beat.ms; else beat.cancel();
      beat.fn();
      await turns(1);
    }
  };
  b.lock = (kind, ms) => { b.store["herdr-git.busy"] = { ...b.store["herdr-git.busy"], [lock.operationId({ root: `/${kind}` })]: { token: "other", expiresAt: b.clock.now + ms } }; };
  b.watchers = (kind) => runner.pushJob({ root: `/${kind}`, on: null }).watchers.size;
  b.press = () => { b.store["git-graph.review-push"] = { at: b.clock.now }; return b.pass(120); };
  b.hold = (kind) => { let free; b.repos[`/${kind}`].gate = new Promise((resolve) => { free = resolve; }); return () => { free(); return flush(); }; };
  b.open = async (kind, { panel = false, parts = false, settled = true } = {}) => {
    b.props = { ...(panel ? { view: "panel" } : { space: "s1", overlay: "ov", parts }), carry: { root: `/${kind}` } };
    const d = new ReviewDialog(), r = { d, at: KINDS.indexOf(kind), redraws: 0, edit: kind === "files" ? "Edit | " : "" }, cx = context(r);
    d.init(cx);
    await flush();
    if (settled) for (const fetch of b.net.splice(0)) await fetch.end();
    const row = () => find(parts ? d.footPart({}) : d.render(cx), "review-footer");
    const label = (n) => (typeof n.items[0] === "string" ? n.items[0] : `*${n.items[0].items.find((x) => typeof x === "string")}`);
    const part = (name) => row().items.find((n) => n.key === (name === "raw" ? "git-diff-raw" : `review-${name}`));
    return Object.assign(r, { row, cx, part, tip: (name) => part(name).style.tooltip[0], show: (to) => d.show(KINDS.indexOf(to), cx),
      foot: () => row().items.map((n) => (n.key === "review-error" ? `! ${label(n)}` : n.handlers.on_click ? label(n) : `(${label(n)})`)).join(" | "),
      click: (name) => part(name).handlers.on_click({}, parts ? {} : cx), close: () => { d.close(); r.gone = true; },
      leave: () => { const { on_key_down: key, on_mouse_down_out: beside } = find(d.render(cx), "git-graph-review").handlers; key({ key: "escape", modifiers: {} }, cx); beside?.({}, cx); } });
  };
  if (running) new runner.PushRunner().init(context({}));
  return b;
}

test("REVIEW FOOTER: Fetch shows its run; a failure stays at the left and in its tooltip until the next Fetch", async () => {
  for (const kind of KINDS) {
    const b = footerBench(), r = await b.open(kind, { settled: false }), busy = `${r.edit}(*Fetching) | (*Working)`, free = `${r.edit}Fetch | Push`;
    assert.equal(r.foot(), busy, "the fetch on open");
    for (const fetch of b.net.splice(0)) await fetch.end();
    assert.equal(r.foot(), free);
    assert.deepEqual([r.tip("fetch"), r.tip("push")], ["Fetch origin for this project", "Stage all changes, generate a message, commit, and push to origin"]);
    r.click("fetch");
    assert.equal(r.foot(), busy);
    const read = b.hold(kind);
    await b.net.shift().end();
    assert.equal(r.foot(), busy, "the project is read again");
    await read();
    assert.equal(r.foot(), free);
    r.click("fetch");
    await b.net.shift().end("warning: x\nfatal: no network\n");
    assert.deepEqual([r.foot(), r.tip("error"), r.tip("fetch")], [`! fatal: no network | ${free}`, "fatal: no network", "Fetch failed: fatal: no network"]);
    r.click("fetch");
    assert.equal(r.foot(), busy, "the next Fetch takes the failure away");
  }
});

test("REVIEW FOOTER: another Git action's lock shows Working and refuses a Fetch; a lease that ran out redraws the footer", async () => {
  for (const kind of KINDS) {
    const b = footerBench(), r = await b.open(kind), refused = "! A Git action is already running for this repository";
    b.lock(kind, 12000);
    assert.equal(r.foot(), `${r.edit}Fetch | (*Working)`);
    r.click("fetch");
    assert.deepEqual([b.net.length, r.foot()], [0, `${refused} | ${r.edit}Fetch | (*Working)`]);
    const drawn = r.redraws;
    await b.pass(11000);
    assert.equal(r.redraws, drawn, "still locked");
    await b.pass(6000);
    assert.equal(r.redraws - drawn, 1);
    assert.equal(r.foot(), `${refused} | ${r.edit}Fetch | Push`);
    await b.pass(20000);
    assert.equal(r.redraws - drawn, 1, "once");
  }
});

test("REVIEW FOOTER: with both errors a tab with files shows the Push's, one without the Fetch's", async () => {
  for (const kind of KINDS) {
    const b = footerBench(), r = await b.open(kind);
    r.click("push");
    await b.pass(120);
    await b.pushes.shift().fail("offline");
    r.click("fetch");
    assert.equal(r.foot(), `! offline | ${r.edit}(*Fetching) | (*Working)`);
    await b.net.shift().end("no network");
    assert.equal(r.foot(), `! ${kind === "files" ? "offline" : "no network"} | ${r.edit}Fetch | Push`);
    assert.equal(r.tip("error"), kind === "files" ? "offline" : "no network");
  }
});

test("REVIEW FOOTER: a refused Push offers Merge origin and push from its own context; the next Push starts from the new commit", async () => {
  for (const kind of KINDS) {
    const b = footerBench(), r = await b.open(kind), head = "c".repeat(40);
    const first = { root: `/${kind}`, on: null, current: "feature/x", head: "a".repeat(40), space: "s1" }, refused = { ...first, branch: "feature/x", origin: "o1", space: "s2" };
    r.click("push");
    await b.pass(120);
    assert.deepEqual([b.pushes[0].ctx, b.pushes[0].reconcile], [first, false]);
    await b.pushes.shift().fail("rejected: fetch first", { reconcile: true, context: refused });
    assert.equal(r.foot(), `! rejected: fetch first | ${r.edit}Fetch | Merge origin and push`);
    assert.equal(r.tip("push"), "origin moved: merge origin into this branch, then push");
    b.lock(kind, 1000);
    assert.deepEqual([r.foot(), r.tip("push")], [`! rejected: fetch first | ${r.edit}Fetch | (*Working)`, "Stage all changes, generate a message, commit, and push to origin"]);
    await b.pass(1000);
    r.click("push");
    await b.pass(120);
    assert.deepEqual([b.pushes[0].ctx, b.pushes[0].reconcile, r.foot()], [refused, true, `${r.edit}(Fetch) | (*Checking)`]);
    b.repos[`/${kind}`].head = head;
    await b.pushes.shift().fail("offline");
    assert.equal(r.foot(), `! offline | ${r.edit}Fetch | Push`);
    r.click("push");
    await b.pass(120);
    assert.deepEqual([b.pushes[0].ctx, b.pushes[0].reconcile], [{ ...refused, head, space: "s1" }, false]);
  }
});

test("REVIEW FOOTER: the next Push starts from what the failed one left: its commit, or the branch of a recut", async () => {
  for (const kind of KINDS) {
    const b = footerBench(), r = await b.open(kind), ctx = { root: `/${kind}`, on: null, current: "feature/x", head: "a".repeat(40), space: "s1" };
    const push = async () => { r.click("push"); await b.pass(120); return b.pushes.at(-1); };
    const left = (job, head, branch) => { job.made.push({ sha: head, branch, subject: "s" }); Object.assign(b.repos[`/${kind}`], { head, branch }); };
    const plainPush = await push();
    left(plainPush, "b".repeat(40), "feature/x");
    b.repos[`/${kind}`].branch = "feature/y";
    await plainPush.fail("offline");
    const refused = await push();
    assert.deepEqual([refused.ctx, refused.reconcile], [{ ...ctx, head: "b".repeat(40), current: "feature/y" }, false], `${kind}: the commit`);
    await refused.fail("rejected: fetch first", { reconcile: true, context: { ...refused.ctx, branch: "feature/y", origin: "o1" } });
    const merge = await push();
    left(merge, "c".repeat(40), "feature/y");
    left(merge, "d".repeat(40), "feature/y-v2");
    await merge.fail("Recut to feature/y-v2 (GH013), but its push failed: offline");
    assert.equal(r.foot(), `! Recut to feature/y-v2 (GH013), but its push failed: offline | ${r.edit}Fetch | Push`);
    const next = await push();
    assert.deepEqual([next.ctx.branch ?? next.ctx.current, next.ctx.current, next.ctx.head, next.reconcile], ["feature/y-v2", "feature/y-v2", "d".repeat(40), false], `${kind}: the recut`);
  }
});

test("REVIEW FOOTER: Cmd+Shift+P pushes the shown tab once; it waits for a Fetch, a re-read and a lock; a tab change, 65 s or a running Push drops it", async () => {
  for (const kind of KINDS) {
    const b = footerBench(), other = KINDS.find((x) => x !== kind);
    await b.press();
    const r = await b.open(kind);
    const pushed = (why, roots = []) => assert.deepEqual(b.pushes.map((push) => push.ctx.root), roots, `${kind}: ${why}`);
    await b.pass(120);
    pushed("a press before the open");
    await b.press();
    pushed("one press", [`/${kind}`]);
    await b.press();
    await b.pushes.shift().fail("offline");
    pushed("pressed during the Push");
    const read = b.hold(kind);
    r.click("fetch");
    await b.press();
    pushed("the Fetch runs");
    await b.net.shift().end();
    await b.pass(120);
    pushed("the project is read");
    await read();
    await b.pass(120);
    pushed("read", [`/${kind}`]);
    await b.pushes.shift().fail("offline");
    b.lock(kind, 3000);
    await b.press();
    pushed("locked");
    await b.pass(3000);
    pushed("the lock ended", [`/${kind}`]);
    await b.pushes.shift().fail("offline");
    for (const drop of [async () => { r.show(other); await b.pass(120); r.show(kind); }, () => b.pass(66000)]) {
      r.click("fetch");
      await b.press();
      await drop();
      await b.net.shift().end();
      await b.pass(120);
      pushed("dropped");
    }
  }
});

test("REVIEW FOOTER: the buttons wrap in a narrow view with files; the dialog's foot part and a tab without files keep one row", async () => {
  for (const [spec, width, shape] of [[{}, 1000, 48], [{}, 500, "wraps"], [{ panel: true }, 1000, 48], [{ panel: true }, 500, "wraps"], [{ parts: true }, 500, 48]]) {
    const r = await footerBench().open("files", spec), drawn = () => { const { h, flex_wrap: wraps } = r.row().style; return wraps ? "wraps" : h[0]; };
    r.d.views.get(0).split.total = width;
    assert.equal(drawn(), shape);
    r.show("empty");
    assert.equal(drawn(), 48);
  }
});

test("REVIEW FOOTER: a Push another copy started shows its steps in a tab with files and locks one without; the first is read again at its end", async () => {
  for (const kind of KINDS) for (const runner of [true, false]) {
    const b = footerBench({ runner }), files = kind === "files", contained = await b.open(kind, { panel: true }), late = await b.open("empty"), r = await b.open(kind);
    assert.equal(contained.foot(), `${r.edit}Chat | Fetch | Push`);
    const drawn = contained.redraws;
    r.click("push");
    await b.pass(120);
    assert.equal(contained.redraws - drawn, files ? 1 : 0);
    b.pushes[0].step("Committing");
    await b.pass(120);
    assert.equal(r.foot(), `${r.edit}(Fetch) | (*Committing)`);
    assert.equal(contained.foot(), files ? "Edit | Chat | (Fetch) | (*Committing)" : "Chat | Fetch | (*Working)");
    late.show(kind);
    assert.equal(late.foot(), files ? "Edit | (Fetch) | (*Committing)" : "Fetch | (*Working)", "a tab first shown during the Push");
    Object.assign(b.repos[`/${kind}`], { head: "b".repeat(40), files: [], ahead: 0 });
    await b.pushes.shift().done();
    assert.deepEqual([r, contained, late].map((x) => x.foot()), ["Fetch | (Push)", `Chat | Fetch | ${files ? "(Push)" : "Push"}`, `Fetch | ${files ? "(Push)" : "Push"}`]);
  }
});

test("REVIEW FOOTER: a re-read waits for the running Push; a failed Push drops it and keeps the error, a pushed project is read again once", async () => {
  for (const kind of KINDS) for (const runner of [true, false]) {
    const b = footerBench({ runner }), r = await b.open(kind), root = `/${kind}`, project = r.d.projects[r.at];
    const start = async () => {
      r.click("push");
      await b.pass(120);
      b.reads.length = 0;
      r.d.reload(r.at, r.cx);
      await b.pass(120);
      assert.deepEqual(b.reads, [], "held");
    };
    await start();
    await b.pushes.shift().fail("offline");
    assert.deepEqual([b.reads, r.d.projects[r.at] === project, r.foot()], [[], true, `! offline | ${r.edit}Fetch | Push`]);
    await start();
    Object.assign(b.repos[root], { head: "b".repeat(40), files: [], ahead: 0 });
    const read = b.hold(kind);
    await b.pushes.shift().done();
    assert.equal(r.foot(), `${r.edit}(*Fetching) | (*Working)`);
    await read();
    await b.pass(120);
    assert.deepEqual([b.reads, r.foot(), r.tip("push")], [[root], "Fetch | (Push)", "Stage all changes, generate a message, commit, and push to origin"]);
  }
});

test("REVIEW FOOTER: each tab's footer shows and starts its own project's Push and Fetch", async () => {
  const b = footerBench();
  b.repos["/empty"].files = ["z"];
  const r = await b.open("empty");
  r.click("push");
  await b.pass(120);
  assert.deepEqual([b.pushes[0].ctx.root, r.foot()], ["/empty", "Edit | (Fetch) | (*Checking)"]);
  r.show("files");
  assert.equal(r.foot(), "Edit | Fetch | Push");
  r.click("fetch");
  assert.deepEqual([b.net[0].root, r.foot()], ["/files", "Edit | (*Fetching) | (*Working)"]);
  r.show("empty");
  assert.equal(r.foot(), "Edit | (Fetch) | (*Checking)");
});

test("REVIEW FOOTER: a re-read runs once at a time; a Push another copy starts meanwhile keeps its project and its error", async () => {
  const b = footerBench(), r = await b.open("files", { panel: true }), other = await b.open("files"), project = r.d.projects[0];
  const again = async (end) => {
    b.reads.length = 0;
    const read = b.hold("files");
    r.d.reload(0, r.cx);
    r.d.reload(0, r.cx);
    other.click("push");
    await b.pass(120);
    await end(read);
    assert.deepEqual([b.reads, r.d.projects[0] === project, r.foot()], [["/files"], true, "! offline | Edit | Chat | Fetch | Push"]);
  };
  await again(async (read) => {
    const drawn = r.redraws;
    await read();
    assert.deepEqual([r.redraws - drawn, r.foot()], [1, "Edit | Chat | (Fetch) | (*Checking)"]);
    await b.pushes.shift().fail("offline");
  });
  await again(async (read) => {
    Object.assign(project.job.state, { busy: false, error: "offline" });
    await read();
    await b.pushes.shift().fail("offline");
  });
});

test("REVIEW FOOTER: the look at origin after the opening fetch changes nothing when it fails or a Push runs", async () => {
  for (const fails of [true, false]) {
    const b = footerBench(), r = await b.open("files", { settled: false }), project = r.d.projects[0], { push } = project, look = b.hold("files");
    if (fails) b.repos["/files"].gate = { then: (_ok, fail) => fail(new Error("timed out")) };
    for (const fetch of b.net.splice(0)) await fetch.end();
    if (!fails) r.click("push");
    await look();
    assert.deepEqual([r.d.projects[0] === project, project.push === push, r.foot()], [true, true, fails ? "Edit | Fetch | Push" : "Edit | (Fetch) | (*Checking)"]);
  }
});

test("REVIEW FOOTER: a Push ends in one notification when no shown tab follows it, in none when one does", async () => {
  for (const kind of KINDS) for (const [where, told] of [["shown", 0], ["another tab", 1], ["closed", 1], ["opened again", 0]]) {
    const b = footerBench(), r = await b.open(kind);
    r.click("push");
    await b.pass(120);
    if (where === "another tab") r.show(KINDS.find((x) => x !== kind));
    else if (where !== "shown") r.close();
    if (where === "opened again") await b.open(kind);
    assert.equal(b.watchers(kind), where === "closed" ? 0 : 1, `${kind}, ${where}: a closed Review is let go`);
    await b.pushes.shift().fail("offline\nmore");
    if (where === "another tab") r.show(kind);
    await b.pass(2000);
    assert.deepEqual(plain(b.told), told ? [["Push failed", "feature/x: offline"]] : [], `${kind}, ${where}`);
  }
});

test("REVIEW FOOTER: a Push that ends while the contained Review is hidden: a notification, then the projects read anew", async () => {
  for (const kind of KINDS) for (const failed of [true, false]) for (const shownAfter of [500, 2000]) {
    const b = footerBench(), r = await b.open(kind, { panel: true });
    r.click("push");
    await b.pass(120);
    b.hidden = true;
    await b.pass(600);
    if (!failed) Object.assign(b.repos[`/${kind}`], { head: "b".repeat(40), files: [], ahead: 0 });
    await (failed ? b.pushes.shift().fail("offline") : b.pushes.shift().done());
    await b.pass(shownAfter);
    b.hidden = false;
    await b.pass(2000);
    assert.deepEqual(plain(b.told), [failed ? ["Push failed", "feature/x: offline"] : ["Pushed", "feature/x · pushed to origin"]]);
    r.show(kind);
    assert.equal(r.foot(), failed ? `${r.edit}Chat | Fetch | Push` : "Chat | Fetch | (Push)");
  }
});

test("REVIEW FOOTER: the contained Review stays at its space while a Push runs, then reads the one shown meanwhile", async () => {
  for (const kind of KINDS) {
    const b = footerBench(), r = await b.open(kind, { panel: true });
    r.click("push");
    await b.pass(120);
    b.space = "s2";
    await b.pass(3000);
    assert.deepEqual([r.d.space, r.foot()], ["s1", `${r.edit}Chat | (Fetch) | (*Checking)`]);
    await b.pushes.shift().fail("offline");
    await b.pass(1200);
    assert.deepEqual([r.d.space, r.d.projects.length], ["s2", 0]);
  }
});

test("REVIEW FOOTER: with no runner a Push holds the dialog and its open flag, whatever tab shows, until it ends", async () => {
  for (const kind of KINDS) {
    const b = footerBench({ runner: false }), r = await b.open(kind), busy = () => b.store["git-graph.review"].busy;
    assert.equal(busy(), false);
    r.click("push");
    assert.deepEqual([busy(), r.foot()], [true, `${r.edit}(Fetch) | (*Checking)`]);
    for (const tab of [...KINDS, kind]) { r.show(tab); r.leave(); }
    assert.deepEqual(b.closed, []);
    await b.pushes.shift().fail("offline");
    assert.deepEqual([busy(), r.foot(), b.told], [false, `! offline | ${r.edit}Fetch | Push`, []]);
    assert.deepEqual(Object.keys(b.store).sort(), ["git-graph.review", "herdr-git.busy"], "nothing else is written");
    r.leave();
    assert.deepEqual(b.closed, ["ov", "ov"]);
    const c = footerBench(), s = await c.open(kind);
    s.click("push");
    await c.pass(120);
    s.leave();
    assert.deepEqual([c.store["git-graph.review"].busy, c.closed], [false, ["ov", "ov"]], "the runner's Push holds nothing");
    const cut = footerBench({ runner: false }), gone = await cut.open(kind), project = gone.d.projects[gone.at];
    gone.click("push");
    gone.close();
    const flag = plain(cut.store["git-graph.review"] ?? null);
    await cut.pushes.shift().done();
    assert.deepEqual([plain(cut.store["git-graph.review"] ?? null), gone.d.projects[gone.at] === project, project.pushState.error],
      [flag, true, "The Review closed during the Push; check the branch, then push again"], "closed by force");
  }
});

test("REVIEW FOOTER: in the dialog in parts a click in the foot runs in the main copy's next tick", async () => {
  for (const kind of KINDS) {
    const b = footerBench(), r = await b.open(kind, { parts: true }), free = `${r.edit}Fetch | Push`;
    if (kind === "files") for (const [now, next] of [["Edit", "Diff"], ["Diff", "Edit"]]) {
      r.click("raw");
      assert.equal(r.foot(), `${now} | Fetch | Push`);
      await b.pass(40);
      assert.equal(r.foot(), `${next} | Fetch | Push`);
    }
    r.click("fetch");
    assert.equal(r.foot(), free);
    await b.pass(40);
    assert.equal(r.foot(), `${r.edit}(*Fetching) | (*Working)`);
    await b.net.shift().end();
    r.click("push");
    assert.equal(r.foot(), free);
    await b.pass(40);
    assert.equal(r.foot(), `${r.edit}(Fetch) | (*Checking)`);
  }
});

test("REVIEW FOOTER: a second click before the redraw, a click during a Fetch or a lock and a press with nothing to push start no Push", async () => {
  for (const kind of KINDS) {
    const b = footerBench(), r = await b.open(kind), [fetch, push] = ["fetch", "push"].map((name) => () => r.part(name).handlers.on_click);
    const started = async (...clicks) => { for (const click of clicks) click({}, r.cx); await b.pass(120); return [b.net.length, b.pushes.length]; };
    assert.deepEqual([await started(push(), push()), r.foot()], [[0, 1], `${r.edit}(Fetch) | (*Checking)`]);
    await b.pushes.shift().fail("offline");
    const click = push();
    assert.deepEqual(await started(fetch(), fetch(), click), [1, 0]);
    const read = b.hold(kind);
    await b.net.shift().end();
    assert.deepEqual(await started(click), [0, 0], "read again");
    await read();
    b.lock(kind, 1000);
    assert.deepEqual([await started(click), r.foot()], [[0, 0], `${r.edit}Fetch | (*Working)`]);
    Object.assign(b.repos[`/${kind}`], { head: "b".repeat(40), files: [], ahead: 0 });
    await b.pass(1000);
    r.click("fetch");
    await b.net.shift().end();
    assert.equal(r.foot(), "Fetch | (Push)");
    await b.press();
    assert.equal(b.pushes.length, 0);
  }
});

test("REVIEW FOOTER: a new step of the Push redraws the footer once; nothing redraws after its end", async () => {
  for (const kind of KINDS) for (const runner of [true, false]) {
    const b = footerBench({ runner }), r = await b.open(kind), still = r.redraws;
    r.click("push");
    assert.ok(r.redraws > still, "the start");
    await b.pass(200);
    for (const label of ["Generating", "Committing"]) {
      const drawn = r.redraws;
      b.pushes[0].step(label);
      await b.pass(4000);
      assert.deepEqual([r.redraws - drawn, r.foot()], [1, `${r.edit}(Fetch) | (*${label})`]);
    }
    const running = r.redraws;
    await b.pushes.shift().fail("offline");
    const drawn = r.redraws;
    assert.ok(drawn > running, "the end");
    await b.pass(4000);
    assert.equal(r.redraws, drawn);
  }
});

test("REVIEW FOOTER: a project Git cannot read keeps Fetch and an off Push with nothing to push; read again it has both", async () => {
  for (const kind of KINDS) {
    const b = footerBench(), again = async (broken) => { b.repos[`/${kind}`].broken = broken; r.click("fetch"); await b.net.shift().end(); };
    b.repos[`/${kind}`].broken = true;
    const r = await b.open(kind);
    assert.equal(r.foot(), "Fetch | (Push)");
    await again(false);
    assert.equal(r.foot(), `${r.edit}Fetch | Push`);
    await again(true);
    assert.deepEqual([r.foot(), r.tip("push")], ["Fetch | (Push)", "Nothing to push"]);
    await b.press();
    assert.equal(b.pushes.length, 0);
    await again(false);
    assert.equal(r.foot(), `${r.edit}Fetch | Push`);
  }
});

test("REVIEW FOOTER: a Review opened during a Push follows it, its tab shown or not, and handles its end once", async () => {
  for (const kind of KINDS) for (const shown of KINDS) for (const failed of [true, false]) {
    const b = footerBench(), first = await b.open(kind);
    first.click("push");
    await b.pass(120);
    first.close();
    const r = await b.open(shown);
    if (shown === kind) assert.equal(r.foot(), `${r.edit}(Fetch) | (*Checking)`);
    b.reads.length = 0;
    if (!failed) Object.assign(b.repos[`/${kind}`], { head: "b".repeat(40), files: [], ahead: 0 });
    await (failed ? b.pushes.shift().fail("offline") : b.pushes.shift().done());
    await b.pass(400);
    assert.deepEqual(b.reads, failed ? [] : [`/${kind}`]);
    r.show(kind);
    assert.equal(r.foot(), failed ? `! offline | ${first.edit}Fetch | Push` : "Fetch | (Push)", `${kind}, ${shown} shown`);
  }
});

test("REVIEW FOOTER: the contained Review's Chat opens the dialog at the shown project", async () => {
  for (const kind of KINDS) {
    const b = footerBench(), r = await b.open(kind, { panel: true });
    assert.deepEqual([r.foot(), r.tip("chat")], [`${r.edit}Chat | Fetch | Push`, "Ask about the code or send instructions to the Orchestrator: the Review dialog with its chat"]);
    assert.deepEqual(r.row().items.filter((n) => n.style.bg[0] === "solid").map((n) => n.key), ["review-push"], "the primary button");
    r.click("chat");
    assert.deepEqual([b.runs, b.store["herdr-tabs.view-carry"].state.root], [["herdr-tabs.expand-review"], `/${kind}`]);
  }
});

// FETCH (Review): git fetch in the shown project only, then its tab is made again from a fresh read.
test("REVIEW DIALOG: Fetch fetches the shown project, then its tab reads again; a tab with no diff names its target", async () => {
  const made = [], execs = [];
  class DiffDialog {
    init(_cx, spec) { this.spec = spec; this.handle = { focus() {} }; made.push(this); }
    close() { this.closed = true; }
    render() { return element(); }
  }
  const files = [{ path: "a", status: "M", add: 1, del: 0 }], push = { ctx: { root: "/b" }, enabled: true };
  const { ReviewDialog, FETCH } = reviewModule({ DiffDialog, props: () => ({ space: "s1", overlay: "ov" }), spaces: () => [{ id: "s1", name: "work", tabs: [] }],
    shared: () => null, setShared() {},
    exec: async (program, args, opts) => { execs.push([program, args, opts]); return program === "env" ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "" }; } });
  const d = new ReviewDialog(), jobs = [];
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }), spawn: (fn) => jobs.push(fn(cx)), timer: { every() {} } };
  d.init(cx);
  await Promise.all(jobs.splice(0));
  d.projects = [{ root: "/a", label: "a", files: [], more: 0, target: "release" }, { root: "/b", label: "b", head: "h", base: "c".repeat(40), files, more: 0, push, source: "release" }];
  d.state = "ready";
  d.show(1, cx);
  d.fetch(1, cx);
  assert.equal(d.blocked(1), true);
  await Promise.all(jobs.splice(0));
  const fetches = execs.filter(([program]) => program === "env");
  assert.deepEqual(plain(fetches.map(([, args, opts]) => [args, opts.cwd, opts.timeout])), [[plain(FETCH), "/b", 600000]]);
  assert.equal(made[0].closed, true, "the old tab view goes");
  const fresh = d.projects[1];
  assert.ok(fresh.root === "/b" && fresh.fetching === undefined, "the project was read again");
  assert.equal(fresh.error, "No commits yet"); // this stub's git answers nothing: the tab shows its message with Fetch
  const node = (id) => find(d.render(cx), id), texts = () => descendants(node("review-empty")).flatMap((n) => n.items.filter((c) => typeof c === "string"));
  assert.deepEqual(texts(), ["b: No commits yet"]);
  assert.ok(node("review-footer") && node("review-fetch").handlers.on_click, "Fetch is on");
  assert.ok(!node("review-push").handlers.on_click, "Push shows, off: nothing to push");

  // A tab with nothing to list: the centered label, the target as its detail, Fetch on and Push off.
  d.projects[1] = { root: "/b", label: "b", head: "h", base: "h", files: [], more: 0, target: "release", push: { ctx: { root: "/b", on: null, current: "feature/x", head: "h" }, enabled: false } };
  assert.deepEqual(texts(), ["No diff to display here", "vs origin/release"]);
  assert.ok(node("review-footer") && node("review-fetch").handlers.on_click);
  assert.ok(!node("review-push").handlers.on_click, "Push off with no commits to push");
});

// FETCH ON OPEN (Review): each project is fetched once as the dialog opens (the short timeout);
// then only its Push state is read again, in place: the tab view stays.
test("REVIEW DIALOG: opening fetches every project once, then refreshes its Push in place (uncommitted) or reads it again (branch)", async (t) => {
  const { root, git, sh } = reviewRepo(t);
  const made = [], fetches = [], store = {}, polls = [];
  class DiffDialog {
    init(_cx, spec) { this.spec = spec; this.handle = { focus() {} }; made.push(this); }
    close() { this.closed = true; }
    render() { return element(); }
  }
  const { ReviewDialog, FETCH, REVIEW_PUSH } = reviewModule({ DiffDialog, props: () => ({ space: "s1", overlay: "ov" }),
    spaces: () => [{ id: "s1", name: "work", tabs: [{ id: "t1" }] }], panes: () => [{ tab: "t1", cwd: root }],
    shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; },
    exec: async (program, args, opts) => {
      if (program === "env") { fetches.push([args, opts.cwd, opts.timeout]); sh(opts.cwd, "fetch", "-q"); return { code: 0, stdout: "", stderr: "" }; }
      return git(args.slice(args.indexOf("--no-optional-locks") + 1 || 0), opts.cwd);
    } });
  const open = async () => {
    const d = new ReviewDialog(), jobs = [], pushes = [];
    const cx = { notify() {}, focus_handle: () => ({ focus() {} }), spawn: (fn) => jobs.push(fn(cx)), timer: { every: (ms, fn) => { if (ms === 40) polls.push(fn); } } };
    d.init(cx);
    d.push = (at) => pushes.push(at);
    return { d, cx, pushes, drain: async () => { while (jobs.length) await Promise.all(jobs.splice(0)); } };
  };
  const a = await open();
  // Cmd+Shift+P while the projects are still read: bound to the tab shown once they are, pushed once its fetch ends.
  store[REVIEW_PUSH] = { at: Date.now() + 1 };
  polls.at(-1)(a.cx);
  await a.drain();
  assert.deepEqual(JSON.parse(JSON.stringify(fetches)), [[JSON.parse(JSON.stringify(FETCH)), root, 60000]]);
  assert.equal(made.length, 1, "the tab view stays");
  assert.equal(made[0].closed, undefined);
  assert.equal(a.d.projects[0].fetching, false);
  assert.equal(made[0].spec.heading, "Uncommitted changes");
  assert.equal(a.d.projects[0].push.dirty, 4);
  polls.at(-1)(a.cx);
  assert.deepEqual(a.pushes, [0], "the press made while reading pushes once the fetch ends");
  a.d.close();

  // A clean clone: its branch diff. A fetch that moves nothing keeps the view (selection, scroll, search stay).
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "all");
  sh(path.join(path.dirname(root), "origin"), "fetch", "-q", root, "feature/x:feature/x");
  const b = await open();
  await b.drain();
  assert.equal(b.d.projects[0].push.enabled, false, "the fetch found the commits on origin: nothing to push");
  assert.equal(fetches.length, 2);
  assert.equal(made.length, 2, "the branch tab stays when its merge base did not move");
  assert.equal(made[1].closed, undefined);
  assert.equal(made[1].spec.heading, "Diff from feature/x to origin/release");
  assert.ok(made[1].spec.files.some((f) => f.path === "committed.txt"));
  b.d.close();
  // origin/<target> took the branch's work: the merge base moved, so the tab is read again whole.
  // (pushed to origin only: the dialog reads the old origin/release, the fetch on open brings the new one).
  const origin = path.join(path.dirname(root), "origin");
  sh(origin, "fetch", "-q", root, "feature/x");
  sh(origin, "reset", "-q", "--hard", "FETCH_HEAD"); // the test origin's release moves to the branch
  const c = await open();
  await c.drain();
  assert.equal(made[2].closed, true, "a moved merge base reads the tab again");
  assert.equal(c.d.projects[0].files.length, 0, "the branch's work is in the target now: nothing listed");
  assert.equal(made.length, 3, "an empty tab shows its message, no diff view");
});

// Cmd+Shift+R / Cmd+Opt+Left / Right (references/panels.md, REVIEW DIALOG): the dialog keeps the shared open flag fresh and
// takes the steps herdr-tabs forwards; the flag readers in herdr-tabs and tab-namer use the same names and freshness.
test("REVIEW DIALOG: the open flag is set, refreshed and cleared; forwarded steps after the open switch the project tab", () => {
  const store = { "git-graph.review-step": { dir: 1, at: 5 } }, timers = [];
  let now = 1000;
  const { ReviewDialog, reviewOpen, REVIEW, REVIEW_STEP, REVIEW_BEAT_MS, REVIEW_FRESH_MS } = reviewModule({
    DiffDialog: class { init(_cx, spec) { this.spec = spec; this.handle = { focus() {} }; } close() {} },
    props: () => ({ space: "s1", overlay: "ov" }), spaces: () => [], Date: { now: () => now },
    shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; } });
  assert.equal(REVIEW, "git-graph.review");
  assert.equal(REVIEW_STEP, "git-graph.review-step");
  const d = new ReviewDialog();
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }), spawn() {}, timer: { every: (ms, fn) => timers.push([ms, fn]) } };
  d.init(cx);
  assert.deepEqual({ ...store[REVIEW] }, { overlay: "ov", space: "s1", seen: 1000, busy: false });
  const beat = timers.find(([ms]) => ms === REVIEW_BEAT_MS)[1], poll = timers.find(([ms]) => ms === 40)[1];
  now = 3000;
  beat(cx);
  assert.equal(store[REVIEW].seen, 3000);
  assert.ok(reviewOpen(store[REVIEW], 3000 + REVIEW_FRESH_MS - 1));
  assert.equal(reviewOpen(store[REVIEW], 3000 + REVIEW_FRESH_MS), null); // stopped refreshing: gone
  assert.equal(reviewOpen(null), null);
  const files = [{ path: "a", status: "M", add: 1, del: 0 }];
  d.projects = [{ root: "/a", label: "a", files, more: 0 }, { root: "/b", label: "b", files, more: 0 }, { root: "/c", label: "c", files, more: 0 }];
  d.state = "ready";
  d.show(0, cx);
  poll(cx);
  assert.equal(d.at, 0); // the step sent before the open is old
  store[REVIEW_STEP] = { dir: -1, at: 6 };
  poll(cx);
  assert.equal(d.at, 2); // wraps
  poll(cx);
  assert.equal(d.at, 2); // each step once
  store[REVIEW_STEP] = { dir: 1, at: 7 };
  poll(cx);
  assert.equal(d.at, 0);
  store[REVIEW] = { overlay: "other", seen: now };
  d.close();
  assert.equal(store[REVIEW].overlay, "other"); // another dialog's flag stays
  store[REVIEW] = { overlay: "ov", seen: now };
  d.close();
  assert.equal(store[REVIEW], null);
  now = 9000;
  beat(cx);
  assert.equal(store[REVIEW], null); // closed: no more beats
});

// PANEL VIEWS: the panel keys (PANEL KEYS), tab-namer's older commands and the Cmd+P picker go through herdr-tabs, which alone reads the flag's freshness.
test("REVIEW DIALOG: herdr-tabs reads the open flag and the contained Review's state with review.js's names and freshness", () => {
  const review = fs.readFileSync(path.join(__dirname, "review.js"), "utf8");
  const fresh = Number(/REVIEW_FRESH_MS = (\d+)/.exec(review)[1]);
  const tabs = fs.readFileSync(path.join(__dirname, "../herdr-tabs/main.js"), "utf8");
  assert.match(tabs, /const REVIEW = "git-graph\.review"/);
  assert.equal(Number(/REVIEW_FRESH_MS = (\d+)/.exec(tabs)[1]), fresh);
  assert.match(fs.readFileSync(path.join(__dirname, "../tab-namer/main.js"), "utf8"), /const REVIEW = "git-graph\.review"/);
  assert.equal(/REVIEW_PANEL = "([^"]+)"/.exec(tabs)[1], /REVIEW_PANEL = "([^"]+)"/.exec(review)[1]);
  const responsive = fs.readFileSync(path.join(__dirname, "../responsive.js"), "utf8");
  assert.equal(/reviewPanelBusy = \(\) => Boolean\(shared\("([^"]+)"\)/.exec(responsive)[1], /REVIEW_PANEL = "([^"]+)"/.exec(review)[1]);
  assert.match(tabs, /REVIEW_STEP = "git-graph\.review-step"/);
  assert.match(tabs, /if \(this\.reviewKeys\(\)\) setShared\(REVIEW_STEP, \{ dir: command === "next" \? 1 : -1, at: Date\.now\(\) \}\);\n\s*else this\.step\(/);
});

test("REVIEW DIALOG: the diff dialog leaves the outside press to the Review", () => {
  const presses = [];
  const el = () => { const e = new Proxy({}, { get: (_o, k) => (k === "when" ? (c, f) => (c ? f(e) : e) : k === "on_mouse_down_out" ? (fn) => { presses.push(fn); return e; } : () => e) }); return e; };
  const ui = { div: el, v_flex: el, h_flex: el, svg: el, image: el, Input: { new: el }, v_virtual_list: el, Scrollbar: { vertical: el }, agentButton: el, theme: () => ({}) };
  diffDialog(ui).d.render();
  assert.equal(presses.length, 0);
});

// PANEL VIEWS: the contained Review (props.view "panel") reads the shown local space each
// time the panel shows it and when the shown space changes; it writes no open flag, ignores Esc and forwarded keys
// unless it has the keyboard, and publishes its state on a change only.
test("PANEL VIEWS: the contained Review loads on show and on a space change, writes no open flag and stays on Esc", async () => {
  const store = {}, timers = [], closed = [], writes = [];
  let active = "review";
  const spaceList = [{ id: "s1", name: "one", tabs: [], active: true }, { id: "s2", name: "two", tabs: [] }];
  const { ReviewDialog, REVIEW } = reviewModule({
    DiffDialog: class { init(_cx, spec) { this.spec = spec; this.handle = { focus() {}, is_focused: () => false }; } close() {} render() { return element(); } },
    props: () => ({ view: "panel" }), spaces: () => spaceList, closeOverlay: (id) => closed.push(id),
    layout: () => ({ id: "root", children: [{ id: "panel", hidden: false, children: [{ id: "panel-body", active }] }] }),
    shared: (k) => store[k] ?? null, setShared: (k, v) => { writes.push(k); store[k] = v; } });
  const d = new ReviewDialog(), jobs = [];
  const cx = { notify() {}, stop_propagation() {}, focus_handle: () => ({ focus() {}, is_focused: () => false }), spawn: (fn) => jobs.push(fn(cx)),
    timer: { every: (ms, fn) => timers.push([ms, fn]) } };
  d.init(cx);
  await Promise.all(jobs.splice(0));
  assert.equal(store[REVIEW], undefined, "no open flag");
  assert.equal(d.state, "ready");
  assert.equal(d.space, "s1");
  assert.deepEqual({ ...store["git-graph.review-panel"] }, { space: "s1", focus: false, busy: false });
  const watch = timers.find(([ms]) => ms === 300)[1];
  writes.length = 0;
  watch(cx);
  assert.equal(jobs.length, 0, "shown, same space: no new read");
  assert.deepEqual(writes, [], "no change: no shared write");
  spaceList[0].active = false; spaceList[1].active = true;
  watch(cx);
  assert.equal(jobs.length, 0, "a new space waits for 2 ticks (stepping through spaces reads none of them)");
  watch(cx);
  await Promise.all(jobs.splice(0));
  assert.equal(d.space, "s2");
  active = "notes"; // hidden: nothing read
  watch(cx);
  assert.equal(jobs.length, 0);
  active = "review"; // shown again: read again
  watch(cx);
  assert.equal(jobs.length, 1);
  await Promise.all(jobs.splice(0));
  d.keyDown({ key: "escape", modifiers: {} }, cx);
  d.outside();
  assert.deepEqual(closed, [], "Esc and an outside press leave it");
  active = "notes";
  assert.ok(d.render(cx), "hidden: drawn empty, no strip built");
  d.close();
  assert.equal(store[REVIEW], undefined);
});

test("PANEL VIEWS: the contained Review lists its files above the diff, 30/70 by default, resizable, back to 30% on a double click", () => {
  const { d, stored } = diffDialog({}, { inPanel: true });
  const s = d.split, cx = { notify() {}, stop_propagation() {} };
  assert.equal(s.vertical, true);
  assert.equal(s.key, "git-graph.review-panel-files");
  s.total = 400; // narrow: never the stacked Files bar
  assert.equal(s.stacked(), false);
  s.totalH = 1000;
  assert.equal(s.listHeight(), 300);
  s.start({ click_count: 1, position: { x: 0, y: 300 } }, cx);
  s.move({ position: { x: 0, y: 500 } }, cx);
  s.end(cx);
  assert.equal(s.listHeight(), 500);
  assert.equal(stored["git-graph.review-panel-files"], 0.5);
  s.start({ click_count: 1, position: { x: 0, y: 500 } }, cx);
  s.move({ position: { x: 0, y: 2000 } }, cx); // the diff keeps 30%
  s.end(cx);
  assert.equal(s.listHeight(), 700);
  s.start({ click_count: 1, position: { x: 0, y: 700 } }, cx);
  s.move({ position: { x: 0, y: -500 } }, cx); // the list keeps 80 px
  s.end(cx);
  assert.equal(s.listHeight(), 80);
  s.start({ click_count: 2, position: { x: 0, y: 80 } }, cx);
  assert.equal(s.listHeight(), 300);
  assert.equal(stored["git-graph.review-panel-files"], 0.3);
  // The dialog keeps the side split.
  const dialog = diffDialog().d;
  assert.equal(dialog.split.vertical, false);
  assert.equal(dialog.split.key, "git-graph.diff-files-width");
});

// REVIEW CHAT (references/panels.md): the dialog in parts writes what it shows for the chat, closes only on a press
// outside its box, draws its head and foot for the other copies (their clicks run in its own context), re-opens fitted
// after a resize, starts the chat from its card; the contained copy's Chat expands to the dialog.
test("REVIEW CHAT: the dialog in parts: context.json, outside its box, head and foot, refit, chat card, Chat expands", async () => {
  let zoom = 1;
  const writes = [], runs = [], polls = [], refits = [], closes = [];
  let size = { width: 1600, height: 1000 }, started = null;
  const { ReviewDialog, reviewMain } = reviewModule({
    props: () => ({ space: "s1", chat: "tC", orc: "t9", overlay: "o1", parts: true, box: { width: 1400, height: 900 }, arrange: "beside", opened: 5 }),
    writeTextFile: async (path, text, was) => { writes.push([path, JSON.parse(text), was]); return null; },
    readTextFile: async (p) => (p.endsWith("context.json") ? "old" : "{}"), run: (name) => runs.push(name),
    window: Object.assign(() => null, { viewport_size: () => size }), closeOverlay: (o) => closes.push(o),
    shared: (key) => (key === "git-graph.review-push" ? { at: 9 } : undefined), setShared() {},
    dialogRect: () => ({ x: 100, y: 50, width: 1400, height: 900 }),
    settings: () => ({ zoom }), refitReview: (...a) => refits.push(a), startChat: (space, orc) => { started = [space, orc]; return Promise.resolve({ terminal: "tN" }); } });
  const d = new ReviewDialog(), jobs = [];
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }), spawn: (fn) => jobs.push(fn(cx)), timer: { every: (ms, fn) => polls.push([ms, fn]) } };
  d.init(cx);
  assert.equal(reviewMain("o1"), d, "found by its overlay");
  assert.equal(d.pushAt, 5, "a Cmd+Shift+P pressed after the user opened it (while it waited) still counts");
  await Promise.all(jobs.splice(0));
  const tell = polls.find(([ms]) => ms === 400)[1], tick = polls.find(([ms]) => ms === 40)[1];
  d.projects = [{ root: "/a", label: "a", branch: "feature/x", mode: "uncommitted", files: [{ path: "f.js" }], more: 0 },
    { root: "/b", label: "b", mode: "branch", files: [], more: 0, target: "release", push: null }];
  d.views.set(0, { files: [{ path: "f.js", status: "M" }], index: 0, mode: "diff", spec: {}, close() {}, handle: { focus() {} },
    headerRow: () => element().id("graph-diff-header"), footer: () => element().id("git-diff-footer"), showingRaw: () => false, render: () => element() });
  d.title = "[acme1] task";
  tell();
  await new Promise((r) => setImmediate(r));
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], "/w/.review-chat/s1/context.json");
  assert.equal(writes[0][2], "old");
  assert.deepEqual(JSON.parse(JSON.stringify([writes[0][1].orchestrator, writes[0][1].shown.file, writes[0][1].shown.branch])), ["t9", "f.js", "feature/x"]);
  tell();
  await new Promise((r) => setImmediate(r));
  assert.equal(writes.length, 1, "no change: no write");
  // Outside: only a press outside the dialog's box closes it.
  d.outside({ position: { x: 1300, y: 600 } });
  assert.deepEqual(closes, [], "a press in the chat (inside the box) stays");
  assert.equal(d.inDialog({ position: { x: 50, y: 600 } }), false, "the margin is outside");
  zoom = 1.5; // the press comes in zoomed window px, the box in logical ones
  assert.deepEqual([[2200, 1400], [2300, 600], [140, 600]].map(([x, y]) => d.inDialog({ position: { x, y } })), [true, false, false]);
  zoom = 1;
  assert.equal(d.inDialog({}), true, "no position: never close on a guess");
  // Parts: the main copy draws no tab strip and no footer; the head has the strip and the shown tab's header, the foot
  // its footer; a tab with no diff has a Fetch / Push foot.
  d.state = "ready";
  const ids = (el) => descendants(el).map((n) => n.key).filter(Boolean);
  assert.ok(!ids(d.render(cx)).includes("review-tabs"));
  assert.ok(ids(d.headPart({})).includes("review-tabs") && ids(d.headPart({})).includes("graph-diff-header"));
  assert.ok(ids(d.footPart({})).includes("git-diff-footer"));
  // A tab click in the head waits for the main copy's tick, then runs with its context.
  const tab = find(d.headPart({}), "review-tab-1");
  tab.handlers.on_click({}, { notify() { throw new Error("the part's context"); } });
  assert.equal(d.at, 0);
  tick(cx);
  assert.equal(d.at, 1);
  assert.ok(ids(d.footPart({})).includes("review-fetch"), "a tab with no diff: Fetch / Push in the foot");
  // Refit: a window size that stayed 300 ms re-opens the dialog, with what it shows.
  d.show(0, cx);
  size = { width: 900, height: 800 };
  tick(cx);
  assert.equal(refits.length, 0, "not yet: the size must stay");
  d.fitWant.at -= 400;
  tick(cx);
  assert.equal(refits.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(refits[0].slice(0, 3))), ["o1", "s1", "tC"]);
  assert.deepEqual(JSON.parse(JSON.stringify(refits[0][3])), { orc: "t9", carry: { root: "/a", file: "f.js", raw: false, refit: true }, prev: "beside" });
  // The card: the chat starts, then the dialog re-opens with it.
  d.refitting = false;
  d.startChat();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, ["s1", "t9"]);
  // A Push running in this copy (no PUSH RUNNER) holds the re-open until it ends; one the runner runs does not.
  const pinned = d.anyPinned;
  d.anyPinned = () => true;
  tick(cx);
  assert.equal(refits.length, 1, "held while the Push runs");
  d.anyPinned = pinned;
  tick(cx);
  assert.equal(refits.at(-1)[2], "tN");
  d.close();
  assert.equal(reviewMain("o1"), null, "closed: the parts draw nothing");
  const panel = new ReviewDialog();
  panel.projects = [{ root: "/a" }];
  panel.at = 0;
  panel.expandWithChat();
  assert.deepEqual(runs, ["herdr-tabs.expand-review"]);
});

// CHAT DIVIDER (references/panels.md, REVIEW CHAT): the bar between the diff and the chat and the line its drag shows, over
// a fake dialog box; `size` is the window in raw px (logical px times the zoom).
function chatDivider(arrange, { size = { width: 1600, height: 1000 }, zoom = 1, share = arrange === "beside" ? 0.7 : 0.6, box = { width: 1407, height: 929 } } = {}) {
  const m = { stored: {}, opened: [], closed: [], resplits: 0, refocused: 0, beats: [] };
  const env = { settings: () => ({ zoom }), window: Object.assign(() => null, { viewport_size: () => size }), shared: (k) => m.stored[k], setShared: (k, v) => { m.stored[k] = v; },
    theme: () => ({ accent: "accent", border: "border" }), div: element, props: () => m.props };
  const chat = load("../review-chat.js", "CHAT_SPLIT, CHAT_SHARES, CHAT_MINS, CHAT_DIVIDER_PX, CHAT_HEAD_PX, CHAT_FOOT_PX, dialogRect",
    { ...env, ...integration("/w/herdr", {}, "/w/orchestrator") });
  const main = { act: (fn) => () => fn(), refocus: () => { m.refocused++; }, resplit: () => { m.resplits++; } };
  const { ReviewDivider, ReviewDividerLine } = load("review-divider.js", "ReviewDivider, ReviewDividerLine", { ...env, ...chat, reviewMain: () => main,
    openOverlay: (o) => { m.opened.push(o); return "line1"; }, closeOverlay: (id) => { m.closed.push(id); m.line?.close(); } });
  const cx = { notify() { bar.drawn = null; }, stop_propagation() {}, timer: { every: (_ms, fn) => m.beats.push(fn) } };
  m.props = { arrange, box, share, overlay: "o1" };
  const bar = new ReviewDivider();
  bar.init(cx);
  m.props = { overlay: "line1" };
  m.line = new ReviewDividerLine();
  m.line.init();
  const at = (v) => (arrange === "beside" ? { x: v, y: 300 } : { x: 300, y: v });
  const handlers = () => bar.render().handlers;
  return { m, bar, cx, press: (v, extra = {}) => handlers().on_mouse_down({ position: at(v), click_count: 1, ...extra }, cx),
    move: (v, extra = {}) => handlers().on_window_mouse_move?.({ position: at(v), pressed_button: "left", ...extra }, cx),
    up: () => handlers().on_window_mouse_up?.({}, cx), saved: () => m.stored["git-graph.review-chat-split"]?.[arrange] };
}

test("CHAT DIVIDER: a drag keeps the diff's share once, within both minimums, and re-opens the dialog", () => {
  // Beside: 1407 - 2 (border) - 5 (bar) = 1400 px for both. Below: 929 - 122 (head, foot) - 7 = 800 px.
  for (const [arrange, from, by, want, lo, hi] of [["beside", 980, 100, 1080 / 1400, 480 / 1400, 1080 / 1400], ["beside", 980, -280, 0.5, 480 / 1400, 1080 / 1400],
    ["below", 480, -80, 0.5, 0.25, 0.8]]) {
    for (const zoom of [1, 2]) {
      const go = (d) => {
        const c = chatDivider(arrange, { zoom, size: { width: 1600 * zoom, height: 1000 * zoom } });
        c.press(from * zoom);
        c.move((from + d) * zoom);
        assert.equal(c.saved(), undefined, "nothing kept while it moves");
        c.up();
        assert.deepEqual([c.m.opened.length, c.m.closed.length, c.m.resplits], [1, 1, 1]);
        return c.saved();
      };
      const near = (a, b) => assert.ok(Math.abs(a - b) < 0.001, `${arrange} at zoom ${zoom}: ${a} is not ${b}`);
      near(go(by), want);
      near(go(-5000), lo);
      near(go(5000), hi);
    }
  }
  const c = chatDivider("below");
  c.m.stored["git-graph.review-chat-split"] = { beside: 0.5 };
  c.press(480);
  c.move(400);
  c.up();
  assert.deepEqual(JSON.parse(JSON.stringify(c.m.stored["git-graph.review-chat-split"])), { beside: 0.5, below: 0.5 }, "one share per arrangement");
  assert.deepEqual(c.bar.render().style.bg, ["accent"], "marked until the dialog re-opens");
});

test("CHAT DIVIDER: a click, Esc, a lost button and a closed dialog keep nothing; a double click resets", () => {
  const still = chatDivider("beside");
  still.press(900);
  still.move(902);
  still.up();
  assert.deepEqual([still.saved(), still.m.opened.length, still.m.resplits, still.m.refocused], [undefined, 0, 0, 0], "a click opens no line and leaves the keyboard");
  const esc = chatDivider("beside");
  esc.press(900);
  esc.move(700);
  assert.deepEqual(esc.bar.render().style.bg, ["accent"]);
  esc.m.line.close(); // Herdr closed the popup
  esc.m.beats[0](esc.cx);
  assert.equal(esc.bar.drawn, null, "the bar redraws by itself");
  assert.deepEqual(esc.bar.render().style.bg, ["border"]);
  esc.move(600);
  esc.up();
  assert.deepEqual([esc.saved(), esc.m.resplits, esc.m.refocused], [undefined, 0, 1]);
  const lost = chatDivider("beside");
  lost.press(900);
  lost.move(700);
  lost.move(650, { pressed_button: undefined });
  lost.up();
  assert.deepEqual([lost.saved(), lost.m.closed.length], [undefined, 1]);
  const gone = chatDivider("beside");
  gone.press(900);
  gone.move(700);
  gone.bar.close();
  assert.deepEqual([gone.saved(), gone.m.closed.length], [undefined, 1]);
  const reset = chatDivider("beside", { share: 0.5 });
  reset.press(700, { click_count: 2 });
  assert.deepEqual([reset.saved(), reset.m.resplits], [0.7, 1]);
  const same = chatDivider("beside");
  same.press(900, { click_count: 2 });
  assert.equal(same.m.resplits, 0, "already the default");
  const small = chatDivider("below", { box: { width: 900, height: 400 } });
  small.press(200);
  small.move(100);
  small.up();
  assert.deepEqual([small.saved(), small.m.opened.length], [undefined, 0], "no room for both minimums");
});

test("CHAT DIVIDER: the line follows the pointer from the popup's own corner", () => {
  for (const [arrange, key, at] of [["beside", "left", 97 + 880 - 8], ["below", "top", 35 + 74 + 380 - 8]]) {
    const c = chatDivider(arrange, { size: { width: 1599, height: 997 } }); // the box starts at 96, 34
    const from = arrange === "beside" ? 980 : 480, to = from - 100, position = arrange === "beside" ? { x: to, y: 300 } : { x: 300, y: to };
    let redraws = 0;
    c.press(from);
    c.move(from - 10);
    c.m.line.move({ position, local_position: { x: position.x - 8, y: position.y - 8 } }, { notify() { redraws++; } });
    c.m.line.move({ position, local_position: { x: position.x - 8, y: position.y - 8 } }, { notify() { redraws++; } });
    assert.equal(redraws, 1, "a move that leaves the edge in place draws nothing");
    const [line] = c.m.line.render().items;
    assert.equal(line.style[key][0], at);
    c.up();
    assert.equal(c.m.line.render().items.length, 0);
  }
});

test("CHAT DIVIDER: the re-open waits for a Fetch and keeps the file filter and the diff row", async () => {
  const polls = [], refits = [];
  const { ReviewDialog } = reviewModule({ props: () => ({ space: "s1", chat: "tC", overlay: "o1", parts: true, arrange: "beside" }), shared: () => undefined, setShared() {},
    window: Object.assign(() => null, { viewport_size: () => ({ width: 1600, height: 1000 }) }), refitReview: (...a) => refits.push(a) });
  const r = new ReviewDialog(), jobs = [];
  const rcx = { notify() {}, focus_handle: () => ({ focus() {} }), spawn: (fn) => jobs.push(fn(rcx)), timer: { every: (ms, fn) => polls.push([ms, fn]) } };
  r.init(rcx);
  await Promise.all(jobs.splice(0));
  const tick = polls.find(([ms]) => ms === 40)[1];
  r.projects = [{ root: "/a", label: "a", mode: "uncommitted", files: [{ path: "b" }], more: 0, fetching: true }];
  r.views.set(0, { files: [{ path: "b" }], index: 0, kept: () => ({ query: "x", row: 7 }), showingRaw: () => false, close() {} });
  r.resplit();
  tick(rcx);
  assert.equal(refits.length, 0, "held while the project is fetched");
  r.projects[0].fetching = false;
  tick(rcx);
  tick(rcx);
  assert.equal(refits.length, 1);
  const { carry } = refits[0][3];
  assert.deepEqual(JSON.parse(JSON.stringify(carry)), { root: "/a", file: "b", raw: false, refit: true, query: "x", row: 7 });
  // The new view: the file stays although only its diff matches, until every diff is searched.
  let answer;
  const patch = "diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n+needle\n";
  const { d, cx, jobs: reads } = diffDialog({ exec: (_c, args) => (args.includes("all") ? new Promise((done) => { answer = () => done({ code: 0, stdout: patch }); }) : Promise.resolve({ code: 0, stdout: "@@ -1 +1 @@" })) });
  d.restore({ query: "needle", row: 7 }, cx);
  assert.equal(d.search.value(), "needle");
  assert.equal(d.index, 1);
  answer();
  await Promise.all(reads);
  assert.equal(d.index, 1);
  assert.deepEqual([...d.shown], [1]);
  assert.deepEqual({ ...d.textSel.openAt }, { id: "git-diff-1", row: 7 });
  // The kept file left the list meanwhile: the filter stays, the row does not move to another file.
  const back = [];
  r.views.set(0, { files: [{ path: "c" }], index: 0, showingRaw: () => false, restore: (c) => back.push([c.query, c.row]), close() {} });
  r.restoreView(carry, rcx);
  assert.deepEqual(back, [["x", 0]]);
});

test("CHAT DIVIDER: a re-opened diff shows its kept row once its width is known", () => {
  const { sel, rows, scrolls } = selection(`@@ -0,0 +1,20 @@\n${Array.from({ length: 20 }, (_, i) => `+line ${i}`).join("\n")}`);
  const drawn = sel.rows;
  sel.openAt = { id: "list", row: 9 };
  sel.bind("list", { rows }, drawn, false);
  assert.deepEqual(scrolls, [0]);
  sel.bind("list", { rows }, drawn, true);
  sel.bind("list", { rows }, drawn, true);
  assert.deepEqual(scrolls, [0, 9], "once");
  // The first width was not the final one: the re-wrap keeps the row now at the top (row 6, scrolled by the user).
  const twice = drawn.flatMap((r) => [r, { ...r, first: false }]);
  sel.scroll.offset = () => ({ x: 0, y: 125 });
  sel.keepTop();
  sel.bind("list", { rows }, twice, true);
  assert.deepEqual(scrolls, [0, 9, 12]);
  sel.bind("other", null, null, true); // still loading
  sel.bind("list", { rows }, twice, true);
  assert.deepEqual([scrolls.length, sel.openAt], [3, null], "back before the other file loaded: the list stays where it was");
  sel.bind("other", { rows }, drawn, true);
  assert.equal(scrolls.at(-1), 0, "another file opens at its top");
});

test("CHAT DIVIDER: the kept row stays at the top when a narrow diff turns stacked and wraps again", async () => {
  const text = Array.from({ length: 200 }, (_, i) => `+${`row ${i} `.padEnd(50, "x y ")}`).join("\n");
  for (const width of [375, 500, 900]) {
    const timers = [];
    let y = 0;
    const handle = () => ({ offset: () => ({ x: 0, y }), viewport_size: () => ({ width: 400, height: 400 }), scroll_to_item: (i) => { y = i * 20; }, release() {} });
    const { d, cx, jobs } = diffDialog({ ...dialogUi, VirtualListScrollHandle: { new: handle }, exec: async () => ({ code: 0, stdout: `@@ -0,0 +1,200 @@\n${text}` }) }, { parts: true });
    const c = { ...cx, timer: { after: (_ms, fn) => timers.push(fn) } };
    const nodes = () => descendants(d.render()), sized = (list, id, w) => list.find((n) => id.test(n.key ?? "")).handlers.on_size_change({ width: w, height: 600 }, c);
    d.restore({ query: "", row: 100 }, c);
    const first = nodes(); // side by side: the width is not known yet
    sized(first, /^git-graph-diff$/, width);
    sized(first, /-pane$/, width - 285);
    await Promise.all(jobs);
    sized(nodes(), /-pane$/, d.split.stacked() ? width : width - 285);
    nodes();
    timers.splice(0).forEach((fn) => fn(c));
    nodes();
    assert.equal(d.textSel.topRow(), 100, `at ${width} px`);
    const probe = (w) => { nodes().find((n) => /-probe$/.test(n.key ?? "")).handlers.on_size_change({ width: w, height: 20 }, c); nodes(); };
    probe(132);
    y = d.textSel.rows.findIndex((r) => r.index === 40) * 20; // the user scrolled, then the font changes
    probe(300);
    assert.equal(d.textSel.topRow(), 40, `another font at ${width} px`);
    sized(nodes(), /-pane$/, 200);
    d.textSel.scroll.offset = () => { throw new Error("the scroll handle was released"); };
    d.close(); // before the re-wrap
    timers.splice(0).forEach((fn) => fn(c));
  }
});

// DIFF TEXT SELECTION: a DiffSelection over these rows, wrapped at `cols`, its scroll handle at the top.
function selection(text, cols = Infinity) {
  const scrolls = [];
  const view = load("../diff-view.js", "DiffSelection, diffRows, wrapRows, rowWidths", { settings: () => ({ zoom: 1 }), rowSpans: () => null, syntaxColors: () => ({}),
    VirtualListScrollHandle: { new: () => ({ offset: () => ({ x: 0, y: 0 }), viewport_size: () => ({ width: 400, height: 100 }), scroll_to_item: (i) => scrolls.push(i), release() { this.released = true; } }) } });
  const rows = view.diffRows(text), focused = [];
  const sel = new view.DiffSelection(() => focused.push(1));
  sel.bind("list", { rows }, view.wrapRows(rows, cols, view.rowWidths(rows)));
  const cx = { notify() {} };
  // A press at visual row `at`, column `col` (6.6 px per character before the probe measures, gutter 44 px).
  const press = (at, col, extra = {}) => sel.press({ local_position: { x: 44 + col * 6.6 + 1, y: at * 20 + 5 }, bounds: { width: 600, height: 400 }, click_count: 1, ...extra }, cx);
  const move = (at, col, extra = {}) => sel.drag({ local_position: { x: 44 + col * 6.6 + 1, y: at * 20 + 5 }, bounds: { width: 600, height: 400 }, pressed_button: "left", ...extra }, cx);
  return { sel, rows, cx, press, move, focused, scrolls };
}

test("DIFF TEXT SELECTION: a drag selects code across rows; the copy has no markers or line numbers", () => {
  const { sel, press, move, focused } = selection("@@ -1,3 +1,3 @@\n const a = 1\n-const b = 2\n+const b = 3\n+\n+end");
  press(1, 6);
  assert.equal(focused.length, 1, "a press gives the dialog the keyboard");
  assert.equal(sel.text(), "", "a press alone selects nothing");
  move(3, 9);
  assert.equal(sel.text(), "a = 1\nconst b = 2\nconst b =");
  assert.deepEqual({ ...sel.rowRange(2) }, { s: 0, e: Infinity, nl: true });
  assert.equal(sel.rowRange(4), null);
  move(5, 3);
  assert.equal(sel.text(), "a = 1\nconst b = 2\nconst b = 3\n\nend", "an empty line copies empty");
  sel.release();
  move(0, 0);
  assert.equal(sel.text(), "a = 1\nconst b = 2\nconst b = 3\n\nend", "no drag after the release");
  press(0, -5); // the hunk row's text starts at 12 px
  move(1, 5);
  assert.equal(sel.text(), "@@ -1,3 +1,3 @@\nconst", "a hunk header copies as shown");
  sel.drag({ local_position: { x: 0, y: 0 }, bounds: { width: 600, height: 100 } }, { notify() {} });
  assert.equal(sel.dragging, false, "a move with no button held ends the drag");
});

test("DIFF TEXT SELECTION: words, lines, Shift, select all, wrapped rows and new rows", () => {
  const { sel, press, rows, cx } = selection("@@ -0,0 +1,2 @@\n+const fooBar = baz(1)\n+second line");
  press(1, 8, { click_count: 2 });
  assert.equal(sel.text(), "fooBar");
  assert.equal(sel.dragging, false);
  press(1, 3, { click_count: 3 });
  assert.equal(sel.text(), "const fooBar = baz(1)");
  press(1, 6);
  press(2, 6, { modifiers: { shift: true } });
  assert.equal(sel.text(), "fooBar = baz(1)\nsecond");
  assert.equal(sel.selectAll(cx), true);
  assert.equal(sel.text(), "@@ -0,0 +1,2 @@\nconst fooBar = baz(1)\nsecond line");
  sel.bind("list", { rows: [...rows] }, sel.rows);
  assert.equal(sel.text(), "", "new rows (the diff read again) drop the selection");
  press(1, 0);
  sel.press({ local_position: { x: 595, y: 45 }, bounds: { width: 600, height: 100 }, click_count: 1, modifiers: { shift: true } }, cx);
  assert.equal(sel.text(), "", "a press on the scrollbar strip is ignored");
  const w = selection("@@ -0,0 +1 @@\n+alpha beta gamma delta", 20);
  w.press(1, 0);
  w.move(2, 3);
  assert.equal(w.sel.text(), "alpha beta gamma del", "a wrapped row continues on its next visual row");
  w.sel.close();
  assert.equal(w.sel.scroll.released, true);
});

test("DIFF TEXT SELECTION: a drag below the pane scrolls a row per tick and selects to it", () => {
  const { sel, press, scrolls } = selection(`@@ -0,0 +1,20 @@\n${Array.from({ length: 20 }, (_, i) => `+line ${i}`).join("\n")}`);
  const beats = [], cx = { notify() {}, timer: { every: (ms, fn) => { const b = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; beats.push(b); return b; } } };
  assert.deepEqual(scrolls, [0], "a list shown first starts at its top");
  press(1, 0);
  sel.drag({ local_position: { x: 60, y: 330 }, bounds: { width: 600, height: 100 }, pressed_button: "left" }, cx);
  assert.equal(sel.head.row, 4, "past the bottom the pointer counts at the edge, not on hidden rows");
  assert.equal(beats.length, 1);
  assert.equal(beats[0].ms, 40);
  beats[0].fn(cx);
  assert.deepEqual(scrolls, [0, 5]);
  assert.equal(sel.head.row, 5);
  sel.drag({ local_position: { x: 60, y: 50 }, bounds: { width: 600, height: 100 }, pressed_button: "left" }, cx);
  assert.equal(beats[0].cancelled, true, "back inside: no more scrolling");
  sel.bind("list", { rows: sel.source }, sel.rows);
  sel.bind("other", null, null);
  assert.deepEqual(scrolls, [0, 5], "a file still loading draws no list: no scroll yet");
  sel.bind("other", { rows: sel.source }, sel.rows);
  assert.deepEqual(scrolls, [0, 5, 0], "another file's list starts at its top once drawn; the same list keeps its place");
  const end = selection("@@ -0,0 +1,2 @@\n+first\n+last line");
  const endCx = { notify() {}, timer: { every: (_ms, fn) => ({ fn, cancel() {} }) } };
  end.press(1, 2);
  for (let i = 0; i < 2; i++) {
    end.sel.drag({ local_position: { x: 50, y: 500 }, bounds: { width: 600, height: 100 }, pressed_button: "left" }, endCx);
    assert.equal(end.sel.text(), "rst\nlast line", "past the bottom with no row left: the selection stays at the diff's end");
    assert.equal(end.sel.beat, null, "and no scroll timer");
  }
  end.sel.drag({ local_position: { x: 50, y: -40 }, bounds: { width: 600, height: 100 }, pressed_button: "left" }, endCx);
  assert.equal(end.sel.text(), "@@ -0,0 +1,2 @@\nfi", "past the top: the diff's start");
});

test("DIFF TEXT SELECTION: tabs copy as tabs; the window listeners are drawn only during a drag", () => {
  const { sel, press, move } = selection("@@ -0,0 +1,2 @@\n+\tif (a) {\n+\t\treturn 1");
  press(1, 0);
  move(2, 14);
  assert.equal(sel.text(), "\tif (a) {\n\t\treturn", "the shown spaces map back to the tabs");
  press(1, 2);
  move(1, 6);
  assert.equal(sel.text(), "\tif", "a tab half covered counts whole");
  const pane = () => {
    const view = load("../diff-view.js", "diffPane, DiffSelection, diffRows", { div: element, h_flex: element, v_flex: element, v_virtual_list: element, Scrollbar: { vertical: element },
      settings: () => ({ zoom: 1 }), rowSpans: () => null, syntaxColors: () => ({}), VirtualListScrollHandle: { new: () => ({ scroll_to_item() {}, release() {} }) } });
    const s = new view.DiffSelection(), diff = { rows: view.diffRows("@@ -0,0 +1 @@\n+x") };
    return { view, handlers: (dragging) => { s.dragging = dragging; return view.diffPane("d", diff, {}, "mono", {}, s).handlers; } };
  };
  const { handlers } = pane();
  assert.ok(handlers(false).on_mouse_down && !handlers(false).on_window_mouse_move, "idle: no window-wide listener");
  assert.ok(handlers(true).on_window_mouse_move && handlers(true).on_window_mouse_up);
});

test("DIFF TEXT SELECTION: Cmd+A selects the diff, Cmd+C copies it; a step or Edit clears it", async () => {
  const { d, cx, jobs } = diffDialog();
  await Promise.all(jobs);
  const copied = [];
  const key = (k, mods = {}) => { let stopped = false; d.keyDown({ key: k, modifiers: mods }, { ...cx, write_to_clipboard: (t) => copied.push(t), stop_propagation() { stopped = true; } }); return stopped; };
  d.textSel.bind("b", d.diffs.get("b"), null);
  assert.equal(key("c", { platform: true }), false, "nothing selected: Cmd+C goes on");
  assert.equal(key("a", { platform: true }), true);
  assert.equal(key("c", { platform: true }), true);
  assert.deepEqual(copied, ["@@ -1 +1 @@"]);
  key("down");
  assert.equal(d.textSel.text(), "", "another file clears it");
  d.textSel.bind("c", { rows: [{ kind: "", text: "x" }] }, null);
  d.textSel.selectAll(cx);
  d.split.total = 400;
  d.split.listOpen = true;
  assert.equal(key("c", { platform: true }), false, "a stacked view's open file list: no copy of the hidden diff");
  d.split.listOpen = false;
  d.toggleMode(cx);
  assert.equal(d.textSel.text(), "", "Edit clears it");
  d.searchFocused = true;
  d.mode = "diff";
  assert.equal(key("a", { platform: true }), false, "the search keeps its own Cmd+A");
});

// COPY FILE: the copy icon over the diff pane's top right copies the shown file's whole text as Edit shows it (working
// tree, `git show` for a commit, the parent's for a deleted file; read again on each click, also in Edit; only the last
// click's read is copied); a check, then back; a binary file copies nothing and shows why; a press on it starts no
// text selection; a stacked dialog has it too; none in a remote dialog.
test("COPY FILE: the copy icon copies the whole shown file, as Edit shows it", async () => {
  const { rawArgs } = load("git.js", "rawArgs", { exports: {} });
  const reads = [], shows = [], copied = [], timers = [];
  const disk = { "/repo/b": "line 1\nline 2\n", "/repo/c": "a\0b" };
  const env = { ...dialogUi, rawArgs, Editor: { new: element }, MAX_EDIT: 400000, newEditor: (text) => fakeCode(text),
    readTextFile: async (path) => { reads.push(path); return disk[path] ?? null; },
    exec: async (_p, args) => { if (args[0] === "show") { shows.push(args[1]); return { code: 0, stdout: `shown ${args[1]}` }; } return { code: 0, stdout: "@@ -1 +1 @@" }; } };
  const icon = (d) => find(d.render(), "git-diff-copy");
  const { d, cx, jobs } = diffDialog(env);
  await Promise.all(jobs);
  // The harness's spawn hands its own cx on (an AsyncContext, which also writes the clipboard and has a timer).
  const tools = { write_to_clipboard: (text) => copied.push(text), timer: { after: (ms, fn) => timers.push([ms, fn]) }, stop_propagation() {} };
  Object.assign(cx, tools);
  icon(d).handlers.on_click({}, cx);
  await Promise.all(jobs);
  assert.deepEqual(copied, ["line 1\nline 2\n"]);
  assert.equal(d.copied.path, "b");
  assert.equal(icon(d).style.tooltip?.[0], "Copied");
  assert.equal(timers.at(-1)[0], 1500);
  timers.at(-1)[1]({ notify() {} });
  assert.equal(d.copied, null, "the check goes back to the copy icon");
  // In Edit: the same text, read again (line endings as on disk).
  d.toggleMode(cx);
  await Promise.all(jobs);
  const before = reads.length;
  icon(d).handlers.on_click({}, cx);
  await Promise.all(jobs);
  assert.equal(reads.length, before + 1);
  assert.equal(copied.at(-1), "line 1\nline 2\n");
  // A press on the icon stops there: no diff text selection starts.
  let stopped = false;
  icon(d).handlers.on_mouse_down({}, { ...cx, stop_propagation() { stopped = true; } });
  assert.ok(stopped);
  // Two clicks before the first read ends: only the last one is copied.
  let slow;
  const late = diffDialog({ ...env, readTextFile: (path) => (path === "/repo/b" ? new Promise((r) => { slow = () => r("old"); }) : Promise.resolve(disk[path] ?? "new")) });
  Object.assign(late.cx, tools);
  await Promise.all(late.jobs);
  icon(late.d).handlers.on_click({}, late.cx);
  late.d.select(0, late.cx);
  icon(late.d).handlers.on_click({}, late.cx);
  slow();
  await Promise.all(late.jobs);
  assert.equal(copied.at(-1), "new", "the older read does not overwrite the newer copy");
  assert.equal(late.d.copied.path, "a");
  // A binary file: nothing copied, the reason in the tooltip for 3 s.
  d.toggleMode(cx);
  d.select(2, cx);
  await Promise.all(jobs);
  const count = copied.length;
  icon(d).handlers.on_click({}, cx);
  await Promise.all(jobs);
  assert.equal(copied.length, count);
  assert.deepEqual({ ...d.copied }, { path: "c", error: "Binary file" });
  assert.equal(icon(d).style.tooltip?.[0], "Can't copy: Binary file");
  assert.equal(timers.at(-1)[0], 3000);
  // A deleted file comes from `git show`.
  const shown = diffDialog(env, { files: [{ path: "a" }, { path: "gone", status: "D" }] });
  Object.assign(shown.cx, tools);
  await Promise.all(shown.jobs);
  icon(shown.d).handlers.on_click({}, shown.cx);
  await Promise.all(shown.jobs);
  assert.equal(copied.at(-1), "shown HEAD:gone");
  assert.deepEqual(shows, ["HEAD:gone"], "one `git show` per copy, none for the working tree");
  const narrow = diffDialog(env).d;
  narrow.split.total = 400;
  assert.ok(narrow.split.stacked() && icon(narrow), "a stacked dialog has it over its diff");
});

// GIT ACCOUNT OF THE URL: the helper answers `get` with the token of the gh account the remote URL names, through gh on
// PATH; anything else (no URL user, no host, no gh, gh failing, store / erase) gets no answer and exit 0.
test("the URL-user credential helper gives the named gh account's token and nothing else", (t) => {
  const [flag, value] = urlUser();
  assert.equal(flag, "-c");
  assert.ok(value.startsWith("credential.helper=!"));
  const script = value.slice("credential.helper=!".length);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-cred-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const bin = path.join(temp, "bin"), empty = path.join(temp, "empty");
  fs.mkdirSync(bin); fs.mkdirSync(empty);
  fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\n[ "$*" = "auth token --hostname example.test --user alice" ] && { echo tok-a; exit 0; }\nexit 1\n', { mode: 0o755 });
  const sh = spawnSync("sh", ["-c", "command -v sh"], { encoding: "utf8" }).stdout.trim();
  const run = (op, input, dirs = [bin]) => spawnSync(sh, ["-c", `${script} "$@"`, "helper", op], { input, encoding: "utf8", env: { PATH: [...dirs, path.dirname(sh)].join(":") } });
  const ask = (lines) => `protocol=https\n${lines}\n`;
  const ok = run("get", ask("host=example.test\nusername=alice\n"));
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, "username=alice\npassword=tok-a\n");
  for (const [op, input, dirs] of [["get", ask("host=example.test\n")], ["get", ask("username=alice\n")], ["get", ask("host=example.test\nusername=bob\n")],
    ["get", ask("host=example.test\nusername=alice\n"), [empty]], ["store", ask("host=example.test\nusername=alice\npassword=x\n")], ["erase", ask("host=example.test\nusername=alice\n")]]) {
    const r = run(op, input, dirs);
    assert.equal(r.status, 0, `${op} ${input}`);
    assert.equal(r.stdout, "", `${op} ${input}`);
  }
});
