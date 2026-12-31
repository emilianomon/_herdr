import { acquireOperation, GH_URL_USER } from "./git-operation.js";
import { READ } from "./git.js";
import { INTEGRATION_BRANCHES } from "./settings.js"; // the Settings Orchestrator folder's workflow values

const output = (r) => {
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "Git command failed");
  return r.stdout.trim();
};

const pendingCounts = new Map();
// LONG PUSHES: Herdr's exec stops a program after 30 s by default; staging,
// committing and sending large files take longer, so they get Herdr's cap.
export const LONG = 600_000;
const FINISHABLE = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"];

export async function pendingOrigin(git, branch, head, { root, on } = {}) {
  if (!branch || !head) return 0;
  const remote = await git([...READ, "rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`]);
  if (![0, 1].includes(remote.code)) throw new Error((remote.stderr || remote.stdout).trim());
  const target = remote.code === 0 ? remote.stdout.trim() : null;
  const key = JSON.stringify([on ?? null, root, head, target]);
  if (pendingCounts.has(key)) return pendingCounts.get(key);
  const count = Number(output(await git([...READ, "rev-list", "--count", ...(target ? [`${target}..${head}`] : [head])])));
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("Cannot read the number of unpushed commits");
  pendingCounts.set(key, count);
  if (pendingCounts.size > 64) pendingCounts.delete(pendingCounts.keys().next().value);
  return count;
}

// REVIEW COMMIT NOTE: made gets { sha, branch, subject } of each commit this Push makes (the commit, a finished or
// reconcile merge, a GH013 recut), also when its push fails after it.
export async function runPush(ctx, { exec, generate, timer, progress = () => {}, reconcile = false, made = [] }) {
  const branch = ctx.branch ?? ctx.current;
  if (!ctx.root || !branch) throw new Error("Select a repository with a named branch before pushing");
  const lock = acquireOperation(ctx, timer), git = (args) => exec("git", args, { cwd: ctx.root, on: ctx.on, timeout: LONG });
  const network = (args) => exec("sh", ["-c", 'GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=0 exec git "$@"', "sh", ...GH_URL_USER, ...args], { cwd: ctx.root, on: ctx.on, timeout: LONG });
  let expectedHead = ctx.head, origin = ctx.origin;
  const step = (label) => { lock.renew(); progress(label); };
  const record = (sha, branchName, message) => made.push({ sha, branch: branchName, subject: String(message ?? "").split("\n")[0].trim() });
  const identity = async () => {
    lock.verify();
    const actualBranch = output(await git([...READ, "symbolic-ref", "--quiet", "--short", "HEAD"]));
    const h = await git([...READ, "rev-parse", "--verify", "-q", "HEAD"]);
    if (![0, 1].includes(h.code)) output(h);
    const head = h.code === 0 ? h.stdout.trim() : null;
    const url = output(await git([...READ, "remote", "get-url", "--push", "--all", "origin"]));
    if (!url || url.includes("\n")) throw new Error("Configure exactly one push URL for origin");
    if (actualBranch !== branch || head !== expectedHead || (origin !== undefined && url !== origin)) throw new Error("The branch, HEAD, or origin changed; refresh and retry");
    origin = url;
    return head;
  };
  // FINISH THE MERGE: Push finishes a merge, or a single cherry-pick or revert, that
  // is waiting for its commit (e.g. an uncommitted target merge); a rebase or a sequence still stops it.
  const operations = async () => {
    const r = await exec("sh", ["-c", 'for name in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply sequencer; do path=$(git rev-parse --git-path "$name") || exit 2; if [ -e "$path" ]; then printf "%s\\n" "$name"; fi; done; exit 0'], { cwd: ctx.root, on: ctx.on });
    if (r.code !== 0) throw new Error("Cannot verify Git operation state");
    return r.stdout.split("\n").filter(Boolean);
  };
  const unmerged = async () => {
    const r = await git([...READ, "ls-files", "--unmerged", "-z"]);
    if (r.code !== 0) output(r);
    const paths = new Map();
    for (const entry of r.stdout.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const file = entry.slice(tab + 1);
      const [, oid, stage] = entry.slice(0, tab).split(" ");
      if (!paths.has(file)) paths.set(file, new Map());
      paths.get(file).set(stage, oid);
    }
    return paths;
  };
  // Resolved in the file but not added: both sides present, no conflict marker left (any marker size) and not
  // still our side untouched (git leaves ours, with no markers, for a binary or `-merge` file), so staging is safe.
  // A path with a side missing (modify / delete), a marker or our untouched side stays for the user.
  const settle = async () => {
    const paths = await unmerged();
    if (!paths.size) return;
    const both = [...paths].filter(([, stages]) => stages.has("2") && stages.has("3")).flatMap(([file, stages]) => [file, stages.get("2")]);
    const r = both.length ? await exec("sh", ["-c", 'while [ $# -gt 1 ]; do f=$1; ours=$2; shift 2; if [ -f "$f" ] && ! [ -L "$f" ] && ! grep -qE "^(<{7,}|>{7,})( |$)" -- "$f" && [ "$(git hash-object -- "$f")" != "$ours" ]; then printf "%s\\0" "$f"; fi; done; exit 0', "sh", ...both], { cwd: ctx.root, on: ctx.on }) : { code: 0, stdout: "" };
    if (r.code !== 0) output(r);
    const clean = r.stdout.split("\0").filter(Boolean);
    if (clean.length) { step("Staging"); output(await git(["--literal-pathspecs", "add", "--", ...clean])); }
  };
  const listed = (files) => ` in ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` +${files.length - 3}` : ""}`;
  const active = async (finishable) => {
    const ops = await operations();
    const stop = ops.find((op) => !finishable || !FINISHABLE.includes(op) || ops.includes("sequencer"));
    if (stop) throw new Error(`Finish the active Git operation (${stop}) before pushing`);
    return ops;
  };
  const idle = async (finishable = false) => {
    const ops = await active(finishable);
    const conflicts = [...(await unmerged()).keys()];
    if (conflicts.length) throw new Error(`Resolve merge conflicts${finishable ? listed(conflicts) : ""} before pushing`);
    return ops;
  };
  // Staged conflict markers (a catch-up merge leaves them staged): only in files that differ from the merged
  // commit too, so markers the target itself holds are not blamed on the merge.
  const markers = async (mergeHead) => {
    const r = await git([...READ, "-c", "core.quotePath=false", "diff", "--cached", "--check", "--no-ext-diff"]);
    if (![0, 2].includes(r.code)) output(r);
    let files = [...new Set([...r.stdout.matchAll(/^(.+):\d+: leftover conflict marker$/gm)].map((m) => m[1]))];
    if (files.length && mergeHead) {
      const theirs = new Set(output(await git([...READ, "diff", "--cached", "--name-only", "-z", mergeHead])).split("\0"));
      files = files.filter((file) => theirs.has(file));
    }
    if (files.length) throw new Error(`Conflict markers remain${listed(files)}; resolve them before pushing`);
  };
  const mergeMessage = async (mergeHead) => {
    const head = await exec("sh", ["-c", 'head -n 1 -- "$(git rev-parse --git-path MERGE_MSG)" 2>/dev/null; exit 0'], { cwd: ctx.root, on: ctx.on });
    const first = (head.stdout ?? "").trim();
    let source = /^Merge (?:remote-tracking branch|branch|commit|tag) '([^']+)'/.exec(first)?.[1];
    if (!source) {
      const named = await git([...READ, "name-rev", "--name-only", "--no-undefined", mergeHead]);
      source = named.code === 0 ? named.stdout.trim().replace(/^remotes\//, "") : null;
    }
    source ||= mergeHead.slice(0, 8);
    const subject = `🧹 chore: merge ${source} into ${branch}`;
    if ([...subject].length <= 72) return subject;
    return [...`🧹 chore: merge ${source}`].slice(0, 72).join("");
  };
  // GH013 RECUT: the signed-commit ruleset refuses a branch update that brings in
  // unsigned commits, also old ones already on the target, and nothing pushed to this branch can change that. A new
  // branch `<branch>-v<N>` cut from the target takes the work as one signed commit (the tree of HEAD over the target
  // HEAD holds), so the target is never rewritten and the old branch stays as it is on origin and here.
  const targetOf = async (head) => {
    const base = ctx.on ? null : await prBase(origin, branch, exec, ctx.root);
    for (const name of base ? [base] : [...(INTEGRATION_BRANCHES ?? []), "main", "master"]) {
      const ref = await git([...READ, "rev-parse", "--verify", "-q", `refs/remotes/origin/${name}`]);
      if (ref.code !== 0) continue;
      const sha = ref.stdout.trim();
      if ((await git([...READ, "merge-base", "--is-ancestor", sha, head])).code === 0) return { name, sha };
    }
    return null;
  };
  const freeName = async () => {
    const m = /^(.*)-v(\d+)$/.exec(branch), stem = m ? m[1] : branch;
    for (let n = m ? Number(m[2]) + 1 : 2; n < 100; n++) {
      const name = `${stem}-v${n}`;
      if ((await git([...READ, "rev-parse", "--verify", "-q", `refs/heads/${name}`])).code === 0) continue;
      if (output(await network(["ls-remote", "--heads", "origin", `refs/heads/${name}`]))) continue;
      return name;
    }
    throw new Error("No free name for the recut branch");
  };
  const recut = async (refusal) => {
    const head = expectedHead, target = await targetOf(head);
    if (!target) throw new Error(`${refusal}\n\nGH013 recut: merge the branch's target (its PR base, else release, main or master) into it first`);
    // An unsigned recut is refused the same way, and each later Push would cut one more branch.
    if ((await git([...READ, "config", "--bool", "commit.gpgsign"])).stdout.trim() !== "true")
      throw new Error(`${refusal}\n\nGH013 recut: commit signing is off (commit.gpgsign); turn it on and push again`);
    step("Recutting");
    const name = await freeName();
    const tree = output(await git([...READ, "rev-parse", `${head}^{tree}`]));
    step("Generating");
    const message = await generate({ ...ctx, branch: name, range: [target.sha, tree] });
    if (!message?.trim()) throw new Error("Commit message generation returned an empty message");
    await identity();
    await idle();
    step("Committing");
    const commit = output(await git(["commit-tree", "-S", tree, "-p", target.sha, "-m", message]));
    if (!/^gpgsig /m.test(output(await git([...READ, "cat-file", "commit", commit])))) throw new Error(`${refusal}\n\nGH013 recut: the new commit came out unsigned; check the signing setup and push again`);
    output(await git(["switch", "-q", "-c", name, commit]));
    record(commit, name, message);
    step("Pushing");
    const r = await network(["-c", "push.followTags=false", "-c", "remote.origin.mirror=false", "push", "--porcelain", "--set-upstream", "origin", `HEAD:refs/heads/${name}`]);
    if (r.code !== 0) throw new Error(`Recut to ${name} (GH013), but its push failed: ${(r.stderr || r.stdout).trim()}`);
    return { ...ctx, current: name, branch: name, head: commit, origin, recut: { from: branch, target: target.name } };
  };
  try {
    await identity();
    if (reconcile) {
      await idle();
      if (output(await git([...READ, "status", "--porcelain=v1", "--untracked-files=all"]))) throw new Error("The working tree changed; commit or clear those changes before merging origin");
      step("Fetching origin");
      output(await network(["fetch", "--no-tags", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`]));
      const remoteHead = output(await git([...READ, "rev-parse", "--verify", `refs/remotes/origin/${branch}`]));
      await identity();
      await idle();
      if (output(await git([...READ, "status", "--porcelain=v1", "--untracked-files=all"]))) throw new Error("The working tree changed during fetch; refresh and retry");
      step("Merging origin");
      const before = expectedHead, mergeSubject = "🧹 chore: merge origin into current branch";
      output(await git(["merge", "--no-edit", "-m", mergeSubject, remoteHead]));
      expectedHead = output(await git([...READ, "rev-parse", "HEAD"]));
      if (expectedHead !== before && expectedHead !== remoteHead) record(expectedHead, branch, mergeSubject);
    } else {
      if ((await active(true)).length) await settle();
      const ops = await idle(true);
      const finishing = ops.length > 0;
      const mergeHead = ops.includes("MERGE_HEAD") ? output(await git([...READ, "rev-parse", "--verify", "MERGE_HEAD"])) : null;
      const statusResult = await git([...READ, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
      if (statusResult.code !== 0) output(statusResult);
      const status = statusResult.stdout;
      if (status.split("\0").some((line) => line && (line.startsWith("??") || line[1] !== " "))) {
        step("Staging");
        await identity();
        await idle(true);
        output(await git(["add", "-A"]));
      }
      const changed = await git([...READ, "diff", "--cached", "--quiet", "--no-ext-diff"]);
      if (![0, 1].includes(changed.code)) output(changed);
      if (finishing && !mergeHead && changed.code === 0) throw new Error(`The ${ops.includes("REVERT_HEAD") ? "revert" : "cherry-pick"} in progress is empty; skip or commit it before pushing`);
      // A merge commits even with HEAD's tree: its second parent is the point of it.
      if (changed.code === 1 || mergeHead) {
        const tree = output(await git(["write-tree"]));
        if (finishing) await markers(mergeHead);
        let message;
        if (mergeHead) message = await mergeMessage(mergeHead);
        else {
          step("Generating");
          message = await generate({ ...ctx, branch });
        }
        if (!message?.trim()) throw new Error("Commit message generation returned an empty message");
        await identity();
        await idle(true);
        if (output(await git(["write-tree"])) !== tree) throw new Error("The staged changes changed during generation; retry to generate a new message");
        if (mergeHead) {
          const now = await git([...READ, "rev-parse", "--verify", "-q", "MERGE_HEAD"]);
          if (now.code !== 0 || now.stdout.trim() !== mergeHead) throw new Error("The merge in progress changed; refresh and retry");
        }
        step(mergeHead ? "Committing merge" : "Committing");
        output(await git(["commit", "-m", message]));
        expectedHead = output(await git([...READ, "rev-parse", "HEAD"]));
        record(expectedHead, branch, message);
      }
    }
    await identity();
    await idle(!reconcile);
    if (!expectedHead) throw new Error("There are no commits to push");
    step("Pushing");
    const r = await network(["-c", "push.followTags=false", "-c", "remote.origin.mirror=false", "push", "--porcelain", "--set-upstream", "origin", `HEAD:refs/heads/${branch}`]);
    if (r.code !== 0) {
      if (/GH013/.test(r.stderr + r.stdout) && /verified signatures/i.test(r.stderr + r.stdout) && generate) return await recut((r.stderr || r.stdout).trim());
      const error = new Error((r.stderr || r.stdout).trim() || "Push failed");
      error.reconcile = /^!\t.*\[rejected\].*\((?:fetch first|non-fast-forward)\)/m.test(r.stdout);
      error.context = { ...ctx, current: branch, branch, head: expectedHead, origin };
      throw error;
    }
    return { ...ctx, branch, head: expectedHead, origin };
  } finally { lock.release(); }
}

const repoOf = (origin) => /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(origin ?? "");
// gh as the login that last read a repo of this owner, else the active one, else each other logged-in one.
const readers = new Map(); // owner -> login
async function gh(m, args, exec, cwd) {
  const owner = m[1].toLowerCase(), known = readers.get(owner);
  const as = (login) => (login
    ? exec("sh", ["-c", 'token=$(gh auth token --user "$1") || exit 1; shift; GH_TOKEN="$token" exec gh "$@"', "sh", login, ...args], { cwd })
    : exec("gh", args, { cwd }));
  const first = await as(known);
  if (first.code === 0) return first;
  for (const { login, active } of await ghLogins(exec, cwd)) {
    if (login === known || (active && !known)) continue;
    const r = await as(login);
    if (r.code === 0) { readers.set(owner, login); return r; }
  }
  return first;
}

async function ghLogins(exec, cwd) {
  try {
    const r = await exec("gh", ["auth", "status", "--json", "hosts"], { cwd });
    return JSON.parse(r.stdout).hosts["github.com"].filter((a) => a.state === "success").sort((a, b) => Number(b.active) - Number(a.active));
  } catch { return []; }
}

// The base of the branch's open PR, or null (no GitHub origin, no PR, gh unavailable).
async function prBase(origin, branch, exec, cwd) {
  const m = repoOf(origin);
  if (!m) return null;
  try {
    const r = await gh(m, ["pr", "list", "--repo", `${m[1]}/${m[2]}`, "--head", branch, "--state", "open", "--limit", "1", "--json", "baseRefName"], exec, cwd);
    return JSON.parse(output(r))[0]?.baseRefName ?? null;
  } catch { return null; }
}

async function actionsFor(ctx, exec) {
  const m = repoOf(ctx.origin);
  if (!m || ctx.on) return { message: "Pushed to origin" };
  const args = ["run", "list", "--repo", `${m[1]}/${m[2]}`, "--branch", ctx.branch, "--commit", ctx.head, "--event", "push", "--limit", "1", "--json", "url"];
  try {
    const runs = JSON.parse(output(await gh(m, args, exec, ctx.root)));
    return runs[0]?.url ? { message: "Pushed · GitHub Actions", url: runs[0].url } : { message: "Pushed · no Actions run found yet" };
  } catch { return { message: "Pushed · Actions lookup unavailable" }; }
}

export async function pipelineFor(ctx, exec) {
  const status = await actionsFor(ctx, exec);
  if (!ctx.recut) return status;
  return { ...status, message: `GH013: recut as ${ctx.branch} from origin/${ctx.recut.target}; open its PR on GitHub (${ctx.recut.from} keeps the old one) · ${status.message}` };
}
