// Key command "tab-namer.reopen-closed" (cmd-shift-t, keys.json; CLOSED TERMINALS): reopens the
// most recently closed tab, pane or space (_herdr/bin/closed.py reopen, detached; ./tab-pins.js records every UI close).
// Key commands "tab-namer.close-pinned-<tab id>" / "tab-namer.close-orc-pane-<pane id>" / "tab-namer.close-space-<space id>":
// the OK of the tab (pinned or Orchestrator), Orchestrator pane and space close dialogs (./tab-pins.js closeTab /
// closePane / closeSpace; ORCHESTRATOR CLOSE CONFIRM). At app start it runs closed.py sweep once.
// Key command "tab-namer.orc-tab" (cmd-shift-o): a new Orchestrator on p1Model's harness
// (./default-agent.js orchestratorAgent; usage never picks it) in a new tab of the Orchestrator space (named as one of
// settings.js ORC_SPACES; none: a new space ORC_SPACES[0], never another space), folder ORCHESTRATOR_DIR (the Settings
// Orchestrator folder). No folder set (INTEGRATION CONTRACT): the key does nothing.
// Pinned tabs (./tab-pins.js, shared with herdr-tabs): key command "tab-namer.close-tab" (cmd-w)
// closes only the focused pane in a split group, and asks before closing a pinned group's last pane;
// every scan moves pinned tabs back to the start of their space and drops pins of tabs that are gone.
// Tab names: an agent tab still named after its number, folder or program gets its first prompt's title (lowercase, at
// most three words, unique among the space's agent tabs; bin/prompt-title.py). Prefixes and later renames are the
// caller's (bin/tab-name.py); tab order other than the pins is the user's (or bin/tab-order.py's).
// Space order (every scan; SPACE ORDER, tab-pins.js): pinned spaces first, then P1 ... P5, then no priority; inside each
// group below the pin divider the spaces with an agent working now, then the space whose agent last stopped working first,
// its alias Orchestrator included (SPACE ACTIVITY ORDER: alerts() records the stops in shared "herdr-spaces.activity"), then the
// order the user dragged in the Spaces list (shared "herdr-spaces.order"), spaces with no saved place (new ones) at the
// bottom, alphabetical among themselves (name tie-break: "_" first, numbers numeric). A space moved any other way goes back within ~3 s. A restore hands
// the saved order back in data/tab-namer/space-order.json (used when the shared order is empty).
// Key command "tab-namer.last-tab" (ctrl-tab, keys.json): opens the tab switcher (mod tab-switcher, popup):
// a quick tap goes back to the last active tab, in any space (again = return); held 500 ms it lists the
// tabs, most recent first. History: most-recent-first tab ids, read every 250 ms, published as shared
// "tab-namer.history" when the switcher opens. While it is open, Ctrl+Tab and "tab-namer.prev-tab"
// (ctrl-shift-tab) reach this mod (the app keymap goes first) and are forwarded as shared
// "tab-switcher.step"; with the switcher closed, prev-tab is the shipped tab.prev.
// TAB CLOSE FOCUS: when the shown tab closes, the last active tab of the history that still
// exists (any space) is shown, not core's next tab: Cmd+W and key command "tab-namer.close-shown" (herdr-tabs' X and
// menu Close on the shown tab) pass the history to closeTab (./tab-pins.js), which switches in the same turn for an
// unpinned tab; track() does it within a tick for every other close.
// LAST TAB CLOSES ITS SPACE WITHOUT ASKING: key command "tab-namer.close-pane" (cmd-shift-w)
// closes the focused pane through closePane (./tab-pins.js), so a space's last pane closes it with no core ask.
// Session autosave: every 30 s it runs _herdr/bin/snapshot.sh --reason auto (_herdr/.session/latest.json, read
// by bin/restore.sh), and it re-pins the tabs bin/restore.sh lists in data/tab-namer/repin.json.
// The first save runs at app start (--starting: as soon as the window shows its terminals again, 25 s at most).
// Auto restore: after its first autosave since the app started it runs _herdr/bin/restore.sh --auto once (agents and
// apps the snapshot marks lost after a reboot or a herdr-core loss are restored; the script is a no-op otherwise).
// Agent watchdog: every 30 s it runs _herdr/bin/agent-watchdog.py --json (agents that lost their connection are
// resumed in place and told to continue); one toast per row it prints (dropped by quiet-toast: no in-app toasts).
// Cmd+Shift+O always starts p1Model's harness through its launcher (herdr-claude / herdr-codex). The
// launchers add the model from models.json and drop a Claude session env the terminal may have inherited.
// Quiet open (key command "tab-namer.quiet", sent by bin/focus-guard.py quiet through bin/shim/herdr-app): runs the
// space.new / tab.new / pane.split / terminal.keep requests in data/tab-namer/quiet/*.json and puts the focus back in
// the SAME UI turn, so the new space / tab never shows (no blink); for 1.5 s a later move onto the new space / tab /
// pane is put back too. Answer: data/tab-namer/quiet/<id>.out.json with the new ids.
// Notifications list (./notices.js, shown by mod herdr-notices): adds and prunes shared "herdr-notices.list". Each agent
// event of bin/agent-notify.py that waits on the user (Plan waiting, Answer needed) goes in it, one per terminal, also
// while that terminal is on screen, and stays until it is answered: the dialog is gone, the agent works again or its
// terminal closes (herdr-notices drops a reply question on its x). Key command "tab-namer.next-notice" (cmd-shift-n)
// opens the next item in the order the list's sort menu shows (nextNotice).
// Freeze mark: key command "tab-namer.freeze-mark" (cmd-shift-m) writes a "mark" line to data/lag/lag.log right after a
// typing freeze (bin/delivery-log.py --marks).
// Review: command "tab-namer.review" runs herdr-tabs.toggle-review: the shown local space's Review in its
// view (PANEL VIEWS: contained in the side panel or the dialog), only when the focused terminal is in a git repo;
// pressed while it shows it closes it. Questions: "tab-namer.questions" runs
// herdr-tabs.toggle-questions. Feedbacks: "tab-namer.feedbacks" runs herdr-tabs.toggle-feedbacks.
// All three only for a keys.json from before PANEL KEYS (keys-picker.md): the keys run herdr-tabs themselves.
// The Review dialog's open flag "git-graph.review" is cleared once at start.
// Frame times: command "tab-namer.fps" (no key; `herdr-app do tab-namer.fps`) shows or hides Herdr's own frame-time
// display over the window.
// Source: _herdr/herdr-mods/tab-namer (copied into ~/.config/herdr-app/mods by bin/tab-namer-install.sh).
import { View, div } from "gpui-kit";
import { readdir, unlink } from "fs/promises";
import { show_fps_monitor, hide_fps_monitor, fps_monitor_visible } from "gpui-fps";
import { spaces, panes, agents, terminals, focused, theme, run, nextCommand, setShared, shared, readTextFile, writeTextFile, home, exec, checking, notify, window, layout } from "herdr";
import { KEY as PINS, SPACE_KEY as SPACE_PINS, closeTab, closeTabNow, closePane, closePaneNow, closeSpaceNow, focusTab, order, pruned, pins, spacePins, respacePins, ORDER_KEY as SPACE_ORDER, spaceRanks, respaceOrder, adoptSpaceOrder, PRIORITY_KEY as SPACE_PRIORITY, respacePriorities, spacePriorities, setSpacePriority, spaceGroup, ACTIVITY_KEY as SPACE_ACTIVITY, spaceActivity, markSpaceStops, respaceActivity, loadingSpaces } from "./tab-pins.js";
import { aliasSpaces } from "./hover-summary.js";
import { HERDR_DIR } from "./config.js"; // written by bin/tab-namer-install.sh
import { ORCHESTRATOR_DIR, ORC_SPACES, refreshSettings, watchSettings } from "./settings.js"; // INTEGRATION CONTRACT
import { find, panelOverlay, panelShows } from "./responsive.js"; // RESPONSIVE MODES: the panel overlay
import { orchestratorAgent } from "./default-agent.js";
import { models } from "./models.js"; // _herdr/models.json
import { isOrchestratorTerminal, questionOwners, runsAgent, isAgentPane, isReviewChat, overseerTerminal, harnessOf, AGENT_APPS, taskMark, taskMarkAt } from "./terminal-icon.js";
import { NOTICES, SORT, APPROVED, AUTO_PLANS_OFF, planOffSet, PLAN_OFF_ADDRESS, waitsOnUser, shownNotices, noticePlace, noticeList, parseNotice, addNotice, dropNotices, dropNotice, nextNotice, openNotice } from "./notices.js";
const ADOPTED_RETRY_MS = 30000; // QUESTION OWNERS: the next try after a failed held-notes --adopted run
const LIST_RETRY_MS = 30000; // NOTIFICATIONS LIST: the next look whether a dialog open at the start is in the list
const REVIEW = "git-graph.review"; // REVIEW DIALOG: git-graph review.js's open flag (same name)

// A tab named after its folder, its number or its program is a placeholder (genericTab): the first prompt names it.
const DEFAULT_TITLES = new Set(["herdr", "claude code", "claude", "codex", "pi", "zsh", "bash", "shell", "agent", "new session"]);

// Every tab and space name is lowercase.
const lower = (s) => s.toLowerCase();

// The title part of a name (after an optional "[...] " prefix: spaces, old tabs) has at most three words; filler words go first.
const FILLER = new Set(["the", "a", "an", "to", "for", "of", "and", "in", "on", "with", "from", "into", "at", "by"]);
function threeWords(title) {
  const words = title.split(" ").filter(Boolean);
  const kept = words.filter((w) => !FILLER.has(w));
  return (kept.length ? kept : words).slice(0, 3).join(" ");
}
function short(name) {
  const m = name.match(/^(\[[^\]]*\]\s*)?(.*)$/);
  const prefix = (m[1] || "").trim();
  const title = threeWords(m[2].trim());
  return prefix && title ? `${prefix} ${title}` : prefix || title;
}

// The folder name of a cwd (its last part).
function folderOf(cwd) {
  if (!cwd) return null;
  return cwd.replace(/\/+$/, "").split("/").pop() || null;
}

function genericTab(tab, pane) {
  if (!tab.named) return true;
  const title = lower(tab.name || "").replace(/^\[[^\]]*\]\s*/, "").trim();
  const folder = folderOf(pane.cwd);
  const normalized = (value) => lower(value || "").replace(/[-_]+/g, " ").trim();
  return !title || /^\d+$/.test(title) || DEFAULT_TITLES.has(title) ||
    !!folder && [folder, folder.replace(/-\d+$/, "")].some((f) => normalized(f) === normalized(title));
}

// Unique agent tab titles (AGENTS.md, Naming): no two agent tabs of a space share a title (the words after the
// "[<role>] " prefix). True when another tab of the space than tabId holds a live agent pane and has the title of name.
function titleOf(name) { return lower(name || "").replace(/^\[[^\]]*\]\s*/, "").trim(); }
function titleTaken(space, tabId, name, all) {
  const title = titleOf(name);
  return !!title && space.tabs.some((t) => t.id !== tabId && titleOf(t.name) === title &&
    all.some((p) => p.tab === t.id && p.terminal && ALERT_APPS.has(p.app)));
}

// A tab's first name: its first prompt's title, lowercase, at most three words, no prefix. A prefix or a later rename is
// the caller's (bin/tab-name.py, e.g. an Orchestrator naming its workers' tabs).
export function nameFor(pane, record) {
  const title = record?.title;
  if (!folderOf(pane.cwd) || !title) return null;
  return threeWords(lower(title)) || null;
}

const LAG_TICK_MS = 100, LAG_MIN_MS = 100;
const SLOW_TICKS = 10, ON_TIME_TICKS = 2;
const LOAD_SPAN_MS = 10000, LOAD_MIN_MS = 500, LOAD_TICK_MS = 20;
const LAG_WRITE = 'mkdir -p "$2" && f="$2/lag.log" && { [ -f "$f" ] && [ $(wc -c < "$f") -ge 1048576 ] && mv -f "$f" "$f.1"; printf "%s\\n" "$1" >> "$f"; }';
const ALERT_APPS = new Set(AGENT_APPS);
const OLD_AUTO_PLANS = "herdr-plans.auto"; // the removed switch for every terminal (adoptOldSwitch)
const plansOff = () => planOffSet(shared(AUTO_PLANS_OFF)); // terminals turned off by their pane header button

// Every terminal Herdr lists; null while it cannot answer (the mod reloads).
function listedTerminals() {
  try { return terminals() ?? []; } catch { return null; }
}

// aliasSpaces (hover-summary.js); empty while Herdr cannot answer, so agents count for their own space only.
function listedAliases() {
  try { return aliasSpaces(); } catch { return new Map(); }
}

const liveAddresses = (all) => new Set((all ?? []).filter((x) => !x?.state || x.state === "live").map((x) => x?.address).filter(Boolean));
const shownTab = () => spaces().find((s) => s.active)?.tabs.find((t) => t.active);

const dataDir = () => `${home()}/.config/herdr-app/data/tab-namer`;
async function namesIn(dir) {
  try { return await readdir(dir); }
  catch (e) { return /os error 2\)/.test(e) ? [] : (await exec("ls", [dir])).stdout.split("\n"); }
}
async function removeFile(path) {
  try { await unlink(path); }
  catch { await exec("rm", ["-f", path]).catch(() => {}); }
}

// The right panel the window shows ("notes", "review", "jobs"), or "hidden": for stall probe and freeze mark lines.
function shownPanel() {
  try {
    const root = layout();
    const panel = find(root, "panel");
    if (panel && !panel.hidden) return find(root, "panel-body")?.active ?? "hidden";
    return panelOverlay()?.child ?? "hidden"; // PANEL OVERLAY (medium, tablet)
  } catch { return "-"; }
}

const QUIET_COMMANDS = new Set(["space.new", "tab.new", "pane.split", "terminal.keep"]);

// Ids of every space, tab and pane (pane -> its terminal), for the quiet open.
function quietIds() {
  const all = spaces();
  return {
    spaces: new Set(all.map((s) => s.id)),
    tabs: new Set(all.flatMap((s) => s.tabs.map((t) => t.id))),
    panes: new Map(panes().map((p) => [p.pane, p.terminal])),
  };
}

// Show the space, tab and pane of focus `f` again (each only when it differs; `force`: all, right after the command,
// whose focus move may not show in focused() yet).
function quietRestore(f, force = false) {
  if (!f) return;
  try {
    const now = force ? {} : focused();
    if (f.space && now?.space !== f.space) run("space.select", { id: f.space });
    if (f.tab && now?.tab !== f.tab) run("tab.select", { id: f.tab });
    if (f.pane && now?.pane !== f.pane) run("pane.focus", { pane: f.pane });
    else if (!f.pane && f.terminal && now?.terminal !== f.terminal) run("pane.focus", { terminal: f.terminal });
  } catch (e) {
    console.log(`tab-namer: quiet focus restore failed: ${e}`);
  }
}

// Each agent's state on this tick, by address. `start`: when its turn began, or the one that ended since the last tick
// (ms, 0 when not known or none). The change time is `since` of agents() (terminals() gives none), or `now` for an agent
// with no pane. `before`: the answer of the last tick, none on the first one.
// - A turn that goes on after a dialog (`blocked`), or from one dialog to the next, keeps its start. A dialog outside a
//   turn (trust this folder) is none: hc raises the `turn` count each time the status leaves `working`.
// - A turn that began and ended between two ticks shows only in the `turn` count: it began after the last tick.
function turnStarts(all, before, now) {
  const since = new Map(agents().map((a) => [a.address, a.since]));
  const turns = new Map();
  for (const { address, status, turn } of all) {
    if (!status) continue;
    const was = before?.get(address), changed = since.get(address) ?? null;
    const inTurn = status === "working" || (status === "blocked" && (was?.inTurn || turn > (was?.turn ?? 0)));
    let start = 0;
    if (inTurn) {
      const same = was?.status === status && was.turn === turn && (was.changed === changed || was.changed === null || changed === null);
      const dialog = was?.inTurn && (status === "blocked" || was.status === "blocked");
      start = same || dialog ? was.start : changed ?? (before?.size ? now : 0);
    } else if (was) start = was.inTurn ? was.start : turn > was.turn ? was.at : 0;
    turns.set(address, { status, turn, changed, start, inTurn, at: now });
  }
  return turns;
}

export default class TabNamer extends View {
  init(_props, cx) {
    if (shared(REVIEW)) setShared(REVIEW, null); // REVIEW DIALOG: a flag left by an earlier run (an open dialog beats it back)
    this.asked = {}; // tab / space id -> name already requested
    this.moved = {}; // space id -> pinned-order move already requested
    this.spaceOrder = ""; // space order already requested
    this.collecting = false;
    this.collectOffset = 0;
    this.history = []; // tab ids, most recent first (Ctrl+Tab)
    this.quietOpen = []; // quiet-open requests still watched: { id, before, focus, until, out }
    this.agentStatus = new Map(agents().map((a) => [a.address, a.status]));
    this.alerting = new Map();
    this.posted = new Set();
    this.plansOff = plansOff(); // per-terminal opt-out of the last tick: a terminal turned back on approves its waiting plan
    this.approveRetry = new Set(); // terminals a turn-on skipped because a call was queued (that call had no --auto-approve)
    this.approvedNote = new Set(); // terminals whose last macOS note is "Plan approved" (cleared when the terminal ends)
    // HELD CHILD NOTES: address -> when that agent turned blocked (ms); an Orchestrator leaving it runs bin/held-notes.py.
    this.blockedAt = new Map(agents().filter((a) => a.status === "blocked").map((a) => [a.address, Number(a.since) || Date.now()]));
    this.blockSince = new Map(agents().filter((a) => a.status === "blocked" && Number(a.since) > 0).map((a) => [a.address, Number(a.since)])); // address -> `since` of the block last seen (alerts: a new one = a new block)
    this.openedNotices = new Set(); // the items Cmd+Shift+N opened since it last started at the top (nextNotice)
    // A list kept from the last run: show its block again (the list mod hides it while empty).
    if (noticeList(shared(NOTICES)).length) this.showNotices();
    cx.timer.every(3000, (cx) => this.scan(cx));
    watchSettings(cx); // the Settings Orchestrator folder, kept current for every mod
    cx.timer.every(250, () => this.track());
    // Session autosave (bin/snapshot.sh -> _herdr/.session/latest.json, read by bin/restore.sh).
    // Until one save counts, each waits for the window (--starting): a half-recovered one would forget agents.
    cx.timer.every(30000, () => { this.autosave(!this.autoRestoreDone); this.sweepOnce(); });
    this.autoRestoreDone = false; // bin/restore.sh --auto runs once per app start, after the first autosave that saw the window
    if (!checking()) this.autosave(true); // at once, so a reboot's agents come back as soon as the window is ready
    // Agent watchdog (bin/agent-watchdog.py): lost connections resumed in place, one toast per action (dropped by quiet-toast).
    cx.timer.every(30000, () => this.watchdog());
    cx.timer.every(1000, () => {
      const all = listedTerminals(); // read once for all three
      this.alerts(all);
      this.dropReady(all);
      this.adoptedStops(all);
    });
    // Stall probe: a 100 ms tick that comes 100 ms or more late = the UI thread was held; one log line per stall;
    // SLOW_TICKS or more of them in a row = slowed timers, one "slow" line (lateTick).
    // Many short holds (redraws of 20-40 ms) never reach that: the lateness of the ticks 20 ms or more late is summed
    // into one "load" line per 10 s.
    this.tickAt = Date.now();
    this.lagHidden = false; // the last tick came late with the window not shown
    this.load = null; // the 10 s span being summed: { at, held, ticks, max }
    this.lateRun = null; // the late ticks since the last on-time ones: { held, ticks, max, onTime, lines }
    cx.timer.every(LAG_TICK_MS, () => this.probe());
    this.scan(cx);
    cx.spawn(async () => {
      for (;;) {
        const work = this.command(await nextCommand());
        if (work) await work;
      }
    });
  }

  command(c) {
    const [, name, id] = /^(close-(?:pinned|orc-pane|space))-(.+)$/.exec(c) ?? [c, c];
    const failed = (e) => console.log(`tab-namer: ${name} failed: ${e}`);
    try {
      if ((name === "close-tab" || name === "close-pane") && this.overseerInFront()) return;
      const alias = shared("herdr-tabs.alias");
      switch (name) {
        case "reopen-closed": this.closed("reopen"); break;
        case "close-pinned": if (id) closeTabNow(id, this.history); break;
        case "close-orc-pane":
          // a pane gone while its confirm was open: nothing to close (never a stale pane.close)
          if (panes().some((p) => p.pane === id)) closePaneNow(id, this.history);
          break;
        case "close-space": if (id) closeSpaceNow(id); break;
        case "orc-tab":
          return models().catch((e) => { console.log(`tab-namer: models.json: ${e}`); return null; }).then((m) => this.orchestratorTab(m)).catch(failed);
        case "close-tab": {
          // Cmd+W: close only the focused pane; a pinned group's last pane asks first.
          const focus = focused();
          if (alias?.space === focus?.space) { run("herdr-tabs.dismiss-alias"); break; }
          const tab = shownTab();
          if (tab?.panes > 1) { if (focus?.tab === tab.id && focus.pane) closePane(focus.pane, this.history); }
          else if (tab) closeTab(tab.id, this.history);
          break;
        }
        case "close-shown": {
          // herdr-tabs: the X or menu Close on the shown tab closes the whole tab (no Cmd+W pane logic).
          const tab = shownTab();
          if (tab) closeTab(tab.id, this.history);
          break;
        }
        case "close-pane": {
          // Cmd+Shift+W: close the focused pane; a space's last pane closes its space without core's ask (closePane).
          // An Orchestrator alias view returns to the regular tab, as Cmd+W does.
          const focus = focused();
          if (alias && alias.space === focus?.space) run("herdr-tabs.dismiss-alias");
          else if (focus?.pane) closePane(focus.pane, this.history);
          else run("pane.close");
          break;
        }
        case "quiet": return this.quiet().catch(failed);
        case "last-tab":
          if (alias) run("herdr-tabs.history-next"); else this.switcher(1);
          break;
        case "prev-tab":
          if (alias) run("herdr-tabs.history-prev"); else this.switcher(-1);
          break;
        case "next-notice": {
          const shown = shownNotices(noticeList(shared(NOTICES)), shared(SORT), noticePlace(spaces(), panes()));
          const next = nextNotice(shown, this.openedNotices, focused()?.terminal);
          if (next) openNotice(run, panes(), next);
          break;
        }
        case "freeze-mark": this.freezeMark(); break;
        // PANEL KEYS: for an older keys.json; Cmd+Shift+E / R / F run these herdr-tabs commands themselves.
        case "questions": case "review": case "feedbacks": run(`herdr-tabs.toggle-${name}`); break;
        case "fps": fps_monitor_visible() ? hide_fps_monitor() : show_fps_monitor(); break;
      }
    } catch (e) {
      failed(e);
    }
  }

  async script(what, command, args, options = {}) {
    try {
      const r = await exec(command, args, { cwd: HERDR_DIR, ...options });
      if (r.code === 0) return r;
      console.log(`tab-namer: ${what} (${r.code}): ${(r.stderr || r.stdout).slice(-200)}`);
    } catch (e) {
      console.log(`tab-namer: ${what}: ${e}`);
    }
    return null;
  }

  async single(what, work) {
    const running = (this.running ??= new Set());
    if (running.has(what)) return;
    running.add(what);
    try { await work(); }
    catch (e) { console.log(`tab-namer: ${what} failed: ${e}`); }
    finally { running.delete(what); }
  }

  // Cmd+Shift+O: p1Model's harness (never chosen by usage) in a new tab of the Orchestrator space
  // (ORC_SPACES), folder ORCHESTRATOR_DIR; a new ORC_SPACES[0] space when none, never another space. No Orchestrator
  // folder in the Settings (INTEGRATION CONTRACT): nothing.
  orchestratorTab(m) {
    refreshSettings();
    if (!ORCHESTRATOR_DIR || !ORC_SPACES?.length) { console.log("tab-namer: no Orchestrator folder in the Settings"); return; }
    const space = spaces().find((s) => !s.machine && ORC_SPACES.includes(lower(s.name ?? "")));
    const agent = orchestratorAgent(m);
    const argv = [agent.launcher];
    if (!space) { run("space.new", { name: ORC_SPACES[0], folder: ORCHESTRATOR_DIR, argv }); return; }
    if (!space.active) run("space.select", { id: space.id });
    run("tab.new", { space: space.id, folder: ORCHESTRATOR_DIR, argv });
  }

  alerts(all) {
    if (!HERDR_DIR || !this.adoptOldSwitch(all)) return;
    let view, alias;
    const live = new Map();
    const off = plansOff();
    const backOn = [...this.plansOff].filter((id) => !off.has(id));
    this.plansOff = off;
    const stops = new Map(); // SPACE ACTIVITY ORDER: space id -> stop time
    const seeds = new Map(); // a space with no entry yet: the time its agents last changed state
    const seeded = (this.activitySeeded ??= new Set());
    let aliases;
    const mark = (map, a, at) => { // for the agent's own space and the spaces that show its alias row
      aliases ??= listedAliases();
      for (const id of [a.space, ...(aliases.get(a.address) ?? [])]) map.set(id, Math.max(map.get(id) ?? 0, at));
    };
    for (const a of [...agents(), ...this.overseerAgent(all)]) {
      live.set(a.address, a.status);
      const before = this.agentStatus.get(a.address);
      this.agentStatus.set(a.address, a.status);
      const first = !seeded.has(a.address);
      if (first) {
        seeded.add(a.address);
        if (a.space && a.status !== "working" && Number(a.since) > 0 && ALERT_APPS.has(a.app)) mark(seeds, a, a.since);
      }
      const blockedAt = (this.blockedAt ??= new Map());
      if (a.status === "blocked" && !blockedAt.has(a.address)) blockedAt.set(a.address, Number(a.since) || Date.now());
      else if (a.status !== "blocked" && blockedAt.has(a.address)) this.heldNotes(a);
      // One prompt right after another: `blocked` on both ticks, the `working` between them seen by neither. A changed
      // `since` tells the new block (null on an older core: unknown, so the same block).
      const blockSince = (this.blockSince ??= new Map());
      const since = a.status === "blocked" ? Number(a.since) : 0;
      const newBlock = before === "blocked" && since > 0 && blockSince.has(a.address) && blockSince.get(a.address) !== since;
      if (since > 0) blockSince.set(a.address, since);
      else blockSince.delete(a.address);
      if (!ALERT_APPS.has(a.app)) continue;
      if (before === undefined || (before === a.status && !newBlock)) {
        if (a.status === "blocked" && (first || Date.now() >= (this.listRetry?.get(a.address) ?? Infinity))) this.listWaiting(a);
        continue;
      }
      this.listRetry?.delete(a.address);
      if (before === "working" && a.space) mark(stops, a, Number(a.since) || Date.now()); // a loading stop
      // The permanent Orchestrator tells only that it waits: its turns on Herdr's watch lines are no news to the user.
      const alert = a.status === "blocked" || (!a.overseer && (a.status === "done" || (a.status === "idle" && before === "working")));
      if (!alert && !this.posted.has(a.address)) continue;
      if (alert) this.posted.add(a.address);
      else this.posted.delete(a.address);
      const orc = alert && (a.overseer || isOrchestratorTerminal(panes().find((p) => p.pane === a.pane), { name: a.tab_name }));
      if (alert && view === undefined) {
        view = focused() ?? null;
        // The alias view covers the tab: its agents are not on screen.
        alias = !!view && shared("herdr-tabs.alias")?.space === view.space;
      }
      const hidden = alert && panes().some((p) => p.tab === a.tab && p.zoomed && p.pane !== a.pane);
      const shown = alert && view && (view.terminal === a.address || (a.tab && view.tab === a.tab && !alias && !hidden));
      this.agentNotify(a.address, ["--terminal", a.address, ...(orc ? ["--orc"] : []), ...(a.overseer ? ["--overseer"] : []), ...(shown ? ["--shown"] : []), ...(alert && !off.has(a.address) ? ["--auto-approve"] : []), "--status", a.status, "--from", before, "--where", this.placeOf(a)],
        alert ? { terminal: a.address, tab: a.tab ?? null, orc, blocked: a.status === "blocked" } : null, newBlock ? since : 0);
    }
    if (seeds.size) {
      const known = spaceActivity();
      for (const [id, at] of seeds) if (!known.has(id) && !stops.has(id)) stops.set(id, at);
    }
    if (stops.size) markSpaceStops(stops); // one shared write for every stop of this tick
    for (const id of this.agentStatus.keys()) {
      if (live.has(id)) continue;
      seeded.delete(id);
      this.agentStatus.delete(id);
      this.blockedAt?.delete(id);
      this.blockSince?.delete(id);
      this.listRetry?.delete(id);
      const noted = this.approvedNote.delete(id);
      if (this.posted.delete(id) || noted) this.agentNotify(id, ["--terminal", id, "--status", "gone"]);
    }
    this.pruneNotices(live);
    this.prunePlansOff(live, off, all);
    for (const id of this.approveRetry) if (off.has(id) || !live.has(id)) this.approveRetry.delete(id);
    if (backOn.length || this.approveRetry.size) this.approveWaiting((id) => backOn.includes(id) || this.approveRetry.has(id));
  }

  // TASK MARKS (references/sidebar.md): `ready` goes off once an agent of that Orchestrator (questionOwners, through its
  // workers) began a turn after the mark was set, however short (turnStarts); a turn that was already running then does
  // not count, also when it goes on after a dialog. An agent in a dialog counts once the dialog is over. A label hc did
  // not change is asked for again on the next tick, unless the mark was set anew meanwhile.
  dropReady(all, now = Date.now()) {
    if (all) this.turnStarts = turnStarts(all, this.turnStarts, now);
    const ready = (all ?? []).filter((t) => taskMark(t) === "ready" && !t.address.includes("/"));
    const off = (this.readyOff ??= new Map()); // address -> the set time of the mark to take off
    if (!ready.length) off.clear();
    if (!ready.length || checking()) return;
    const first = Math.min(...ready.map(taskMarkAt));
    const start = (t) => (t.status === "blocked" ? 0 : this.turnStarts.get(t.address)?.start ?? 0);
    const started = all.filter((t) => start(t) > first && !isReviewChat(t));
    if (started.length) {
      const marks = new Map(ready.map((t) => [t.address, taskMarkAt(t)]));
      const { ownerOf } = questionOwners(all);
      for (const t of started) {
        const seen = new Set([t.address]);
        for (let a = ownerOf(t.address); a && !seen.has(a); a = ownerOf(a)) {
          seen.add(a);
          if (marks.has(a) && start(t) > marks.get(a)) off.set(a, marks.get(a));
        }
      }
    }
    for (const t of ready) {
      if (off.get(t.address) !== taskMarkAt(t)) continue;
      this.single(`ready mark of ${t.address}`, () => this.script("ready mark not taken off", "hc", ["label", t.address, "herdr.mark=", "herdr.mark-at="]));
    }
  }

  // PERMANENT ORCHESTRATOR: never closed. Cmd+W and Cmd+Shift+W with the keyboard in it, or in the note while both cover
  // the tabs (expanded Notes, panel overlay), would close the tab behind it.
  overseerInFront() {
    const own = overseerTerminal();
    return Boolean(own) && [panelShows("notes") ? focused()?.terminal : null, shared("space-notes.dialog")?.terminal, panelOverlay()?.terminal].includes(own);
  }

  // The permanent Orchestrator as an agents() row: Herdr lists there only agents with a pane.
  overseerAgent(all = listedTerminals()) {
    const own = all && overseerTerminal(all), t = all?.find((x) => x.address === own);
    if (!t || !isAgentPane(t)) return [];
    return [{ address: t.address, app: harnessOf(t) === "codex" ? "codex" : "claude-code", status: t.status,
      since: t.status_ms, space: null, tab: null, pane: null, overseer: true }];
  }

  // The place a notification names.
  placeOf(a) { return a.overseer ? "overseer" : `${a.space_name} / ${a.tab_name}`; }

  // HELD CHILD NOTES: while an Orchestrator shows a dialog, hc refuses every worker report to
  // it, so a child that stopped then went unseen. When an Orchestrator leaves `blocked`,
  // bin/held-notes.py types one line naming the children that stopped meanwhile (nothing when none did).
  heldNotes(a) {
    const since = this.blockedAt.get(a.address);
    this.blockedAt.delete(a.address);
    if (!ALERT_APPS.has(a.app) || checking()) return;
    if (!a.overseer && !isOrchestratorTerminal(panes().find((p) => p.pane === a.pane), { name: a.tab_name })) return;
    this.script("held-notes failed", `${HERDR_DIR}/bin/held-notes.py`, ["--terminal", a.address, "--since", String(since), "--until", String(Number(a.since) || Date.now())]);
  }

  // QUESTION OWNERS: hc tells only an agent's parent that it stopped. When no agent is its live parent,
  // bin/held-notes.py --adopted tells its owner: on a stop, and while it waits also when its owner changes (the script
  // tells each stop once per owner). Every live terminal counts, also one without a pane.
  adoptedStops(all) {
    if (!all) return;
    const live = new Map(), before = this.adoptedSeen, now = new Map(), again = (this.adoptedAgain ??= new Map());
    for (const t of all) if (t?.address && !t.address.includes("/") && (!t.state || t.state === "live")) live.set(t.address, t);
    let owners, since;
    for (const [address, t] of live) {
      const was = before?.get(address), parent = live.get(t.parent);
      now.set(address, t.status);
      const waits = t.status === "blocked", due = again.get(address) <= Date.now();
      const stopped = was === "working" ? ["done", "idle", "error"].includes(t.status) : was !== undefined && was !== t.status && ["done", "error"].includes(t.status);
      // The user's own agent (no parent, no hc name) counts only while it waits, as in the script.
      if ((!waits && !due && (!stopped || (!t.parent && !t.name))) || !runsAgent(t) || (parent && runsAgent(parent))) continue;
      const owner = (owners ??= questionOwners()).ownerOf(address);
      if (waits) now.set(address, `blocked ${owner} ${(since ??= new Map(agents().map((a) => [a.address, a.since]))).get(address) ?? ""}`);
      if (!owner || checking()) continue;
      if (was === now.get(address) && !due) continue;
      again.delete(address);
      this.tellOwner(address);
    }
    for (const address of again.keys()) if (!live.has(address)) again.delete(address);
    this.adoptedSeen = now;
  }

  // One --adopted run; one that failed, or came during a shutdown or restore, is tried again later.
  async tellOwner(address) {
    const r = await this.script("held-notes --adopted failed", `${HERDR_DIR}/bin/held-notes.py`, ["--adopted", address, "--since", String(Date.now())]);
    if (!r || /^skip: shutdown/.test(r.stdout ?? "")) this.adoptedAgain.set(address, Date.now() + ADOPTED_RETRY_MS);
  }

  // A value saved by the removed switch for every terminal: off (false) moves to each terminal open now, so no plan is
  // approved that the user kept for themselves; any other value is only dropped. False while that waits for the terminal list.
  adoptOldSwitch(all) {
    const old = shared(OLD_AUTO_PLANS);
    if (old == null) return true;
    if (old === false) {
      const alive = liveAddresses(all);
      if (!alive.size) return false;
      setShared(AUTO_PLANS_OFF, [...new Set([...plansOff(), ...alive])]);
    }
    setShared(OLD_AUTO_PLANS, null);
    return true;
  }

  // Per-terminal opt-out: drop the addresses of terminals that ended. Checked against every live terminal, not only
  // agents, so an in-place Handoff (the terminal is a shell for a moment) keeps its setting. Skipped while no agent is
  // listed yet or the terminal list is not available (a start before herdr-core answers keeps the list); written only
  // on a change.
  prunePlansOff(live, off, all) {
    if (!live.size || !off.size || !all?.length) return;
    const alive = liveAddresses(all);
    const kept = [...off].filter((id) => alive.has(id));
    if (kept.length === off.size) return;
    setShared(AUTO_PLANS_OFF, kept);
    this.plansOff = new Set(kept);
  }

  // Notifications list: apply a change to the shared list; write it (and show the block on its first item) only on a change.
  notices(change) {
    const list = noticeList(shared(NOTICES));
    const next = change(list);
    if (next === list) return;
    setShared(NOTICES, next);
    if (!list.length && next.length) this.showNotices();
  }

  showNotices() {
    try { run("layout.show", { id: "notices" }); }
    catch (e) { console.log(`tab-namer: notices show failed: ${e}`); }
  }

  // What no longer waits on the user: items of terminals that are no longer agents (closed, or gone while Herdr was
  // closed), of agents that work again, of dialogs that are gone (the agent is not blocked now), and items of another kind
  // (stored by an older version). While no agent is listed yet only the last ones go, so a start before herdr-core
  // answers keeps the waiting items.
  pruneNotices(live) {
    const over = ({ terminal, blocked }) => live.size > 0 && (!live.has(terminal) || live.get(terminal) === "working" || (blocked && live.get(terminal) !== "blocked"));
    this.notices((list) => dropNotices(list, (n) => !waitsOnUser(n) || over(n)));
  }

  // An agent already blocked when this mod first sees it (Herdr or the mod started) and its dialog is not in the list (an
  // item older than the block is of another dialog): add it at the time it opened, with no macOS notification; tried again
  // until it is in. `posted` as for an event, so a status change meanwhile queues a newer call and this one adds nothing.
  listWaiting(a) {
    const retry = (this.listRetry ??= new Map());
    if (noticeList(shared(NOTICES)).some((n) => n.terminal === a.address && n.blocked && n.at >= (Number(a.since) || 0))) { retry.delete(a.address); return; }
    retry.set(a.address, Date.now() + LIST_RETRY_MS);
    this.posted.add(a.address);
    const orc = a.overseer || isOrchestratorTerminal(panes().find((p) => p.pane === a.pane), { name: a.tab_name });
    this.agentNotify(a.address, ["--terminal", a.address, "--quiet", "--status", a.status, "--where", this.placeOf(a)],
      { terminal: a.address, tab: a.tab ?? null, orc, blocked: true, at: Number(a.since) || Date.now() });
  }

  // AUTO-APPROVE PLANS turned back on for a terminal (its pane header button, session.py plans-on): approve the plan
  // dialogs that already wait (agents blocked or done now) of the terminals `pick` accepts. Runs after this tick's status changes
  // and leaves a terminal that has a call queued for the next tick (approveRetry: that call may lack --auto-approve).
  approveWaiting(pick) {
    for (const a of [...agents(), ...this.overseerAgent()]) {
      if (!pick(a.address)) continue;
      this.approveRetry.delete(a.address);
      if (!ALERT_APPS.has(a.app) || (a.status !== "blocked" && a.status !== "done")) continue;
      if (this.alerting.has(a.address)) { this.approveRetry.add(a.address); continue; }
      const orc = a.overseer || isOrchestratorTerminal(panes().find((p) => p.pane === a.pane), { name: a.tab_name });
      this.agentNotify(a.address, ["--terminal", a.address, ...(orc ? ["--orc"] : []), ...(a.overseer ? ["--overseer"] : []), "--approve-only", "--status", a.status, "--where", this.placeOf(a)],
        { terminal: a.address }); // read for its kind only: an approval drops the item, nothing here adds one
    }
  }

  // item: the event's { terminal, tab, orc, blocked } for the Notifications list; it goes in when agent-notify.py names a
  // kind that waits on the user (waitsOnUser), also when it sent no macOS notification (the terminal is on screen). Any
  // other kind drops the terminal's older item. block: the `since` of a block that came
  // right after another one; its call is dropped when that block is over by its turn (the call before it may have approved it).
  agentNotify(address, args, item = null, block = 0) {
    const step = (this.alerting.get(address) ?? Promise.resolve())
      .then(() => {
        if (block && ![...agents(), ...this.overseerAgent()].some((a) => a.address === address && a.status === "blocked" && Number(a.since) === block)) return null;
        // The off list again: the user may have turned auto-approve off while this call was queued.
        const on = !plansOff().has(address);
        return exec(`${HERDR_DIR}/bin/agent-notify.py`, on ? args : args.filter((x) => x !== "--auto-approve"), { cwd: HERDR_DIR });
      })
      .then((r) => {
        if (!r) return;
        if (r.code !== 0) console.log(`tab-namer: agent-notify failed (${r.code}): ${(r.stderr || r.stdout).slice(-200)}`);
        const parsed = item && r.code === 0 ? parseNotice(r.stdout) : null;
        if (parsed?.title === APPROVED && parsed.sent) this.approvedNote.add(address);
        // A newer call is queued: it adds the item itself, or the agent no longer waits. Not so when a look only turned
        // `done` into `idle`: the question in the reply still waits.
        const current = this.alerting.get(address) === step || (item && !item.blocked && this.agentStatus.get(address) === "idle");
        if (parsed && !waitsOnUser(parsed)) this.notices((list) => dropNotice(list, address));
        else if (parsed && current) {
          const { title, where } = parsed;
          this.notices((list) => addNotice(list, { at: Date.now(), ...item, title, where }));
        }
        if ((r.code !== 0 || r.stdout.startsWith("skip")) && this.alerting.get(address) === step) this.posted.delete(address);
      })
      .catch((e) => console.log(`tab-namer: agent-notify failed: ${e}`))
      .finally(() => { if (this.alerting.get(address) === step) this.alerting.delete(address); });
    this.alerting.set(address, step);
  }

  // Tab history for Ctrl+Tab and TAB CLOSE FOCUS: the focused tab goes first; at most 20 ids.
  track() {
    const focus = focused();
    const tab = focus?.tab;
    if (!tab || this.history[0] === tab) return;
    if (this.history.length) {
      const all = spaces();
      const ids = new Set(all.flatMap((s) => s.tabs.map((t) => t.id)));
      if (!ids.has(this.history[0])) {
        // The shown tab closed: show the last active tab instead of core's pick (an Orchestrator alias view is left alone).
        this.history = this.history.filter((id) => ids.has(id));
        const target = shared("herdr-tabs.alias")?.space === focus.space ? null : this.history[0];
        if (target && target !== tab && focusTab(target, all)) return;
      }
    }
    this.history = [tab, ...this.history.filter((id) => id !== tab)].slice(0, 20);
  }

  // Ctrl+Tab (dir 1) / Ctrl+Shift+Tab (dir -1). With the switcher open: move its selection. Else Ctrl+Tab
  // opens it (the switcher itself decides tap or hold) and Ctrl+Shift+Tab is the shipped tab.prev.
  // Open = opened within the last 60 s and not closed since (shared "tab-switcher.closed").
  switcher(dir) {
    const now = Date.now();
    const open = this.switcherAt && now - this.switcherAt < 60000 && !((shared("tab-switcher.closed") ?? 0) >= this.switcherAt);
    if (open) { setShared("tab-switcher.step", { dir, at: now }); return; }
    if (dir < 0) {
      try { run("tab.prev"); } catch (e) { console.log(`tab-namer: prev-tab failed: ${e}`); }
      return;
    }
    this.track();
    const ids = new Set(spaces().flatMap((s) => s.tabs.map((t) => t.id)));
    this.history = this.history.filter((id) => ids.has(id));
    setShared("tab-namer.history", this.history);
    try { run("mod.open", { name: "tab-switcher" }); this.switcherAt = now; }
    catch (e) { console.log(`tab-namer: tab-switcher failed, plain last tab: ${e}`); this.lastTab(); }
  }

  // Fallback when the switcher cannot open: the most recent other tab that still exists; its space is
  // selected first when it is another one.
  lastTab() {
    this.track();
    const all = spaces();
    const ids = new Set(all.flatMap((s) => s.tabs.map((t) => t.id)));
    this.history = this.history.filter((id) => ids.has(id));
    const [current, target] = this.history;
    if (target && focusTab(target, all)) this.history = [target, current, ...this.history.slice(2)];
  }

  scan(_cx) {
    const all = panes(), open = spaces();
    const pending = [];
    for (const space of open) {
      const orcSpace = !space.machine && (ORC_SPACES ?? []).includes(lower(space.name ?? ""));
      const want = !space.name ? "" : orcSpace ? lower(space.name) : short(lower(space.name));
      if (space.name && space.name !== want) this.rename("space.rename", space.id, want, space.name);
      for (const tab of space.tabs) {
        if (space.machine) continue;
        const agent = all.find((p) => p.tab === tab.id && p.terminal && ALERT_APPS.has(p.app));
        if (agent && /^[\w-]+$/.test(agent.terminal) && genericTab(tab, agent)) {
          // A tab whose first-prompt name would duplicate a live agent tab's title waits until that title is free.
          const dup = (this.dupTitles ??= new Map()).get(tab.id);
          if (dup && dup.name === tab.name && titleTaken(space, tab.id, dup.title, all)) continue;
          this.dupTitles.delete(tab.id);
          pending.push({ tab: tab.id, terminal: agent.terminal, name: tab.name });
        }
      }
      this.keepPins(space); // pinned tabs first; any other order is the user's (or bin/tab-order.py's)
    }
    if (this.dupTitles?.size) {
      const ids = new Set(open.flatMap((s) => s.tabs.map((t) => t.id)));
      for (const id of this.dupTitles.keys()) if (!ids.has(id)) this.dupTitles.delete(id);
    }
    this.collectTitles(pending);
    this.keepSpaceOrder();
    this.repin();
    this.adoptOrder();
    this.adoptPlans();
    this.adoptSpacePriorities();
    const kept = pruned(open);
    if (kept) setShared(PINS, kept);
  }

  collectTitles(pending) {
    if (this.collecting || !pending.length) return;
    const offset = this.collectOffset % pending.length;
    const batch = [...pending.slice(offset), ...pending.slice(0, offset)].slice(0, 4);
    this.collectOffset = offset + batch.length;
    this.collecting = true;
    const given = new Set(); // titles named in this batch: spaces() shows a rename only after the next data change
    exec("/usr/bin/python3", ["-B", `${HERDR_DIR}/bin/prompt-title.py`, "--collect", ...batch.map((p) => p.terminal)])
      .then(async (result) => {
        if (result.code !== 0) return;
        const records = JSON.parse(result.stdout || "{}");
        await Promise.all(batch.map(async (request) => {
          const record = records[request.terminal];
          if (!record?.title || !record.session || record.terminal !== request.terminal) return;
          const checked = await exec("hc", ["get", request.terminal, "--json"]);
          if (checked.code !== 0) return;
          const value = JSON.parse(checked.stdout || "{}");
          const terminal = value.terminal || value;
          if (terminal.state !== "live" || terminal.created_ms !== record.created_ms ||
              terminal.foreground?.pid !== record.pid || terminal.status?.app !== record.app) return;
          const space = spaces().find((s) => !s.machine && s.tabs.some((t) => t.id === request.tab));
          const tab = space?.tabs.find((t) => t.id === request.tab);
          const pane = panes().find((p) => p.tab === request.tab && p.terminal === request.terminal);
          if (!tab || !pane || tab.name !== request.name || record.app !== pane.app || !genericTab(tab, pane)) return;
          const name = nameFor(pane, record);
          const key = `${space.id} ${titleOf(name)}`;
          if (name && (given.has(key) || titleTaken(space, tab.id, name, panes()))) {
            console.log(`tab-namer: ${space.name} / ${tab.index}: "${name}" duplicates an agent tab title; left as "${tab.name}"`);
            (this.dupTitles ??= new Map()).set(tab.id, { name: tab.name, title: name });
            return;
          }
          if (!name) return;
          given.add(key);
          this.rename("tab.rename", tab.id, name, `${space.name} / ${tab.index}`);
        }));
      })
      .catch((error) => console.log(`tab-namer: prompt collection failed: ${error}`))
      .finally(() => { this.collecting = false; });
  }

  // Quiet open: every request file in data/tab-namer/quiet ({id, command, args}) is run with the focus put back in the
  // same UI turn (Herdr draws only the end state, so the new space / tab does not flash).
  async quiet() {
    const dir = `${dataDir()}/quiet`;
    for (const name of await namesIn(dir)) {
      if (!/^[\w-]+\.json$/.test(name)) continue;
      const path = `${dir}/${name}`;
      let req = null;
      try { req = JSON.parse((await readTextFile(path)) ?? "null"); } catch { req = null; }
      removeFile(path);
      if (!req?.id || !QUIET_COMMANDS.has(req.command)) continue;
      const out = `${dir}/${req.id}.out.json`;
      const before = quietIds(), focus = focused();
      try {
        run(req.command, req.args ?? {});
      } catch (e) {
        writeTextFile(out, JSON.stringify({ error: String(e?.message ?? e) }), null).catch(() => {});
        continue;
      }
      quietRestore(focus, true);
      this.quietOpen.push({ id: req.id, before, focus, until: Date.now() + 1500, out, sent: false });
      this.quietWatch();
    }
  }

  // Each tick while a quiet open is watched: put the focus back when it went to a NEW space / tab / pane (a place the
  // user picked that existed before is left alone), and answer with the new ids once they show.
  quietWatch() {
    const now = Date.now(), ids = quietIds(), f = focused();
    for (const q of this.quietOpen) {
      const made = {
        space: [...ids.spaces].find((id) => !q.before.spaces.has(id)) ?? null,
        tab: [...ids.tabs].find((id) => !q.before.tabs.has(id)) ?? null,
        pane: [...ids.panes.keys()].find((id) => !q.before.panes.has(id)) ?? null,
      };
      made.terminal = made.pane ? ids.panes.get(made.pane) ?? null : null;
      if (f && q.focus && ((made.space && f.space === made.space) || (made.tab && f.tab === made.tab) || (made.pane && f.pane === made.pane))) quietRestore(q.focus);
      if (!q.sent && (made.space || made.tab || made.pane || now >= q.until)) {
        q.sent = true;
        const body = Object.fromEntries(Object.entries(made).filter(([, v]) => v));
        writeTextFile(q.out, JSON.stringify({ ok: true, ...body }), null).catch(() => {});
      }
    }
    this.quietOpen = this.quietOpen.filter((q) => now < q.until);
  }

  // Stall probe: writes nothing (starts no process) while the UI thread keeps up. Log:
  // ~/.config/herdr-app/data/lag/lag.log, "<ISO time> late=<ms> focus=<terminal> working=<n>"; kept under 1 MB (lag.log.1).
  probe() {
    if (this.quietOpen.length) this.quietWatch();
    const now = Date.now(), late = now - this.tickAt - LAG_TICK_MS;
    this.tickAt = now;
    // A window that is not shown (sleeping display, minimized, covered, another Space) gets slow timers: no stall.
    // The first tick after it shows again is still measured from a slow one, so it is dropped too.
    const hidden = late >= LOAD_TICK_MS && window()?.visible === false, skip = hidden || this.lagHidden;
    this.lagHidden = hidden;
    if (skip) { this.load = null; this.endLateRun(); return; }
    if (late >= LAG_MIN_MS) this.lateTick(late);
    else if (this.lateRun && ++this.lateRun.onTime === ON_TIME_TICKS) this.endLateRun();
    if (!(this.lateRun?.ticks >= SLOW_TICKS)) this.loadTick(now, late);
  }

  // A run of late ticks: one on-time tick does not end it, two do. macOS can also slow the timers of a window that still
  // counts as shown (a sleeping display): then almost every tick comes late, which no stall does. So a run of SLOW_TICKS
  // or more is one "slow held=<ms> ticks=<n> max=<ms>" line at its end, in place of its stall and load lines. The lines
  // of a shorter run keep their own times and go to the file together, by one process.
  lateTick(late) {
    const run = this.lateRun ??= { held: 0, ticks: 0, max: 0, onTime: 0, lines: [] };
    run.held += late;
    run.ticks++;
    run.max = Math.max(run.max, late);
    run.onTime = 0;
    if (run.ticks < SLOW_TICKS) this.lagLine(`late=${late}`);
    else if (run.ticks === SLOW_TICKS) { run.lines = []; this.load = null; }
  }

  endLateRun() {
    const run = this.lateRun;
    if (!run) return;
    if (run.ticks >= SLOW_TICKS) this.lagLine(`slow held=${run.held} ticks=${run.ticks} max=${run.max}`);
    this.lateRun = null;
    this.writeLag(run.lines);
  }

  // Sustained load: the lateness of the ticks that came 20 ms or more late in one 10 s span, summed (ticks less than
  // 20 ms late add up to about 420 ms a span even under a light load, so they do not count). One
  // "load held=<ms> ticks=<n> max=<ms>" line when the sum is 500 ms or more (ticks = those late ticks).
  loadTick(now, late) {
    const load = this.load ??= { at: now, held: 0, ticks: 0, max: 0 };
    if (late >= LOAD_TICK_MS) { load.held += late; load.ticks++; }
    if (late > load.max) load.max = late;
    if (now - load.at < LOAD_SPAN_MS) return;
    this.load = null;
    if (load.held >= LOAD_MIN_MS) this.lagLine(`load held=${load.held} ticks=${load.ticks} max=${load.max}`);
  }

  // One lag.log line: "<ISO time> <what> focus=<terminal> working=<n> panel=<shown panel>". Cmd+Shift+M (freeze-mark)
  // writes "mark" right after a typing freeze; bin/delivery-log.py --marks lines marks up with stalls, load and slow
  // lines and hc deliveries. During a run of late ticks the line waits for its end (endLateRun).
  lagLine(what) {
    let line = `${new Date().toISOString()} ${what}`;
    try { line += ` focus=${focused()?.terminal ?? "-"} working=${agents().filter((a) => a.status === "working").length}`; } catch { /* keep the time */ }
    line += ` panel=${shownPanel()}`;
    if (this.lateRun) this.lateRun.lines.push(line);
    else this.writeLag([line]);
  }

  // Written at once, with the lines that wait.
  freezeMark() {
    this.lagLine("mark");
    this.endLateRun();
  }

  writeLag(lines) {
    exec("sh", ["-c", LAG_WRITE, "sh", lines.join("\n"), `${home()}/.config/herdr-app/data/lag`]).catch(() => {});
  }

  // Every 30 s: save the session (spaces, tabs, agents and their sessions, app terminals) for bin/restore.sh.
  // One run at a time; the script itself skips while a shutdown snapshot is frozen.
  // starting: the first one of an app start that counts; the script waits until the window is ready (25 s at most).
  autosave(starting = false) {
    if (!HERDR_DIR) return;
    this.single("autosave", async () => {
      const r = await this.script("autosave failed", `${HERDR_DIR}/bin/snapshot.sh`, ["--reason", "auto", ...(starting ? ["--starting"] : [])], { timeout: starting ? 60000 : 30000 });
      // Only a save that saw the window (saved / unchanged / frozen) counts; busy / skip / held wait for the next one.
      // While frozen the script decides: a shutdown's freeze is left alone, one left by a dead restore is not.
      if (this.autoRestoreDone || !/^(saved|unchanged|frozen)\b/.test((r?.stdout || "").trim())) return;
      this.autoRestoreDone = true;
      this.autoRestore();
    });
  }

  // Once per app start, after the first autosave: bin/restore.sh --auto restores the agents and apps latest.json marks
  // lost (reboot, herdr-core loss); it exits at once when nothing is lost, a shutdown froze it or a restore runs.
  // Output: .session/restore-auto.log; one macOS notification at the end. Started detached: a restore can take
  // ~25 min and exec ends a program after its timeout (10 min at most).
  autoRestore() {
    if (checking()) return;
    this.script("auto restore not started", "/bin/sh", ["-c", 'nohup "$0/bin/restore.sh" --auto >/dev/null 2>&1 &', HERDR_DIR]);
  }

  // Once per app start, on the first 30 s tick after a save that counts: sweep leaves a record younger than 30 s alone
  // (closed.py STALE_PENDING) and needs herdr-core to answer.
  sweepOnce() {
    if (this.swept || !this.autoRestoreDone) return;
    this.swept = true;
    this.closed("sweep");
  }

  // _herdr/bin/closed.py, detached: "reopen" (Cmd+Shift+T; result in .session/closed/last.log) or "sweep" (once per app
  // start: parked terminals a crashed close record left running end).
  closed(what) {
    if (checking() || !HERDR_DIR) return;
    this.script(`closed.py ${what} not started`, "/bin/sh", ["-c", 'nohup python3 -B "$1" "$2" >/dev/null 2>&1 &', "sh", `${HERDR_DIR}/bin/closed.py`, what]);
  }

  // Every 30 s: resume agents that lost their connection (bin/agent-watchdog.py); one run at a time (a Codex
  // restart takes up to ~1 min). Each row it prints is one toast (dropped by quiet-toast).
  watchdog() {
    if (!HERDR_DIR) return;
    this.single("watchdog", async () => {
      const r = await this.script("watchdog failed", `${HERDR_DIR}/bin/agent-watchdog.py`, ["--json"]);
      let rows = [];
      try { rows = JSON.parse(r?.stdout || "[]"); } catch { return; }
      for (const row of rows) {
        notify({
          title: row.ok ? "Agent reconnected" : "Agent lost its connection",
          body: `${row.where}: ${row.note}`,
          level: row.ok ? "success" : "warning",
        });
      }
    });
  }

  // bin/restore.sh hands the saved space order back in data/tab-namer/space-order.json = { "names": [...] } (SPACE ORDER,
  // tab-pins.js): used only when the shared order is empty (a fresh install or a reset shared.json), then the file is dropped.
  adoptOrder() {
    this.handedBack("space-order.json", (want) => {
      const next = adoptSpaceOrder(want.names);
      if (next) setShared(SPACE_ORDER, next);
      return `space order ${next ? `taken from the restore (${next.length})` : "kept"}`;
    });
  }

  // bin/restore.sh asks for pins in data/tab-namer/repin.json = { "<tab id>": "<space id>" } (new ids of the
  // tabs that were pinned): add them to the shared pins, then drop the file.
  repin() {
    this.handedBack("repin.json", (want) => {
      const ids = new Set(spaces().flatMap((s) => s.tabs.map((c) => c.id)));
      const add = Object.fromEntries(Object.entries(want).filter(([id]) => ids.has(id)));
      if (Object.keys(add).length) setShared(PINS, { ...pins(), ...add });
      return `re-pinned ${Object.keys(add).length} tab(s) after a restore`;
    });
  }

  handedBack(file, take) {
    return this.single(file, async () => {
      const path = `${dataDir()}/${file}`;
      const text = await readTextFile(path).catch(() => null);
      if (!text) return;
      let want = {};
      try { want = JSON.parse(text) || {}; } catch { want = {}; }
      console.log(`tab-namer: ${take(want)}`);
      await removeFile(path);
    });
  }

  requests(kind, pattern, take) {
    return this.single(`${kind} requests`, async () => {
      const dir = `${dataDir()}/${kind}`;
      const names = (await namesIn(dir)).filter((n) => pattern.test(n));
      if (!names.length) return;
      const [done, waiting] = await take(names, dir);
      const remove = (list) => Promise.all(list.map((n) => removeFile(`${dir}/${n}`)));
      await remove(done);
      if (!waiting.length) return;
      const old = (await exec("find", [dir, "-type", "f", "-mmin", "+1", "-exec", "basename", "{}", ";"])).stdout.split("\n");
      await remove(waiting.filter((n) => old.includes(n)));
    });
  }

  // PLANS ON BY DEFAULT (AGENTS.md, AUTO-APPROVE PLANS): bin/session.py plans-on (the user asked to turn a terminal's
  // auto-approve back on) leaves a file per terminal in data/tab-namer/plans-on; drop those addresses from shared
  // herdr-plans.off, as the pane header button does (the next alert tick's backOn then approves a plan that waits).
  // Each file is used once: removed right after its drop (so a later button click or plans-off is never undone), at once
  // when a plans-off request for the same terminal is pending (the newer request; session.py removes the other file
  // when it writes one), and after a minute when its terminal is not live. Runs after adoptPlansOff (adoptPlans).
  adoptPlansOn() {
    return this.requests("plans-on", PLAN_OFF_ADDRESS, async (want) => {
      const alive = liveAddresses(listedTerminals());
      if (!alive.size) return [[], []];
      const offWanted = await namesIn(`${dataDir()}/plans-off`);
      const off = plansOff();
      const drop = want.filter((a) => alive.has(a) && !offWanted.includes(a) && off.has(a));
      if (drop.length) {
        setShared(AUTO_PLANS_OFF, [...off].filter((a) => !drop.includes(a)));
        console.log(`tab-namer: auto-approve plans back on for ${drop.join(", ")}`);
      }
      return [want.filter((a) => alive.has(a) || offWanted.includes(a)), want.filter((a) => !alive.has(a))];
    });
  }

  // SPACE PRIORITIES from a script: bin/space-priority.py set leaves one file per space in
  // data/tab-namer/space-priority/<space id> (`1` ... `5` or `none`); apply it as the right-click menu does
  // (setSpacePriority), then remove the file. A file whose space is not open is dropped after a minute.
  adoptSpacePriorities() {
    return this.requests("space-priority", /^[\w-]+$/, async (names, dir) => {
      const read = async (id) => ((await readTextFile(`${dir}/${id}`)) ?? "").trim().toLowerCase();
      const all = spaces().filter((s) => !s.machine);
      const seen = new Map(); // id -> the text applied: a newer request written meanwhile is kept for the next scan
      for (const id of names) {
        const space = all.find((s) => s.id === id);
        if (!space) continue;
        let text = "";
        try { text = await read(id); } catch { continue; }
        seen.set(id, text);
        const p = /^[1-5]$/.test(text) ? Number(text) : text === "none" ? null : undefined;
        if (p === undefined) continue;
        setSpacePriority(space, p, spaces());
        console.log(`tab-namer: space ${space.name} priority ${p ? `P${p}` : "cleared"} (space-priority.py)`);
      }
      const done = [];
      for (const [id, text] of seen) if ((await read(id).catch(() => text)) === text) done.push(id);
      return [done, names.filter((id) => !seen.has(id))];
    });
  }

  // The two request kinds, one after the other, so their reads and writes never interleave.
  adoptPlans() {
    return this.single("plans", async () => {
      await this.adoptPlansOff();
      await this.adoptPlansOn();
    });
  }

  // REVIEW THE PLAN FIRST: bin/session.py plans-off (an Orchestrator's spawn with a plan the user reviews) asks for
  // auto-approve off with a file per terminal in data/tab-namer/plans-off; add those addresses to shared
  // herdr-plans.off (the pane header button then shows off). A file goes only once shared.json holds its address
  // (agent-notify.py reads the file until then, so no plan slips through) or its terminal is gone.
  adoptPlansOff() {
    return this.requests("plans-off", PLAN_OFF_ADDRESS, async (want) => {
      // Only terminals the app lists already: one adopted earlier would be pruned again (prunePlansOff) and its
      // file dropped. A request waits until its terminal shows; one older than a minute whose terminal never showed
      // (or is gone) is dropped.
      const alive = liveAddresses(listedTerminals());
      if (!alive.size) return [[], []];
      const ready = want.filter((a) => alive.has(a));
      const off = plansOff();
      const add = ready.filter((a) => !off.has(a));
      if (add.length) {
        setShared(AUTO_PLANS_OFF, [...off, ...add]);
        console.log(`tab-namer: auto-approve plans off for ${add.join(", ")} (review the plan first)`);
      }
      let saved = new Set();
      try { saved = planOffSet(JSON.parse((await readTextFile(`${home()}/.config/herdr-app/shared.json`)) ?? "{}")?.[AUTO_PLANS_OFF]); } catch { /* not written yet */ }
      return [ready.filter((a) => saved.has(a)), want.filter((a) => !alive.has(a))];
    });
  }

  // Pinned tabs first: move them back when something else moved them (asked once per order).
  keepPins(space) {
    const moves = order(space);
    const want = moves.map((m) => m.id).join(",");
    if (!moves.length) { delete this.moved[space.id]; return; }
    if (this.moved[space.id] === want) return;
    this.moved[space.id] = want;
    try {
      for (const m of moves) run("tab.move", m);
      console.log(`tab-namer: ${space.name}: pinned tabs moved first`);
    } catch (e) {
      console.log(`tab-namer: pinned order failed in ${space.name}: ${e}`);
    }
  }

  // Spaces list order: the pinned spaces first (above the Spaces list divider; SPACE PINS, tab-pins.js),
  // then the P1 ... P5 spaces and last the ones with no priority (SPACE PRIORITIES, tab-pins.js); inside each group below
  // the pin divider the latest loading stop first (SPACE ACTIVITY ORDER, tab-pins.js), then (and in the pinned group) the
  // dragged order (SPACE ORDER, tab-pins.js), then the spaces with no saved place,
  // alphabetical by name as a tie-break, with "_" before everything else ("_x", "[a1] ...") and numbers in numeric
  // order ("[prj2]" before "[prj10]").
  // Herdr's localeCompare compares character codes ("[" < "_"), hence the name key. Asked once per wanted order, so a
  // move Herdr refuses is not retried every scan.
  keepSpaceOrder() {
    const all = spaces();
    const respaced = respacePins(all);
    if (respaced) setShared(SPACE_PINS, respaced);
    const reprioritized = respacePriorities(all); // SPACE PRIORITIES
    if (reprioritized) setShared(SPACE_PRIORITY, reprioritized);
    const prio = spacePriorities(all);
    const reactivated = respaceActivity(all); // SPACE ACTIVITY ORDER
    if (reactivated) setShared(SPACE_ACTIVITY, reactivated);
    const stopAt = spaceActivity(all);
    let loading;
    try {
      const working = agents().filter((a) => a.status === "working" && ALERT_APPS.has(a.app));
      loading = loadingSpaces(working, working.length ? listedAliases() : undefined);
    } catch { loading = new Map(); }
    const reordered = respaceOrder(all);
    if (reordered) setShared(SPACE_ORDER, reordered);
    const pinned = spacePins(all);
    const ranks = spaceRanks(all, reordered ?? undefined);
    const name = (s) => lower(s.name ?? "").replace(/_/g, "\u0001").replace(/\d+/g, (d) => d.padStart(8, "0"));
    const keyOf = new Map(all.map((s) => {
      const group = spaceGroup(s, pinned, prio);
      // Below the pin divider (SPACE ACTIVITY ORDER): the spaces loading now first (latest start first), then the latest
      // loading stop first, then the rest; the pinned group keeps its drag order.
      const load = group > 0 && !s.machine && loading.has(s.id); // local spaces only
      const at = group === 0 ? 0 : load ? loading.get(s.id) : stopAt.get(s.id) ?? 0;
      const tier = group === 0 ? 2 : load ? 0 : at ? 1 : 2;
      return [s.id, [group, tier, -at, ranks.has(s.id) ? 0 : 1, ranks.get(s.id) ?? 0, name(s)]];
    }));
    const cmp = (a, b) => {
      const x = keyOf.get(a.id), y = keyOf.get(b.id);
      for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
      return a.index - b.index;
    };
    const want = [...all].sort(cmp);
    const now = all.map((s) => s.id).join(",");
    const wanted = want.map((s) => s.id).join(",");
    if (now === wanted) { this.spaceOrder = ""; return; }
    if (this.spaceOrder === wanted) return;
    this.spaceOrder = wanted;
    try {
      want.forEach((s, i) => { if (spaces()[i]?.id !== s.id) run("space.move", { id: s.id, index: i + 1 }); });
      console.log("tab-namer: spaces put in their saved order");
    } catch (e) {
      console.log(`tab-namer: space order failed: ${e}`);
    }
  }

  // Ask Herdr once per name (the rename shows up on the next data change).
  rename(command, id, name, label) {
    if (this.asked[id] === name) return;
    try {
      run(command, { id, name });
      this.asked[id] = name;
      console.log(`tab-namer: ${label} -> ${name}`);
    } catch (e) {
      console.log(`tab-namer: ${command} failed for ${id}: ${e}`);
    }
  }

  render() {
    return div().size_full().bg(theme().chrome);
  }
}
