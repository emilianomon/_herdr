// Base branch: on an integration branch (settings.js INTEGRATION_BRANCHES, e.g. ["release"]) -> the main branch; hotfix/*
// -> the main branch; else the first integration branch origin has, else the main branch.
// gh calls go to the account that owns the repo: shared `pr-flow.accounts` (pr-flow fills it), else each logged-in
// account in turn (active first); the one that reads the repo is remembered there. Writes use only that account.
import { exec, shared, setShared, notify } from "herdr";
import { acquireOperation, GH_URL_USER } from "./git-operation.js";
import { cheapModel, cheapEffort } from "./models.js"; // _herdr: models.json
import { INTEGRATION_BRANCHES } from "./settings.js"; // _herdr: INTEGRATION CONTRACT workflow values

const ACCOUNTS_KEY = "pr-flow.accounts";
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const WITH_ACCOUNT = 't=$(gh auth token --user "$1") || exit 1; shift; GH_TOKEN="$t" exec gh "$@"';

// owner/name from a GitHub remote URL (https or ssh), else null.
export function repoSlug(url) {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { owner: m[1], slug: `${m[1]}/${m[2]}` } : null;
}

// The main branch and the PR base for `branch`, from the origin refs. null base = no PR from this branch.
export async function baseFor(root, branch) {
  const git = (args) => exec("git", [...READ, ...args], { cwd: root });
  const refs = (await git(["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin"])).stdout.split("\n").map((s) => s.trim()).filter((s) => s && s !== "HEAD");
  const head = (await git(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"])).stdout.trim().replace(/^origin\//, "");
  const main = (head && refs.includes(head) && head) || ["main", "master"].find((b) => refs.includes(b)) || null;
  if (!main || branch === main || branch === "main" || branch === "master") return { main, base: null };
  if (INTEGRATION_BRANCHES.includes(branch) || branch.startsWith("hotfix/")) return { main, base: main };
  return { main, base: INTEGRATION_BRANCHES.find((b) => refs.includes(b)) ?? main };
}

const accounts = () => shared(ACCOUNTS_KEY) ?? {};
const remember = (owner, login) => setShared(ACCOUNTS_KEY, { ...accounts(), [owner]: login });
const as = (login, args) => (login ? exec("sh", ["-c", WITH_ACCOUNT, "sh", login, ...args]) : exec("gh", args));
const out = (r, what) => { if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `gh ${what} failed`); return r.stdout; };

async function logins() {
  const r = await exec("gh", ["auth", "status", "--json", "hosts"]).catch(() => null);
  try {
    return (JSON.parse(String(r?.stdout ?? "{}")).hosts?.["github.com"] ?? [])
      .filter((a) => a.state === "success").sort((a, b) => Number(b.active) - Number(a.active)).map((a) => a.login);
  } catch { return []; }
}

// The open PR of `branch` ({number, url, baseRefName}) or null. Finds and remembers the account for `owner`.
export async function findPr({ owner, slug }, branch) {
  const args = ["pr", "list", "-R", slug, "--head", branch, "--state", "open", "--limit", "1", "--json", "number,url,baseRefName"];
  const key = owner.toLowerCase(), known = accounts()[key] ?? null;
  let first = await as(known, args);
  if (first.code !== 0) {
    for (const login of await logins()) {
      if (login === known) continue;
      const r = await as(login, args);
      if (r.code === 0) { remember(key, login); first = r; break; }
    }
  }
  return JSON.parse(out(first, "pr list"))[0] ?? null;
}

// A gh write with the account remembered for `owner` (findPr runs first and sets it).
export async function ghWrite({ owner }, args) {
  return out(await as(accounts()[owner.toLowerCase()] ?? null, args), args.slice(0, 2).join(" "));
}

// The cheap model (models.json cheapModel) writes the PR title + body: commits and diff against origin/<base>,
// plus the repo PR template. Same sandbox as the commit message (no tools, hooks or MCP servers, nothing saved).
// $1 system, $2 prompt, $3 base, $4 model, $5 effort (empty: none passed).
const PR_SYSTEM = "You write GitHub pull request titles and descriptions. The input is: the base branch, the commits, " +
  "the repository's PR template (or none) and the diff. Reply with ONLY: line 1 = the PR title (imperative mood, at most 12 words, " +
  "no prefix such as 'Title:' or '#'); line 2 = empty; then the description in GitHub Markdown. If a template is given, follow " +
  "its sections and checklist in the same order, fill every section from the changes, keep its checkboxes and tick only the ones " +
  "the changes clearly satisfy, drop its HTML comments. Without a template use the sections Summary, Changes, How to test. " +
  "Be concise and factual. Never credit an AI agent or assistant (Claude, Codex, Grok, Copilot, ChatGPT, an LLM) as author or helper: " +
  "no 'Generated with' line or other AI credit. No code fence around the whole reply, no preamble, no closing remarks.";
const PR_TEXT = [
  "export ENABLE_CLAUDEAI_MCP_SERVERS=false CLAUDE_CODE_AUTO_CONNECT_IDE=0 CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL=1",
  "g() { git --no-optional-locks -c core.fsmonitor=false \"$@\"; }",
  "t=''; for f in .github/pull_request_template.md .github/PULL_REQUEST_TEMPLATE.md docs/pull_request_template.md " +
    "docs/PULL_REQUEST_TEMPLATE.md pull_request_template.md PULL_REQUEST_TEMPLATE.md; do [ -f \"$f\" ] && { t=$f; break; }; done",
  "[ -z \"$t\" ] && t=$(ls .github/PULL_REQUEST_TEMPLATE/*.md 2>/dev/null | head -1)",
  "{",
  "  echo \"### Base branch: $3\"",
  "  echo '### Commits'; g log --no-merges --format='- %s%n%b' \"origin/$3..HEAD\" | head -c 10000",
  "  if [ -n \"$t\" ]; then echo \"### PR template ($t)\"; head -c 12000 \"$t\"; echo; else echo '### PR template: none'; fi",
  "  echo '### Diff'; g diff --no-color --no-ext-diff \"origin/$3...HEAD\"",
  "} | head -c 80000 | claude -p --model \"$4\" ${5:+--effort \"$5\"} --no-session-persistence --settings '{\"disableAllHooks\":true}' " +
    "--strict-mcp-config --mcp-config '{\"mcpServers\":{}}' --tools '' --system-prompt \"$1\" \"$2\"",
].join("\n");

export async function prText(root, base) {
  const r = await exec("sh", ["-c", PR_TEXT, "sh", PR_SYSTEM, "Write the pull request title and description.", base, await cheapModel(), await cheapEffort()], { cwd: root, timeout: 120_000 });
  let lines = r.stdout.replace(/\r/g, "").split("\n");
  if (lines.find((l) => l.trim())?.trim().startsWith("```")) {
    lines = lines.slice(lines.findIndex((l) => l.trim().startsWith("```")) + 1);
    const end = lines.map((l) => l.trim()).lastIndexOf("```");
    if (end >= 0) lines = lines.slice(0, end);
  }
  const at = lines.findIndex((l) => l.trim());
  const title = at < 0 ? "" : lines[at].trim().replace(/^#+\s*/, "").replace(/^title:\s*/i, "").replace(/^["'`*]+|["'`*]+$/g, "").trim();
  const body = at < 0 ? "" : lines.slice(at + 1).join("\n").trim();
  if (r.code !== 0 || !title) throw new Error((r.stderr || r.stdout).trim() || `claude exited with ${r.code}`);
  return { title: title.slice(0, 200), body };
}

export async function prInfoFor(root, branch) {
  const git = (args) => exec("git", [...READ, ...args], { cwd: root });
  const remote = await git(["remote", "get-url", "origin"]);
  const repo = remote.code === 0 ? repoSlug(remote.stdout) : null;
  const { base } = repo ? await baseFor(root, branch) : { base: null };
  if (!base) return null;
  const count = await git(["rev-list", "--count", `origin/${base}..HEAD`]);
  return { repo, base, commits: count.code === 0 ? Number(count.stdout.trim()) || 0 : 0 };
}

export async function readPrContext(cwd, on) {
  if (!cwd) return { reason: "No folder selected" };
  const git = (args) => exec("git", [...READ, ...args], { cwd, on: on ?? undefined });
  const rootResult = await git(["rev-parse", "--show-toplevel"]);
  if (rootResult.code !== 0) return { reason: "No Git repository in this folder" };
  const root = rootResult.stdout.trim();
  const [head, remote] = await Promise.all([
    git(["symbolic-ref", "--quiet", "--short", "HEAD"]), git(["remote", "get-url", "origin"]),
  ]);
  const branch = head.code === 0 ? head.stdout.trim() : null;
  const repo = remote.code === 0 ? repoSlug(remote.stdout) : null;
  if (!branch || !repo) return { root, branch, reason: !branch ? "Select a branch to create a PR" : "No GitHub origin configured" };
  const info = !on ? await prInfoFor(root, branch) : null;
  return { root, on, branch, repo, info, reason: on ? "PR creation is available for local repositories only" : !info ? "No PR base for this branch" : !info.commits ? "No commits to open a PR with" : null };
}

export async function pushRepo(root, on, upstream) {
  const args = upstream ? ["push"] : ["push", "-u", "origin", "HEAD"];
  const r = await exec("sh", ["-c", 'GIT_TERMINAL_PROMPT=0 exec git "$@"', "sh", ...GH_URL_USER, ...args], { cwd: root, on, timeout: 600_000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
}

export async function performPrAction({ root, on, branch, repo, base }, timer, progress) {
  const lock = acquireOperation({ root, on }, timer);
  const step = (label) => { lock.renew(); progress(label); };
  const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
  const verify = async () => {
    lock.verify();
    const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (head.code !== 0 || head.stdout.trim() !== branch) throw new Error("The repository branch changed; retry on the selected branch");
  };
  try {
    await verify();
    const pr = await findPr(repo, branch);
    base = pr?.baseRefName ?? base;
    const upstream = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
    const ahead = upstream.code === 0 ? await git(["rev-list", "--count", "@{u}..HEAD"]) : null;
    if (ahead && ahead.code !== 0) throw new Error((ahead.stderr || ahead.stdout).trim());
    if (upstream.code !== 0 || Number(ahead.stdout.trim()) > 0) {
      step("Pushing…");
      await verify();
      await pushRepo(root, on, upstream.code === 0);
    }
    step("Writing PR…");
    const fetched = await exec("sh", ["-c", 'GIT_TERMINAL_PROMPT=0 exec git "$@"', "sh", ...GH_URL_USER, "fetch", "--quiet", "origin", base], { cwd: root, on, timeout: 600_000 });
    if (fetched.code !== 0) throw new Error((fetched.stderr || fetched.stdout).trim());
    await verify();
    const { title, body } = await prText(root, base);
    await verify();
    step(pr ? "Updating PR…" : "Creating PR…");
    if (pr) {
      await ghWrite(repo, ["pr", "edit", String(pr.number), "-R", repo.slug, "--title", title, "--body", body]);
      notify({ title: `PR #${pr.number} updated`, body: pr.url, level: "success" });
      return pr;
    }
    const url = (await ghWrite(repo, ["pr", "create", "-R", repo.slug, "--base", base, "--head", branch, "--title", title, "--body", body])).trim().split("\n").pop();
    const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]) || 0;
    if (!number) throw new Error("GitHub did not return a pull request URL");
    notify({ title: `PR #${number} created`, body: url, level: "success" });
    return { number, url, baseRefName: base };
  } finally {
    lock.release();
  }
}
