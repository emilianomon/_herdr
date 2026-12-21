// _herdr: the uncommitted file count of the repos that agent terminals work in, for the count badge of their Spaces
// rows (herdr-dev skill, references/sidebar.md, UNCOMMITTED COUNT). One count per repository top, from git's
// status command (untracked files one by one); one `git status` at a time. A repo refreshes when its folder
// changes (git-ignored churn skipped: the NOISE filters, then the repo's own ignore rules per top-level entry;
// at most every 1.5 s) and on a 60 s fallback while the window is in front.
//   want(cwds, cx): the folders of the agent terminals now (herdr-spaces' readEfforts, every 5 s).
//   of(cwd): that folder's repo count, else 0 (a Map lookup: safe in render).
import { exec, watchFolder, window } from "herdr";

const STATUS = ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"];
// Churn filters (PANEL WATCH NOISE): a batch made only of these changes no count.
const NOISE = /\/(\.session|node_modules)(\/|$)|\.local\.json\.(lock|tmp)$/;
const gitNoise = (p) => /\/\.git\//.test(p) && !/\/\.git\/(HEAD|packed-refs|index|refs\/.*)$/.test(p);
const MISS_MS = 60000; // a folder outside any repo is asked again after this
const FALLBACK_MS = 60000; // a repo is counted again after this while the window is in front
const GAP_MS = 1500; // a repo is counted at most this often after its folder changes
const ASK_MAX = 64; // top-level entries asked of `git check-ignore` per batch; more: counted anyway

export class UncommittedCounts {
  constructor() {
    this.tops = new Map(); // folder -> { top: repo top | null, at, pending }
    this.repos = new Map(); // repo top -> { count, at: last count, timer, token }
    this.queue = new Set();
    this.running = false;
  }

  of(cwd) {
    const top = this.tops.get(cwd)?.top;
    return (top && this.repos.get(top)?.count) || 0;
  }

  want(cwds, cx) {
    const now = Date.now();
    const wanted = new Set(cwds.filter(Boolean));
    for (const cwd of this.tops.keys()) if (!wanted.has(cwd)) this.tops.delete(cwd);
    for (const cwd of wanted) {
      const hit = this.tops.get(cwd);
      if (!hit || (!hit.top && !hit.pending && now - hit.at > MISS_MS)) this.resolve(cwd, cx);
    }
    this.prune(cx);
    if (window()?.active) for (const [top, r] of this.repos) if (now - r.at > FALLBACK_MS) this.refresh(top, cx);
  }

  resolve(cwd, cx) {
    this.tops.set(cwd, { top: this.tops.get(cwd)?.top ?? null, at: Date.now(), pending: true });
    cx.spawn(async (cx) => {
      let top = null;
      try {
        const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd });
        if (r.code === 0) top = r.stdout.trim() || null;
      } catch { /* not answered: asked again after MISS_MS */ }
      if (!this.tops.has(cwd)) return; // no longer wanted
      this.tops.set(cwd, { top, at: Date.now(), pending: false });
      if (top && !this.repos.has(top)) this.add(top, cx);
      else if (top && this.repos.get(top).count) cx.notify();
      this.prune(cx);
    });
  }

  add(top, cx) {
    const token = {};
    // ignored: top-level entry -> git-ignored (check-ignore), so build output and caches start no count.
    this.repos.set(top, { count: 0, at: 0, timer: false, ignored: new Map(), token });
    this.watch(top, token, cx);
    this.refresh(top, cx);
  }

  // Repos no folder points at any more: their watch ends at its next batch. Not while a folder is still being resolved
  // (an agent's cd inside the same repo would drop its count until the recount).
  prune(cx) {
    if ([...this.tops.values()].some((v) => v.pending)) return;
    const used = new Set([...this.tops.values()].map((v) => v.top).filter(Boolean));
    let shown = false;
    for (const [top, r] of this.repos) {
      if (used.has(top)) continue;
      this.repos.delete(top);
      this.queue.delete(top);
      shown ||= r.count > 0;
      r.watching?.cancel?.(); // releases the watch now (a shared host slot), not at the folder's next change
    }
    if (shown) cx.notify();
  }

  watch(top, token, cx) {
    cx.spawn(async (cx) => {
      try {
        while (this.repos.get(top)?.token === token) {
          // Windows reports backslashes; the filters read slashes.
          const pending = watchFolder(top);
          const held = this.repos.get(top);
          if (held?.token !== token) { pending.cancel?.(); return; }
          held.watching = pending;
          const paths = (await pending).map((p) => p.replace(/\\/g, "/"));
          const r = this.repos.get(top);
          if (r?.token !== token) return;
          if (!(await this.relevant(top, r, paths)) || this.repos.get(top) !== r) continue;
          this.soon(top, cx);
        }
      } catch { /* the watch was refused: the fallback still counts it */ }
    });
  }

  // Could a batch change the count? Not when every path is churn: the NOISE filters, or a top-level entry the
  // repo ignores. An empty batch or the root itself means anything changed; git's own HEAD / index / refs (a commit,
  // staging) and an ignore rule change (`.gitignore`, `.git/info/exclude`: the cache is cleared) always count.
  async relevant(top, r, paths) {
    if (!paths.length) return true;
    const exclude = paths.some((p) => p.endsWith("/.git/info/exclude"));
    if (exclude || r.ignored.size > 500 || paths.some((p) => p.endsWith("/.gitignore"))) r.ignored.clear();
    if (exclude) return true;
    const ask = new Set();
    for (const p of paths) {
      if (NOISE.test(p) || gitNoise(p)) continue;
      if (/\/\.git(\/|$)/.test(p)) return true;
      const entry = p.startsWith(`${top}/`) ? p.slice(top.length + 1).split("/")[0] : "";
      if (!entry || r.ignored.get(entry) === false) return true;
      if (!r.ignored.has(entry)) ask.add(entry);
    }
    if (!ask.size) return false;
    if (ask.size > ASK_MAX) return true;
    try {
      // Each entry also as `<entry>/`: a folder-only rule (`dist/`) no longer matches `dist` once the folder is
      // deleted (a clean before a rebuild). Exit 0: some are ignored (printed), 1: none; anything else: count.
      // -z: names unquoted (non-ASCII, newlines).
      const res = await exec("git", ["check-ignore", "-z", "--", ...[...ask].flatMap((e) => [e, `${e}/`])], { cwd: top });
      if (res.code !== 0 && res.code !== 1) return true;
      const printed = new Set(res.stdout.split("\0").filter(Boolean));
      const ignored = (e) => printed.has(e) || printed.has(`${e}/`);
      for (const entry of ask) r.ignored.set(entry, ignored(entry));
      return [...ask].some((entry) => !ignored(entry));
    } catch {
      return true;
    }
  }

  soon(top, cx) {
    const r = this.repos.get(top);
    if (!r || r.timer) return;
    r.timer = true;
    cx.timer.after(Math.max(0, GAP_MS - (Date.now() - r.at)), (cx) => {
      r.timer = false;
      if (this.repos.get(top) === r) this.refresh(top, cx);
    });
  }

  refresh(top, cx) {
    this.queue.add(top);
    if (this.running) return;
    this.running = true;
    cx.spawn(async (cx) => {
      try {
        while (this.queue.size) {
          const tops = [...this.queue];
          this.queue.clear();
          for (const t of tops) await this.count(t, cx);
        }
      } finally {
        this.running = false;
      }
    });
  }

  async count(top, cx) {
    const r = this.repos.get(top);
    if (!r) return;
    r.at = Date.now();
    let n = null;
    try {
      const s = await exec("git", STATUS, { cwd: top });
      if (s.code === 0) n = s.stdout.split("\0").filter(Boolean).length;
    } catch { /* not answered: the last count stays */ }
    if (n === null || this.repos.get(top) !== r || r.count === n) return;
    r.count = n;
    cx.notify();
  }
}
