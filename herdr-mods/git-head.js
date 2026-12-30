// _herdr: the checked-out branch of a folder from its git HEAD file: no git process, reads run off the UI thread
// (readTextFile). Shared by app-link (pane header) and hover-summary.js (hover cards and right-click actions in herdr-spaces, herdr-tabs, herdr-menu; card summaries in herdr-questions);
// inGitRepo by herdr-tabs and herdr-picker. bin/tab-namer-install.sh copies this file into those mods.
//   branchOf(cwd) -> "<branch>", "detached <sha7>" on a detached HEAD, null outside a git repo.
// Main clone: <repo>/.git/HEAD. Worktree: <worktree>/.git is a file "gitdir: <path>", HEAD is <path>/HEAD.
// Cache: folder -> HEAD path (a miss is asked again after 30 s); HEAD path -> value for 1.5 s, so the panes and
// agents of one folder share one read per period.
import { exec, readTextFile } from "herdr";

const VALUE_TTL_MS = 1500, MISS_TTL_MS = 30000;
const heads = new Map(); // folder -> { path: HEAD path | null, at }
const values = new Map(); // HEAD path -> { value, at, pending }

const read = (path) => readTextFile(path).catch(() => null);
const parent = (dir) => dir.replace(/\/+[^/]+\/*$/, "") || "/";
const resolve = (base, p) => (p.startsWith("/") ? p : `${base}/${p}`)
  .split("/").reduce((out, part) => (part === ".." ? out.slice(0, -1) : part && part !== "." ? [...out, part] : out), [])
  .join("/").replace(/^/, "/");

// The HEAD file of the repo that holds `cwd` (the folder or a parent), or null.
async function headPath(cwd) {
  const hit = heads.get(cwd);
  if (hit && (hit.path || Date.now() - hit.at < MISS_TTL_MS)) return hit.path;
  let path = null;
  for (let dir = cwd.replace(/\/+$/, "") || "/"; ; dir = parent(dir)) {
    if ((await read(`${dir}/.git/HEAD`)) !== null) { path = `${dir}/.git/HEAD`; break; }
    const link = /^gitdir:\s*(.+)$/m.exec((await read(`${dir}/.git`)) ?? "");
    if (link) { path = `${resolve(dir, link[1].trim())}/HEAD`; break; }
    if (dir === "/") break;
  }
  heads.set(cwd, { path, at: Date.now() });
  return path;
}

function parse(text) {
  const head = (text ?? "").trim();
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  if (ref) return ref[1];
  if (/^ref:/.test(head)) return head.slice(4).trim();
  return /^[0-9a-f]{7,}$/.test(head) ? `detached ${head.slice(0, 7)}` : null;
}

export async function branchOf(cwd, fresh = false) {
  if (!cwd) return null;
  const path = await headPath(cwd);
  if (!path) return null;
  const v = values.get(path);
  if (!fresh && v?.pending) return v.pending;
  if (!fresh && v && Date.now() - v.at < VALUE_TTL_MS) return v.value;
  const pending = read(path).then((text) => {
    const value = parse(text);
    if (values.get(path)?.pending === pending) {
      if (text === null) heads.delete(cwd);
      values.set(path, { value, at: Date.now() });
    }
    return value;
  });
  values.set(path, { value: v?.value ?? null, at: v?.at ?? 0, pending });
  return pending;
}

// REVIEW DIALOG: true when `cwd` sits in a git work tree (the Review shows only there).
export async function inGitRepo(cwd) {
  if (!cwd) return false;
  try {
    const r = await exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd });
    return r?.code === 0 && String(r.stdout ?? "").trim() === "true";
  } catch { return false; }
}
