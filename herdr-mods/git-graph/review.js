// _herdr: REVIEW DIALOG (herdr-dev skill, references/panels.md): the space row's right-click
// "Review" (herdr-menu) opens this dialog (role "review", props.space = the space id). One tab per project of the space
// (the git repos of its terminals and of the folders the Orchestrator provider's `space-info` names), each the file diff dialog (diff-dialog.js,
// embedded) of its uncommitted files (the working tree against HEAD, plus untracked files); a project with none shows
// its branch's diff against origin/<target> instead, the mode named in the header's heading;
// a repo with no commit lists every file of its working tree (NO COMMITS YET).
// Each project is fetched once as the dialog opens. Ctrl+] / Ctrl+[ switch the tab (Cmd+Shift+] / [ are
// Herdr's global tab.next / tab.prev, which run before a dialog sees the key).
// Cmd+Shift+R (herdr-tabs "toggle-review") opens it for the shown space and closes it again;
// Cmd+Opt+Left / Right (global herdr-tabs.prev / .next) switch the tab: herdr-tabs forwards them as shared REVIEW_STEP
// { dir, at } while the shared REVIEW flag { overlay, space, seen } is fresh (seen within REVIEW_FRESH_MS; this dialog
// refreshes it; herdr-tabs writes it first when it opens the dialog). PANEL VIEWS: a second copy lives in the side
// panel (panel-body child "review", props.view "panel"; the PANEL OVERLAY card in medium and tablet): the shown local
// space's Review contained, read each time it shows and when the shown space changes; it writes no REVIEW flag (that
// stays the dialog's), takes the keyboard only on a key or button (wantsFocus) and never closes on Esc or an outside
// press. While it has the keyboard it writes REVIEW_PANEL { space, focus, busy } (on a change only), so herdr-tabs
// forwards Cmd+Opt+Left / Right and Cmd+Shift+P to it. Its tab strip ends with the expand button (the dialog's:
// collapse); the shown project goes along (VIEW_CARRY).
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, readTextFile, writeTextFile, props, closeOverlay, theme, settings, spaces, panes, shared, setShared, run } from "herdr";
import { READ, STATUS, parseStatus, joinFilesZ, reviewFilesArgs } from "./git.js";
import { INTEGRATION_BRANCHES, ORC_HOMES, ORC_SPACES, refreshSettings, providerJson } from "./settings.js"; // the Settings Orchestrator folder
import { pendingOrigin, LONG } from "./push.js";
import { makeJob, pushJob, queueJob, runJob, watchJob, unwatchJob, failJob } from "./push-runner.js"; // PUSH RUNNER
import { agentButton } from "./agent-button.js";
// REVIEW CHAT: the chat's folder (its context.json), its start, the dialog's re-open and box
import { CHAT_ROOT, startChat, refitReview, dialogRect } from "./review-chat.js";
import { spinner, SpinPool, beginSpinners } from "./spinner.js";
import { acquireOperation, operationBusy, GH_URL_USER } from "./git-operation.js";
import { DiffDialog } from "./diff-dialog.js";
// PANEL VIEWS: the contained copy (responsive.js)
import { copyShown, panelRoot, panelCopyClose, panelCloseButton, viewButton, wantsFocus, carryView, takeCarry, focusLater, viewport, mode } from "./responsive.js";

const MAX_FILES = 500;
const OPEN_FETCH_MS = 60000, PUSH_WAIT_MS = OPEN_FETCH_MS + 5000; // the fetch on open: a hung network frees its Fetch button soon (a click waits up to LONG); a Cmd+Shift+P press waits for it
export const REVIEW = "git-graph.review", REVIEW_STEP = "git-graph.review-step", REVIEW_PUSH = "git-graph.review-push";
export const REVIEW_PANEL = "git-graph.review-panel"; // PANEL VIEWS: the contained Review's { space, focus, busy }
const PANEL_WATCH_MS = 300;
const CONTEXT_MS = 400; // REVIEW CHAT: how often the dialog checks what it shows (context.json written on a change)
// REVIEW CHAT IN THE DIALOG: the dialog is a layout of git-graph copies (review-chat.js reviewSpec): this main copy owns the
// state; the head, foot and chat card copies draw from it (review-parts.js), found here by their overlay id. A window
// size or mode that stayed REFIT_MS re-opens the dialog fitted to it (refitReview).
const PARTS = new Map();
export const reviewMain = (overlay) => PARTS.get(overlay) ?? null;
const REFIT_MS = 300;
const fitKey = () => { const v = viewport(); return v ? `${mode()}:${Math.round(v.width)}x${Math.round(v.height)}` : null; };
// PANEL VIEWS: the contained copy reads a newly shown space once it stayed shown 2 watch ticks (stepping through spaces
// starts no read per space), and fetches a project at most once per PANEL_FETCH_MS (the dialog fetches on every open).
const PANEL_SETTLE_TICKS = 2, PANEL_FETCH_MS = 5 * 60000;
const panelFetched = new Map(); // project root -> when the contained copy last fetched it
export const REVIEW_BEAT_MS = 15000, REVIEW_FRESH_MS = 45000; // a slow beat: each shared write redraws every mod
// The open Review dialog's flag, or null: one that stopped refreshing (closed without close(), an app restart) is gone.
export const reviewOpen = (flag, now = Date.now()) => (flag && typeof flag.seen === "number" && now - flag.seen < REVIEW_FRESH_MS ? flag : null);
const BRANCH = /^(?!-)[A-Za-z0-9._/-]+$/;
// FETCH (Review): the shown project's `git fetch` with no prompt (as Manygit's fetch did), with the gh account the
// remote URL names (GIT ACCOUNT OF THE URL).
export const FETCH = ["GCM_INTERACTIVE=0", "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=", "git", ...GH_URL_USER, "fetch", "--quiet"];
const objectId = (s) => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s);
const trimSlash = (p) => String(p).replace(/\/+$/, "") || "/";
const inside = (path, dir) => path === dir || path.startsWith(`${dir}/`);

// The folders a space's projects may live in: the folders the provider's `space-info` names first (their order), then
// the live folders of the terminals in its tabs. info: `space-info`'s answer ({ folders: [{ path, target }] }) or null.
// sources: each named folder -> the branch its work goes to (target), so its diff compares against that branch.
export function reviewFolders(space, ps, info) {
  const tabs = new Set((space?.tabs ?? []).map((t) => t.id));
  const named = (Array.isArray(info?.folders) ? info.folders : []).filter((c) => typeof c?.path === "string" && c.path.startsWith("/"));
  const sources = new Map(named.filter((c) => typeof c.target === "string").map((c) => [trimSlash(c.path), c.target]));
  const live = (ps ?? []).filter((p) => tabs.has(p.tab) && typeof p.cwd === "string" && p.cwd.startsWith("/")).map((p) => p.cwd);
  return { folders: [...new Set([...named.map((c) => c.path), ...live].map(trimSlash))], sources };
}

// One project: its branch, mode, base and files. git(args, cwd) -> { code, stdout, stderr }.
// mode "uncommitted": the working tree against HEAD plus untracked files; with none, mode "branch": the branch's diff
// against the merge base with origin/<target> (target: the folder's `space-info` target, else the integration
// branches of the Settings, main, master). heading: the header's title of that mode. A repo with no commit: every
// file, whole (readUnborn).
export async function loadProject(root, source, git) {
  const project = await readProject(root, source, git);
  return { ...project, source: source ?? null };
}

// PUSH (Review): the Git panel's Push rule (named branch, an origin remote, uncommitted files or
// unpushed commits) and the ctx runPush (push.js) takes.
// dirty: the number of uncommitted entries (`git status`).
export async function pushSpec(root, branch, head, dirty, git) {
  const remotes = await git(["remote"], root).then((r) => (r.code === 0 ? r.stdout.split("\n").map((x) => x.trim()).filter(Boolean) : []));
  const current = branch && branch !== "HEAD" ? branch : null;
  const ahead = current ? await pendingOrigin((args) => git(args, root), current, head, { root }).catch(() => 0) : 0;
  return { ctx: { root, on: null, current, head, branches: [], remotes }, dirty, enabled: Boolean(head && current && remotes.includes("origin") && (dirty || ahead)) };
}

async function readProject(root, source, git) {
  const out = async (args) => { const r = await git(args, root); return r.code === 0 ? r.stdout.trim() : null; };
  const label = root.split("/").pop();
  const head = await out(["rev-parse", "-q", "--verify", "HEAD^{commit}"]);
  if (!objectId(head)) return readUnborn(root, label, git, out);
  const branch = (await out(["rev-parse", "--abbrev-ref", "HEAD"])) ?? "";
  const list = async (base) => {
    const args = reviewFilesArgs(base);
    const [status, numstat] = await Promise.all([git(args.status, root), git(args.numstat, root)]);
    if (status.code !== 0 || numstat.code !== 0) return { error: (status.stderr || numstat.stderr || "git diff failed").trim() };
    return { files: joinFilesZ(status.stdout, numstat.stdout) };
  };
  const [changed, untracked] = await Promise.all([list(head), git(STATUS, root)]);
  if (changed.error) return { root, label, branch, head, base: head, files: [], more: 0, error: changed.error };
  const entries = untracked.code === 0 ? parseStatus(untracked.stdout) : [];
  let files = changed.files, base = head, mode = "uncommitted", target = null, heading = "Uncommitted changes";
  const seen = new Set(files.map((f) => f.path));
  for (const f of entries) if (f.untracked && !seen.has(f.path)) files.push({ path: f.path, status: "A", add: 0, del: 0, untracked: true });
  if (!files.length) {
    // No uncommitted files: the branch's diff against its origin target.
    for (const b of [...new Set([source, ...(INTEGRATION_BRANCHES ?? []), "main", "master"])]) {
      if (!b || !BRANCH.test(b) || b.includes("..")) continue;
      if (objectId(await out(["rev-parse", "-q", "--verify", `refs/remotes/origin/${b}^{commit}`]))) { target = b; break; }
    }
    const found = target ? await out(["merge-base", "HEAD", `refs/remotes/origin/${target}`]) : null;
    if (objectId(found)) {
      const committed = await list(found);
      if (committed.error) return { root, label, branch, head, base: head, target, files: [], more: 0, error: committed.error };
      files = committed.files;
      base = found;
      mode = "branch";
      heading = `Diff from ${branch && branch !== "HEAD" ? branch : head.slice(0, 8)} to origin/${target}`;
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // Always a spec, so the tab always shows Push (off when there is nothing it may push: in branch mode, no commits ahead
  // of origin/<branch>).
  const push = await pushSpec(root, branch, head, entries.length, git)
    .catch(() => ({ ctx: { root, on: null, current: branch && branch !== "HEAD" ? branch : null, head, branches: [], remotes: [] }, enabled: false }));
  return { root, label, branch, head, base, mode, target, heading, push, files: files.slice(0, MAX_FILES), more: Math.max(0, files.length - MAX_FILES) };
}

// NO COMMITS YET: a repo with no commit (an unborn branch) lists every file of its working
// tree (untracked and staged; one staged, then deleted, is gone), each shown whole; Push stays off until the first commit.
// A status that fails keeps the message.
async function readUnborn(root, label, git, out) {
  const branch = (await out(["symbolic-ref", "--quiet", "--short", "HEAD"])) ?? "";
  const status = await git(STATUS, root);
  if (status.code !== 0) return { root, label, branch, head: null, files: [], more: 0, error: "No commits yet" };
  const files = parseStatus(status.stdout).filter((f) => f.status !== "D")
    .map((f) => ({ path: f.path, status: "A", add: 0, del: 0, untracked: true }));
  const push = await pushSpec(root, branch, null, files.length, git)
    .catch(() => ({ ctx: { root, on: null, current: branch || null, head: null, branches: [], remotes: [] }, enabled: false }));
  return { root, label, branch, head: null, base: null, mode: "uncommitted", target: null, heading: "No commits yet", push,
    files: files.slice(0, MAX_FILES), more: Math.max(0, files.length - MAX_FILES) };
}

// The projects of a space: one per git top, the Orchestrator folder left out of any space but an Orchestrator space
// (an Orchestrator only works there). homes: the Orchestrator folders (one or a list); orcSpaces: the Orchestrator
// space names (lowercase).
export async function reviewProjects(space, ps, info, git, homes, orcSpaces = []) {
  const skip = (Array.isArray(homes) ? homes : [homes]).filter(Boolean).map(trimSlash);
  const orcSpace = orcSpaces.includes(String(space?.name ?? "").toLowerCase());
  const { folders, sources } = reviewFolders(space, ps, info);
  const tops = new Map();
  for (const folder of folders) {
    const r = await git(["rev-parse", "--show-toplevel"], folder).catch(() => null);
    const top = r?.code === 0 ? trimSlash(r.stdout.trim()) : null;
    if (!top || tops.has(top)) continue;
    if (!orcSpace && skip.some((h) => inside(top, h))) continue;
    tops.set(top, sources.get(top) ?? sources.get(folder) ?? null);
  }
  return Promise.all([...tops].map(([top, source]) => loadProject(top, source, git).catch((e) =>
    ({ root: top, label: top.split("/").pop(), branch: "", files: [], more: 0, error: String(e?.message ?? e) }))));
}

export class ReviewDialog {
  init(cx) {
    this.cx = cx;
    this.spec = props() ?? {};
    this.inPanel = this.spec.view === "panel"; // PANEL VIEWS: the contained copy
    this.parts = Boolean(this.spec.parts) && !this.inPanel; // REVIEW CHAT IN THE DIALOG
    this.rev = 0; // its renders: the parts redraw when it moved
    this.dirty = false; // a part changed its state: it redraws on the next tick
    this.queue = []; // a click in a part: its action runs here, with this copy's context (its timers and redraws)
    if (this.parts) { PARTS.set(this.spec.overlay, this); this.fitAt = fitKey(); }
    this.handle = cx.focus_handle();
    if (!this.inPanel) this.handle.focus();
    this.state = "loading";
    this.projects = [];
    this.views = new Map(); // tab index -> its embedded DiffDialog
    this.spin = new SpinPool(cx, 1); // its own pool: the Push spinner of a tab with no diff dialog
    this.at = 0;
    this.gen = 0; // each load: an older load's result is dropped
    this.space = this.spec.space ?? null;
    // REVIEW flag: who is open (Cmd+Shift+R toggles, herdr-tabs forwards Cmd+Opt+Left / Right); REVIEW_STEP: forwarded steps,
    // only those sent after this dialog opened.
    // busy: a Push runs in this copy itself (no PUSH RUNNER: closing it would stop the push), so Cmd+Shift+R then leaves the
    // dialog open, as Esc does. A Push the runner runs never holds the dialog.
    // PANEL VIEWS: the contained copy publishes REVIEW_PANEL instead, on a change only.
    const beat = () => {
      if (this.inPanel) this.panelState();
      else setShared(REVIEW, { overlay: this.spec.overlay ?? null, space: this.spec.space ?? null, seen: Date.now(), busy: this.anyPinned() });
    };
    this.beat = beat;
    if (!this.inPanel) beat();
    // Cmd+Shift+P presses (herdr-tabs "palette") and steps, only those after the open: `opened` (review-chat.js) is when
    // the user opened it, so a press made while it waited for its chat still counts.
    const opened = typeof this.spec.opened === "number" ? this.spec.opened : Infinity;
    this.step = Math.min(shared(REVIEW_STEP)?.at ?? 0, opened);
    this.pushAt = Math.min(shared(REVIEW_PUSH)?.at ?? 0, opened);
    this.git = (args, cwd) => exec("git", [...READ, ...args], { cwd });
    if (!this.inPanel) cx.timer.every(REVIEW_BEAT_MS, () => { if (!this.closed) beat(); });
    if (this.inPanel) {
      // PANEL VIEWS: read the shown local space each time the panel shows it, and again when the shown space changes.
      this.wasOn = false;
      const watch = (cx) => {
        if (this.closed) return;
        const on = copyShown("review");
        const space = on ? spaces().find((s) => s.active && !s.machine)?.id ?? null : this.space;
        if (on && !this.wasOn) { this.step = shared(REVIEW_STEP)?.at ?? this.step; this.pushAt = shared(REVIEW_PUSH)?.at ?? this.pushAt; }
        if (!on || this.anyPushing()) this.settle = null;
        else if (!this.wasOn) { this.settle = null; this.load(space, cx); }
        else if (space !== this.space) {
          if (this.settle?.space !== space) this.settle = { space, ticks: 0 };
          if (++this.settle.ticks >= PANEL_SETTLE_TICKS) { this.settle = null; this.load(space, cx); }
        } else this.settle = null;
        this.wasOn = on;
        this.panelState();
      };
      watch(cx);
      cx.timer.every(PANEL_WATCH_MS, watch);
    }
    cx.timer.every(40, (cx) => {
      if (this.closed) return;
      if (this.parts) {
        for (let n = this.queue.length; n > 0 && !this.closed; n--) this.queue.shift()(cx);
        if (this.dirty) { this.dirty = false; cx.notify(); }
        this.watchFit();
        if (this.refitting || this.closed) return; // a re-open started: the new copy takes the presses
      }
      // PANEL VIEWS: the contained copy takes the forwarded keys only while it shows, has the keyboard and no Review
      // dialog is open (the dialog's own copy takes them then).
      if (this.inPanel && !this.wasOn) return; // hidden: the watch takes the newest step and press when it shows again
      if (this.inPanel) this.panelState(); // the keyboard moved: herdr-tabs forwards the keys here only while it has it (a write on a change only)
      if (this.inPanel && !(this.hasFocus() && !reviewOpen(shared(REVIEW)))) {
        this.step = shared(REVIEW_STEP)?.at ?? this.step;
        this.pushAt = shared(REVIEW_PUSH)?.at ?? this.pushAt;
      }
      const s = shared(REVIEW_STEP), p = shared(REVIEW_PUSH);
      if (s && s.at > this.step) {
        this.step = s.at;
        if (this.state === "ready" && this.projects.length > 1 && (s.dir === 1 || s.dir === -1)) this.show(this.at + s.dir, cx);
      }
      if (p && p.at > this.pushAt) {
        this.pushAt = p.at;
        // A press while the projects are still read is bound to the tab shown once they are.
        this.pushQueued = { at: this.state === "ready" ? this.at : null, until: Date.now() + PUSH_WAIT_MS };
      }
      // A press waits while its project is fetched (the fetch on open), read again or locked by another Git action, so a
      // Cmd+Shift+P right after Cmd+Shift+R still pushes; it is dropped on a tab change, after PUSH_WAIT_MS, while a Push already
      // runs. The Push guards still apply.
      const q = this.pushQueued;
      if (q && q.at === null && this.state === "ready") q.at = this.at;
      if (q && Date.now() > q.until) this.pushQueued = null;
      else if (q && q.at !== null) {
        const view = this.views.get(q.at), proj = this.projects[q.at], ctx = view?.spec.push?.ctx ?? proj?.push?.ctx;
        if (q.at !== this.at || Date.now() > q.until || view?.pushing?.() || proj?.pushState?.busy) this.pushQueued = null;
        else if (!(this.blocked(q.at) || (ctx && operationBusy(ctx)))) {
          this.pushQueued = null;
          if (view?.spec.push) view.push(cx);
          else if (!view) this.pushBare(q.at, cx);
        }
      }
      // PUSH RUNNER: a tab's Push this copy follows at the tab (a bare tab's, or one started before it opened): its step
      // label redraws, its end is handled once; a tab view that follows the same job handles the end itself.
      this.projects.forEach((q, i) => {
        const job = q.job;
        if (!job || (job.pinned && job.home === this)) return;
        if (job.state.busy) { if (job.rev !== q.jobRev) { q.jobRev = job.rev; cx.notify(); } return; }
        if (this.views.get(i)?.job === job) this.dropJob(q);
        else this.bareEnded(i, q, job, cx);
      });
      // A re-read held back by a running Push of that tab runs once it ends.
      if (this.state === "ready") this.projects.forEach((q, i) => {
        if (q.reloadPending && !q.reloading && !this.holdReload(i)) { q.reloadPending = false; cx.spawn(async (cx) => this.reload(i, cx)); }
      });
    });
    if (!this.inPanel) this.load(this.spec.space, cx);
    // REVIEW CHAT: the dialog with a chat tells it what the user looks at (context.json in the chat's folder: the space's
    // projects, the shown project and file, the Orchestrator to send to), on a change, at most every CONTEXT_MS.
    if (this.parts && this.spec.chat) cx.timer.every(CONTEXT_MS, () => this.tellChat());
  }

  // REVIEW CHAT: what the chat reads before each answer (bin/review-chat.py context / send).
  chatContext() {
    const p = this.projects[this.at], view = this.views.get(this.at), file = view?.files?.[view.index] ?? null;
    const project = (q) => ({ root: q.root, label: q.label, branch: q.branch || null, mode: q.mode ?? null, target: q.target ?? null,
      base: q.base ?? null, files: q.files?.length ?? 0, error: q.error ?? null });
    return {
      space: this.space, spaceName: this.title || null, orchestrator: this.spec.orc ?? null, chat: this.spec.chat,
      projects: this.projects.map(project),
      shown: p ? { ...project(p), file: file?.path ?? null, status: file?.status ?? null, view: view?.mode ?? null } : null,
    };
  }

  tellChat() {
    if (this.closed || this.state !== "ready" || this.telling || !this.space) return;
    const text = JSON.stringify(this.chatContext(), null, 1);
    if (text === this.told) return;
    this.telling = true;
    const path = `${CHAT_ROOT}/${this.space}/context.json`;
    readTextFile(path).catch(() => null)
      .then((was) => writeTextFile(path, text, was))
      .then(() => { this.told = text; }, () => {}) // a write that lost a race: the next tick writes again
      .finally(() => { this.telling = false; });
  }

  // REVIEW CHAT IN THE DIALOG: the file, Diff / Edit mode, file filter and diff row the dialog showed before it was re-opened.
  restoreView(carried, cx) {
    const view = this.views.get(this.at);
    if (!view || !carried) return;
    const index = carried.file ? view.files.findIndex((f) => f.path === carried.file) : -1;
    if (index >= 0 && index !== view.index) view.select(index, cx, true);
    if (carried.raw && !view.showingRaw()) view.toggleMode(cx);
    if (carried.refit) view.restore(index >= 0 ? carried : { ...carried, row: 0 }, cx);
  }

  // What a re-open keeps: the shown project, file and mode, the file filter and the diff's first shown row.
  viewState(refit = false) {
    const view = this.views.get(this.at);
    return { root: this.projects[this.at]?.root ?? null, file: view?.files?.[view.index]?.path ?? null, raw: Boolean(view?.showingRaw?.()), refit, ...view?.kept?.() };
  }

  // A window size or mode that stayed REFIT_MS, a chat that just started or a moved CHAT DIVIDER: the dialog
  // re-opens fitted to it (beside / below: review-chat.js). A Push running in this copy (no PUSH RUNNER), a waiting Cmd+Shift+P, a Fetch or a chat start
  // holds it until it ends; a Push the runner runs goes on, and the re-opened copy follows it.
  watchFit() {
    if (this.chatReady) { if (!this.fitHeld()) this.refit(this.chatReady); return; }
    if (this.splitWant && this.state === "ready") { if (!this.fitHeld()) this.refit(this.spec.chat ?? null); return; }
    const now = Date.now(), key = fitKey();
    if (!key || key === this.fitAt) { this.fitWant = null; return; }
    if (this.fitWant?.key !== key) { this.fitWant = { key, at: now }; return; }
    if (now - this.fitWant.at < REFIT_MS || this.fitHeld()) return;
    this.refit(this.spec.chat ?? null);
  }

  // CHAT DIVIDER: the user moved it (review-divider.js): watchFit re-opens the dialog at the saved share.
  resplit() { this.splitWant = true; }

  fitHeld() {
    return Boolean(this.refitting || this.chatStarting || this.pushQueued || this.anyPinned()
      || (shared(REVIEW_PUSH)?.at ?? 0) > this.pushAt
      || (this.projects ?? []).some((p) => p.fetching || p.reloading));
  }

  refit(chat) {
    if (this.closed || this.refitting) return;
    this.refitting = true;
    refitReview(this.spec.overlay, this.space, chat, { orc: this.spec.orc ?? null, carry: this.viewState(true), prev: this.spec.arrange ?? null });
  }

  // The chat card's click: the space's chat starts (bin/review-chat.py ensure), then the dialog re-opens with it.
  startChat() {
    if (this.chatStarting || this.chatReady || this.closed || !this.space) return;
    this.chatStarting = true;
    this.chatError = null;
    this.poke();
    startChat(this.space, this.spec.orc ?? null).then((r) => {
      this.chatStarting = false;
      if (this.closed) return;
      if (r.terminal) this.chatReady = r.terminal; // re-opened with it by watchFit, once no Push or Fetch runs
      else { this.chatError = r.error; this.poke(); }
    });
  }

  poke() { this.dirty = true; }

  // A click handler: in the dialog in parts the action waits for this copy's next tick (a part's context would own the
  // timers and redraws the action makes); otherwise it runs at once.
  act(fn) {
    return (_e, cx) => { if (this.parts) this.queue.push(fn); else fn(cx); };
  }

  // A press in the head or foot gives the keyboard back to the shown tab (its keys: ↑↓, ⌘F, Esc).
  refocus() {
    if (this.closed) return;
    (this.views.get(this.at)?.handle ?? this.handle).focus();
  }

  // The project tab strip, with the expand / collapse button at its right end (the panel's × after it outside wide mode).
  tabStrip(t) {
    const panel = this.inPanel;
    const carry = () => carryView("review", { root: this.projects[this.at]?.root ?? null });
    const toggle = viewButton("review", !panel, { t, before: carry });
    return h_flex().id("review-tabs").h(34).flex_none().px(6).gap(4).items_end().border_b(1).border_color(t.border)
      .child(h_flex().flex_1().min_w(0).h_full().items_end().overflow_x_scrollbar()
        .children(this.projects.map((p, i) => this.tab(t, p, i)))
        .child(div().flex_1())
        .when(!panel && this.projects.length > 0, (e) => e.child(div().flex_none().px(10).pb(9).text_size(11).text_color(t.dim)
          .child(this.projects.length > 1 ? "⌥⌘← ⌥⌘→ · projects · ⇧⌘P push" : "⇧⌘P push"))))
      .children([toggle, panel ? panelCloseButton(t) : null].filter(Boolean).map((b) => div().flex_none().pb(4).child(b)));
  }

  // The head part: the tab strip, then the shown tab's diff header (a tab with no diff: its project and mode).
  headPart(t) {
    const p = this.projects[this.at], view = this.views.get(this.at);
    const header = view ? view.headerRow(t)
      : h_flex().h(40).flex_none().px(14).gap(10).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().text_size(13).font_semibold().child("Review"))
        .when(Boolean(p?.heading), (e) => e.child(div().flex_none().max_w(420).px(8).py(2).rounded(6).border_1().border_color(t.accent)
          .text_color(t.accent).text_size(11.5).font_medium().truncate().tooltip(p.heading).child(p.heading)))
        .child(div().flex_1());
    return v_flex().size_full().bg(t.popover).text_color(t.foreground).text_size(12.5).child(this.tabStrip(t)).child(header);
  }

  // The foot part: the shown tab's buttons (its diff footer, or Fetch / Push of a tab with no diff).
  footPart(t) {
    const p = this.projects[this.at], view = this.views.get(this.at);
    const file = view?.files?.[view.index];
    const row = view ? (file && !view.spec.on ? view.footer(t) : null) : p && this.state === "ready" ? this.bareFooter(t, this.at) : null;
    return v_flex().size_full().bg(t.popover).text_color(t.foreground).text_size(12.5)
      .child(row ?? h_flex().h(48).flex_none().border_t(1).border_color(t.border));
  }

  // The chat card, where the chat shows once started (the user's first click: about 200 MB per chat, so it never starts
  // on its own).
  chatCard(t) {
    const remote = spaces().find((s) => s.id === this.space)?.machine;
    const error = this.chatError ?? (remote ? "A remote space has no chat" : null);
    const busy = Boolean(this.chatStarting || this.chatReady);
    const label = busy ? h_flex().gap(6).items_center().child(spinner("git-graph", 12, t.solid_foreground)).child("Starting chat…")
      : error ? "Try again" : "Start chat";
    return v_flex().id("review-chat-card").size_full().p(16).gap(10).items_center().justify_center().bg(t.popover).text_color(t.foreground)
      .child(div().text_size(13).text_color(t.muted).child("Chat about this review"))
      .child(div().max_w(360).text_size(11.5).text_color(t.dim).text_center()
        .child("Ask about the code, or send instructions to the space's Orchestrator. Starts a Claude session for this space."))
      .when(Boolean(error), (e) => e.child(div().max_w(360).truncate().text_size(11).text_color(t.ansi1).tooltip(error).child(`Chat: ${error}`)))
      .when(!remote, (e) => e.child(agentButton(t, "review-chat-start", label, true, () => this.startChat(), busy)
        .tooltip("Start this space's chat (it stays until the task or space closes)")));
  }

  // The projects of space `spaceId` read (the dialog: once as it opens; the contained copy: each time it shows), then
  // the first one with files shown (or the project an expand / collapse handed over) and every project fetched.
  load(spaceId, cx) {
    const gen = ++this.gen;
    for (const view of this.views.values()) view.close();
    this.views.clear();
    for (const p of this.projects) this.dropJob(p);
    this.projects = [];
    this.pushQueued = null;
    this.error = null;
    this.state = "loading";
    this.space = spaceId ?? null;
    this.at = 0;
    cx.notify();
    cx.spawn(async (cx) => {
      let projects = [], error = null, title = "";
      try {
        const space = spaces().find((s) => s.id === spaceId);
        refreshSettings();
        const info = space?.name ? await providerJson(["space-info", "--space", space.name], null, 15000) : null;
        projects = space ? await reviewProjects(space, panes(), info, this.git, ORC_HOMES, ORC_SPACES) : [];
        title = space?.name ?? "";
      } catch (e) { error = String(e?.message ?? e); }
      if (this.closed || gen !== this.gen) return;
      projects.forEach((p) => this.spaced(p.push));
      this.projects = projects;
      this.error = error;
      this.title = title;
      this.state = "ready";
      // PUSH RUNNER: a tab whose Push still runs (started before this copy opened) follows it, shown or not, so its end
      // reads the tab again.
      this.projects.forEach((p, i) => { const live = p.push ? pushJob(p.push.ctx) : null; if (live) this.attachBare(i, p, live); });
      // The project (and, after a re-open, the file and Diff / Edit mode) an expand, collapse or re-open handed over.
      const carried = this.spec.carry ?? takeCarry("review"), kept = carried ? this.projects.findIndex((p) => p.root === carried.root) : -1;
      this.spec.carry = null;
      const first = kept >= 0 ? kept : this.projects.findIndex((p) => p.files.length);
      this.show(first < 0 ? 0 : first, cx);
      if (kept >= 0) this.restoreView(carried, cx);
      if (carried?.refit) return; // re-opened: the projects were fetched when the dialog first opened
      // FETCH ON OPEN: every project fetched once, in the background. A fetch leaves
      // uncommitted files as they are, so such a tab only reads its Push state again (its view stays); a branch diff is
      // read again whole only when its merge base or HEAD moved; an empty tab is read again whole.
      this.projects.forEach((p, i) => {
        if (this.inPanel && Date.now() - (panelFetched.get(p.root) ?? 0) < PANEL_FETCH_MS) return;
        this.fetch(i, cx, { timeout: OPEN_FETCH_MS, quiet: true, throttle: this.inPanel,
          after: p.mode === "uncommitted" && p.files.length ? "push" : p.mode === "branch" ? "check" : "reload" });
      });
    });
  }

  // The tab's embedded diff dialog, made on its first show (state is made here, never in render).
  show(index, cx) {
    if (!this.projects.length) { cx.notify(); return; }
    this.at = (index + this.projects.length) % this.projects.length;
    const p = this.projects[this.at];
    let view = this.views.get(this.at);
    if (!view && p.files.length) {
      view = new DiffDialog();
      const at = this.at;
      view.init(cx, { passive: this.inPanel && !this.hasFocus(), inPanel: this.inPanel, key: `p${at}-`, root: p.root, on: null, head: p.head, commit: { hash: "*", parents: [], uncommitted: true, base: p.base },
        files: p.files, index: 0, title: "Review", heading: p.heading ?? null, overlay: this.inPanel ? null : this.spec.overlay, push: p.push ?? null, embedded: true,
        onPush: (cx, phase, pushed) => { if (phase === "end") this.dropJob(this.projects[at]); this.pushEvent(at, phase, pushed, cx); },
        blocked: () => this.blocked(at), fetch: this.fetchSpec(at), seen: () => this.seenTab(at), held: () => this.anyPinned(), home: this,
        chat: this.inPanel ? () => this.expandWithChat() : null, parts: this.parts, act: this.parts ? (fn) => this.queue.push(fn) : null });
      this.views.set(this.at, view);
    }
    // PANEL VIEWS: the contained copy keeps the keyboard where it is unless it already has it.
    if (!this.inPanel || this.hasFocus()) {
      if (view) view.handle.focus();
      else this.handle.focus();
    }
    cx.notify();
  }

  // PANEL VIEWS: this copy (its strip, the shown tab's dialog, its search or raw editor) has the keyboard.
  hasFocus() {
    const view = this.views?.get(this.at);
    return Boolean(this.handle?.is_focused?.() || view?.handle?.is_focused?.() || view?.searchFocused || view?.raw?.focused);
  }

  // PANEL VIEWS: REVIEW_PANEL written only on a change (each shared write redraws every mod).
  panelState() {
    if (!this.inPanel || this.closed) return;
    const next = { space: this.space, focus: Boolean(this.wasOn && this.hasFocus()), busy: this.anyPinned() };
    const was = this.panelLast;
    if (was && was.space === next.space && was.focus === next.focus && was.busy === next.busy) return;
    this.panelLast = next;
    setShared(REVIEW_PANEL, next);
  }

  // A tab's Push started or ended (its view's or the bare one): the flag says so; a pushed tab is read again, a failed
  // one keeps its error (a held re-read is dropped).
  pushEvent(at, phase, pushed, cx) {
    if (this.closed) return;
    this.beat();
    if (phase !== "end") return;
    if (pushed) cx.spawn(async (cx) => this.reload(at, cx));
    else if (this.projects[at]) this.projects[at].reloadPending = false;
  }

  anyPushing() {
    return [...(this.views?.values() ?? [])].some((v) => v.pushing?.()) || (this.projects ?? []).some((p) => p.pushState?.busy);
  }

  // Push waits while its project is fetched or read again.
  blocked(at) {
    const p = this.projects[at];
    return Boolean(p?.fetching || p?.reloading);
  }

  // A re-read would drop a running Push's result: it waits for it.
  holdReload(at) {
    const view = this.views.get(at), p = this.projects[at];
    return Boolean(view?.pushing?.() || p?.pushState?.busy);
  }

  // PUSH RUNNER: a Push that runs in this copy itself (no runner), so closing the copy would stop it.
  anyPinned() {
    return this.pinnedJobs().length > 0;
  }

  // The Pushes this copy runs itself (no runner), its tab views' included (also a re-read tab's old view's).
  pinnedJobs() {
    return (this.projects ?? []).map((p) => p.push ? pushJob(p.push.ctx) : null).filter((j) => j?.pinned && j.home === this);
  }

  // The user can see tab `at` (a job it follows then ends without a notification).
  seenTab(at) {
    return !this.closed && this.at === at && (!this.inPanel || copyShown("review"));
  }

  attachBare(at, p, job) {
    this.dropJob(p);
    p.job = job;
    p.jobRev = job.rev;
    p.pushState = job.state;
    p.seen = () => this.seenTab(at);
    watchJob(job, p.seen);
  }

  dropJob(p) {
    if (p?.job) unwatchJob(p.job, p.seen);
    if (p) p.job = null;
  }

  // A bare tab's Push ended: a failed one keeps its error, and a commit made before the push failed moved HEAD, so the
  // retry starts from it; a pushed tab is read again (pushEvent).
  bareEnded(at, p, job, cx) {
    if (p.job !== job) return;
    this.dropJob(p);
    if (!job.pushed && job.after) p.push = { ...p.push, ctx: { ...p.push.ctx, head: job.after.head, current: job.after.current } };
    this.pushEvent(at, "end", job.pushed, cx);
    cx.notify();
  }

  // Push of a tab with no diff dialog (no uncommitted files, but commits still to push): the dialog's Push flow
  // (push.js runPush, run by the PUSH RUNNER), its state on the project.
  pushBare(at, cx) {
    const p = this.projects[at];
    if (!p?.push || this.closed) return;
    const reconcile = p.pushState?.reconcile ?? null, ctx = { ...(reconcile ?? p.push.ctx) };
    if (p.pushState?.busy || this.blocked(at) || !(p.push.enabled || reconcile) || operationBusy(ctx) || pushJob(ctx)) return;
    const job = makeJob(ctx, Boolean(reconcile));
    this.attachBare(at, p, job);
    const own = !queueJob(job); // first: the start's open flag says whether this copy now holds a Push
    if (own) { job.owner = this; job.home = this; }
    this.pushEvent(at, "start", false, cx);
    if (own) runJob(job, cx, (cx, job) => this.bareEnded(at, p, job, cx));
    cx.notify();
  }

  pushBareButton(t, at) {
    const p = this.projects[at], state = p.pushState, running = Boolean(state?.busy);
    const busy = running || this.blocked(at) || operationBusy(p.push.ctx);
    const reconcile = !busy && state?.reconcile;
    const label = running ? state.label : busy ? "Working" : reconcile ? "Merge origin and push" : "Push";
    const text = busy ? h_flex().gap(6).items_center().child(spinner("git-graph", 12, t.solid_foreground)).child(label) : label;
    return agentButton(t, "review-push", text, true, this.act((cx) => this.pushBare(at, cx)), !(p.push.enabled || reconcile) || busy)
      .tooltip(reconcile ? "origin moved: merge origin into this branch, then push" : "Stage all changes, generate a message, commit, and push to origin");
  }

  // FETCH: the button right of Fork (diff-dialog.js) or beside a tab's message: state and action of project `at`.
  fetchSpec(at) {
    return { busy: () => Boolean(this.projects[at]?.fetching || this.projects[at]?.reloading), error: () => this.projects[at]?.fetchError ?? null, run: (cx) => this.fetch(at, cx) };
  }

  // `git fetch` in project `at` (under the repo's Git action lock), then the project is read again.
  // opts (fetch on open): timeout (else LONG), after "push" (only the Push state read again, else the whole project),
  // quiet (a running Git action skips it without an error), throttle (the contained copy: counts toward PANEL_FETCH_MS once it runs).
  fetch(at, cx, opts = {}) {
    const p = this.projects[at];
    if (!p || p.fetching || p.reloading || this.closed || (opts.quiet && p.error)) return;
    const ctx = { root: p.root, on: null };
    if (operationBusy(ctx)) {
      if (!opts.quiet) { p.fetchError = "A Git or PR action is already running for this repository"; cx.notify(); }
      return;
    }
    if (opts.throttle) panelFetched.set(p.root, Date.now()); // counted only once it really runs
    p.fetching = true;
    p.fetchError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      let lock, error = null;
      try {
        lock = acquireOperation(ctx, cx.timer);
        const out = await exec("env", FETCH, { cwd: p.root, timeout: opts.timeout ?? LONG });
        if (out.code !== 0) error = (out.stderr || out.stdout || "git fetch failed").trim().split("\n").pop();
      } catch (e) { error = String(e?.message ?? e); }
      finally { lock?.release(); }
      p.fetching = false;
      if (this.closed || this.projects[at] !== p) return; // a newer load replaced the projects (the contained copy)
      if (error) { p.fetchError = error; cx.notify(); return; }
      const same = opts.after === "check" && await this.sameBranchDiff(at);
      if (this.closed || this.projects[at] !== p) return;
      if (opts.after === "push" || same) await this.refreshPush(at, cx);
      else await this.reload(at, cx);
    });
  }

  // A branch tab whose HEAD and merge base with origin/<target> did not move (the fetch brought nothing for it): its files
  // are the same, so its view (selection, scroll, search, Edit) stays.
  async sameBranchDiff(at) {
    const p = this.projects[at];
    if (p?.mode !== "branch" || !p.target) return false;
    const out = async (args) => { const r = await this.git(args, p.root).catch(() => null); return r?.code === 0 ? r.stdout.trim() : null; };
    const [head, base] = await Promise.all([out(["rev-parse", "-q", "--verify", "HEAD^{commit}"]), out(["merge-base", "HEAD", `refs/remotes/origin/${p.target}`])]);
    return this.projects[at] === p && head === p.head && base === p.base;
  }

  // REVIEW COMMIT NOTE: a push spec's ctx names this Review's space, so the commits its Push makes reach that space's
  // Orchestrator (push-runner.js noteCommits).
  spaced(push) {
    if (push?.ctx) push.ctx.space = this.space;
  }

  // Project `at`'s Push state read again (after the fetch on open: origin moved, unpushed commits), in place: the tab
  // view and its selection stay. While its Push runs the state is left to that push.
  async refreshPush(at, cx) {
    const p = this.projects[at];
    const pushing = () => Boolean(this.views.get(at)?.pushing?.() || p?.pushState?.busy);
    if (!p?.push || this.closed || pushing()) return;
    const push = await pushSpec(p.root, p.branch, p.head, p.push.dirty ?? 0, this.git).catch(() => null);
    if (!push || this.closed || this.projects[at] !== p || pushing()) return;
    this.spaced(push);
    p.push = push;
    const view = this.views.get(at);
    if (view?.spec.push) view.spec.push = push;
    cx.notify();
  }

  // Project `at` read again (after its Push or Fetch): a new tab view, so its files and Push state are current.
  async reload(at, cx) {
    const old = this.projects[at];
    if (!old || this.closed || old.reloading) return;
    if (this.holdReload(at)) { old.reloadPending = true; return; }
    old.reloading = true; // Push waits (blocked) until the new view is in
    cx.notify();
    const fresh = await loadProject(old.root, old.source, this.git)
      .catch((e) => ({ ...old, files: [], more: 0, push: null, pushState: null, reloading: false, error: String(e?.message ?? e) }));
    old.reloading = false;
    if (this.closed || this.projects[at] !== old) return;
    if (this.holdReload(at)) { old.reloadPending = true; cx.notify(); return; }
    this.spaced(fresh.push);
    this.projects[at] = fresh;
    this.views.get(at)?.close();
    this.views.delete(at);
    if (this.at === at) this.show(at, cx);
    else cx.notify();
  }

  close() {
    this.closed = true;
    if (PARTS.get(this.spec.overlay) === this) PARTS.delete(this.spec.overlay);
    this.pushQueued = null;
    this.spin?.stop?.();
    // A Push this copy runs itself stops with it (Herdr cancels its calls): it ends as failed, so none waits on it.
    for (const job of this.pinnedJobs()) failJob(job, "The Review closed during the Push; check the branch, then push again");
    for (const view of this.views.values()) view.close();
    for (const p of this.projects ?? []) this.dropJob(p);
    if (this.inPanel) {
      if (this.panelLast?.focus || this.panelLast?.busy) setShared(REVIEW_PANEL, null);
      if (this.spec.panelOverlay) panelCopyClose(); // PANEL OVERLAY: the overlay copy clears the panel state
      return;
    }
    if (shared(REVIEW)?.overlay === (this.spec.overlay ?? null)) setShared(REVIEW, null);
  }

  outside(e) {
    if (this.inPanel) return; // PANEL VIEWS: the panel card closes by panelRoot's own outside press
    if (this.parts && this.inDialog(e)) return;
    const view = this.views.get(this.at);
    if (view) view.outside();
    else if (!this.closed && !this.anyPinned()) closeOverlay(this.spec.overlay);
  }

  // REVIEW CHAT IN THE DIALOG: a press in the head, the foot, the chat or its card is inside the dialog; only a press
  // outside the dialog's box (centered by Herdr: review-chat.js dialogRect) closes it. A phone's dialog fills the window.
  inDialog(e) {
    const at = e?.position, r = dialogRect(this.spec.box), z = Number(settings()?.zoom) || 1; // e.position: window px, zoomed
    if (!at || !r) return true; // not painted yet: never close on a guess
    return at.x >= r.x * z && at.x <= (r.x + r.width) * z && at.y >= r.y * z && at.y <= (r.y + r.height) * z;
  }

  // REVIEW CHAT: the contained copy's Chat: the dialog (with the chat), the shown project carried over.
  expandWithChat() {
    carryView("review", { root: this.projects[this.at]?.root ?? null });
    run("herdr-tabs.expand-review");
  }

  // The shown tab's dialog takes every other key, also when the focus sits here (a press on the tab strip): its own
  // keyDown stops the keys it handles, so a key that bubbled up from it is passed on harmlessly.
  keyDown(e, cx) {
    const m = e.modifiers ?? {}, view = this.views.get(this.at);
    if (m.control && !m.platform && e.key === "]") this.show(this.at + 1, cx);
    else if (m.control && !m.platform && e.key === "[") this.show(this.at - 1, cx);
    else if (view) { view.keyDown(e, cx); return; }
    else if (e.key === "escape") { if (!this.inPanel && !this.anyPinned()) closeOverlay(this.spec.overlay); }
    else return;
    cx.stop_propagation();
  }

  tab(t, p, i) {
    const on = i === this.at, count = p.files.length + p.more;
    const tip = p.error ? p.error : p.heading ?? "";
    return h_flex().id(`review-tab-${i}`).h_full().flex_none().px(12).gap(6).items_center().cursor_pointer()
      .border_b(2).border_color(on ? t.accent : "#00000000").when(on, (e) => e.text_color(t.foreground)).when(!on, (e) => e.text_color(t.muted))
      .hover((s) => s.bg(t.hover)).tooltip(tip).on_click(this.act((cx) => this.show(i, cx)))
      .child(div().text_size(12).child(p.label))
      .child(div().text_size(11).text_color(p.error ? t.ansi1 : t.dim).child(p.error ? "!" : String(count)));
  }

  message(t, text) {
    return div().flex_1().p(16).text_size(12.5).text_color(t.dim).child(text);
  }

  // A tab with no diff dialog (no changes, an error): its message in the center (`detail` a dim line under it,
  // `failed` in red) and the diff dialog's footer at the bottom right: Fetch and Push. Push is off with nothing to push.
  // REVIEW CHAT IN THE DIALOG: the footer shows in the foot part instead.
  messageWithFetch(t, text, at, { detail = null, failed = false } = {}) {
    return v_flex().flex_1().min_h(0)
      .child(v_flex().id("review-empty").flex_1().min_h(0).p(16).gap(6).items_center().justify_center()
        .child(div().text_size(13).text_color(failed ? t.ansi1 : t.muted).child(text))
        .when(Boolean(detail), (e) => e.child(div().text_size(11.5).text_color(t.dim).child(detail))))
      .when(!this.parts, (e) => e.child(this.bareFooter(t, at)));
  }

  bareFooter(t, at) {
    const p = this.projects[at], busy = Boolean(p?.fetching), error = p?.fetchError ?? p?.pushState?.error;
    return h_flex().id("review-footer").h(48).flex_none().px(14).gap(8).items_center().justify_end().border_t(1).border_color(t.border)
      .when(Boolean(error), (e) => e.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.ansi1).tooltip(error).child(error)))
      .when(this.inPanel, (e) => e.child(this.chatButton(t))) // REVIEW CHAT
      .child(agentButton(t, "review-fetch", busy ? h_flex().gap(6).items_center().child(spinner("git-graph", 12, t.foreground)).child("Fetching") : "Fetch",
        false, this.act((cx) => this.fetch(at, cx)), busy || Boolean(p?.pushState?.busy)).tooltip("Fetch origin for this project"))
      .child(p?.push ? this.pushBareButton(t, at) : agentButton(t, "review-push", "Push", true, () => {}, true).tooltip("Nothing to push"));
  }

  // REVIEW CHAT: the contained copy's Chat (the diff dialog's footer has the same one).
  chatButton(t) {
    return agentButton(t, "review-chat", "Chat", false, () => this.expandWithChat())
      .tooltip("Ask about the code or send instructions to the Orchestrator: the Review dialog with its chat");
  }

  body(t, cx) {
    if (this.state === "loading") return this.message(t, "Reading projects…");
    if (this.error) return this.message(t, `Can't read this space: ${this.error}`);
    if (!this.projects.length) return this.message(t, "No git projects in this space");
    const p = this.projects[this.at], view = this.views.get(this.at);
    if (view) return div().flex_1().min_h(0).flex().child(view.render(cx));
    if (p.error) return this.messageWithFetch(t, `${p.label}: ${p.error}`, this.at, { failed: true });
    return this.messageWithFetch(t, "No diff to display here", this.at, { detail: p.target ? `vs origin/${p.target}` : "No uncommitted changes" });
  }

  render(cx) {
    beginSpinners(this.spin);
    this.rev++;
    const t = theme(), panel = this.inPanel;
    // PANEL VIEWS: a hidden contained copy draws nothing; one that shows takes the keyboard when a key or button opened it.
    if (panel) {
      if (!copyShown("review")) return div().id("git-graph-review").size_full();
      const at = wantsFocus("review", this.focusAt);
      if (at) {
        this.focusAt = at;
        focusLater(this.cx, () => { if (copyShown("review")) (this.views.get(this.at)?.handle ?? this.handle).focus(); }); // never in render
      }
    }
    const view = v_flex().id("git-graph-review").track_focus(this.handle).size_full().min_h(0).bg(panel ? t.background : t.popover)
      .text_color(t.foreground).text_size(12.5)
      .on_key_down((e, cx) => this.keyDown(e, cx)).when(!panel, (e) => e.on_mouse_down_out((ev) => this.outside(ev)))
      .when(!this.parts, (e) => e.child(this.tabStrip(t))) // REVIEW CHAT IN THE DIALOG: the strip is in the head part
      .child(this.body(t, cx));
    return panel ? panelRoot(view) : view;
  }
}
