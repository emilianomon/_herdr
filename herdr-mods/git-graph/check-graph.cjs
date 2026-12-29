const assert = require("node:assert/strict");
const { integration } = require("../integration-fixture.cjs");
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
  const m = { root, origin, temp, calls: [], shared: {}, stages: [], generated: 0, cache: {} };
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
  const push = load("push.js", "runPush,pendingOrigin,pipelineFor", { ...integration("/w/herdr", {}, "/w/orchestrator"), ...shared, ...m.lock, READ: m.gitHelpers.READ });
  m.generate = async () => { m.generated++; return "✨ feature: add test content"; };
  m.push = (extra = {}) => push.runPush(m.context(), { exec: m.exec, generate: (...args) => m.generate(...args), timer: m.timer, cache: m.cache, progress: (step) => m.stages.push(step), ...extra });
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

test("generation and commit failures preserve staged work and reuse only matching messages", async (t) => {
  const m = fixture(t);
  m.write("a", "one"); m.generate = async () => { throw new Error("generation unavailable"); };
  await assert.rejects(m.push(), /generation unavailable/);
  assert.equal(m.context().head, null);
  assert.ok(m.git("diff", "--cached", "--stat").includes("a"));
  m.generate = async () => { m.generated++; return "🧹 chore: add content"; };
  m.override = async (program, args) => program === "git" && args[0] === "commit" ? { code: 1, stdout: "", stderr: "hook rejected commit" } : null;
  await assert.rejects(m.push(), /hook rejected/);
  m.override = null; await m.push();
  assert.equal(m.generated, 1);
});

test("index changes during generation stop the commit and invalidate the message", async (t) => {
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

test("shared locking excludes a PR action and releases on failure", async (t) => {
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
  const result = await m.pushModule.runPush(m.context(), { exec: m.exec, generate: m.generate, timer: m.timer, cache: m.cache, progress: (s) => m.stages.push(s), made });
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
  const again = await m.pushModule.runPush(m.context(), { exec: m.exec, generate: m.generate, timer: m.timer, cache: {}, progress() {} });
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

function element() {
  const target = { children: [], handlers: {}, styles: {} };
  const proxy = new Proxy(target, { get(node, key) {
    if (key === "node") return node;
    if (key === "children") return (kids) => { node.children.push(...kids); return proxy; };
    if (key in node) return node[key];
    return (...args) => {
      if (key === "child") node.children.push(args[0]);
      else if (key === "when") { if (args[0]) args[1](proxy); }
      else if (key.startsWith("on_")) node.handlers[key] = args.at(-1);
      else node.styles[key] = args;
      return proxy;
    };
  } });
  return proxy;
}

const descendants = (el) => !el || typeof el !== "object" ? [] : [el.node, ...el.node.children.flatMap(descendants)];

test("uncommitted files are sorted by full path, untracked files included", () => {
  const { parseStatus } = load("git.js", "parseStatus");
  const files = parseStatus(" M src/z/index.ts\0 D src/m/old.ts\0?? src/a/new.ts\0?? src/m/index.ts\0");
  assert.deepEqual(Array.from(files, (f) => f.path), ["src/a/new.ts", "src/m/index.ts", "src/m/old.ts", "src/z/index.ts"]);
  assert.deepEqual(Array.from(files, (f) => f.status), ["A", "A", "D", "M"]);
});

// PUSH RUNNER: push-runner.js with the stubs of env (runPush, pipelineFor, exec, notify); its job registry is its own.
function runnerModule(env = {}) {
  return load("push-runner.js", "makeJob, pushJob, queueJob, runJob, watchJob, unwatchJob, failJob, PushRunner", {
    div: element, exec: async () => ({ code: 1, stdout: "", stderr: "" }), notify() {}, generateMessage: async () => "m", READ: [], HERDR_DIR: "/h",
    runPush: async () => { throw new Error("runPush not stubbed"); }, pipelineFor: async () => null, acquireOperation: () => ({ release() {} }),
    operationId: ({ root, on }) => JSON.stringify([on ?? null, root]), ...env });
}

function diffDialog(env = {}, spec = {}) {
  const scrolled = [], stored = {};
  const base = { shared: (key) => stored[key], setShared: (key, value) => { stored[key] = value; }, settings: () => ({ zoom: 1 }), VirtualListScrollHandle: { new: () => ({ scroll_to_item: (i) => scrolled.push(i), release() {} }) },
    READ: [], diffArgs: () => [], diffAllArgs: () => ["all"], diffContent: (...a) => load("git.js", "diffContent", { exports: {} }).diffContent(...a),
    InputState: { new: () => searchState() }, exec: async () => ({ code: 0, stdout: "@@ -1 +1 @@" }), syntaxColors: () => ({}), rowSpans: () => null, highlighter: () => null,
    SpinPool: function SpinPool() {}, beginSpinners() {}, spinner: () => element(), operationBusy: () => false, notify() {}, generateMessage: async () => "m",
    runPush: async () => { throw new Error("runPush not stubbed"); }, pipelineFor: async () => ({}), ...env };
  const view = load("../diff-view.js", "FilesSplit, filesColumn, diffPane, DiffSelection, diffRows, PAINT_ROWS, STACK_BELOW", base);
  const runner = env.runner ?? runnerModule(base);
  const { DiffDialog } = load("diff-dialog.js", "DiffDialog", { ...base, ...view, ...runner, ...env,
    props: () => ({ root: "/repo", on: null, head: "a", commit: { hash: "*", parents: [], uncommitted: true }, title: "Uncommitted changes",
      files: [{ path: "a" }, { path: "b" }, { path: "c" }], index: 1, ...spec }) });
  const d = new DiffDialog(), jobs = [];
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }) };
  cx.spawn = (fn) => jobs.push(fn({ ...cx, sleep: async () => {} }));
  d.init(cx);
  return { d, cx, jobs, scrolled, stored, runner };
}

function searchState() {
  const handlers = {}, state = { text: "", focused: 0, handlers };
  Object.assign(state, { on: (event, fn) => { handlers[event] = fn; }, value: () => state.text, set_value: (v) => { state.text = v; },
    focus: () => { state.focused++; }, type: (v, cx) => { state.text = v; handlers.change({}, cx); } });
  return state;
}

test("diffAllArgs reads the listed files' changes with no context lines and literal paths", () => {
  const { diffAllArgs } = load("git.js", "diffAllArgs", { exports: {} });
  const base = ["-c", "core.quotePath=false"], opts = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U0", "--src-prefix=a/", "--dst-prefix=b/"];
  const only = ["--", ":(literal)a b", ":(literal)*.ts"];
  assert.deepEqual([...diffAllArgs({ uncommitted: true }, ["a b", "*.ts"])], [...base, "diff", ...opts, "HEAD", ...only]);
  assert.deepEqual([...diffAllArgs({ hash: "a".repeat(40), parents: [] }, ["a b", "*.ts"])], [...base, "show", ...opts, "--format=", "a".repeat(40), ...only]);
  assert.deepEqual([...diffAllArgs({ hash: "a".repeat(40), parents: ["b".repeat(40)] }, ["a b", "*.ts"])], [...base, "diff", ...opts, "b".repeat(40), "a".repeat(40), ...only]);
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
  const ids = nodeIds(d), text = JSON.stringify(descendants(d.render()).map((n) => n.children));
  assert.ok(ids.includes("git-diff-search-clear"));
  assert.ok(!ids.includes("git-diff-files"));
  assert.match(text, /No files match/);
  assert.match(text, /0 of 3/);
});

test("esc clears the search first, then closes; cmd+f and / focus the search", () => {
  const closed = [];
  const { d, cx } = diffDialog({ closeOverlay: (o) => closed.push(o) }, { overlay: "o" });
  const key = (k, mods = {}) => d.keyDown({ key: k, modifiers: mods }, { ...cx, stop_propagation() {} });
  d.content = new Map();
  d.search.type("b", cx);
  assert.deepEqual(d.shown, [1]);
  key("escape");
  assert.equal(d.query, "");
  assert.equal(d.search.value(), "");
  assert.deepEqual(d.shown, [0, 1, 2]);
  assert.deepEqual(closed, []);
  key("escape");
  assert.deepEqual(closed, ["o"]);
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
  d.split.start({ click_count: 2, position: { x: 0 } }, { ...cx, stop_propagation() {} });
  assert.equal(d.split.width, 280);
  assert.equal(stored["git-graph.diff-files-width"], 280);
  assert.equal(d.split.drag, null);
});

const nodeIds = (d) => descendants(d.render()).map((n) => n.styles.id?.[0]).filter(Boolean);
const stubButton = (_t, id, text, _primary, action, disabled) => typeof text === "string" ? element().id(id).on_click(action).child(disabled ? `${text} (off)` : text)
  : element().id(id).on_click(action).child(text).child(disabled ? "(off)" : "");
const dialogUi = { div: element, h_flex: element, v_flex: element, image: element, svg: element, Input: { new: element }, v_virtual_list: element, Scrollbar: { vertical: element },
  theme: () => ({}), agentButton: stubButton };

const PUSH = { ctx: { root: "/repo", on: null, current: "feature/x", head: "a" }, enabled: true };

test("the diff dialog footer has Edit and a primary Push, only in a local repo; no Prompt or Explain; Chat only with its hook", () => {
  const primary = [];
  const { d, cx } = diffDialog({ ...dialogUi, agentButton: (t, id, text, isPrimary, ...rest) => { primary.push([id, isPrimary]); return stubButton(t, id, text, isPrimary, ...rest); } }, { push: PUSH });
  const nodes = descendants(d.render()), ids = nodes.map((n) => n.styles.id?.[0]).filter((id) => /^git-diff-(raw|prompt|chat|push|explain)$/.test(id));
  assert.deepEqual(ids, ["git-diff-raw", "git-diff-push"]);
  assert.deepEqual(primary.filter(([id]) => id !== "git-diff-raw"), [["git-diff-push", true]]);
  const label = () => descendants(d.render()).find((n) => n.styles.id?.[0] === "git-diff-raw").children[0];
  assert.equal(label(), "Edit", "the whole-file button reads Edit");
  d.toggleMode(cx);
  assert.equal(label(), "Diff", "in the Edit view it reads Diff");
  // REVIEW CHAT: the contained Review's footer has Chat (its spec.chat hook: the dialog with the chat), left of Push.
  let chats = 0;
  const contained = diffDialog({ ...dialogUi }, { push: PUSH, chat: () => chats++ }).d;
  const cids = nodeIds(contained).filter((id) => /^git-diff-(raw|chat|push)$/.test(id));
  assert.deepEqual(cids, ["git-diff-raw", "git-diff-chat", "git-diff-push"]);
  clickId(contained, "git-diff-chat", {});
  assert.equal(chats, 1);
  assert.ok(!nodeIds(diffDialog({ ...dialogUi }).d).includes("git-diff-push"), "no Push without the panel's push props");
  const off = diffDialog({ ...dialogUi }, { push: { ...PUSH, enabled: false } }).d;
  assert.ok(descendants(off.render()).some((n) => n.children.includes("Push (off)")));
  const remote = diffDialog({ ...dialogUi }, { on: "m1", push: PUSH }).d;
  assert.ok(!nodeIds(remote).includes("git-diff-raw") && !nodeIds(remote).includes("git-diff-push"));
});

test("Push in the diff dialog pushes and closes (embedded: its Review tab reads again); a refused push offers Merge origin and push", async () => {
  const closed = [], notes = [], runs = [];
  const env = { ...dialogUi, closeOverlay: (id) => closed.push(id), notify: (n) => notes.push(n.title),
    runPush: async (ctx, o) => { runs.push(ctx); o.progress("Pushing"); return { root: "/repo", on: null, branch: "feature/x" }; },
    pipelineFor: async () => ({ url: "https://actions", message: "run" }) };
  const { d, cx, jobs, stored } = diffDialog(env, { push: PUSH, overlay: "diff-1" });
  cx.timer = {};
  clickId(d, "git-diff-push", cx);
  assert.equal(d.pushState.label, "Pushing");
  const busy = descendants(d.render()).find((n) => n.styles.id?.[0] === "git-diff-push");
  assert.ok(busy.children.includes("(off)") && descendants(busy.children[0]).some((n) => n.children.includes("Pushing")), "busy: spinner + step label, no second click");
  d.keyDown({ key: "escape" }, { ...cx, stop_propagation() {} });
  d.outside(cx);
  assert.deepEqual(closed, [], "Esc and a press beside wait for the push");
  await Promise.all(jobs);
  assert.deepEqual(JSON.parse(JSON.stringify(runs)), [PUSH.ctx]);
  assert.ok(!("git-graph.push-result" in stored) && !("git-graph.changed" in stored), "no Git panel writes");
  assert.deepEqual(notes, ["Pushed"]);
  assert.deepEqual(closed, ["diff-1"]);

  // Embedded in the Review dialog: the tab stays and its project is read again.
  const reloads = [];
  const embedded = diffDialog(env, { push: PUSH, overlay: "review-1", embedded: true, onPush: (_cx, phase, pushed) => reloads.push([phase, pushed]) });
  embedded.cx.timer = {};
  clickId(embedded.d, "git-diff-push", embedded.cx);
  await Promise.all(embedded.jobs);
  assert.deepEqual(closed, ["diff-1"], "the Review dialog stays open");
  assert.deepEqual(reloads, [["start", false], ["end", true]]);

  const err = Object.assign(new Error("rejected: fetch first"), { reconcile: true, context: { root: "/repo", on: null, branch: "feature/x", current: "feature/x" } });
  const modes = [];
  const failed = diffDialog({ ...env, runPush: async (ctx, o) => { modes.push([ctx.branch ?? null, o.reconcile]); if (!o.reconcile) throw err; return { root: "/repo", branch: "feature/x" }; } }, { push: PUSH, overlay: "diff-2" });
  failed.cx.timer = {};
  clickId(failed.d, "git-diff-push", failed.cx);
  await Promise.all(failed.jobs);
  assert.deepEqual(closed, ["diff-1"], "a failed push keeps the dialog");
  const note = descendants(failed.d.render()).find((n) => n.styles.id?.[0] === "git-diff-push-error");
  assert.ok(note.children.includes("rejected: fetch first"));
  assert.ok(descendants(failed.d.render()).some((n) => n.children.includes("Merge origin and push")), "origin moved: merge and push");
  clickId(failed.d, "git-diff-push", failed.cx);
  await Promise.all(failed.jobs);
  assert.deepEqual(modes, [[null, false], ["feature/x", true]], "the retry merges origin, from the refused push's context");
  assert.deepEqual(closed, ["diff-1", "diff-2"]);

  // A commit made before the push failed: the retry starts from the new HEAD.
  const seen = [];
  const retry = diffDialog({ ...env, runPush: async (ctx) => { seen.push(ctx.head); throw new Error("offline"); },
    exec: async (_p, args) => (args.includes("rev-parse") ? { code: 0, stdout: "c2\n" } : args.includes("symbolic-ref") ? { code: 0, stdout: "feature/x\n" } : { code: 0, stdout: "@@ -1 +1 @@" }) },
    { push: PUSH, overlay: "diff-3" });
  retry.cx.timer = {};
  clickId(retry.d, "git-diff-push", retry.cx);
  await Promise.all(retry.jobs);
  clickId(retry.d, "git-diff-push", retry.cx);
  await Promise.all(retry.jobs);
  assert.deepEqual(seen, ["a", "c2"]);
});

test("the diff dialog header has Fork right of VS Code, opening the repo root, only in a local repo", () => {
  const calls = [];
  const { d } = diffDialog({ ...dialogUi, openInVSCode: (root, file) => calls.push(["vscode", root, file]), openInFork: (root) => calls.push(["fork", root]) });
  const ids = nodeIds(d);
  assert.ok(ids.includes("graph-diff-vscode") && ids.indexOf("graph-diff-vscode") < ids.indexOf("graph-diff-fork"));
  clickId(d, "graph-diff-vscode", {});
  clickId(d, "graph-diff-fork", {});
  assert.deepEqual(calls, [["vscode", "/repo", "b"], ["fork", "/repo"]]);
  const remote = diffDialog({ ...dialogUi }, { on: "m1" }).d;
  assert.ok(!nodeIds(remote).includes("graph-diff-vscode") && !nodeIds(remote).includes("graph-diff-fork"));
  assert.ok(!ids.includes("graph-diff-fetch"), "Fetch only with the Review dialog's hook");
  assert.ok(!ids.includes("git-diff-fetch"), "Fetch only with the Review dialog's hook");
  // REVIEW HEADING: the Review dialog's mode replaces the file name, highlighted; other dialogs keep the file name.
  const texts = (dlg) => descendants(dlg.render()).flatMap((n) => n.children ?? []).filter((c) => typeof c === "string");
  assert.ok(!ids.includes("graph-diff-heading") && texts(d).includes("b"));
  const headed = diffDialog({ ...dialogUi }, { heading: "Diff from feature/x to origin/release" }).d;
  assert.ok(nodeIds(headed).includes("graph-diff-heading"));
  assert.ok(texts(headed).includes("Diff from feature/x to origin/release") && !texts(headed).includes("b"), "the heading replaces the file name");
  // FETCH (Review): a footer button right of Edit and left of Push, none in the header; a click runs the hook; busy
  // shows a spinner and takes no click; a failure shows at the footer's left.
  const runs = [];
  let busy = false, failed = null;
  const review = diffDialog({ ...dialogUi }, { fetch: { busy: () => busy, error: () => failed, run: () => runs.push(1) },
    push: { ctx: { root: "/repo" }, enabled: true } }).d;
  const rids = nodeIds(review);
  assert.ok(!rids.includes("graph-diff-fetch"), "no Fetch icon in the header");
  assert.equal(rids.indexOf("git-diff-fetch"), rids.indexOf("git-diff-raw") + 1);
  assert.equal(rids.indexOf("git-diff-push"), rids.indexOf("git-diff-fetch") + 1);
  clickId(review, "git-diff-fetch", {});
  assert.deepEqual(runs, [1]);
  busy = true;
  const fetch = descendants(review.render()).find((n) => n.styles.id?.[0] === "git-diff-fetch");
  assert.ok(fetch.children.includes("(off)"), "no second fetch while one runs");
  busy = false;
  failed = "could not resolve host";
  const note = descendants(review.render()).find((n) => n.styles.id?.[0] === "git-diff-push-error");
  assert.ok(note.children.includes("could not resolve host"));
  // RAW ON THE RIGHT: the error at the footer's left, then Edit, Fetch and Push.
  const fids = nodeIds(review).filter((id) => /^git-diff-(push-error|raw|fetch|push)$/.test(id));
  assert.deepEqual(fids, ["git-diff-push-error", "git-diff-raw", "git-diff-fetch", "git-diff-push"]);
});

function fakeCode(text) {
  const code = { text, handlers: [], value: () => code.text, on: (_event, handler) => code.handlers.push(handler), release() { code.released = true; },
    type(value) { code.text = value; code.handlers.forEach((h) => h({}, { notify() {} })); } };
  return code;
}

function editDialog(env = {}, spec = {}) {
  const writes = [], disk = { "/repo/b": "x\r\ny" };
  const made = diffDialog({ ...dialogUi, Editor: { new: element }, MAX_EDIT: 400000, newEditor: (text) => fakeCode(text),
    readTextFile: async (path) => disk[path] ?? null,
    writeFile: async (full, value, options) => { writes.push([full, value, { ...options }]); return value; }, ...env }, spec);
  return { ...made, writes };
}

const clickId = (d, id, cx) => descendants(d.render()).find((n) => n.styles.id?.[0] === id).handlers.on_click({}, cx);

// PUSH RUNNER: the Push runs in the runner copy, so the Review dialog closes while it runs; one
// opened again follows it; a Push no shown dialog follows ends in a macOS notification.
function runnerBench(extra = {}) {
  const execs = [], notes = [], beats = [], spawned = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const env = { ...dialogUi, notify: (n) => notes.push(n.title), closeOverlay: (id) => extra.closed?.push(id),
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

test("PUSH RUNNER: the Review's Push runs in the runner; Esc closes the dialog meanwhile and the push ends in a notification", async () => {
  const closed = [];
  const b = runnerBench({ closed });
  const pr = new b.runner.PushRunner();
  pr.init(b.cx);
  const reloads = [];
  const { d, cx } = diffDialog({ ...b.env, runner: b.runner }, { push: PUSH, overlay: "review-1", embedded: true,
    onPush: (_cx, phase, pushed) => reloads.push([phase, pushed]) });
  cx.timer = b.timer;
  clickId(d, "git-diff-push", cx);
  assert.equal(d.pushing(), true, "the button shows the push");
  assert.equal(d.pinned(), false, "the runner runs it: nothing holds the dialog");
  assert.ok(b.runner.pushJob(PUSH.ctx), "the repo's running job");
  b.tickAll(); // the runner starts it
  assert.equal(d.pushState.label, "Generating");
  d.keyDown({ key: "escape" }, { ...cx, stop_propagation() {} });
  assert.deepEqual(closed, ["review-1"], "Esc closes during the push");
  d.close();
  b.release();
  await Promise.all(b.spawned);
  assert.deepEqual(b.notes, ["Pushed"]);
  const mac = b.execs.find(([program, , script]) => program === "sh" && /terminal-notifier/.test(script));
  assert.ok(mac, "a macOS notification: no shown dialog follows it");
  assert.deepEqual(mac.slice(-2), ["Pushed", "feature/x · Pushed · GitHub Actions"]);
  assert.equal(b.runner.pushJob(PUSH.ctx), null, "ended: no running job");
  assert.deepEqual(reloads, [["start", false]], "a closed dialog hears no end");
});

test("PUSH RUNNER: a dialog opened during the push follows it, shows its end and sends no notification", async () => {
  const b = runnerBench({ fail: "network unavailable" });
  const pr = new b.runner.PushRunner();
  pr.init(b.cx);
  const first = diffDialog({ ...b.env, runner: b.runner }, { push: PUSH, overlay: "review-1", embedded: true, onPush() {} });
  first.cx.timer = b.timer;
  clickId(first.d, "git-diff-push", first.cx);
  b.tickAll();
  first.d.close();
  const reloads = [];
  const again = diffDialog({ ...b.env, runner: b.runner }, { push: PUSH, overlay: "review-2", embedded: true,
    onPush: (_cx, phase, pushed) => reloads.push([phase, pushed]) });
  // diffDialog's init ran without a timer: follow by hand, as its followBeat does.
  assert.equal(again.d.pushing(), true, "opened during the push: it shows it");
  b.release();
  await Promise.all(b.spawned);
  again.d.followJob(again.cx);
  assert.deepEqual(reloads, [["end", false]]);
  assert.equal(again.d.pushState.error, "network unavailable", "the error stays shown");
  assert.ok(!b.execs.some(([, , script]) => /terminal-notifier/.test(script ?? "")), "seen: no notification");
});

test("PUSH RUNNER: with no runner the Push runs in the dialog's copy, which stays open; a runner that goes fails its jobs", async () => {
  const closed = [];
  const b = runnerBench({ closed });
  const ends = [];
  const { d, cx, jobs } = diffDialog({ ...b.env, runner: b.runner }, { push: PUSH, overlay: "review-1", embedded: true, onPush: (_cx, phase, pushed) => ends.push([phase, pushed]) });
  cx.timer = b.timer;
  clickId(d, "git-diff-push", cx);
  assert.equal(d.pinned(), true, "no runner: pinned to this copy");
  d.keyDown({ key: "escape" }, { ...cx, stop_propagation() {} });
  d.outside(cx);
  assert.deepEqual(closed, [], "Esc and a press beside wait for it");
  b.release();
  await Promise.all(jobs);
  assert.deepEqual(ends, [["start", false], ["end", true]], "its own end, at once");
  assert.equal(d.pinned(), false);

  const c = runnerBench();
  const pr = new c.runner.PushRunner();
  pr.init(c.cx);
  const job = c.runner.makeJob(PUSH.ctx);
  assert.equal(c.runner.queueJob(job), true);
  pr.close();
  assert.equal(job.state.busy, false);
  assert.match(job.state.error, /push runner stopped/);
  assert.equal(c.runner.queueJob(c.runner.makeJob(PUSH.ctx)), false, "a closed runner takes no job");
});

// PUSH RUNNER review fixes: the Review holds Esc while any tab pins a Push (spec.held); a pinned job its copy drops ends
// as failed and a late end of it is ignored; a view made before a job another copy started follows it.
test("PUSH RUNNER: held by another tab, a failed pinned job stays failed, and a view adopts a later job", async () => {
  const closed = [];
  const b = runnerBench({ closed });
  const { d, cx } = diffDialog({ ...b.env, runner: b.runner }, { push: PUSH, overlay: "review-1", embedded: true, held: () => true, onPush() {} });
  cx.timer = b.timer;
  d.keyDown({ key: "escape" }, { ...cx, stop_propagation() {} });
  d.outside(cx);
  assert.deepEqual(closed, [], "another tab's pinned Push holds the dialog");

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

  const c = runnerBench();
  const { d: view, cx: vcx } = diffDialog({ ...c.env, runner: c.runner }, { push: PUSH, overlay: "review-1", embedded: true, onPush() {} });
  vcx.timer = c.timer;
  assert.equal(view.job ?? null, null);
  const pr = new c.runner.PushRunner();
  pr.init(c.cx);
  const other = c.runner.makeJob(PUSH.ctx);
  c.runner.queueJob(other);
  view.followJob(vcx);
  assert.equal(view.job, other, "the view follows a job started after it was made");
  assert.equal(view.pushing(), true);
  view.close();
  pr.close();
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
  await ff.pushModule.runPush({ ...ff.context(), head: start }, { exec: ff.exec, generate: ff.generate, timer: ff.timer, cache: {}, progress() {}, reconcile: true, made: ffMade });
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

test("Edit shows only for a file in a local repo that is not deleted", () => {
  assert.ok(nodeIds(editDialog().d).includes("git-diff-edit"));
  assert.ok(!nodeIds(editDialog({}, { on: "m1" }).d).includes("git-diff-edit"));
  assert.ok(!nodeIds(editDialog({}, { files: [{ path: "b", status: "D" }], index: 0 }).d).includes("git-diff-edit"));
});

test("Save writes the working tree file against its disk text and drops its cached diff", async () => {
  const { d, cx, jobs, writes } = editDialog();
  await Promise.all(jobs);
  assert.ok(d.diffs.has("b"));
  d.toggleMode(cx);
  await Promise.all(jobs);
  assert.equal(d.edit.disk, "x\r\ny");
  d.save(cx);
  assert.equal(writes.length, 0);
  assert.ok(nodeIds(d).includes("git-diff-save"));
  d.edit.code.type("x\nz");
  assert.equal(d.edit.dirty, true);
  d.keyDown({ keystroke: "cmd-s", key: "s" }, { ...cx, stop_propagation() {} });
  await Promise.all(jobs);
  assert.deepEqual(writes, [["/repo/b", "x\nz", { disk: "x\r\ny", crlf: true, force: false }]]);
  assert.equal(d.edit.dirty, false);
  assert.equal(d.edit.disk, "x\nz");
  assert.ok(!d.diffs.has("b"));
});

test("clicking through files in Edit mode keeps one file read in flight and opens only the last", async () => {
  const pending = {}, read = [];
  const { d, cx, jobs } = editDialog({ readTextFile: (path) => { read.push(path); return new Promise((r) => { pending[path] = r; }); } });
  d.toggleMode(cx);
  d.select(2, cx); d.select(0, cx);
  assert.deepEqual(read, ["/repo/b"]);
  pending["/repo/b"]("old"); await new Promise(setImmediate);
  pending["/repo/a"]("last"); await Promise.all(jobs);
  assert.deepEqual(read, ["/repo/b", "/repo/a"]);
  assert.equal(d.edit.path, "a");
  assert.equal(d.edit.code.value(), "last");
});

test("a refused write shows the conflict bar and Overwrite writes with force", async () => {
  let refuse = true;
  const { d, cx, jobs, writes } = editDialog({ writeFile: async (full, value, options) => {
    writes.push([full, value, { ...options }]);
    if (refuse) { refuse = false; throw new Error("changed on disk"); }
    return value;
  } });
  d.toggleMode(cx);
  await Promise.all(jobs);
  d.edit.code.type("new");
  d.save(cx);
  await Promise.all(jobs);
  assert.equal(d.edit.conflict, "changed on disk");
  clickId(d, "git-diff-conflict-overwrite", { ...cx, stop_propagation() {} });
  await Promise.all(jobs);
  assert.deepEqual(writes.map((w) => w[2].force), [false, true]);
  assert.equal(d.edit.conflict, null);
});

test("unsaved edits hold a file change until Discard, and Edit mode leaves arrows to the editor", async () => {
  const { d, cx, jobs } = editDialog();
  let stopped = 0;
  const kx = { ...cx, stop_propagation() { stopped++; } };
  d.toggleMode(cx);
  await Promise.all(jobs);
  d.edit.code.type("changed");
  d.edit.focused = true;
  d.keyDown({ key: "down" }, kx);
  assert.equal(stopped, 0);
  assert.equal(d.index, 1);
  d.edit.focused = false;
  d.toggleMode(cx);
  assert.equal(d.mode, "diff");
  d.keyDown({ key: "down" }, kx);
  assert.equal(d.index, 1);
  assert.ok(d.ask);
  assert.ok(nodeIds(d).includes("git-diff-ask-discard"));
  const code = d.edit.code;
  d.answer("discard", cx);
  assert.equal(d.index, 2);
  assert.equal(d.edit, null);
  assert.equal(code.released, true);
});

test("a press beside the diff dialog closes it and asks first with unsaved edits", async () => {
  const closed = [];
  const env = { closeOverlay: (id) => closed.push(id) };
  const { d, cx, jobs } = editDialog(env, { overlay: "diff-1" });
  const out = descendants(d.render()).find((n) => n.styles.id?.[0] === "git-graph-diff").handlers.on_mouse_down_out;
  d.toggleMode(cx);
  await Promise.all(jobs);
  d.edit.code.type("changed");
  out({}, cx);
  assert.deepEqual(closed, []);
  assert.ok(nodeIds(d).includes("git-diff-ask-discard"));
  d.answer("discard", cx);
  assert.deepEqual(closed, ["diff-1"]);
  const clean = editDialog(env, { overlay: "diff-2" }).d;
  clean.outside(cx);
  assert.deepEqual(closed, ["diff-1", "diff-2"]);
});

test("writeFile keeps CRLF and checks against the disk text, or the current file when forced", async () => {
  const writes = [];
  const { writeFile } = load("../code-editor.js", "writeFile", { readTextFile: async () => "now", writeTextFile: async (...args) => { writes.push(args); return null; } });
  assert.equal(await writeFile("/f", "a\nb", { disk: "a\r\nc", crlf: true, force: false }), "a\r\nb");
  await writeFile("/f", "a", { disk: "old", crlf: false, force: true });
  assert.deepEqual(writes, [["/f", "a\r\nb", "a\r\nc"], ["/f", "a", "now"]]);
});

// RESPONSIVE MODES: the panel's × outside wide mode, the phone toolbar, fitted overlays and the stacked diff dialog.
const modeEnv = (mode, extra = {}) => ({ shared: (key) => (key === "herdr.responsive" ? { mode, short: false, region: "terminal" } : undefined), ...extra });
const graphUi = { div: element, h_flex: element, v_flex: element, image: element, svg: element, available: () => false, icon: (name) => name };

test("a narrow diff dialog stacks the file list under a Files bar; a pick folds it; the footer wraps", () => {
  const { d, cx } = diffDialog({ ...dialogUi });
  d.split.total = 1000;
  let ids = nodeIds(d);
  assert.ok(ids.includes("git-diff-resize") && !ids.includes("git-diff-files-bar"), "the side split stays when wide");
  const wideNodes = descendants(d.render()), wideRaw = wideNodes.find((n) => n.styles.id?.[0] === "git-diff-raw");
  const wideFooter = wideNodes.find((n) => n.children.some((c) => c?.node === wideRaw));
  assert.ok(wideFooter.styles.h[0] === 48 && !wideFooter.styles.flex_wrap);
  d.split.total = 500;
  let nodes = descendants(d.render());
  ids = nodes.map((n) => n.styles.id?.[0]);
  assert.ok(ids.includes("git-diff-files-bar") && !ids.includes("git-diff-resize"));
  assert.ok(nodes.some((n) => n.children.includes("Files ▾")) && nodes.some((n) => n.children.includes("Loading diff…")));
  const raw = nodes.find((n) => n.styles.id?.[0] === "git-diff-raw");
  const footer = nodes.find((n) => n.children.some((c) => c?.node === raw));
  assert.ok(footer.styles.flex_wrap && !footer.styles.h, "the footer buttons wrap");
  nodes.find((n) => n.styles.id?.[0] === "git-diff-files-bar").handlers.on_click({}, cx);
  nodes = descendants(d.render());
  assert.ok(nodes.some((n) => n.children.includes("Files ▴")) && !nodes.some((n) => n.children.includes("Loading diff…")));
  nodes.find((n) => n.handlers.on_item_click).handlers.on_item_click("0:a", cx);
  assert.equal(d.split.listOpen, false);
  assert.equal(d.index, 0);
  d.keyDown({ key: "f", modifiers: { platform: true } }, { ...cx, stop_propagation() {} });
  assert.equal(d.split.listOpen, true, "⌘F opens the list to reach the search");
});

// REVIEW DIALOG (references/panels.md): the space row's Review lists each project's uncommitted files (against HEAD).
test("REVIEW DIALOG: a review base replaces HEAD in the diff, search and raw reads; a bad base is refused", () => {
  const g = load("git.js", "diffArgs, diffAllArgs, rawArgs, reviewFilesArgs, joinFilesZ", { exports: {} });
  const base = "c".repeat(40), commit = { hash: "*", parents: [], uncommitted: true, base };
  assert.deepEqual([...g.diffArgs(commit, "a")], ["diff", "--no-color", "--no-ext-diff", "--no-textconv", base, "--", "a"]);
  assert.equal(g.diffAllArgs(commit, ["a"]).includes(base), true);
  assert.equal(g.diffAllArgs(commit, ["a"]).includes("HEAD"), false);
  assert.deepEqual([...g.rawArgs(commit, { path: "a", status: "D" })], ["show", `${base}:a`]);
  assert.equal(g.rawArgs(commit, { path: "a", status: "M" }), null);
  assert.deepEqual([...g.diffArgs({ uncommitted: true }, "a")].at(-3), "HEAD");
  assert.throws(() => g.diffArgs({ uncommitted: true, base: "--output=x" }, "a"), /Invalid commit identity/);
  assert.throws(() => g.reviewFilesArgs("HEAD"), /Invalid commit identity/);
  assert.deepEqual([...g.reviewFilesArgs(base).status], ["-c", "diff.autoRefreshIndex=true", "diff", "-z", "--no-renames", "--no-ext-diff", base, "--name-status"]);
  const z = g.joinFilesZ("M\0a b\0A\0say \"hi\".txt\0D\0tab\tx\0", "1\t2\ta b\0-\t-\tsay \"hi\".txt\0");
  assert.deepEqual(JSON.parse(JSON.stringify(z)), [{ path: "a b", status: "M", add: 1, del: 2, binary: false },
    { path: 'say "hi".txt', status: "A", add: 0, del: 0, binary: true }, { path: "tab\tx", status: "D", add: 0, del: 0 }]);
});

// GIT ACCOUNT OF THE URL: the real helper args of git-operation.js.
const urlUser = () => load("../git-operation.js", "GH_URL_USER", { shared: () => null, setShared() {} }).GH_URL_USER;

function reviewModule(env = {}) {
  const g = load("git.js", "READ, STATUS, parseStatus, joinFilesZ, reviewFilesArgs", { exports: {} });
  const push = load("push.js", "pendingOrigin, LONG", { ...integration("/w/herdr", {}, "/w/orchestrator"), READ: g.READ, shared: () => null, acquireOperation() {} });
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
  assert.deepEqual(JSON.parse(JSON.stringify(p.push.ctx)), { root, on: null, current: "feature/x", head: p.head, branches: [], remotes: ["origin"] });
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

test("REVIEW DIALOG: one embedded diff dialog per project tab, Ctrl+] / [ switch, other keys and the outside press go to the shown tab", async () => {
  const made = [], closed = [];
  class DiffDialog {
    init(_cx, spec) { this.spec = spec; this.handle = { focus() {} }; made.push(this); }
    outside() { this.outsides = (this.outsides ?? 0) + 1; }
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
  assert.equal(made[0].spec.embedded, true);
  assert.equal(made[0].spec.commit.base, "c".repeat(40));
  assert.equal(made[0].spec.overlay, "ov");
  d.keyDown({ key: "]", modifiers: { platform: true, shift: true } }, cx); // Herdr's global tab.next: not the dialog's
  assert.equal(d.at, 1);
  assert.equal(made[0].spec.key, "p1-");
  d.keyDown({ key: "down", modifiers: {} }, cx); // a key with the focus on the tab strip goes to the shown dialog
  assert.deepEqual(made[0].keys, ["]", "down"]);
  d.keyDown({ key: "]", modifiers: { control: true } }, cx);
  assert.equal(d.at, 0); // wraps; the empty project makes no dialog
  assert.equal(made.length, 1);
  d.outside();
  assert.deepEqual(closed, ["overlay:ov"]); // no dialog in the tab: the review closes itself
  d.keyDown({ key: "[", modifiers: { control: true } }, cx);
  assert.equal(d.at, 1);
  d.outside();
  assert.equal(made[0].outsides, 1);
  d.close();
  assert.deepEqual(closed, ["overlay:ov", "/b"]);
});

// PUSH / FETCH (Review): each tab's diff dialog gets Push, the Fetch hook and a reload after a
// push; Cmd+Shift+P (herdr-tabs "palette") presses the shown tab's Push; Fetch runs git fetch in the shown project only.
test("REVIEW DIALOG: Cmd+Shift+P pushes the shown tab; Fetch fetches the shown project, then its tab reads again", async () => {
  const made = [], execs = [], store = {}, polls = [];
  let busy = false;
  class DiffDialog {
    init(_cx, spec) { this.spec = spec; this.handle = { focus() {} }; this.pushes = 0; made.push(this); }
    push() { this.pushes++; }
    pushing() { return Boolean(this.busy); }
    close() { this.closed = true; }
    render() { return element(); }
  }
  const files = [{ path: "a", status: "M", add: 1, del: 0 }];
  const push = { ctx: { root: "/b" }, enabled: true };
  const { ReviewDialog, REVIEW_PUSH, FETCH } = reviewModule({ DiffDialog, props: () => ({ space: "s1", overlay: "ov" }),
    spaces: () => [{ id: "s1", name: "work", tabs: [] }], operationBusy: () => busy,
    shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; },
    exec: async (program, args, opts) => { execs.push([program, args, opts]); return program === "env" ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "" }; } });
  const d = new ReviewDialog(), jobs = [];
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }), spawn: (fn) => jobs.push(fn(cx)), timer: { every: (ms, fn) => { if (ms === 40) polls.push(fn); } } };
  store[REVIEW_PUSH] = { at: 5 }; // a press before the open is not for this dialog
  d.init(cx);
  await Promise.all(jobs.splice(0));
  d.projects = [{ root: "/a", label: "a", files: [], more: 0, target: "release" }, { root: "/b", label: "b", head: "h", base: "c".repeat(40), files, more: 0, push, source: "release" }];
  d.state = "ready";
  d.show(1, cx);
  assert.equal(made[0].spec.push, push);
  assert.equal(typeof made[0].spec.onPush, "function");
  assert.equal(made[0].spec.fetch.busy(), false);
  polls[0](cx);
  assert.equal(made[0].pushes, 0);
  store[REVIEW_PUSH] = { at: 6 };
  polls[0](cx);
  polls[0](cx);
  assert.equal(made[0].pushes, 1, "one press, one push");
  store[REVIEW_PUSH] = { at: 7.5 };
  polls[0](cx);
  assert.equal(made[0].pushes, 2);
  // A press while the project is fetched (the fetch on open) waits for the fetch, then pushes once; a tab change drops it.
  d.projects[1].fetching = true;
  store[REVIEW_PUSH] = { at: 7.6 };
  polls[0](cx);
  polls[0](cx);
  assert.equal(made[0].pushes, 2, "no push while the fetch runs");
  d.projects[1].fetching = false;
  polls[0](cx);
  polls[0](cx);
  assert.equal(made[0].pushes, 3, "the held press pushes once the fetch ends");
  d.projects[1].fetching = true;
  store[REVIEW_PUSH] = { at: 7.7 };
  polls[0](cx);
  d.at = 0;
  polls[0](cx);
  d.at = 1;
  d.projects[1].fetching = false;
  polls[0](cx);
  assert.equal(made[0].pushes, 3, "a tab change drops the held press");

  // A re-read while the tab's Push runs waits for it, then runs (a pushed tab is read again).
  made[0].busy = true;
  await d.reload(1, cx);
  assert.equal(made[0].closed, undefined, "a pushing view is not replaced");
  assert.equal(d.projects[1].reloadPending, true);
  assert.equal(made[0].spec.blocked(), false);
  made[0].busy = false;
  made[0].spec.onPush(cx, "end", false); // a failed push keeps its view and error: the held re-read is dropped
  assert.equal(d.projects[1].reloadPending, false);

  // Fetch: the shown project only, the long timeout, then the tab is made again from a fresh read.
  made[0].spec.fetch.run(cx);
  assert.equal(made[0].spec.fetch.busy(), true);
  await Promise.all(jobs.splice(0));
  const fetches = execs.filter(([program]) => program === "env");
  assert.deepEqual(JSON.parse(JSON.stringify(fetches.map(([, args, opts]) => [args, opts.cwd, opts.timeout]))), [[JSON.parse(JSON.stringify(FETCH)), "/b", 600000]]);
  assert.equal(made[0].closed, true, "the old tab view goes");
  const fresh = d.projects[1];
  assert.ok(fresh !== undefined && fresh.root === "/b" && fresh.fetching === undefined, "the project was read again");
  assert.equal(fresh.error, "No commits yet"); // this stub's git answers nothing: the tab shows its message with Fetch
  const node = (id) => descendants(d.render(cx)).find((n) => n.styles.id?.[0] === id);
  assert.ok(node("review-fetch")?.handlers.on_click, "Fetch is on");
  assert.ok(node("review-push") && !node("review-push").handlers.on_click, "Push shows, off: nothing to push");

  // A tab with nothing to list: the centered label, the target as its detail, Fetch on and Push off.
  d.projects[1] = { root: "/b", label: "b", head: "h", base: "h", files: [], more: 0, target: "release", push: { ctx: { root: "/b", on: null, current: "feature/x", head: "h" }, enabled: false } };
  const texts = node("review-empty").children.flatMap(descendants).flatMap((n) => n.children.filter((c) => typeof c === "string"));
  assert.deepEqual(texts, ["No diff to display here", "vs origin/release"]);
  assert.ok(node("review-footer") && node("review-fetch")?.handlers.on_click);
  assert.ok(node("review-push") && !node("review-push").handlers.on_click, "Push off with no commits to push");

  // A tab with no changes but commits to push: Push beside Fetch, and Cmd+Shift+P presses it.
  d.projects[1] = { root: "/b", label: "b", head: "h", base: "h", files: [], more: 0, target: "release", push: { ctx: { root: "/b", on: null, current: "feature/x", head: "h" }, enabled: true } };
  assert.ok(node("review-push")?.handlers.on_click, "Push on: commits to push");
  store[REVIEW_PUSH] = { at: 8 };
  polls[0](cx);
  assert.equal(d.projects[1].pushState.busy, true);
  assert.equal(store["git-graph.review"].busy, true, "Cmd+Shift+R leaves a pushing dialog open");
  await Promise.all(jobs.splice(0));
  assert.equal(d.projects[1].pushState?.busy ?? false, false);
  for (let i = 0; i < 50 && d.projects[1].reloading; i++) await new Promise((r) => setImmediate(r)); // the pushed tab's re-read
  assert.equal(d.projects[1].reloading, undefined);
  // A Git action already running in the repo: no fetch, its reason shown.
  busy = true;
  d.fetch(1, cx);
  assert.equal(execs.filter(([program]) => program === "env").length, 1);
  assert.match(d.projects[1].fetchError, /already running/);
});

// PUSH RUNNER: a bare tab's Push (no diff, commits to push) runs in the runner too: the open flag stays not busy, Esc
// closes, and a dialog opened again during it follows it to its end.
test("PUSH RUNNER: a Review tab with no diff pushes through the runner and the dialog closes meanwhile", async () => {
  const store = {}, closed = [], execs = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const runner = runnerModule({ exec: async (program, args) => { execs.push([program, ...args]); return { code: 0, stdout: "", stderr: "" }; },
    runPush: async (ctx) => { await gate; return { root: ctx.root, branch: "feature/x" }; } });
  const { ReviewDialog } = reviewModule({ runner, props: () => ({ space: "s1", overlay: "ov" }), spaces: () => [{ id: "s1", name: "work", tabs: [] }],
    shared: (k) => store[k] ?? null, setShared: (k, v) => { store[k] = v; }, closeOverlay: (id) => closed.push(id) });
  const spawned = [], beats = [];
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }), spawn: (fn) => spawned.push(fn(cx)), stop_propagation() {},
    timer: { every: (ms, fn) => { beats.push(fn); return { cancel() {} }; } } };
  const pr = new runner.PushRunner();
  pr.init(cx);
  const bare = () => ({ root: "/b", label: "b", head: "h", files: [], more: 0, target: "release", push: { ctx: { root: "/b", on: null, current: "feature/x", head: "h" }, enabled: true } });
  const d = new ReviewDialog();
  d.init(cx);
  await Promise.all(spawned.splice(0));
  d.projects = [bare()];
  d.state = "ready";
  d.at = 0;
  d.pushBare(0, cx);
  assert.equal(d.projects[0].pushState.busy, true);
  assert.equal(store["git-graph.review"].busy, false, "the runner runs it: Cmd+Shift+R may close the dialog");
  assert.equal(d.anyPinned(), false);
  beats.forEach((fn) => fn(cx)); // the runner starts it
  const running = spawned.splice(0);
  d.keyDown({ key: "escape", modifiers: {} }, cx);
  assert.deepEqual(closed, ["ov"], "Esc closes during the push");
  d.close();
  // Opened again during the push: the tab follows the running job.
  const again = new ReviewDialog();
  again.init(cx);
  await Promise.all(spawned.splice(0));
  again.projects = [bare()];
  again.state = "ready";
  again.projects.forEach((p, i) => { const live = runner.pushJob(p.push.ctx); if (live) again.attachBare(i, p, live); });
  assert.equal(again.projects[0].pushState?.busy, true, "it shows the running push");
  release();
  await Promise.all(running);
  assert.ok(!execs.some(([, , script]) => /terminal-notifier/.test(script ?? "")), "a dialog follows it: no notification");
  const reloads = [];
  again.reload = async (at) => { reloads.push(at); };
  beats.forEach((fn) => fn(cx));
  await Promise.all(spawned.splice(0));
  assert.equal(again.projects[0].job, null, "its end was handled");
  assert.deepEqual(reloads, [0], "the pushed tab is read again");
});

// FETCH ON OPEN (Review): each project is fetched once as the dialog opens (the short timeout);
// then only its Push state is read again, in place: the tab view stays.
test("REVIEW DIALOG: opening fetches every project once, then refreshes its Push in place (uncommitted) or reads it again (branch)", async (t) => {
  const { root, git, sh } = reviewRepo(t);
  const made = [], fetches = [], store = {}, polls = [];
  class DiffDialog {
    init(_cx, spec) { this.spec = spec; this.handle = { focus() {} }; this.pushes = 0; made.push(this); }
    push() { this.pushes++; }
    pushing() { return false; }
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
    const d = new ReviewDialog(), jobs = [];
    const cx = { notify() {}, focus_handle: () => ({ focus() {} }), spawn: (fn) => jobs.push(fn(cx)), timer: { every: (ms, fn) => { if (ms === 40) polls.push(fn); } } };
    d.init(cx);
    return { d, cx, drain: async () => { while (jobs.length) await Promise.all(jobs.splice(0)); } };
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
  assert.equal(made[0].spec.push, a.d.projects[0].push, "the view takes the fresh Push state");
  assert.equal(a.d.projects[0].push.dirty, 4);
  polls.at(-1)(a.cx);
  assert.equal(made[0].pushes, 1, "the press made while reading pushes once the fetch ends");
  a.d.close();

  // A clean clone: its branch diff. A fetch that moves nothing keeps the view (selection, scroll, search stay).
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "all");
  const b = await open();
  await b.drain();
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

test("REVIEW DIALOG: an embedded diff dialog leaves the outside press to its parent", () => {
  const presses = [];
  const el = () => { const e = new Proxy({}, { get: (_o, k) => (k === "when" ? (c, f) => (c ? f(e) : e) : k === "on_mouse_down_out" ? (fn) => { presses.push(fn); return e; } : () => e) }); return e; };
  const ui = { div: el, v_flex: el, h_flex: el, svg: el, image: el, Input: { new: el }, v_virtual_list: el, Scrollbar: { vertical: el }, agentButton: el, theme: () => ({}) };
  const { d } = diffDialog(ui, { embedded: true });
  d.render();
  assert.equal(presses.length, 0);
  const plain = diffDialog(ui);
  plain.d.render();
  assert.equal(presses.length, 1);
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
  active = "pr"; // hidden: nothing read
  watch(cx);
  assert.equal(jobs.length, 0);
  active = "review"; // shown again: read again
  watch(cx);
  assert.equal(jobs.length, 1);
  await Promise.all(jobs.splice(0));
  d.keyDown({ key: "escape", modifiers: {} }, cx);
  d.outside();
  assert.deepEqual(closed, [], "Esc and an outside press leave it");
  active = "pr";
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
  const ids = (el) => descendants(el).map((n) => n.styles.id?.[0]).filter(Boolean);
  assert.ok(!ids(d.render(cx)).includes("review-tabs"));
  assert.ok(ids(d.headPart({})).includes("review-tabs") && ids(d.headPart({})).includes("graph-diff-header"));
  assert.ok(ids(d.footPart({})).includes("git-diff-footer"));
  // A tab click in the head waits for the main copy's tick, then runs with its context.
  const tab = descendants(d.headPart({})).find((n) => n.styles.id?.[0] === "review-tab-1");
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
  const handlers = () => bar.render().node.handlers;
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
  assert.deepEqual(c.bar.render().node.styles.bg, ["accent"], "marked until the dialog re-opens");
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
  assert.deepEqual(esc.bar.render().node.styles.bg, ["accent"]);
  esc.m.line.close(); // Herdr closed the popup
  esc.m.beats[0](esc.cx);
  assert.equal(esc.bar.drawn, null, "the bar redraws by itself");
  assert.deepEqual(esc.bar.render().node.styles.bg, ["border"]);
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
    const [line] = c.m.line.render().node.children;
    assert.equal(line.node.styles[key][0], at);
    c.up();
    assert.equal(c.m.line.render().node.children.length, 0);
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
    const nodes = () => descendants(d.render()), sized = (list, id, w) => list.find((n) => id.test(n.styles.id?.[0] ?? "")).handlers.on_size_change({ width: w, height: 600 }, c);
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
    const probe = (w) => { nodes().find((n) => /-probe$/.test(n.styles.id?.[0] ?? "")).handlers.on_size_change({ width: w, height: 20 }, c); nodes(); };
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
    return { view, handlers: (dragging) => { s.dragging = dragging; return view.diffPane("d", diff, {}, "mono", {}, s).node.handlers; } };
  };
  const { handlers } = pane();
  assert.ok(handlers(false).on_mouse_down && !handlers(false).on_window_mouse_move, "idle: no window-wide listener");
  assert.ok(handlers(true).on_window_mouse_move && handlers(true).on_window_mouse_up);
  const plain = pane().view.diffPane("d", { rows: [] }, {}, "mono", {}).node.handlers;
  assert.ok(!plain.on_mouse_down, "the PR viewer (no selection) draws no selection handlers");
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
  const icon = (d) => descendants(d.render()).find((n) => n.styles.id?.[0] === "git-diff-copy");
  const { d, cx, jobs } = diffDialog(env);
  await Promise.all(jobs);
  // The harness's spawn hands its own cx on (an AsyncContext, which also writes the clipboard and has a timer).
  const tools = { write_to_clipboard: (text) => copied.push(text), timer: { after: (ms, fn) => timers.push([ms, fn]) }, stop_propagation() {} };
  Object.assign(cx, tools);
  assert.ok(icon(d), "a local dialog has the copy icon");
  icon(d).handlers.on_click({}, cx);
  await Promise.all(jobs);
  assert.deepEqual(copied, ["line 1\nline 2\n"]);
  assert.equal(d.copied.path, "b");
  assert.equal(icon(d).styles.tooltip?.[0], "Copied");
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
  assert.equal(icon(d).styles.tooltip?.[0], "Can't copy: Binary file");
  assert.equal(timers.at(-1)[0], 3000);
  // A commit's file comes from `git show`; a deleted one from its parent.
  const parent = "1".repeat(40), hash = "2".repeat(40);
  const commit = { hash, parents: [parent] };
  const shown = diffDialog(env, { commit, files: [{ path: "a" }, { path: "gone", status: "D" }], index: 0 });
  Object.assign(shown.cx, tools);
  await Promise.all(shown.jobs);
  icon(shown.d).handlers.on_click({}, shown.cx);
  await Promise.all(shown.jobs);
  shown.d.select(1, shown.cx);
  await Promise.all(shown.jobs);
  icon(shown.d).handlers.on_click({}, shown.cx);
  await Promise.all(shown.jobs);
  assert.deepEqual(copied.slice(-2), [`shown ${hash}:a`, `shown ${parent}:gone`]);
  assert.deepEqual(shows, [`${hash}:a`, `${parent}:gone`], "one `git show` per copy, none for the working tree");
  const narrow = diffDialog(env).d;
  narrow.split.total = 400;
  assert.ok(narrow.split.stacked() && icon(narrow), "a stacked dialog has it over its diff");
  assert.ok(!icon(diffDialog(env, { on: "m1" }).d), "no copy icon in a remote dialog");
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
