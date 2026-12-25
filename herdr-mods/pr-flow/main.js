import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, TextView, v_virtual_list, Switch, InputState, Input, VirtualListScrollHandle } from "gpui-base";
import { agents, panes, spaces, focused, exec, run, theme, props, settings, shared, setShared, nextCommand, readTextFile, writeTextFile, home, notify, window as appWindow } from "herdr";
import { createGh, parseRemote, parsePrUrl, runIdFromUrl } from "./gh.js";
import { createTracker } from "./tracker.js";
import { readPrContext, findPr, performPrAction } from "./pr.js";
import { translator, relative, effectiveLang } from "./i18n.js";
import { facts, steps, openThreads, logTail, flowLine, flowRows, jobSteps, issueState, issueLabel, orgsOf, byOrgs, byMine, STATE_FILTERS, hasState, byStates, owners, byQuery, fixNeed, fixPrompt } from "./present.js";
import { parseDiff } from "./diff.js";
import { parseDuration, sanitize } from "./text.js";
import { spinner, SpinPool, beginSpinners } from "./spinner.js"; // _herdr: stepped spinner views (spinner.js)
import { orchestratorAgent } from "./default-agent.js"; // _herdr: PR fix button (installed by bin/tab-namer-install.sh)
import { models } from "./models.js";
import { ORCHESTRATOR_DIR, ORC_SPACES, WORKSPACE, refreshSettings } from "./settings.js"; // _herdr: INTEGRATION CONTRACT
import { workFocus } from "./terminal-icon.js"; // _herdr: the permanent Orchestrator is not the space's terminal
import { openInVSCode } from "./open-vscode.js"; // _herdr: copied by bin/tab-namer-install.sh
import { filesColumn, diffPane, FilesSplit, PAINT_ROWS, PAINT_BUDGET } from "./diff-view.js"; // _herdr: the Git diff dialog's view, copied by bin/tab-namer-install.sh
import { highlighter } from "./syntax.js"; // _herdr: syntax colors of the shown file, copied by bin/tab-namer-install.sh
// _herdr: RESPONSIVE MODES: phone mode, the panel's on-demand × (responsive.js, copied by bin/tab-namer-install.sh)
import { isPhone, panelOnDemand, setRegion, closePanel, panelCopyClose, panelRoot, overlayMode, panelViewLoad, panelViewSave } from "./responsive.js";

const MOD = "pr-flow";
const VIEW_KEY = "pr-flow.view";
const LANG_KEY = "pr-flow.lang";
const TICK_MS = 30000; // _herdr: 30 s (upstream 5 s), less background load
const ACCOUNTS_KEY = "pr-flow.accounts";
const OPEN_KEY = "pr-flow.open"; // _herdr: open PR count, read by herdr-tabs for the PR button badge
const BRANCHES_KEY = "pr-flow.branches"; // _herdr: open PRs by repo + branch, read by the right-click "Open PR" items (hover-summary.js rowActions)
const SHOW_KEY = "pr-flow.show"; // _herdr: { url, at } of the PR the "show" command opens (right-click "Open PR")
const FIX_LOCK_MS = 15000; // _herdr: the Fix button reads "Started" this long after a click (no double start)
// _herdr: the Fix button's notification title and tooltip, from what it fixes (present.js fixNeed).
const fixLabel = (card) => { const n = fixNeed(card); return n.ci && n.conflict ? "CI + conflict fix" : n.conflict ? "Conflict fix" : "CI fix"; };
const fixTip = (card) => {
  const n = fixNeed(card), target = card.pr?.baseRefName ?? "the target";
  const what = n.ci && n.conflict ? "fixes the conflicts and the CI failure" : n.conflict ? "fixes the conflicts" : "fixes this CI failure";
  return n.conflict ? `Start an Orchestrator that plans the merge of ${target}, merges it in, ${what} (no commits)` : `Start an Orchestrator that ${what} (no commits)`;
};
// _herdr: which gh account reads which owner, shared so the viewer pane uses it too.
const sharedAccounts = {
  get: (owner) => (shared(ACCOUNTS_KEY) ?? {})[owner] ?? null,
  set: (owner, login) => setShared(ACCOUNTS_KEY, { ...(shared(ACCOUNTS_KEY) ?? {}), [owner]: login }),
};
// _herdr: the GitHub repos of the folders in the workspace (workspaceDir).
const WORKSPACE_REPOS = 'for d in "$1"/*/; do git -C "$d" --no-optional-locks remote get-url origin 2>/dev/null; done';
const ownerKey = (card) => String(card.repo).split("/")[0];
// _herdr: each workspace folder with its origin ("<dir>\t<url>"), for the viewer's VS Code icon.
const WORKSPACE_FOLDERS = 'for d in "$1"/*/; do printf "%s\\t%s\\n" "${d%/}" "$(git -C "$d" --no-optional-locks remote get-url origin 2>/dev/null)"; done';
// _herdr: the workspace folder: the layout's props.workspace when set, else the Settings one (the Orchestrator
// folder's parent unless its provider names another); none: no workspace repos.
const workspaceDir = () => String(props()?.workspace || WORKSPACE || "") || null;

const icon = (name, size, color) => svg(`mods/${MOD}/${name}.svg`).size(size).flex_none().text_color(color);
const toneColor = (t, tone) => ({ ok: t.ansi2, bad: t.ansi1, warn: t.blocked, wait: t.foreground, run: t.working, merge: t.ansi2, merged: t.ansi5, dim: t.dim, comment: t.muted, todo: t.dim }[tone] ?? t.muted);
const mono = () => settings().font_family ?? "JetBrains Mono";

function factIcon(tone, t) {
  const c = toneColor(t, tone);
  if (tone === "ok") return icon("check", 12, c);
  if (tone === "bad") return icon("cross", 12, c);
  if (tone === "run") return spinner(MOD, 11, c);
  if (tone === "comment" || tone === "warn") return icon("comment", 12, c);
  if (tone === "merge" || tone === "merged") return icon("merge", 12, c);
  return icon("pending", 10, c);
}
const fact = (f, t) => h_flex().flex_none().gap(4).items_center().child(factIcon(f.tone, t))
  .child(div().text_size(12).text_color(f.tone === "ok" || f.tone === "comment" ? t.muted : toneColor(t, f.tone)).child(f.label));

function agentDot(status, t) {
  if (status === "working") return spinner(MOD, 11, t.working);
  const color = status === "blocked" ? t.blocked : status === "done" ? t.done : t.dim;
  return div().size(7).mx(2).flex_none().rounded(99).bg(color);
}

function stepMark(tone, t) {
  const c = toneColor(t, tone);
  const round = (el) => h_flex().size(20).flex_none().rounded(99).bg(c).items_center().justify_center().child(el);
  if (tone === "ok") return round(icon("check", 12, t.background));
  if (tone === "bad") return round(icon("cross", 12, t.background));
  if (tone === "warn") return round(icon("comment", 11, t.background));
  const box = h_flex().size(20).flex_none().items_center().justify_center();
  if (tone === "run") return box.child(spinner(MOD, 15, c));
  if (tone === "wait") return box.child(div().size(12).rounded(99).border_2().border_color(c));
  return box.child(div().size(9).rounded(99).border_1().border_color(t.dim));
}

function fileLine(path) {
  const parts = String(path).split("/"), name = parts.pop();
  return { dir: parts.length ? parts.join("/") + "/" : "", name };
}

function openExternal(url) {
  const platform = appWindow()?.platform;
  const [cmd, args] = platform === "macos" ? ["open", [url]] : platform === "windows" ? ["explorer.exe", [url]] : ["xdg-open", [url]];
  exec(cmd, args).catch(() => {});
}

// An app started from the Finder has no LANG, so ask macOS too.
const LOCALE = 'l="${LC_ALL:-${LC_MESSAGES:-$LANG}}"; case "$l" in ""|C|C.*|POSIX) l=$(defaults read -g AppleLocale 2>/dev/null);; esac; printf %s "$l"';
const systemLang = () => exec("sh", ["-c", LOCALE]).then((r) => (/^ko/i.test(r.stdout) ? "ko" : "en")).catch(() => "en");

function agentList() {
  const allPanes = panes(), allSpaces = spaces();
  return agents().map((a) => {
    const pane = allPanes.find((p) => p.terminal === a.address);
    return {
      address: a.address, status: a.status, app: a.program?.name || a.app || "Agent", name: a.space_name || a.tab_name || "",
      space: a.space ?? null, spaceName: a.space_name ?? "", // _herdr: for the space chip
      cwd: pane?.cwd ?? null, branch: pane?.branch ?? null, on: allSpaces.find((s) => s.id === a.space)?.machine ?? null,
    };
  });
}

function detailLocation() {
  const space = spaces().find((s) => s.active), f = workFocus();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id, tab: f?.tab, pane: f?.pane, branch: pane?.branch };
}

export default class PrFlow extends View {
  init(_props, cx) {
    this.spin = new SpinPool(cx); // _herdr: stepped spinners
    const p = props() ?? {};
    this.viewer = p.screen === "viewer";
    this.system = localStorage.getItem("lang") ?? "en";
    this.useLang();
    this.handle = cx.focus_handle();
    this.scroll = null;
    cx.spawn(async (cx) => {
      const system = await systemLang();
      if (system !== this.system) { this.system = system; localStorage.setItem("lang", system); cx.notify(); }
    });
    if (this.viewer) { // _herdr: the shared diff view's file list scroll and divider (diff-view.js)
      this.loaded = null; this.file = 0;
      this.fileList = VirtualListScrollHandle.new();
      this.split = new FilesSplit("pr-flow.diff-files-width");
      if (isPhone()) cx.timer.after(0, () => this.zoomViewer()); // _herdr: RESPONSIVE MODES
      return;
    }
    this.scanFolders().catch(() => {}); // _herdr: warm the folder map of the viewer's VS Code icon (~0.5 s)

    this.gh = createGh(exec, sharedAccounts);
    this.tracker = createTracker({
      gh: this.gh,
      // _herdr: redraw after each batch of PR refreshes (this.liveCx = the running tick's / refresh's cx).
      onProgress: () => { this.publishOpen(); this.liveCx?.notify(); },
      workspaceRepos: async () => {
        const ws = workspaceDir();
        if (!ws) return [];
        const r = await exec("sh", ["-c", WORKSPACE_REPOS, "sh", ws]);
        return [...new Set(String(r.stdout).split("\n").map(parseRemote).filter(Boolean))];
      },
      settings: {
        pollMs: Math.max(10_000, Number(p.poll_seconds) * 1000 || 30_000),
        ciWaitMs: parseDuration(p.ci_wait, 120_000),
        aiChecks: (Array.isArray(p.ai_checks) ? p.ai_checks : []).map((x) => String(x).toLowerCase()),
        mine: p.mine === true,
        get workspace() { return workspaceDir(); },
      },
      remoteOf: async (cwd, on) => {
        const r = await exec("git", ["--no-optional-locks", "remote", "get-url", "origin"], { cwd, on: on ?? undefined });
        return r.code === 0 ? parseRemote(r.stdout) : null;
      },
      store: {
        load: () => { try { return JSON.parse(localStorage.getItem("tracked") ?? "{}"); } catch { return {}; } },
        save: (data) => localStorage.setItem("tracked", JSON.stringify(data)),
        // _herdr: last PR data (rows show at once after a reload) and repos no gh account can read.
        loadLive: () => { try { return JSON.parse(localStorage.getItem("live") ?? "{}"); } catch { return {}; } },
        saveLive: (data) => localStorage.setItem("live", JSON.stringify(data)),
        loadNoAccess: () => { try { return JSON.parse(localStorage.getItem("noAccess") ?? "{}"); } catch { return {}; } },
        saveNoAccess: (data) => localStorage.setItem("noAccess", JSON.stringify(data)),
      },
    });
    this.url = null; // the open PR; null shows the list
    this.loadingPrs = new Set();
    this.prErrors = new Map();
    this.selected = 0;
    // _herdr: the owners and statuses the list shows (several at once, each row a union); empty: all.
    const saved = (key) => { try { const v = JSON.parse(localStorage.getItem(key) ?? "[]"); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
    this.orgs = new Set(saved("orgs").length ? saved("orgs") : [localStorage.getItem("org")].filter(Boolean));
    this.states = new Set(saved("states").filter((k) => STATE_FILTERS.includes(k)));
    this.mine = localStorage.getItem("mine") === "1"; // _herdr: "Mine" chip, only my PRs
    this.query = "";
    this.searchInput = InputState.new({ placeholder: this.t("search_placeholder") });
    this.searchInput.on("change", (_e, cx) => {
      if (this.searchInput.value() === this.query) return; // _herdr: a restored or cleared text keeps its selection
      this.query = this.searchInput.value();
      this.selected = 0; this.selectedUrl = null;
      cx.notify();
    });
    this.searchInput.on("focus", () => { this.searchTyping = true; });
    this.searchInput.on("blur", () => { this.searchTyping = false; });
    this.searchInput.on("submit", (_e, cx) => {
      const card = this.shown()[this.selected];
      if (card) this.openPr(card.url, cx);
    });
    this.logins = []; // _herdr: logged-in gh accounts, lowercase
    this.logs = new Map(); // run id -> { name, runId, repo, tail, full, failed }
    this.opened = new Set(); // timeline rows showing their steps or checks
    this.issueUrl = null; // the issue open in the panel
    this.issueData = new Map(); // url -> issue, or { failed: true }
    this.ghReady = true;
    this.busy = false;
    this.resumeView(cx); // _herdr: PANEL OVERLAY: the last overlay copy's view, then a new hover-card request (takeShow)
    this.tick(cx);
    cx.timer.every(TICK_MS, (cx) => this.tick(cx));
    cx.timer.every(60_000, (cx) => cx.notify()); // "5분 전" moves on
    cx.spawn(async (cx) => {
      this.ghReady = await this.gh.authOk().catch(() => false);
      this.logins = (await this.gh.logins().catch(() => [])).map((l) => String(l).toLowerCase());
      cx.notify();
    });
    // "pr-flow.next" and friends, for keys.json and the command line.
    cx.spawn(async (cx) => {
      for (;;) { const c = await nextCommand(); this.command(c, cx); cx.notify(); }
    });
  }

  command(name, cx) {
    const cards = this.shown(), card = this.url ? this.current() : cards[this.selected];
    // pr-flow.org:<owner> shows one owner's PRs; pr-flow.org alone shows all.
    if (String(name).startsWith("org")) this.setOrgs([String(name).split(":")[1]].filter(Boolean));
    else if (name === "next") this.select(Math.min(this.selected + 1, cards.length - 1));
    else if (name === "prev") this.select(this.selected - 1);
    else if (name === "open" && card) this.openPr(card.url, cx);
    else if (name === "back") this.back(cx);
    // _herdr: the right-click "Open PR" item: open that PR's details (shared SHOW_KEY, set just before the command).
    else if (name === "show") this.takeShow(cx);
    else if (name === "agent") this.goToAgent(card);
    else if (name === "space") this.goToSpace(this.spaceFor(card));
    else if (name === "github" && card) openExternal(card.url);
    else if (name === "refresh") this.refreshNow(cx);
    else if (name === "settings") this.settingsOpen = !this.settingsOpen;
    else if (name.startsWith("lang-")) setShared(LANG_KEY, name.slice(5));
    else if (name === "first-run" && card?.flow) { const r = flowRows(card, this.t, Date.now())[0]; if (r) this.toggleRun(card, r.id, cx); }
    else if (name === "last-run" && card?.flow) { const r = flowRows(card, this.t, Date.now()).at(-1); if (r) this.toggleRun(card, r.id, cx); }
    else if (name === "run-log" && card?.flow) { const r = flowRows(card, this.t, Date.now()).find((x) => x.failed); if (r) this.openViewer({ kind: "log", repo: card.repo, runId: String(r.id), name: r.label, url: r.url, title: card.pr.title, number: card.number }); }
    else if (name === "first-issue" && card?.issues?.[0]) this.openIssue(card.issues[0].url, cx);
    else if (name === "issue-back") this.issueUrl = null;
    else if (name === "checks") this.toggle("checks");
    else if (name === "first-file" && card?.pr?.files?.[0]) this.showFile(card, card.pr.files[0].path);
    else if (name === "log" && card) { const l = this.logFor(card); if (l?.tail) this.showLog(card, l); }
  }

  toggle(key) {
    if (this.opened.has(key)) this.opened.delete(key); else this.opened.add(key);
  }

  toggleRun(card, runId, cx) {
    this.toggle(`run-${runId}`);
    if (!this.opened.has(`run-${runId}`)) return;
    cx.spawn(async (cx) => { await this.tracker.loadJobs(card.url, runId); cx.notify(); });
  }

  openIssue(url, cx) {
    this.issueUrl = url;
    this.handle.focus();
    cx.spawn(async (cx) => {
      try { this.issueData.set(url, await this.gh.fetchIssue(url)); }
      catch { if (!this.issueData.has(url)) this.issueData.set(url, { failed: true }); }
      cx.notify();
    });
  }

  async showFile(card, path) {
    const { pr } = card;
    const folder = await this.localFolder(card).catch(() => null); // _herdr: async; folder, repo, branch = VS Code icon (openPrFile)
    this.openViewer({ kind: "diff", url: card.url, path, title: pr.title, number: card.number, additions: pr.additions, deletions: pr.deletions, folder,
      repo: card.repo, branch: pr.headRefName });
  }

  // _herdr: the local folder of the PR's repo for the viewer's VS Code icon: the folder of a live local pane on the
  // PR branch whose origin is the PR's owner/repo, else a workspace folder with that origin (folder names can differ
  // from repo names). The viewer shows the icon only when the folder exists.
  async localFolder(card) {
    const full = String(card?.repo ?? "").toLowerCase(), branch = card?.pr?.headRefName;
    if (!full.includes("/")) return null;
    if (!this.folders?.get(full)?.length) await this.scanFolders();
    const known = this.folders?.get(full) ?? [];
    for (const p of branch ? panes() : []) {
      if (String(p.terminal ?? "").includes("/") || p.branch !== branch || !p.cwd) continue;
      const top = await exec("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], { cwd: p.cwd }).catch(() => null);
      const dir = top?.code === 0 ? String(top.stdout).trim() : null;
      if (!dir) continue;
      if (known.includes(dir)) return dir;
      const r = await exec("git", ["--no-optional-locks", "remote", "get-url", "origin"], { cwd: dir }).catch(() => null);
      if (r?.code === 0 && parseRemote(r.stdout)?.toLowerCase() === full) return dir;
    }
    return known[0] ?? null;
  }

  // _herdr: owner/repo (lower case) -> the workspace folders with that origin.
  async scanFolders() {
    const ws = workspaceDir();
    if (!ws) return;
    const r = await exec("sh", ["-c", WORKSPACE_FOLDERS, "sh", String(ws)]);
    const folders = new Map();
    for (const line of String(r.stdout).split("\n")) {
      const [dir, url] = line.split("\t"), repo = url && parseRemote(url)?.toLowerCase();
      if (repo) folders.set(repo, [...(folders.get(repo) ?? []), dir]);
    }
    this.folders = folders;
  }

  showLog(card, log) {
    this.openViewer({ kind: "log", repo: log.repo, runId: log.runId, name: log.name, url: log.url, title: card.pr.title, number: card.number });
  }

  // Saved in shared state, so the viewer pane follows the panel. A layout's `lang` prop is the default.
  langChoice() {
    return shared(LANG_KEY) ?? props()?.lang ?? "auto";
  }

  useLang() {
    const lang = effectiveLang(this.langChoice(), this.system);
    if (lang !== this.lang) { this.lang = lang; this.t = translator(lang); }
  }

  signature() {
    return JSON.stringify(this.tracker.cards().map((c) => [c.url, c.pr?.updatedAt, c.pr?.state, owners(c.pr).label, c.status?.name, c.status?.review, c.status?.comments, c.status?.ci?.kind, c.status?.ci?.checks?.map((x) => x.state), c.agent?.address, c.agent?.status, c.issues?.map((i) => i.state), c.flow?.active, c.flow?.runs?.map((r) => [r.id, r.status, r.conclusion]), Object.values(c.flow?.jobs ?? {}).map((j) => j.jobs.map((x) => x.steps.map((y) => y.status)))])) + this.tracker.lastError();
  }

  tick(cx) {
    if (this.busy) return;
    this.busy = true;
    const before = this.signature();
    cx.spawn(async (cx) => {
      // _herdr: test switch: while ~/.config/herdr-app/data/pr-flow.paused exists, ticks do nothing (no gh calls).
      // The list shows it (paused_note), so a forgotten file does not look like "Loading…" forever.
      const paused = (await readTextFile(`${home()}/.config/herdr-app/data/pr-flow.paused`).catch(() => null)) !== null;
      if (paused !== Boolean(this.paused)) { this.paused = paused; cx.notify(); }
      if (paused) { this.busy = false; return; }
      this.followContext(cx, true);
      this.liveCx = cx;
      try {
        await this.tracker.tick(agentList());
        // _herdr: PANEL OVERLAY: a restored view's expanded runs load their jobs once the tracker has their flows.
        for (const id of this.pendingJobs?.splice(0) ?? []) if (this.url) await this.tracker.loadJobs(this.url, id).catch(() => {});
      } finally { this.busy = false; }
      this.publishOpen();
      if (this.signature() !== before) { this.syncLog(cx); cx.notify(); }
    });
  }

  refreshNow(cx) {
    this.followContext(cx, true, true);
    this.refreshing = true;
    this.ghReady = true;
    cx.notify();
    cx.spawn(async (cx) => {
      this.liveCx = cx;
      await this.tracker.refreshAll();
      this.publishOpen();
      this.ghReady = await this.gh.authOk().catch(() => false);
      this.logins = (await this.gh.logins().catch(() => [])).map((l) => String(l).toLowerCase());
      this.refreshing = false;
      this.syncLog(cx);
      cx.notify();
    });
  }

  // _herdr: the number of open PRs (all owners, drafts too), for the badge on the tab bar's PR button,
  // and each open PR's repo + branch, for the right-click "Open PR" items.
  publishOpen() {
    const open = this.tracker.cards().filter((c) => c.pr?.state === "OPEN");
    if (shared(OPEN_KEY) !== open.length) setShared(OPEN_KEY, open.length);
    const branches = open.filter((c) => c.pr?.headRefName)
      .map((c) => ({ repo: String(c.repo).toLowerCase(), branch: c.pr.headRefName, url: c.url, number: c.number ?? c.pr.number, title: c.pr.title ?? "" }));
    if (JSON.stringify(shared(BRANCHES_KEY) ?? []) !== JSON.stringify(branches)) setShared(BRANCHES_KEY, branches);
  }

  // _herdr: small icon buttons on a PR: copy its link, open it on GitHub. They do not open the PR in the panel.
  linkButtons(card, t, key) {
    const copied = this.copied === card.url;
    const btn = (id, tip, name, action) => h_flex().id(`${id}-${key}`).size(20).flex_none().items_center().justify_center().rounded(5).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(tip).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); cx.notify(); }).child(name === "check" ? icon("check", 12, t.ansi2) : icon(name, 12, t.muted));
    return [
      btn("copy", copied ? "Copied" : "Copy PR link", copied ? "check" : "copy", (cx) => {
        cx.write_to_clipboard(card.url);
        this.copied = card.url;
        const at = this.copiedAt = Date.now();
        cx.timer.after(1500, (cx) => { if (this.copiedAt === at) { this.copied = null; cx.notify(); } });
      }),
      btn("open", "Open on GitHub", "external", () => openExternal(card.url)),
    ];
  }

  ownerLine(pr, t, extra = (e) => e) {
    const o = owners(pr);
    if (!o.label) return null;
    return extra(h_flex().w_full().gap(5).items_center().text_size(11.5).text_color(t.muted)
      .child(icon("user", 12, t.dim)).child(div().min_w(0).truncate().child(o.label)));
  }

  // _herdr: the right-click "Open PR" item (shared SHOW_KEY { url, at }, then command "show"): open that PR's details once
  // per click. Read by the command, init and render, as the shared value and the command may arrive in either order.
  takeShow(cx) {
    const want = shared(SHOW_KEY);
    if (!want?.url || want.at === this.shownAt || Date.now() - (want.at ?? 0) > 10_000) return;
    this.shownAt = want.at;
    const entry = this.tracker.track(want.url);
    if (!entry) return;
    this.beginDetails();
    this.settingsOpen = false;
    this.issueUrl = null;
    this.url = entry.url;
    this.loadPr(entry.url, cx);
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (this.url !== entry.url || this.shownAt !== want.at) return;
      this.handle.focus();
      this.syncLog(cx);
      cx.notify();
    });
  }

  beginDetails() {
    this.detailMode = true;
    this.detailContext = JSON.stringify(detailLocation());
    this.contextRequest = null;
    this.following = false;
    this.contextState = null;
  }

  cachedContext(map, key, ttl, load) {
    const hit = map.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.promise;
    const entry = { at: Date.now(), promise: null };
    entry.promise = Promise.resolve().then(load).catch((error) => {
      if (map.get(key) === entry) map.delete(key);
      throw error;
    });
    map.delete(key);
    map.set(key, entry);
    while (map.size > 64) map.delete(map.keys().next().value);
    return entry.promise;
  }

  followContext(cx, refresh = false, force = false) {
    if (!this.detailMode || this.viewer) return;
    const location = detailLocation(), key = JSON.stringify(location);
    const changed = key !== this.detailContext;
    if (!changed && (!refresh || !this.following || this.contextRequest)) return;
    this.detailContext = key;
    this.following = true;
    const request = this.contextRequest = {};
    const valid = () => this.detailMode && this.contextRequest === request && this.detailContext === key && JSON.stringify(detailLocation()) === key;
    if (changed) {
      this.url = null;
      this.issueUrl = null;
      this.settingsOpen = false;
      this.opened = new Set();
      this.scroll = null;
      this.contextState = { loading: true };
    }
    this.folderContexts ??= new Map();
    this.branchPrs ??= new Map();
    const folderKey = JSON.stringify([location.cwd, location.on, location.branch]);
    if (force) this.folderContexts.delete(folderKey);
    cx.spawn(async (cx) => {
      try {
        const context = await this.cachedContext(this.folderContexts, folderKey, TICK_MS, () => readPrContext(location.cwd, location.on));
        if (!valid()) return;
        let pr = null;
        if (context.repo && context.branch) {
          const branchKey = JSON.stringify([context.repo.slug.toLowerCase(), context.branch]);
          if (force) this.branchPrs.delete(branchKey);
          pr = await this.cachedContext(this.branchPrs, branchKey, 60_000, () => findPr(context.repo, context.branch));
        }
        if (!valid()) return;
        this.contextState = context;
        const url = pr?.url ?? null;
        if (url !== this.url) { this.issueUrl = null; this.opened = new Set(); this.scroll = null; }
        this.url = url;
        if (url) { this.tracker.track(url); this.loadPr(url, cx); this.syncLog(cx); }
      } catch (error) {
        if (valid()) { this.url = null; this.issueUrl = null; this.contextState = { error: sanitize(String(error.message ?? error)) }; }
      } finally {
        if (this.contextRequest === request) this.contextRequest = null;
        cx.notify();
      }
    });
  }

  createContextPr(cx) {
    const context = this.contextState, key = this.detailContext;
    if (!this.detailMode || !this.following || this.url || context?.loading || context?.error || !context?.info?.commits || context.on || this.creatingPr || JSON.stringify(detailLocation()) !== key) return;
    const current = () => this.detailMode && this.following && this.detailContext === key && JSON.stringify(detailLocation()) === key;
    this.creatingPr = { key, label: "Checking PR…" };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const pr = await performPrAction({ ...context, base: context.info.base }, cx.timer, (label) => {
          this.creatingPr.label = label;
          cx.notify();
        });
        this.branchPrs?.delete(JSON.stringify([context.repo.slug.toLowerCase(), context.branch]));
        this.folderContexts?.clear();
        this.tracker.track(pr.url);
        if (current()) {
          this.contextRequest = null;
          this.url = pr.url;
          this.loadPr(pr.url, cx);
          this.syncLog(cx);
        }
      } catch (error) {
        if (current()) this.contextState = { ...context, actionError: sanitize(String(error.message ?? error)) };
        else notify({ title: "Create PR failed", body: String(error.message ?? error), level: "error" });
      } finally {
        this.creatingPr = null;
        this.publishOpen();
        cx.notify();
      }
    });
  }

  emptyDetail(t) {
    const state = this.contextState ?? { loading: true };
    const busy = this.creatingPr?.key === this.detailContext ? this.creatingPr.label : null;
    const enabled = Boolean(state.info?.commits && !state.on && !state.error && !state.loading && !this.creatingPr);
    const label = busy ?? (state.loading ? "Checking PR…" : `Create PR${state.info?.base ? ` → ${state.info.base}` : ""}`);
    return v_flex().id("pr-context").size_full()
      .child(this.header(0, t))
      .child(h_flex().id("back").px(14).py(8).gap(6).cursor_pointer().on_click((_e, cx) => this.back(cx))
        .child(icon("back", 13, t.muted)).child("Back"))
      .child(v_flex().p(14).gap(12)
        .child(div().text_color(t.muted).child(state.loading ? "Loading pull request…" : state.error ? "Pull request lookup failed" : "No open pull request for this branch"))
        .when(Boolean(state.branch), (e) => e.child(div().text_size(12).text_color(t.dim).child(`${state.repo?.slug ?? ""} · ${state.branch}`)))
        .when(Boolean(state.error || state.reason || state.actionError), (e) => e.child(div().text_size(12).text_color(t.muted).child(state.error || state.actionError || state.reason)))
        .child(h_flex().id("create-context-pr").h(30).px(10).items_center().rounded(6).bg(t.raised).text_color(enabled ? t.foreground : t.dim)
          .tooltip(state.reason || "Push committed changes and create a PR from the repository template. Uncommitted changes are not included.")
          .when(enabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
          .on_click((_e, cx) => { if (enabled) this.createContextPr(cx); }).child(label)));
  }

  current() {
    if (!this.url) return null;
    const card = this.tracker.cards().find((c) => c.url === this.url);
    const error = this.prErrors.get(this.url);
    if (card) return error && !card.pr ? { ...card, error } : card;
    const parsed = parsePrUrl(this.url);
    return parsed ? { ...parsed, key: parsed.url, loading: this.loadingPrs.has(parsed.url), error } : null;
  }

  loadPr(url, cx) {
    const card = this.tracker.cards().find((c) => c.url === url);
    if (card?.pr || this.loadingPrs.has(url)) return;
    this.loadingPrs.add(url);
    this.prErrors.delete(url);
    cx.spawn(async (cx) => {
      try {
        await this.tracker.refresh(url);
        if (!this.tracker.cards().some((c) => c.url === url)) this.prErrors.set(url, "Pull request is no longer available");
      } catch (error) {
        this.prErrors.set(url, sanitize(String(error.message ?? error)));
      } finally {
        this.loadingPrs.delete(url);
      }
      if (this.url === url) this.syncLog(cx);
      this.publishOpen();
      cx.notify();
    });
  }

  openPr(url, cx) {
    const entry = this.tracker.track(url);
    if (!entry) return;
    this.beginDetails();
    this.url = entry.url;
    this.settingsOpen = false;
    this.issueUrl = null;
    this.loadPr(entry.url, cx);
    this.handle.focus();
    this.syncLog(cx);
    cx.notify();
  }

  back(cx) {
    this.detailMode = false;
    this.contextRequest = null;
    this.url = null;
    this.issueUrl = null;
    this.handle.focus();
    cx.notify();
  }

  // Fetches the failed CI log for the open PR once per run.
  syncLog(cx) {
    const card = this.current();
    const failed = card?.status?.ci?.failed?.[0];
    const runId = runIdFromUrl(failed?.url);
    if (!runId || this.logs.has(runId)) return;
    const entry = { name: failed.name, runId, repo: card.repo, url: failed.url, tail: null, failed: false };
    this.logs.set(runId, entry);
    cx.spawn(async (cx) => {
      try { entry.tail = logTail(sanitize(await this.gh.failedLog(card.repo, runId))); }
      catch { entry.failed = true; }
      cx.notify();
    });
  }

  logFor(card) {
    const failed = card.status?.ci?.failed?.[0];
    if (!failed) return null;
    const runId = runIdFromUrl(failed.url);
    return runId ? this.logs.get(runId) ?? null : { name: failed.name, url: failed.url, external: true };
  }

  // _herdr: the space that holds the PR's work: its agent's space, else the space of a live local pane on its branch
  // in a folder named after its repo (with or without a "-<n>" suffix).
  spaceFor(card) {
    const all = spaces();
    if (card?.agent?.space) {
      const s = all.find((x) => x.id === card.agent.space);
      if (s) return { id: s.id, name: s.name, agent: card.agent };
    }
    const branch = card?.pr?.headRefName, repo = String(card?.repo ?? "").split("/")[1];
    if (!branch || !repo) return null;
    const named = (cwd) => {
      const base = String(cwd ?? "").replace(/\/+$/, "").split("/").pop().toLowerCase();
      return base === repo.toLowerCase() || base.replace(/-\d+$/, "") === repo.toLowerCase();
    };
    const pane = panes().find((p) => !String(p.terminal ?? "").includes("/") && p.branch === branch && named(p.cwd));
    const s = pane && all.find((x) => (x.tabs ?? []).some((tab) => tab.id === pane.tab));
    return s ? { id: s.id, name: s.name, agent: null } : null;
  }

  goToSpace(space) {
    if (space?.id) run("space.select", { id: space.id });
    if (space?.id && overlayMode()) closePanel(); // _herdr: PANEL OVERLAY: the dimmed panel must not cover the space
  }

  // _herdr: a clickable chip that shows the PR's space; the click does not open the PR.
  spaceChip(space, t, key) {
    return h_flex().id(`space-${key}`).max_w_full().flex_none().h(22).px(6).gap(6).items_center().rounded(6).cursor_pointer()
      .bg(t.raised).hover((st) => st.bg(t.hover)).tooltip("Show space (s)")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.goToSpace(space); })
      .child(space.agent ? agentDot(space.agent.status, t) : icon("space", 12, t.dim))
      .child(div().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(space.agent ? `${space.name} · ${space.agent.app}` : space.name));
  }

  // _herdr: "Fix" on a failed CI row or a merge conflict: a new Orchestrator (Cmd+Shift+O's harness, in the Settings
  // Orchestrator folder and its space; no folder set: no Fix button) gets a PR FIX REQUEST (present.js fixPrompt: the PR,
  // branch, target, conflict and failed checks). What it does with it is the Orchestrator folder's own business.
  startFix(card, cx) {
    this.fixing = { ...(this.fixing ?? {}), [card.url]: Date.now() };
    cx.timer.after(FIX_LOCK_MS, (cx) => cx.notify());
    cx.spawn(async () => {
      try {
        const agent = orchestratorAgent(await models().catch(() => null));
        const argv = [agent.launcher, fixPrompt(card)];
        if (!ORCHESTRATOR_DIR || !ORC_SPACES?.length) throw new Error("no Orchestrator folder set (Settings > Orchestrator)");
        const space = spaces().filter((s) => !s.machine).find((s) => ORC_SPACES.includes(String(s.name ?? "").toLowerCase()));
        if (space) run("tab.new", { space: space.id, folder: ORCHESTRATOR_DIR, argv });
        else run("space.new", { name: ORC_SPACES[0], folder: ORCHESTRATOR_DIR, argv });
        notify({ title: `${fixLabel(card)} started`, body: `${card.repo.split("/")[1]} #${card.number}: new Orchestrator in ${ORC_SPACES[0]}`, level: "info" });
      } catch (e) {
        this.fixing = { ...this.fixing, [card.url]: 0 };
        notify({ title: `${fixLabel(card)} failed to start`, body: String(e), level: "error" });
      }
    });
  }

  fixButton(card, t, id = `fix-${card.number}`) {
    if (!ORCHESTRATOR_DIR) return div();
    const started = Date.now() - (this.fixing?.[card.url] ?? 0) < FIX_LOCK_MS;
    return h_flex().id(id).flex_none().h(20).px(8).items_center().rounded(5)
      .bg(t.raised).when(!started, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
      .tooltip(started ? `Orchestrator started in ${ORC_SPACES?.[0] ?? ""}` : fixTip(card))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); if (!started) this.startFix(card, cx); cx.notify(); })
      .child(div().text_size(11.5).text_color(started ? t.dim : t.foreground).child(started ? "Started" : "Fix"));
  }

  goToAgent(card) {
    if (card?.agent) run("agent.focus", { terminal: card.agent.address });
    if (card?.agent && overlayMode()) closePanel(); // _herdr: PANEL OVERLAY: the dimmed panel must not cover the agent
  }

  // One viewer pane at a time: a second file replaces what it shows.
  openViewer(target) {
    setShared(VIEW_KEY, { ...target, at: Date.now() });
    const all = panes();
    const open = all.find((p) => p.mod === MOD);
    // _herdr: RESPONSIVE MODES: on a phone the viewer shows in the terminal region, zoomed to the whole of it.
    // PANEL OVERLAY (medium, tablet): the viewer is a pane under the panel overlay, so the overlay closes to show it.
    if (open) { run("pane.focus", { pane: open.pane }); if (isPhone()) { if (!open.zoomed) run("pane.zoom", { pane: open.pane }); setRegion("terminal"); } else if (overlayMode()) closePanel(); return; }
    const f = focused();
    const beside = all.find((p) => p.pane === f?.pane) ?? all.find((p) => p.tab === f?.tab && p.terminal);
    if (beside) run("pane.split", { direction: "right", pane: beside.pane, mod: MOD, props: { screen: "viewer" } });
    else run("tab.new", { name: "PR", mod: MOD, props: { screen: "viewer" } });
    if (isPhone()) setRegion("terminal");
    else if (overlayMode()) closePanel();
  }

  // _herdr: RESPONSIVE MODES: a viewer opened on a phone zooms its own pane once it is in panes().
  zoomViewer() {
    const mine = panes().find((p) => p.mod === MOD);
    if (mine && !mine.zoomed) run("pane.zoom", { pane: mine.pane });
  }

  // _herdr: RESPONSIVE MODES (panels.md, PANEL ALWAYS OPEN exception): outside wide mode the panel's headers end with a
  // × that hides the side panel.
  panelClose(t) {
    if (!panelOnDemand()) return null;
    return h_flex().id("panel-close").size(26).flex_none().items_center().justify_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip("Close the panel").on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => closePanel()).child(icon("cross", 13, t.muted));
  }

  onKey(e, cx) {
    const cards = this.shown();
    if (this.searchTyping && !this.detailMode && !this.settingsOpen) {
      if (e.key === "escape") this.clearSearch(cx, true);
      else if (e.keystroke === "down") this.select(Math.min(this.selected + 1, cards.length - 1));
      else if (e.keystroke === "up") this.select(this.selected - 1);
      else return;
      cx.stop_propagation(); cx.notify(); return;
    }
    if (this.settingsOpen) {
      if (e.key !== "escape" && e.key !== "backspace") return;
      this.settingsOpen = false;
    } else if (this.issueUrl) {
      if (e.key === "o") openExternal(this.issueUrl);
      else if (e.key === "escape" || e.key === "backspace") this.issueUrl = null;
      else return;
    } else if (this.detailMode) {
      const card = this.current();
      if (e.key === "escape" || e.key === "backspace") this.back(cx);
      else if (e.key === "enter" || e.key === "g") this.goToAgent(card);
      else if (e.key === "o" && card) openExternal(card.url);
      else if (e.key === "s") this.goToSpace(this.spaceFor(card));
      else return;
    } else {
      if (e.key === "j" || e.key === "down") this.select(Math.min(this.selected + 1, cards.length - 1));
      else if (e.key === "k" || e.key === "up") this.select(Math.max(this.selected - 1, 0));
      else if (e.key === "enter" && cards[this.selected]) { this.openPr(cards[this.selected].url, cx); return; }
      else if (e.key === "g") this.goToAgent(cards[this.selected]);
      else if (e.key === "o" && cards[this.selected]) openExternal(cards[this.selected].url);
      else if (e.key === "s") this.goToSpace(this.spaceFor(cards[this.selected]));
      else if (e.key === "r") { this.refreshNow(cx); return; }
      else if (e.key === "m") this.setMine(!this.mine);
      else return;
    }
    cx.stop_propagation();
    cx.notify();
  }

  select(index) {
    this.selected = Math.max(0, index);
    this.selectedUrl = this.shown()[this.selected]?.url;
  }

  // _herdr: the list shows open PRs only (drafts too); merged ones are hidden. Rows still loading stay.
  openCards() {
    return this.tracker.cards().filter((c) => !c.pr || c.pr.state === "OPEN");
  }

  // _herdr: the chosen owners that still have open PRs; none left = all owners.
  activeOrgs(all = this.openCards()) {
    const present = new Set(orgsOf(all).map(([o]) => o));
    return [...this.orgs].filter((o) => present.has(o));
  }

  // The list's cards: the chosen owners' (any) with the chosen statuses (any), and Mine.
  // _herdr: grouped by owner (most PRs first), newest first inside each group.
  shown() {
    const all = this.openCards();
    const cards = byStates(byOrgs(byMine(all, this.mine, this.logins), this.activeOrgs(all)), this.states);
    const rank = new Map(orgsOf(cards).map(([o], i) => [o, i]));
    return byQuery(cards, this.query).map((c, i) => [c, i]).sort((a, b) => rank.get(ownerKey(a[0])) - rank.get(ownerKey(b[0])) || a[1] - b[1]).map(([c]) => c);
  }

  // _herdr: one section header per owner, above its first card.
  groupHeader(owner, count, first, t) {
    return h_flex().id(`group-${owner}`).w_full().flex_none().px(8).pt(first ? 4 : 14).pb(4).gap(6).items_center()
      .child(div().min_w(0).truncate().text_size(11.5).font_semibold().text_color(t.muted).child(owner))
      .child(div().flex_none().px(5).rounded(5).bg(t.raised).text_size(10.5).text_color(t.dim).child(String(count)))
      .child(div().flex_1().h(1).bg(t.border));
  }

  groupedRows(cards, t) {
    const counts = new Map(orgsOf(cards));
    const out = [];
    cards.forEach((c, i) => {
      const owner = ownerKey(c);
      if (i === 0 || ownerKey(cards[i - 1]) !== owner) out.push(this.groupHeader(owner, counts.get(owner), i === 0, t));
      out.push(this.row(c, i, t));
    });
    return out;
  }

  // _herdr: a chip click adds or removes its owner / status; "All" clears its row.
  setOrgs(list) {
    this.orgs = new Set(list);
    localStorage.setItem("orgs", JSON.stringify([...this.orgs]));
    localStorage.removeItem("org");
    this.selected = 0;
    this.selectedUrl = null;
  }

  setStates(list) {
    this.states = new Set(list);
    localStorage.setItem("states", JSON.stringify([...this.states]));
    this.selected = 0;
    this.selectedUrl = null;
  }

  toggled(set, key) {
    const next = new Set(set);
    if (next.has(key)) next.delete(key); else next.add(key);
    return [...next];
  }

  // _herdr: "Mine" toggles only my PRs (author or assignee); it combines with the owner chip.
  setMine(on) {
    this.mine = on;
    localStorage.setItem("mine", on ? "1" : "");
    this.selected = 0;
    this.selectedUrl = null;
  }

  filterChip(id, label, count, active, click, t) {
    return h_flex().id(id).h(22).flex_none().px(8).gap(5).items_center().rounded(6).cursor_pointer()
      .bg(active ? t.selected : t.raised).text_color(active ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { click(); cx.notify(); })
      .child(div().text_size(11.5).max_w(140).truncate().child(label))
      .child(div().text_size(11).text_color(t.dim).child(String(count)));
  }

  // _herdr: ONE chip list under the header: All, one chip per owner, then the statuses
  // (CI failed, Merge conflict, Ready to merge, Draft). Several chips can be on at once:
  // owners match ANY chosen owner, statuses ANY chosen status, and both kinds combine
  // (owner AND status), with Mine too. "All" turns every chip off. Counts follow the other chips.
  filterBar(all, t) {
    if (!all.length) return null;
    const mine = byMine(all, this.mine, this.logins), orgsOn = new Set(this.activeOrgs(all));
    const ofStates = byStates(mine, this.states), ofOrgs = byOrgs(mine, [...orgsOn]);
    const counts = new Map(orgsOf(ofStates));
    const orgs = orgsOf(all);
    return h_flex().id("filters").w_full().flex_none().flex_wrap().px(10).py(7).gap(4).items_center().border_b(1).border_color(t.border)
      .child(this.filterChip("filter-all", this.t("org_all"), mine.length, orgsOn.size === 0 && this.states.size === 0, () => { this.setOrgs([]); this.setStates([]); }, t))
      .children(orgs.length > 1 ? orgs.map(([org]) => this.filterChip(`org-${org}`, org, counts.get(org) ?? 0, orgsOn.has(org), () => this.setOrgs(this.toggled(orgsOn, org)), t)) : [])
      .children(STATE_FILTERS.map((key) => this.filterChip(`state-${key}`, this.t(key), ofOrgs.filter((c) => hasState(c, key)).length,
        this.states.has(key), () => this.setStates(this.toggled(this.states, key)), t)));
  }

  // _herdr: the "Mine" filter as a real switch (track + sliding knob), label and count beside it.
  mineSwitch(count, t) {
    const on = this.mine;
    const knob = div().absolute().top(2).left(on ? 12 : 2).size(10).rounded(99).bg(on ? t.accent_foreground ?? t.background : t.muted)
      .transition("left", { duration: 140, easing: "ease-out" });
    const track = div().relative().w(24).h(14).flex_none().rounded(99).bg(on ? t.accent : t.border).child(knob);
    return Switch.new("org-mine").checked(on).on_change((value, cx) => { this.setMine(Boolean(value)); cx.notify(); })
      .h(22).flex_none().px(6).rounded(6).cursor_pointer().hover((st) => st.bg(t.hover)).tooltip("Only PRs authored by or assigned to me (m)")
      .child(h_flex().h_full().gap(6).items_center()
        .child(track)
        .child(div().text_size(11.5).text_color(on ? t.foreground : t.muted).child(this.t("mine")))
        .child(div().text_size(11).text_color(t.dim).child(String(count))));
  }

  // _herdr: `all` (the open cards) is passed by the list only: then the Mine switch shows left of the settings (filter) icon.
  header(count, t, all = null) {
    const tr = this.t;
    const mineCount = all ? byStates(byOrgs(byMine(all, true, this.logins), this.activeOrgs(all)), this.states).length : 0;
    return h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().font_semibold().child(tr("title")))
      .when(count > 0, (e) => e.child(div().px(6).rounded(5).bg(t.raised).text_size(11).text_color(t.muted).child(String(count))))
      .child(div().flex_1())
      .when(Boolean(all?.length), (e) => e.child(this.mineSwitch(mineCount, t)))
      .child(h_flex().id("settings").size(26).items_center().justify_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.settingsOpen = true; cx.notify(); })
        .child(icon("settings", 14, t.muted)))
      .child(h_flex().id("refresh").size(26).items_center().justify_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.refreshNow(cx))
        .child(this.refreshing ? spinner(MOD, 13, t.muted) : icon("refresh", 14, t.muted)))
      .children([this.panelClose(t)].filter(Boolean)); // _herdr: RESPONSIVE MODES
  }

  row(card, index, t) {
    const tr = this.t, now = Date.now();
    const done = card.pr?.state === "MERGED" && !card.flow?.active;
    const selected = index === this.selected;
    const short = card.repo.split("/")[1];
    const space = card.pr ? this.spaceFor(card) : null;
    const body = v_flex().id(`pr-${index}`).w_full().flex_none().px(10).py(10).gap(5).rounded(8).cursor_pointer().when(selected, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.selected = index; this.selectedUrl = card.url; this.openPr(card.url, cx); });
    if (!card.pr) {
      return body
        .child(h_flex().w_full().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`${short} #${card.number}`))
          .children(this.linkButtons(card, t, index)))
        .child(div().w_full().truncate().text_size(12).text_color(card.error ? t.ansi1 : t.dim).child(card.error ? sanitize(card.error) : tr(this.paused ? "paused" : "loading")));
    }
    return body
      .child(div().w_full().truncate().font_medium().text_color(done ? t.muted : t.foreground).child(card.pr.title))
      .child(h_flex().w_full().gap(6).items_center().text_size(11.5).text_color(t.dim)
        .child(div().min_w(0).truncate().child(`${short} #${card.number}`))
        .child(div().flex_none().child("·"))
        .child(div().flex_none().child(issueLabel(card, tr)))
        .child(div().flex_1())
        .child(div().flex_none().child(relative(now - Date.parse(card.pr.updatedAt), tr)))
        .children(this.linkButtons(card, t, index)))
      .when(Boolean(owners(card.pr).label), (e) => e.child(this.ownerLine(card.pr, t)))
      // _herdr: a failed CI or a merge conflict also gets the "Fix" button at the right end of the facts line (as in the detail).
      .child(h_flex().w_full().gap(8).items_center()
        .child(h_flex().flex_1().min_w(0).gap(10).items_center().overflow_hidden().children(facts(card, tr).map((f) => fact(f, t))))
        .when(fixNeed(card).ci || fixNeed(card).conflict, (e) => e.child(this.fixButton(card, t, `fix-row-${index}`))))
      .when(Boolean(flowLine(card, tr)), (e) => { const line = flowLine(card, tr); return e.child(h_flex().w_full().gap(5).items_center()
        .child(factIcon(line.tone, t))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(line.tone === "ok" ? t.muted : toneColor(t, line.tone)).child(sanitize(line.label)))
        .when(Boolean(line.more), (x) => x.child(div().flex_none().text_size(11.5).text_color(t.dim).child(line.more)))); })
      .when(Boolean(space), (e) => e.child(h_flex().w_full().pt(1).child(this.spaceChip(space, t, index))))
      .when(!space && Boolean(card.agent), (e) => e.child(h_flex().w_full().gap(6).items_center().pt(1)
        .child(agentDot(card.agent.status, t))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(`${card.agent.app} · ${card.agent.name}`))));
  }

  list(t) {
    const tr = this.t, all = this.openCards(), cards = this.shown();
    const bar = this.filterBar(all, t);
    const frame = () => v_flex().size_full().child(this.header(cards.length, t, all))
      .when(Boolean(bar), (e) => e.child(bar)).child(this.searchBar(t))
      .when(Boolean(this.paused), (e) => e.child(this.pausedNote(t)));
    if (!cards.length) {
      this.selected = 0; this.selectedUrl = null;
      const searching = Boolean(this.query.trim());
      const noMine = all.length && this.mine && !this.states.size;
      const noFiltered = all.length && this.states.size > 0;
      const noGh = !this.ghReady;
      return frame().child(v_flex().flex_1().items_center().justify_center().gap(6).px(24)
        .child(div().text_center().text_size(12).text_color(t.dim)
          .child(tr(searching ? "no_matches" : noFiltered ? "no_filtered" : noMine ? "no_mine" : noGh ? "gh_title" : "empty_title")))
        .when(!searching && !noMine && !noFiltered, (e) => e.child(div().text_center().text_size(12).text_color(t.dim).child(tr(noGh ? "gh_body" : "empty_body")))));
    }
    // The selection stays on its PR when a new one pushes the rows down.
    const kept = cards.findIndex((c) => c.url === this.selectedUrl);
    this.selected = kept >= 0 ? kept : Math.min(this.selected, cards.length - 1);
    this.selectedUrl = cards[this.selected].url;
    const error = this.tracker.lastError();
    return frame()
      .child(v_flex().id("pr-list").flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(2).children(this.groupedRows(cards, t)))
      .when(Boolean(error), (e) => e.child(div().flex_none().px(14).py(6).border_t(1).border_color(t.border).truncate().text_size(11).text_color(t.ansi1).child(sanitize(error))));
  }

  clearSearch(cx, leave = false) {
    this.query = ""; this.searchInput.set_value("");
    this.selected = 0; this.selectedUrl = null;
    if (leave) { this.searchTyping = false; this.handle.focus(); }
    else this.searchInput.focus();
    cx.notify();
  }

  searchBar(t) {
    return h_flex().id("pr-search").h(40).flex_none().px(10).py(5).gap(4).items_center().border_b(1).border_color(t.border)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(Input.new(this.searchInput).flex_1().min_w(0).h_full().text_size(12.5).text_color(t.foreground))
      .when(Boolean(this.query), (e) => e.child(h_flex().id("pr-search-clear").size(24).flex_none().items_center().justify_center()
        .rounded(5).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(this.t("search_clear"))
        .on_click((_e, cx) => { cx.stop_propagation(); this.clearSearch(cx); }).child(icon("cross", 12, t.muted))));
  }

  // _herdr: one line while the pause file exists.
  pausedNote(t) {
    return div().flex_none().px(14).py(6).border_b(1).border_color(t.border).truncate().text_size(11).text_color(t.blocked).child(this.t("paused_note"));
  }

  settingsScreen(t) {
    const tr = this.t, choice = this.langChoice();
    const options = [["auto", tr("lang_auto")], ["ko", "한국어"], ["en", "English"]];
    return v_flex().size_full()
      .child(h_flex().h(42).flex_none().px(8).gap(4).items_center().border_b(1).border_color(t.border)
        .child(h_flex().id("settings-back").px(6).h(26).gap(2).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.settingsOpen = false; cx.notify(); })
          .child(icon("back", 14, t.muted)).child(div().text_color(t.muted).child(tr("back"))))
        .child(div().flex_1())
        .child(div().pr(6).font_semibold().child(tr("settings")))
        .children([this.panelClose(t)].filter(Boolean))) // _herdr: RESPONSIVE MODES
      .child(this.section(tr("language"), t))
      .child(v_flex().px(8).gap(1).children(options.map(([value, label]) =>
        h_flex().id(`lang-${value}`).w_full().h(32).flex_none().px(6).gap(8).items_center().rounded(6).cursor_pointer().when(choice === value, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click(() => setShared(LANG_KEY, value))
          .child(div().flex_1().child(label))
          .when(choice === value, (e) => e.child(icon("check", 13, t.ansi2))))));
  }

  section(title, t) {
    return div().px(14).pt(16).pb(8).text_size(11.5).font_medium().text_color(t.dim).child(title);
  }

  logBlock(card, t) {
    const tr = this.t, log = this.logFor(card);
    if (!log) return null;
    const box = v_flex().id("log").w_full().p(10).rounded(8).bg(t.background).border_1().border_color(t.border).font_family(mono()).text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.border_color(t.input));
    if (log.external || log.failed) {
      return div().px(14).child(box.on_click(() => openExternal(log.url)).child(div().font_family(settings().ui_font_family ?? mono()).child(log.external ? tr("open_github") : tr("log_failed"))));
    }
    if (!log.tail) return div().px(14).child(box.child(div().child(tr("loading"))));
    return div().px(14).child(box
      .on_click(() => this.showLog(card, log))
      .children(log.tail.map((l) => div().w_full().truncate().child(l || " "))));
  }

  detail(card, t) {
    const tr = this.t, now = Date.now();
    const top = h_flex().h(42).flex_none().px(8).gap(4).items_center().border_b(1).border_color(t.border)
      .child(h_flex().id("back").px(6).h(26).gap(2).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.back(cx))
        .child(icon("back", 14, t.muted)).child(div().text_color(t.muted).child(tr("back"))))
      .child(div().flex_1())
      .child(this.linkButtons(card, t, "detail")[0])
      .child(h_flex().id("gh").px(8).h(26).gap(5).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => openExternal(card.url))
        .child(div().text_size(12).text_color(t.muted).child("GitHub")).child(icon("external", 12, t.muted)))
      .children([this.panelClose(t)].filter(Boolean)); // _herdr: RESPONSIVE MODES
    if (!card.pr) {
      return v_flex().size_full().child(top).child(div().p(14).text_color(card.error ? t.ansi1 : t.dim).child(card.error ? sanitize(card.error) : tr(this.paused ? "paused" : "loading")));
    }
    const { pr, agent } = card;
    const all = [...steps(card, tr, now), ...flowRows(card, tr, now).map((r) => ({ ...r, run: true }))], threads = openThreads(card), files = pr.files ?? [], log = this.logBlock(card, t);
    const logName = this.logFor(card)?.name;
    return v_flex().size_full().child(top)
      .child(v_flex().id("detail").flex_1().min_h(0).overflow_y_scrollbar()
        .child(v_flex().px(14).pt(14).gap(6)
          .child(div().text_size(15).font_semibold().child(pr.title))
          .child(div().text_size(11.5).text_color(t.dim).child(`${card.repo} #${card.number}`))
          .when(Boolean(owners(pr).label), (e) => e.child(this.ownerLine(pr, t)))
          .child(h_flex().gap(5).items_center().text_size(11.5).text_color(t.muted).child(icon("branch", 12, t.dim)).child(div().min_w(0).truncate().child(`${pr.headRefName} → ${pr.baseRefName}`)))
          .when(Boolean(this.spaceFor(card)), (e) => e.child(h_flex().pt(2).child(this.spaceChip(this.spaceFor(card), t, "detail")))))
        .when(Boolean(agent), (e) => e.child(div().px(14).pt(12).child(
          h_flex().id("agent").w_full().px(10).h(38).gap(8).items_center().rounded(8).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => this.goToAgent(card))
            .child(agentDot(agent.status, t))
            .child(v_flex().flex_1().min_w(0)
              .child(div().truncate().text_size(12.5).child(agent.name))
              .child(div().truncate().text_size(11).text_color(t.dim).child(`${agent.app} · ${tr(`a_${agent.status}`)}`)))
            .child(div().flex_none().text_size(11.5).text_color(t.muted).child(tr("agent_go"))).child(icon("arrow", 12, t.muted)))))
        .child(this.section(tr("progress"), t))
        .child(v_flex().px(14).children(all.map((row, i) => this.timelineRow(card, row, i === all.length - 1, t))))
        .when(Boolean(log), (e) => e.child(this.section(tr("failed_log", logName), t)).child(log))
        .when(!(card.issues ?? []).length, (e) => e.child(this.section(tr("issues_none"), t)))
        .when((card.issues ?? []).length > 0, (e) => e.child(this.section(tr("issues", card.issues.length), t)).child(v_flex().px(8).children(card.issues.map((issue, i) => {
          const state = issueState(issue, tr);
          return h_flex().id(`issue-${i}`).w_full().h(30).flex_none().px(6).gap(7).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.openIssue(issue.url, cx))
            .child(div().size(8).flex_none().rounded(99).bg(toneColor(t, state.tone)))
            .child(div().flex_none().text_size(12).text_color(t.dim).child(`#${issue.number}`))
            .child(div().flex_1().min_w(0).truncate().child(issue.title))
            .child(div().flex_none().text_size(11.5).text_color(t.muted).child(state.label));
        }))))
        .when(threads.length > 0, (e) => e.child(this.section(tr("comments_open", threads.length), t)).child(v_flex().px(14).gap(8).children(threads.map((x) =>
          v_flex().w_full().p(10).gap(4).rounded(8).bg(t.raised)
            .child(h_flex().w_full().gap(6).text_size(11).text_color(t.dim).child(div().min_w(0).truncate().child(sanitize(x.where))).child(div().flex_1()).child(div().flex_none().child(sanitize(x.who))))
            .child(div().text_size(12.5).child(sanitize(x.body).slice(0, 400)))))))
        .child(h_flex().px(14).pt(16).pb(8).gap(6).items_center().text_size(11.5).font_medium().text_color(t.dim)
          .child(div().child(tr("files", pr.changedFiles ?? files.length))).child(div().flex_1())
          .child(div().text_color(t.ansi2).child(`+${pr.additions ?? 0}`)).child(div().text_color(t.ansi1).child(`−${pr.deletions ?? 0}`)))
        .child(v_flex().px(8).children(files.map((f, i) => {
          const { dir, name } = fileLine(f.path);
          return h_flex().id(`f-${i}`).w_full().h(28).flex_none().px(6).gap(6).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click(() => this.showFile(card, f.path))
            .child(h_flex().flex_1().min_w(0).child(div().min_w(0).truncate().text_color(t.dim).child(dir)).child(div().flex_none().max_w(220).truncate().child(name)))
            .child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${f.additions}`)).child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${f.deletions}`));
        })))
        .when(Boolean(pr.body?.trim()), (e) => e.child(this.section(tr("description"), t)).child(div().px(14).pb(16).text_size(12.5).child(TextView.markdown(`body-${card.number}`, pr.body))))
        .child(div().h(14).flex_none()));
  }

  miniIcon(tone, t) {
    const c = toneColor(t, tone);
    if (tone === "ok") return icon("check", 11, c);
    if (tone === "bad") return icon("cross", 11, c);
    if (tone === "run") return spinner(MOD, 10, c);
    return icon("pending", 9, tone === "wait" ? t.foreground : t.dim);
  }

  // A workflow's steps, or the PR's checks, under their timeline row.
  subRows(card, row, t) {
    if (row.checks) {
      if (!this.opened.has("checks")) return null;
      const checks = [...card.status.ci.checks, ...card.status.ci.ai];
      return v_flex().w_full().pt(5).gap(3).children(checks.map((c) => h_flex().w_full().gap(6).items_center()
        .child(this.miniIcon(c.state === "passed" ? "ok" : c.state === "failed" ? "bad" : "run", t))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(sanitize(c.name)))));
    }
    if (!row.run || !this.opened.has(`run-${row.id}`)) return null;
    const jobs = jobSteps(card.flow.jobs?.[row.id]?.jobs);
    if (!jobs.length) return div().pt(5).text_size(11.5).text_color(t.dim).child(this.t("loading"));
    return v_flex().w_full().pt(5).gap(3).children(jobs.flatMap((job) => [
      ...(jobs.length > 1 ? [h_flex().w_full().pt(2).gap(6).items_center().child(this.miniIcon(job.tone, t)).child(div().min_w(0).truncate().text_size(11.5).font_medium().child(sanitize(job.name)))] : []),
      ...job.steps.map((x) => h_flex().w_full().gap(6).items_center().when(jobs.length > 1, (e) => e.pl(10))
        .child(this.miniIcon(x.tone, t))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(x.tone === "todo" ? t.dim : t.muted).child(sanitize(x.name)))),
    ]));
  }

  timelineRow(card, row, last, t) {
    const tr = this.t, sub = this.subRows(card, row, t);
    const key = row.run ? `run-${row.id}` : "checks", openable = row.run || row.checks;
    const toggle = (_e, cx) => { if (row.run) this.toggleRun(card, row.id, cx); else this.toggle(key); cx.notify(); };
    const link = (id, label, onClick) => div().id(id).text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click(onClick).child(label);
    return h_flex().w_full().gap(10).items_start()
      .child(v_flex().w(20).flex_none().items_center().h_full().child(stepMark(row.tone, t)).when(!last, (e) => e.child(div().w(1).flex_1().min_h(14).bg(t.border))))
      .child(v_flex().flex_1().min_w(0).pb(last ? 0 : 12).gap(1)
        .child(h_flex().id(`row-${row.run ? row.id : row.label}`).w_full().gap(4).items_center().when(openable, (e) => e.cursor_pointer().on_click(toggle))
          .child(div().min_w(0).truncate().pt(1).font_medium().text_color(row.tone === "todo" ? t.dim : t.foreground).child(sanitize(row.label)))
          .when(openable, (e) => e.child(icon(this.opened.has(key) ? "down" : "arrow", 11, t.dim)))
          .when(Boolean(row.checks && row.tone === "bad" && card.pr?.state === "OPEN"), (e) => e.child(div().flex_1()).child(this.fixButton(card, t)))
          .when(Boolean(row.conflict && card.pr?.state === "OPEN"), (e) => e.child(div().flex_1()).child(this.fixButton(card, t, `fix-conflict-${card.number}`))))
        .when(Boolean(row.note), (e) => e.child(div().w_full().truncate().text_size(11.5).text_color(t.dim).child(sanitize(row.note))))
        .when(row.run, (e) => e.child(h_flex().pt(2).gap(10)
          .when(row.failed, (x) => x.child(link(`log-${row.id}`, tr("run_log"), () => this.openViewer({ kind: "log", repo: card.repo, runId: String(row.id), name: row.label, url: row.url, title: card.pr.title, number: card.number }))))
          .child(link(`web-${row.id}`, "GitHub", () => openExternal(row.url)))))
        .when(Boolean(sub), (e) => e.child(sub)));
  }

  issueScreen(url, t) {
    const tr = this.t, card = this.current(), issue = this.issueData.get(url);
    const top = h_flex().h(42).flex_none().px(8).gap(4).items_center().border_b(1).border_color(t.border)
      .child(h_flex().id("issue-back").px(6).h(26).gap(2).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.issueUrl = null; cx.notify(); })
        .child(icon("back", 14, t.muted)).child(div().text_color(t.muted).child(`PR #${card?.number ?? ""}`)))
      .child(div().flex_1())
      .child(h_flex().id("issue-gh").px(8).h(26).gap(5).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => openExternal(url))
        .child(div().text_size(12).text_color(t.muted).child("GitHub")).child(icon("external", 12, t.muted)))
      .children([this.panelClose(t)].filter(Boolean)); // _herdr: RESPONSIVE MODES
    if (!issue || issue.failed) return v_flex().size_full().child(top).child(div().p(14).text_color(issue ? t.ansi1 : t.dim).child(issue ? tr("issue_failed") : tr("loading")));
    const state = issueState(issue, tr), comments = issue.comments ?? [], now = Date.now();
    return v_flex().size_full().child(top)
      .child(v_flex().id("issue").flex_1().min_h(0).overflow_y_scrollbar()
        .child(v_flex().px(14).pt(14).gap(6)
          .child(div().text_size(15).font_semibold().child(sanitize(issue.title)))
          .child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.dim)
            .child(div().size(8).flex_none().rounded(99).bg(toneColor(t, state.tone)))
            .child(div().text_color(t.muted).child(state.label))
            .child(div().min_w(0).truncate().child(`#${issue.number} · ${sanitize(issue.author?.login ?? "")} · ${relative(now - Date.parse(issue.createdAt), tr)}`)))
          .when((issue.labels ?? []).length > 0, (e) => e.child(h_flex().flex_wrap().gap(4).pt(2).children(issue.labels.map((l) => div().px(6).rounded(5).bg(t.raised).text_size(11).text_color(t.muted).child(sanitize(l.name)))))))
        .when(Boolean(issue.body?.trim()), (e) => e.child(div().px(14).pt(14).text_size(12.5).child(TextView.markdown(`issue-${issue.number}`, sanitize(issue.body)))))
        .when(comments.length > 0, (e) => e.child(this.section(tr("issue_comments", comments.length), t)).child(v_flex().px(14).gap(8).children(comments.slice(-20).map((c, i) =>
          v_flex().w_full().p(10).gap(4).rounded(8).bg(t.raised)
            .child(h_flex().w_full().gap(6).text_size(11).text_color(t.dim).child(div().min_w(0).truncate().child(sanitize(c.author?.login ?? ""))).child(div().flex_1()).child(div().flex_none().child(relative(now - Date.parse(c.createdAt), tr))))
            .child(div().text_size(12.5).child(TextView.markdown(`issue-${issue.number}-c${i}`, sanitize(c.body))))))))
        .child(div().h(16).flex_none()));
  }

  // The viewer pane: a PR's diff or a CI log, wide enough to read.
  loadViewer(target, cx) {
    this.loaded = target.at;
    this.target = target;
    this.files = null; this.lines = null; this.logWidth = 0; this.viewError = false; this.file = 0; this.editorRoot = null; this.painted = []; // _herdr: editorRoot = VS Code icon, painted = colored files
    const gh = createGh(exec, sharedAccounts);
    // _herdr: the VS Code icon shows once the PR's local folder is known to exist.
    if (target.kind === "diff" && target.folder) {
      cx.spawn(async (cx) => {
        const r = await exec("test", ["-d", target.folder]).catch(() => null);
        if (r?.code === 0 && this.target === target) { this.editorRoot = target.folder; cx.notify(); }
      });
    }
    cx.spawn(async (cx) => {
      try {
        if (target.kind === "log") {
          this.lines = sanitize(await gh.failedLog(target.repo, target.runId)).split("\n");
          this.logWidth = this.lines.reduce((w, l) => Math.max(w, l.length * 7 + 40), 600);
        } else {
          this.files = parseDiff(sanitize(await gh.fetchDiff(target.url)));
          this.file = Math.max(0, this.files.findIndex((f) => f.path === target.path));
          this.fileList?.scroll_to_item(this.file); // _herdr: the shared file list (diff-view.js)
        }
      } catch { this.viewError = true; }
      if (this.target === target) cx.notify();
      if (this.target === target) await this.paint(cx); // _herdr: syntax colors of the shown file
    });
  }

  // _herdr: the viewer's VS Code icon. A folder on the PR branch (a work copy) opens the working tree's file. Any
  // other folder (the main clone) holds the base branch's file, or none for a file the PR adds, so the icon opens a
  // read-only copy of the PR head's file (GitHub `refs/pull/<n>/head`, under data/pr-flow/files/) in that folder's
  // window. A file the PR deletes (404 at the head) and a binary file (text only here) open the working tree's file.
  async openPrFile(root, file, target, binary) {
    if (this.openingEditor) return;
    this.openingEditor = true;
    const fail = (body) => notify({ title: "Open in VS Code failed", body: String(body).trim(), level: "error" });
    try {
      const head = await exec("git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"]).catch(() => null);
      if (binary || !target?.number || String(head?.stdout ?? "").trim() === target.branch) return await openInVSCode(root, file);
      let text;
      try { text = await createGh(exec, sharedAccounts).fileAt(target.repo, file, `refs/pull/${target.number}/head`); } catch (e) {
        return /\b404\b/.test(String(e)) ? await openInVSCode(root, file) : fail(e);
      }
      const copy = `${home()}/.config/herdr-app/data/pr-flow/files/${String(target.repo).replace("/", "-")}-${target.number}/${file}`;
      for (const [cmd, args] of [["mkdir", ["-p", copy.slice(0, copy.lastIndexOf("/"))]], ["rm", ["-f", copy]]]) {
        const r = await exec(cmd, args);
        if (r.code !== 0) return fail(r.stderr || `${cmd} failed`);
      }
      await writeTextFile(copy, text, null);
      await exec("chmod", ["a-w", copy]);
      return await openInVSCode(root, copy);
    } catch (e) { return fail(e); } finally { this.openingEditor = false; }
  }

  closeViewer() {
    const mine = panes().find((p) => p.mod === MOD);
    if (!mine) return;
    if (mine.zoomed) run("pane.zoom", { pane: mine.pane }); // _herdr: RESPONSIVE MODES: leave the zoom it took on a phone
    run("pane.close", { pane: mine.pane });
    if (isPhone()) setRegion("panel"); // back to the PR panel it was opened from
  }

  viewerBody(t) {
    const tr = this.t, target = this.target;
    if (this.viewError) {
      return v_flex().flex_1().items_center().justify_center().gap(10).px(24)
        .child(div().text_center().text_color(t.muted).child(tr(target.kind === "log" ? "log_failed" : "diff_failed")))
        .child(div().id("gh").px(10).py(5).rounded(6).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => openExternal(target.url)).child(tr("open_github")));
    }
    if (target.kind === "log") {
      if (!this.lines) return div().p(14).text_color(t.dim).child(tr("loading"));
      const lines = this.lines;
      return div().flex_1().min_h(0).relative().font_family(mono()).text_size(11.5).child(div().id("log-x").size_full().overflow_x_scrollbar().child(div().min_w(this.logWidth).h_full().child(
        v_virtual_list("log", lines.length, 20, (i) => String(i), (r) => lines.slice(r.start, r.end).map((l) => div().h(20).flex_none().px(12).whitespace_nowrap().text_color(t.muted).child(l || " "))).size_full())))
        .child(Scrollbar.vertical("log").viewport_from_layout().absolute().inset_0());
    }
    if (!this.files) return div().p(14).text_color(t.dim).child(tr("loading"));
    if (!this.files.length) return div().p(14).text_color(t.dim).child(tr("no_diff"));
    // _herdr: the Git diff dialog's view (diff-view.js): file list, divider, rows with syntax colors.
    const split = this.split;
    // _herdr: RESPONSIVE MODES: a viewer under STACK_BELOW px stacks the file list (a Files ▾ bar) above the diff.
    if (split.stacked()) {
      return split.track(v_flex().id("diff-body").flex_1().min_h(0).min_w(0))
        .child(split.stack("diff-files-bar", t, this.files.length, this.files[this.file]?.path.split("/").pop(),
          () => filesColumn("diff-files", this.files, this.file, split.total, this.fileList, t, (i, cx) => { split.picked(); this.pickFile(i, cx); }),
          () => diffPane(`diff-${this.file}`, this.files[this.file], t, mono(), split)));
    }
    return split.track(h_flex().id("diff-body").flex_1().min_h(0))
      .child(filesColumn("diff-files", this.files, this.file, split.clamp(split.width), this.fileList, t, (i, cx) => this.pickFile(i, cx)))
      .child(split.divider("diff-resize", t))
      .child(diffPane(`diff-${this.file}`, this.files[this.file], t, mono(), split));
  }

  // _herdr: the shared diff view's file picking, Up / Down keys (wraps, as in the Git diff dialog), syntax colors in
  // batches with a row budget for colored files, and list handle release.
  pickFile(index, cx) {
    if (index !== this.file && this.files?.[this.file]) this.files[this.file].wrap = null; // _herdr: WORD WRAP, only the shown file keeps its visual rows
    this.file = index;
    this.fileList.scroll_to_item(index);
    cx.notify();
    cx.spawn((cx) => this.paint(cx));
  }

  async paint(cx) {
    if (this.painting) return;
    this.painting = true;
    try {
      for (let file = this.files?.[this.file]; file && !file.painted && !this.closed; file = this.files?.[this.file]) {
        if (!file.paint) { file.paint = highlighter(file.rows, file.path); if (file.paint) this.keepPainted(file); }
        if (!file.paint || file.paint.step(PAINT_ROWS)) Object.assign(file, { paint: null, painted: true });
        cx.notify();
        await cx.sleep(0);
      }
    } finally { this.painting = false; }
  }

  keepPainted(file) {
    this.painted = [...this.painted.filter((f) => f !== file), file];
    let rows = this.painted.reduce((n, f) => n + f.rows.length, 0);
    while (rows > PAINT_BUDGET && this.painted.length > 1) {
      const old = this.painted.shift();
      rows -= old.rows.length;
      for (const row of old.rows) row.spans = undefined;
      Object.assign(old, { paint: null, painted: false });
    }
  }

  viewerKey(e, cx) {
    const n = this.files?.length ?? 0;
    if (!n || (e.key !== "up" && e.key !== "down")) return;
    this.pickFile((this.file + (e.key === "up" ? -1 : 1) + n) % n, cx);
    cx.stop_propagation();
  }

  close() { // _herdr: PANEL OVERLAY
    if (!this.viewer) panelViewSave({
      url: this.url ?? null, issueUrl: this.issueUrl ?? null, settingsOpen: Boolean(this.settingsOpen), opened: [...(this.opened ?? [])],
      selected: this.selected ?? 0, selectedUrl: this.selectedUrl ?? null, query: this.query ?? "", shownAt: this.shownAt ?? null,
      detailMode: Boolean(this.detailMode), detailContext: this.detailContext ?? null, following: Boolean(this.following),
    });
    panelCopyClose(); this.closed = true; this.fileList?.release();
  }

  // _herdr: PANEL OVERLAY: the view the last overlay copy saved (panelViewSave): search and selection, and unless a
  // newer hover-card request opened a PR (taken), the open PR, issue, settings and expanded rows. A detail view that
  // follows the focused pane keeps following it: a pane focused since then shows its own PR (followContext).
  resumeView(cx) {
    const view = panelViewLoad();
    if (view) this.shownAt = view.shownAt ?? undefined; // the request that copy took is not taken again
    this.takeShow(cx);
    if (view) this.restoreView(view, cx, this.shownAt !== (view.shownAt ?? undefined));
  }

  restoreView(v, cx, taken) {
    const query = typeof v.query === "string" ? v.query : "";
    if (query) { this.query = query; this.searchInput.set_value(query); }
    this.selected = Number(v.selected) || 0;
    this.selectedUrl = typeof v.selectedUrl === "string" ? v.selectedUrl : null;
    if (taken) return;
    this.settingsOpen = Boolean(v.settingsOpen);
    this.detailMode = Boolean(v.detailMode);
    this.detailContext = typeof v.detailContext === "string" ? v.detailContext : null;
    this.following = Boolean(v.following);
    const entry = typeof v.url === "string" ? this.tracker.track(v.url) : null;
    if (entry) {
      this.url = entry.url;
      this.opened = new Set((Array.isArray(v.opened) ? v.opened : []).map(String));
      this.pendingJobs = [...this.opened].filter((k) => k.startsWith("run-"))
        .map((k) => (/^\d+$/.test(k.slice(4)) ? Number(k.slice(4)) : k.slice(4))); // run ids are numbers (r.id === runId)
      this.loadPr(entry.url, cx);
      this.syncLog(cx);
    } else if (this.detailMode && this.following) this.contextState = { loading: true };
    if (typeof v.issueUrl === "string") this.openIssue(v.issueUrl, cx);
  }

  renderViewer(t, cx) {
    const want = shared(VIEW_KEY);
    if (want && want.at !== this.loaded) this.loadViewer(want, cx);
    const target = this.target;
    return v_flex().id("viewer").size_full().track_focus(this.handle).on_key_down((e, cx) => this.viewerKey(e, cx)).on_mouse_down("left", () => this.handle.focus())
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(Boolean(target), (e) => e
          .child(div().flex_none().font_semibold().child(`#${target.number}`))
          .child(div().min_w(0).truncate().text_color(t.muted).child(target.kind === "log" ? `${target.name} · ${target.title}` : target.title)))
        .child(div().flex_1())
        .when(target?.kind === "diff", (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${target.additions ?? 0}`)).child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${target.deletions ?? 0}`)))
        // _herdr: VS Code icon: opens the PR's local folder (a work copy on its branch, else the
        // main clone) in VS Code with the shown file as the active tab (a PR head copy off the PR branch, openPrFile).
        .when(target?.kind === "diff" && Boolean(this.editorRoot), (e) => {
          const root = this.editorRoot, file = this.files?.[this.file]?.path ?? target.path;
          const binary = Boolean(this.files?.[this.file]?.binary); // _herdr: no text copy for these
          return e.child(div().id("viewer-vscode").flex_none().p(3).rounded(5).cursor_pointer().hover((s) => s.bg(t.hover))
            .tooltip(`Open in VS Code (${root.slice(root.lastIndexOf("/") + 1)})`).on_click((_e, cx) => { cx.stop_propagation(); this.openPrFile(root, file, target, binary); })
            .child(image("mods/pr-flow/vscode.svg").w(16).h(16)));
        })
        .child(h_flex().id("close").size(26).flex_none().items_center().justify_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => this.closeViewer()).child(icon("cross", 13, t.muted))))
      .when(Boolean(target), (e) => e.child(this.viewerBody(t)));
  }

  render(cx) {
    beginSpinners(this.spin); // _herdr
    refreshSettings(); // _herdr: the Settings Orchestrator folder (Fix button, workspace)
    this.useLang();
    const t = theme();
    const shell = v_flex().size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13);
    // A pane already has Herdr's own frame around it.
    if (this.viewer) return v_flex().size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13).child(this.renderViewer(t, cx));
    this.takeShow(cx);
    this.followContext(cx);
    const card = this.url ? this.current() : null;
    return panelRoot(shell.id("pr-flow").track_focus(this.handle).on_key_down((e, cx) => this.onKey(e, cx)).on_mouse_down("left", () => this.handle.focus())
      .child(this.settingsOpen ? this.settingsScreen(t) : card && this.issueUrl ? this.issueScreen(this.issueUrl, t) : card ? this.detail(card, t) : this.detailMode ? this.emptyDetail(t) : this.list(t))); // _herdr: PANEL OVERLAY
  }
}
