// Modified from Herdr's `tabs` mod (Apache-2.0); see NOTICE.
// herdr-tabs: clone of Herdr's shipped "tabs" (the tab bar) with pinned tabs (_herdr):
// a pinned tab stays first in its space, shows a pin in place of the close X (click: unpin),
// drags keep it in its group, and closing it asks first. Right-click opens this mod's own tab menu
// (Rename, Pin / Unpin, New tab, Close). Pin state and helpers: ./tab-pins.js (shared with tab-namer).
// Resting the pointer on a tab opens the terminal hover card of its terminal below it (./hover-summary.js).
// Source: _herdr/herdr-mods/herdr-tabs, installed by bin/tab-namer-install.sh. Re-clone (mod.clone {name: "tabs"}) if the shipped tabs mod changes.
import { View, div, svg, image } from "gpui-kit";
import { terminalIcon, isOrchestratorTerminal, questionOwners, displayProgram, isAgentPane, isOverseer, overseerTerminal, overseerWorks, notesIcon, notesName, workFocus, keepWorkPane } from "./terminal-icon.js";
import { h_flex, v_flex } from "gpui-base";
import { spinner, SpinPool, beginSpinners } from "./spinner.js"; // _herdr: stepped spinner views (spinner.js)
import { spaces, panes, run, exec, openOverlay, closeOverlay, props, keys, theme, window, shared, setShared, layout, settings, focused, nextCommand } from "herdr";
import { isPinned, setPin, closeTab, clampIndex, isShownTab } from "./tab-pins.js";
import { HoverSummaries, AGENT_INFO, sidebarSnapshot, orchestratorsOf, openOrchestratorShortcut, rowActions, rowActionItems, rowOrc } from "./hover-summary.js";
import { FollowScroll } from "./follow-scroll.js";
import { agentNameBadge, cardBadges } from "./agent-rows.js"; // _herdr: AGENT NAME BADGE, CARD AGENT BADGES
import { panelOnDemand, isCompact, isPhone, region, setRegion, openPanel, selectPanel, closePanel, fit, fitDialog, responsiveCommand, toggleSidebar, panelShows, viewOf, setView, askFocus } from "./responsive.js"; // _herdr: RESPONSIVE MODES, PANEL VIEWS
import { toggleQuestions, questionsOpen } from "./questions.js"; // _herdr: QUESTIONS FEED (the Questions button)
import { FeedbackReader, toggleFeedbacks, feedbackItems, FEEDBACKS_OPEN, FEEDBACK_CARDS, FEEDBACK_DRAFTS } from "./feedbacks.js"; // _herdr: ORCHESTRATOR FEEDBACKS
import { hasOrchestrator, refreshSettings } from "./settings.js"; // _herdr: ORCHESTRATOR FEEDBACKS show only with an Orchestrator folder
import { openReviewWithChat, orphanChats, pruneChats } from "./review-chat.js"; // _herdr: REVIEW CHAT
import { spaceIcon } from "./space-icon.js"; // _herdr: SPACE LOGO
import { NOTES_DIALOG, TERMINAL_KEYS, openNotesDialog, closeNotesDialog, syncNotesPanel } from "./notes-view.js"; // _herdr: NOTES VIEW
const APP = "herdr-tabs.app";
const QUESTIONS = "herdr-questions.open"; // questions.js OPEN (no `as` alias: check-tabs.cjs concatenates the sources): { overlay, seen }

// _herdr: REVIEW DIALOG (git-graph review.js, same names): its open flag { overlay, space, seen } (refreshed every 15 s,
// fresh for 45 s) and the steps forwarded to it.
const REVIEW = "git-graph.review", REVIEW_STEP = "git-graph.review-step", REVIEW_PUSH = "git-graph.review-push", REVIEW_FRESH_MS = 45000;
const reviewOpen = (flag, now = Date.now()) => (flag && typeof flag.seen === "number" && now - flag.seen < REVIEW_FRESH_MS ? flag : null);
const PICKER_MODE = "herdr-picker.mode"; // herdr-picker MODE: Cmd+Shift+P opens it in actions mode
// _herdr: REVIEW BUTTON: the focused terminal's cwd is checked for a git work tree at most
// every 30 s (GIT TERMINAL ONLY, as Cmd+Shift+R).
const GIT_RECHECK_MS = 30000;
async function inGitRepo(cwd) {
  if (!cwd) return false;
  try {
    const r = await exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd });
    return r?.code === 0 && String(r.stdout ?? "").trim() === "true";
  } catch { return false; }
}
// _herdr: PANEL VIEWS (spec: herdr-dev panels.md): Notes, Review, Questions and Feedbacks show
// contained (their side panel child) or expanded (their dialog), in the view used last (responsive.js viewOf). This
// copy runs every switch: commands toggle-<item> (the buttons; Cmd+Shift+R / E / F), show-<item> (the
// Cmd+Shift+P actions: open, never close), expand-<item> / collapse-<item> (the items' own header buttons).
const VIEW_COMMAND = /^(toggle|show|expand|collapse)-(notes|review|questions|feedbacks)$/;
const REVIEW_PANEL = "git-graph.review-panel"; // the contained Review's { space, focus, busy } (review.js, written on a change)

// _herdr: SPACE LOGO: the space colors of the Spaces list (herdr-spaces MARK, shared `space.colors`, default ansi6), for
// the letter avatar of a space with no favicon.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const spaceColor = (t, s) => {
  const c = (shared("space.colors") ?? {})[s?.id] ?? "ansi6";
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
};

// _herdr: the key bound to an action, for the menu hints.
const shortcut = (action) => keys().find((b) => b.section === "global" && b.action === action)?.keys ?? "";
// PANEL BUTTONS: a key in a button's tooltip: "cmd-shift-e" as ⇧⌘E on macOS, elsewhere (or a key with a name) as written.
const GLYPHS = { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘" };
function keyHint(combo) {
  const held = combo.split("-"), key = held.pop();
  if (window()?.platform !== "macos" || key.length !== 1 || held.some((m) => !GLYPHS[m])) return combo;
  return Object.keys(GLYPHS).filter((m) => held.includes(m)).map((m) => GLYPHS[m]).join("") + key.toUpperCase();
}


function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.pinHover = null;
    this.aliasHover = null;
    this.summaries = new HoverSummaries({ badges: cardBadges }); // _herdr: the terminal hover card, on each tab
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    this.panelPrev = {}; // _herdr: PANEL VIEWS: space id -> the panel shown before its current one (leaving an item goes back there)
    this.gitCwd = new Map(); // _herdr: REVIEW BUTTON: cwd -> { git, at } (pending: git null)
    // _herdr: removed panels (Diff "changes", Git "graph") are remembered as PR.
    if (Object.values(this.panels).some((p) => p === "changes" || p === "graph")) {
      this.panels = Object.fromEntries(Object.entries(this.panels).map(([space, panel]) => [space, panel === "changes" || panel === "graph" ? "pr" : panel]));
      localStorage.setItem("panels", JSON.stringify(this.panels));
    }
    if (props()?.tabMenu) {
      // _herdr: RIGHT-CLICK ACTIONS: the hover card's actions of the tab's (or Spaces terminal
      // row's) terminal, read once when the menu opens (hover-summary.js rowActions).
      // A full menu shows "…" until they are read (at most 400 ms), then its list once: a later answer is dropped, so no
      // item moves under the pointer. An actions-only menu waits for them.
      const { term, space, context, actionsOnly } = props().tabMenu;
      this.actions = term ? null : []; // null: still reading ("…")
      if (term) cx.spawn(async (cx) => {
        const found = rowActionItems(await rowActions(`agent:${term}`, space, context ?? {}).catch(() => null));
        if (this.actions !== null && !actionsOnly) return;
        this.actions = found;
        cx.notify();
      });
      if (term && !actionsOnly) cx.timer?.after?.(400, (cx) => { // too slow: the Orchestrator item alone (no reads)
        if (this.actions === null) { this.actions = rowActionItems({ orc: rowOrc(`agent:${term}`, space) }); cx?.notify?.(); }
      });
      return;
    }
    this.spin = new SpinPool(cx); // _herdr: stepped spinners
    this.follow = new FollowScroll();
    this.alias = props()?.panelMenu ? null : shared("herdr-tabs.alias") ?? null;
    if (!this.alias) this.dismissAlias();
    this.dropEarlierRun(cx);
    this.checkGit(cx); // _herdr: REVIEW BUTTON: at once, then every second (cached 30 s per cwd)
    cx.timer?.every?.(1000, (cx) => this.checkGit(cx));
    // _herdr: REVIEW CHAT: a chat whose space is gone (closed, its task finished) ends; one bin/review-chat.py prune run,
    // only when such a chat is live (in memory: terminals() and spaces()).
    cx.timer?.every?.(30000, () => {
      if (this.pruning || !orphanChats(new Set(spaces().map((s) => s.id)))) return;
      this.pruning = true;
      pruneChats().finally(() => { this.pruning = false; });
    });
    if (!props()?.panelMenu) { // _herdr: ORCHESTRATOR FEEDBACKS: this always-shown copy reads the cards for every mod
      this.feedbackReader = new FeedbackReader();
      this.feedbackReader.start(cx);
      // _herdr: CARD AGENT BADGES: no values of an earlier run; herdr-spaces' next poll writes them again.
      if (shared(AGENT_INFO)) setShared(AGENT_INFO, null);
    }
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (responsiveCommand(command)) continue; // _herdr: RESPONSIVE MODES "responsive-<region | mode>"
        if (command === "open-alias") {
          const request = shared("herdr-tabs.open-alias");
          setShared("herdr-tabs.open-alias", null);
          const current = request && orchestratorsOf(request.space).find((c) => c.id === request.id && c.terminal === request.terminal);
          if (current) {
            this.dismissAlias();
            run("pane.focus", { pane: current.pane });
          }
        }
        // _herdr: the Spaces list's alias row (SPACE TERMINAL ROWS): show the alias in its task space, as a click on the
        // alias tab body does (its space is selected first), never the Orchestrator's original space.
        if (command === "show-alias") {
          const request = shared("herdr-tabs.show-alias");
          setShared("herdr-tabs.show-alias", null);
          const current = request && orchestratorsOf(request.space).find((c) => c.id === request.id && c.terminal === request.terminal);
          if (current) {
            if (!spaces().some((s) => s.id === request.space && s.active)) run("space.select", { id: request.space });
            this.selectAlias(current, request.space);
          }
        }
        if (command === "dismiss-alias") this.dismissAlias(true);
        const view = VIEW_COMMAND.exec(command);
        if (view) this.viewCommand(view[1], view[2]);
        if (command === "show-overseer") this.showOverseer();
        if (command === "toggle-overseer") this.toggleOverseer();
        if (command === "close-notes" && this.notesDialog()) this.closeDialog("notes"); // the Notes dialog's Esc / outside press: never opens
        // _herdr: Cmd+1..9 (keys herdr-tabs.tab-1..9): the strip item at that place (aliases, then tabs).
        const index = /^tab-(\d+)$/.exec(command)?.[1];
        if (index) this.selectItem(Number(index) - 1);
        if (command === "history-next" || command === "history-prev") {
          this.dismissAlias(true);
          run(command === "history-next" ? "tab-namer.last-tab" : "tab-namer.prev-tab");
        }
        if (command === "next" || command === "prev") {
          // _herdr: REVIEW DIALOG: Cmd+Opt+Left / Right switch the open Review dialog's projects, not the strip under it.
          if (this.reviewKeys()) setShared(REVIEW_STEP, { dir: command === "next" ? 1 : -1, at: Date.now() });
          else this.step(command === "next" ? 1 : -1);
        }
        if (command === "palette") {
          // _herdr: REVIEW DIALOG: Cmd+Shift+P presses the open Review dialog's Push (its shown tab; review.js polls it),
          // else the ACTIONS picker (herdr-picker in actions mode; Herdr's own command palette is its "Command palette"
          // action). Here, not in tab-namer: the tab bar shows in the terminal and panel regions.
          if (this.reviewKeys()) setShared(REVIEW_PUSH, { at: Date.now() });
          else {
            setShared(PICKER_MODE, { mode: "actions", at: Date.now() });
            run("mod.open", { name: "herdr-picker" });
          }
        }
        cx.notify();
      }
    });
  }

  dropEarlierRun(cx) {
    const alias = this.alias, dialog = shared(NOTES_DIALOG);
    cx.spawn(async () => {
      const result = await exec("sh", ["-c", "echo $PPID"]).catch(() => null);
      const app = result?.stdout?.trim();
      if (app && shared(APP) === app) return;
      if (app) setShared(APP, app);
      if (alias && this.alias === alias) this.dismissAlias();
      if (dialog && shared(NOTES_DIALOG)?.overlay === dialog.overlay) setShared(NOTES_DIALOG, null); // PANEL VIEWS: a Notes dialog of an earlier run is gone
    });
  }

  dismissAlias(focus = false) {
    const previous = this.alias;
    this.alias = null;
    const root = JSON.parse(JSON.stringify(layout()));
    const main = find(root, "main");
    if (main?.type === "stack" && main.children.some((c) => c.id === "orchestrator-view")) {
      main.children = main.children.filter((c) => c.id !== "orchestrator-view");
      main.active = "task-view";
      run("layout.set", { layout: root });
    }
    if (shared("herdr-tabs.alias")) setShared("herdr-tabs.alias", null);
    if (focus && previous && spaces().some((s) => s.id === previous.space && s.active)) {
      run("tab.select", { id: previous.returnTab });
    }
  }

  // _herdr: REVIEW BUTTON: read whether the focused terminal sits in a git repo, when unknown or older than 30 s.
  checkGit(cx) {
    keepWorkPane();
    const cwd = workFocus()?.cwd;
    // Focus moved to another pane (also within the same tab): redraw, so the button shows that cwd's cached answer.
    if (cwd !== this.gitFocus) { this.gitFocus = cwd; cx?.notify?.(); }
    if (!cwd) return;
    const known = this.gitCwd.get(cwd);
    if (known && (known.git === null || Date.now() - known.at < GIT_RECHECK_MS)) return;
    this.gitCwd.set(cwd, { git: known?.git ?? null, at: Date.now(), pending: true });
    cx.spawn(async (cx) => {
      const git = await inGitRepo(cwd);
      this.gitCwd.set(cwd, { git, at: Date.now() });
      if (this.gitCwd.size > 64) this.gitCwd.delete(this.gitCwd.keys().next().value);
      cx.notify();
    });
  }

  // _herdr: REVIEW BUTTON: true when the focused terminal of a shown local space is known to sit in a git repo.
  reviewReady() {
    const space = spaces().find((s) => s.active);
    const cwd = workFocus()?.cwd;
    return Boolean(space && !space.machine && cwd && this.gitCwd.get(cwd)?.git);
  }

  // _herdr: REVIEW DIALOG / PANEL VIEWS: Cmd+Opt+Left / Right and Cmd+Shift+P go to the Review: its open dialog, or its
  // contained view while that has the keyboard (review.js writes REVIEW_PANEL.focus).
  reviewKeys() {
    return Boolean(reviewOpen(shared(REVIEW)) || (shared(REVIEW_PANEL)?.focus && panelShows("review")));
  }

  // _herdr: PANEL VIEWS. The item's dialog is open.
  itemOpen(item) {
    if (item === "review") return Boolean(reviewOpen(shared(REVIEW)));
    if (item === "questions") return Boolean(questionsOpen(shared(QUESTIONS)));
    if (item === "feedbacks") return Boolean(questionsOpen(shared(FEEDBACKS_OPEN)));
    return Boolean(this.notesDialog());
  }

  notesDialog() {
    const d = shared(NOTES_DIALOG);
    return d && typeof d === "object" && d.overlay ? d : null;
  }

  viewCommand(kind, item) {
    if (item === "feedbacks" && !hasOrchestrator()) return;
    if (kind === "toggle") this.toggleItem(item);
    else if (kind === "show") {
      // An action that names the item (Cmd+Shift+P, a space row's Review): no git check, never a close.
      if (panelShows(item)) askFocus(item);
      else if (!this.itemOpen(item)) this.toggleItem(item, false);
    } else if (kind === "expand") {
      if (item === "questions" || item === "feedbacks") return; // PANEL VIEWS: they show only contained (a phone: their full-window view)
      // The contained copy handed its state over (VIEW_CARRY) before it ran this. Not while its Push runs (it would stop).
      if (item === "review" && panelShows("review") && shared(REVIEW_PANEL)?.busy) return;
      setView(item, "dialog");
      if (panelShows(item)) this.leavePanel(item);
      if (!this.itemOpen(item)) this.openDialog(item);
    } else if (kind === "collapse") {
      if (!this.canPanel(item) || !this.closeDialog(item)) return; // a Push runs in the Review dialog: it stays
      setView(item, "panel");
      this.showInPanel(item);
    }
  }

  // A button or its key (Cmd+Shift+R / E / F): an open dialog closes, a shown panel item gives the panel back, else the item opens
  // in its view. The Review opens only for a local space whose shown terminal is in a git repo (GIT TERMINAL ONLY).
  // `git` false: the Review opens without the check (an action that names it).
  toggleItem(item, git = true) {
    if (this.itemOpen(item)) { this.closeDialog(item); return; }
    if (panelShows(item)) { this.leavePanel(item); return; }
    const open = () => (viewOf(item) === "dialog" || !this.canPanel(item) ? this.openDialog(item) : this.showInPanel(item));
    if (item === "review" && git) this.withGit(open);
    else open();
  }

  // A button: as toggleItem, except that an item shown in the wide panel stays (PANEL ALWAYS OPEN); outside wide its
  // button hides the panel again.
  pressItem(item) {
    if (!this.itemOpen(item) && panelShows(item)) { if (panelOnDemand()) this.leavePanel(item); return; }
    this.toggleItem(item);
  }

  // GIT TERMINAL ONLY: `then` runs once the focused terminal of the shown local space is known to sit in a git repo.
  withGit(then) {
    const space = spaces().find((s) => s.active), cwd = workFocus()?.cwd;
    if (!space || space.machine || !cwd) return;
    if (this.gitCwd.get(cwd)?.git) { then(); return; }
    if (this.gitChecking) return;
    this.gitChecking = true;
    inGitRepo(cwd).then((git) => {
      this.gitChecking = false;
      this.gitCwd.set(cwd, { git, at: Date.now() });
      if (git && spaces().find((s) => s.active)?.id === space.id) then();
    }, () => { this.gitChecking = false; });
  }

  // The layout holds the item's panel child (a layout from before PANEL VIEWS has none: the dialog opens instead).
  canPanel(item) {
    return (find(layout(), "panel-body")?.children ?? []).some((c) => c.id === item);
  }

  // The item in the side panel (the layout panel in wide mode, the panel overlay in medium and tablet); its copy takes
  // the keyboard (askFocus; the Notes only read the note again: FORMATTED NOTE).
  showInPanel(item) {
    // Another item's modal dialog would cover it: that dialog closes first; one that stays (a Push runs in the Review
    // dialog) keeps this item in its dialog, above it.
    for (const other of ["review", "questions", "feedbacks", "notes"]) {
      if (other !== item && this.itemOpen(other) && !this.closeDialog(other)) { this.openDialog(item); return; }
    }
    openPanel(item);
    askFocus(item);
  }

  // PERMANENT ORCHESTRATOR: a question card's Open and a notification click: the Notes in their view, the keyboard in its
  // terminal.
  showOverseer() {
    const terminal = overseerTerminal();
    if (!terminal) return;
    keepWorkPane();
    if (!this.itemOpen("notes") && !panelShows("notes")) {
      if (viewOf("notes") === "dialog" || !this.canPanel("notes")) this.openDialog("notes");
      else this.showInPanel("notes");
    } else setShared(TERMINAL_KEYS, Date.now()); // the note may hold the keyboard: it gives it back (space-notes)
    run("pane.focus", { terminal });
  }

  // OVERSEER KEY (Cmd+Shift+G): as show-overseer; again, it closes and the shown tab's terminal (or alias) has the keyboard again.
  toggleOverseer() {
    const terminal = overseerTerminal();
    if (terminal && !this.itemOpen("notes") && !panelShows("notes")) { this.showOverseer(); return; }
    const had = terminal && focused()?.terminal === terminal, alias = this.alias?.terminal, pane = workFocus()?.pane;
    this.toggleItem("notes");
    if (had && (alias || pane)) run("pane.focus", alias ? { terminal: alias } : { pane });
  }

  // Leave a contained item: in wide mode the space's panel shown before it comes back (PANEL ALWAYS OPEN), else the panel
  // hides. A contained Review whose Push runs stays in the panel overlay (closing it would stop the push).
  leavePanel(item) {
    if (panelOnDemand()) {
      if (item === "review" && shared(REVIEW_PANEL)?.busy) return;
      closePanel();
      return;
    }
    const space = spaces().find((s) => s.active), body = find(layout(), "panel-body");
    const has = (id) => (body?.children ?? []).some((c) => c.id === id);
    const prev = space ? this.panelPrev[space.id] : null;
    const back = prev && prev !== item && has(prev) ? prev : item !== "pr" && has("pr") ? "pr" : null;
    if (back) selectPanel(back);
  }

  openDialog(item) {
    if (item === "review") this.openReviewDialog();
    else if (item === "questions") {
      if (!questionsOpen(shared(QUESTIONS))) toggleQuestions(this.questionsApi());
    } else if (item === "feedbacks") {
      if (!this.itemOpen(item)) toggleFeedbacks(this.questionsApi());
    } else if (!this.notesDialog()) {
      openNotesDialog();
    }
  }

  questionsApi() {
    return { shared, setShared, openOverlay, closeOverlay, box: isPhone() ? { width: 1, height: 1 } : fitDialog(760) };
  }

  // REVIEW DIALOG: the shown local space's Review with its chat (REVIEW CHAT, review-chat.js); its open flag is written
  // at once (a quick second press closes it).
  openReviewDialog() {
    if (reviewOpen(shared(REVIEW))) return;
    const space = spaces().find((s) => s.active);
    if (!space || space.machine) return;
    openReviewWithChat(space.id);
  }

  // Close the item's dialog; false when it stays (a Push runs in the Review dialog).
  closeDialog(item) {
    if (item === "review") {
      const flag = reviewOpen(shared(REVIEW));
      if (flag?.busy) return false;
      if (flag) { setShared(REVIEW, null); if (flag.overlay) closeOverlay(flag.overlay); }
    } else if (item === "questions") {
      if (questionsOpen(shared(QUESTIONS))) toggleQuestions(this.questionsApi());
    } else if (item === "feedbacks") {
      if (this.itemOpen(item)) toggleFeedbacks(this.questionsApi());
    } else {
      if (this.notesDialog()) closeNotesDialog();
      syncNotesPanel();
    }
    return true;
  }

  // _herdr: QUESTIONS FEED: the Questions button's badge: blocked agent terminals the feed shows: those nobody owns
  // (QUESTION OWNERS, terminal-icon.js), and an adopted agent (its parent is gone) or one with live children in a
  // dialog that is no question; local panes only.
  blockedQuestions(snapshot) {
    const seen = new Set();
    let owners;
    for (const p of snapshot.panes) {
      if (p.status !== "blocked" || !isAgentPane(p) || !p.terminal || p.terminal.includes("/") || seen.has(p.terminal)) continue;
      owners ??= questionOwners(snapshot.terminals, snapshot.panes, snapshot.spaces);
      const record = snapshot.byAddress.get(p.terminal), owner = owners.ownerOf(p.terminal);
      if (!owner || (record?.report?.kind !== "question" && (owner !== record?.parent || snapshot.children.has(p.terminal)))) seen.add(p.terminal);
    }
    // The permanent Orchestrator has no pane: each of its dialogs is for the user.
    for (const t of snapshot.terminals) if (isOverseer(t) && !t.address.includes("/") && t.status === "blocked") seen.add(t.address);
    return seen.size;
  }

  // _herdr: ORCHESTRATOR FEEDBACKS: how many warnings are open (the button's badge).
  openFeedbacks() {
    return feedbackItems(shared(FEEDBACK_CARDS), shared(FEEDBACK_DRAFTS)).length;
  }

  // _herdr: The strip: aliases, then the tabs (Cmd+1..9, Cmd+Option+Left/Right).
  // `drawn`: every tab as the strip draws it (Cmd+1..9), else the unsettled ones (Cmd+Option+Left/Right, as before).
  stripItems(space, drawn = false) {
    return [...orchestratorsOf(space.id).map((c) => ({ ...c, alias: true })), ...space.tabs.filter((c) => drawn || !c.settled)];
  }

  selectItem(index) {
    const space = spaces().find((s) => s.active);
    const item = space && this.stripItems(space, true)[index];
    if (!item) return;
    if (item.alias) this.selectAlias(item);
    else {
      this.dismissAlias();
      run("tab.select", { id: item.id });
    }
  }

  selectAlias(candidate, spaceId = null) {
    const space = spaceId ? spaces().find((s) => s.id === spaceId) : spaces().find((s) => s.active);
    const current = orchestratorsOf(space?.id).find((c) => c.id === candidate.id && c.terminal === candidate.terminal);
    if (!current) return;
    const root = JSON.parse(JSON.stringify(layout()));
    const main = find(root, "main");
    if (main?.type !== "stack" || !main.children.some((c) => c.id === "task-view")) return;
    const returnTab = space.tabs.find((c) => c.active)?.id;
    if (!returnTab) return;
    main.children = main.children.filter((c) => c.id !== "orchestrator-view");
    main.children.push({ id: "orchestrator-view", type: "block", radius: 10, background: "background", border: { width: 1, color: "border" }, content: { terminal: current.terminal } });
    main.active = "orchestrator-view";
    this.alias = { space: space.id, id: current.id, terminal: current.terminal, returnTab };
    this.aliasFocused = false;
    run("layout.set", { layout: root });
    setShared("herdr-tabs.alias", this.alias);
    run("pane.focus", { terminal: current.terminal });
  }

  step(direction) {
    const space = spaces().find((s) => s.active);
    if (!space) return;
    const shown = this.stripItems(space);
    const current = shown.findIndex((c) => this.alias ? c.alias && c.id === this.alias.id : !c.alias && c.active);
    const next = shown[(current + direction + shown.length) % shown.length];
    if (!next) return;
    if (next.alias) this.selectAlias(next);
    else {
      this.dismissAlias();
      run("tab.select", { id: next.id });
    }
  }

  aliasItem(candidate, space, t) {
    const active = this.alias?.id === candidate.id;
    const program = displayProgram(panes().find((p) => p.pane === candidate.pane));
    const stop = (_e, cx) => cx.stop_propagation();
    const row = h_flex().id(`alias-${candidate.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
      .border(1).border_color(active ? t.border : t.chrome).bg(active ? t.raised : t.chrome).text_color(active ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover)).tooltip(`Orchestrator: ${candidate.name}`)
      .on_hover((on, cx) => { if (on) this.aliasHover = candidate.id; else if (this.aliasHover === candidate.id) this.aliasHover = null; cx.notify(); })
      .on_mouse_down("left", (_e, cx) => { stop(_e, cx); this.pressed = null; })
      // RIGHT-CLICK ACTIONS: the alias's actions only (its card's provider links and PR).
      .on_mouse_down("right", (_e, cx) => { stop(_e, cx); openOverlay({ mod: "herdr-tabs", kind: "popup", width: fit(260).width,
        props: { tabMenu: { id: null, space: space.id, term: candidate.terminal, context: { spaceId: space.id }, actionsOnly: true } } }); })
      .on_click((_e, cx) => { stop(_e, cx); this.selectAlias(candidate); cx.notify(); })
      .child(terminalIcon(program, 14, t.muted, true))
      .child(div().max_w(170).truncate().child(candidate.name))
      .when(candidate.status === "working", (el) => el.child(spinner("herdr-tabs", 12, t.working)))
      .when(candidate.status === "blocked" || candidate.status === "done", (el) => el.child(div().size(6).rounded(3).bg(t[candidate.status])))
      .when(candidate.status !== "working" || this.aliasHover === candidate.id, (el) => el.child(div().id(`alias-original-${candidate.id}`).flex_none().p(2).rounded(4).text_color(t.dim).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Open original tab")
        .on_mouse_down("left", stop).on_mouse_up("left", stop)
        .on_click((_e, cx) => { stop(_e, cx); this.aliasHover = null; openOrchestratorShortcut(space.id, candidate.id); })
        .child(svg("mods/herdr-tabs/shortcut.svg").size(12))));
    return this.summaries.wrap(`alias-${candidate.id}`, this.follow.measure(`alias-${candidate.id}`, row), `agent:${candidate.terminal}`, `${space.name} / ${candidate.name}`, t, "top_center");
  }

  // _herdr: SPACE LOGO: the shown space's avatar as its Spaces list row draws it (its project favicon, the Orchestrator
  // crown, else its color square with the first letter), once before the strip.
  spaceLogo(space, ps, t) {
    const icon = spaceIcon(space, ps);
    return div().id("space-logo").flex_none().mr(4).when(Boolean(space.name), (el) => el.tooltip(space.name))
      .child(icon ? image(icon).w(18).h(18).rounded(5)
        : h_flex().size(18).rounded(5).bg(spaceColor(t, space)).items_center().justify_center().text_size(10.5).font_bold()
          .text_color("#ffffff").child([...(space.name ?? "")][0]?.toUpperCase() ?? "?"));
  }

  // _herdr: PANEL ALWAYS OPEN: the side panel never hides; each space remembers its panel (spec: herdr-dev panels.md).
  // Outside wide mode (RESPONSIVE MODES: the terminal first) the panel opens on demand: it is not shown again here.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    if (panel.hidden && !panelOnDemand()) run("layout.show", { id: "panel" });
    if (body?.active && !enabled.includes(body.active)) { // a removed panel (Diff "changes", Files "files", Git "graph"): show PR
      selectPanel("pr");
      return;
    }
    const now = body?.active ?? null;
    if (space.id !== this.space) {
      this.space = space.id; this.pending = null;
      const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
      if (want && want !== now) {
        this.pending = { want, until: Date.now() + 1000 };
        selectPanel(want);
        return;
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (!now || this.panels[space.id] === now) return;
    if (this.panels[space.id]) this.panelPrev[space.id] = this.panels[space.id]; // PANEL VIEWS: where leaving an item goes back
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  // _herdr: the tab menu (right-click), opened as a popup copy of this mod.
  // TAB CLOSE FOCUS: the shown tab closes through tab-namer, which holds the tab history (the last active tab shows next).
  closeTab(id) {
    if (isShownTab(id)) run("tab-namer.close-shown");
    else closeTab(id);
  }

  // RIGHT-CLICK ACTIONS: the row's actions first; `actionsOnly` (an alias row or a row with no tab, herdr-spaces) shows
  // only them.
  tabMenu(t, { id, space: spaceId, actionsOnly = false }) {
    const space = spaces().find(s => s.id === spaceId);
    const pinned = isPinned(id);
    const actions = (this.actions ?? []).map((a) => [`action-${a.key}`, a.label, a.icon, "", a.run]);
    const items = actionsOnly || this.actions === null ? actions : [
      ...actions,
      ["rename", "Rename", "square-pen", shortcut("tab.rename"), () => run("tab.rename", { id })],
      // Pinned tabs come first in their space (tab-namer keeps them there).
      ["pin", pinned ? "Unpin tab" : "Pin tab", pinned ? "pin-off" : "pin", "", () => space && setPin(space, id, !pinned)],
      ["new", "New tab", "plus", shortcut("tab.new"), () => run("tab.new", { space: spaceId })],
      ["close", "Close", "x", shortcut("tab-namer.close-tab") || shortcut("tab.close"), () => this.closeTab(id)],
    ];
    return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
      .when(!items.length, el => el.child(div().h(31).px(8).flex().items_center().text_color(t.dim).child(this.actions ? "No actions" : "…")))
      .children(items.map(([key, label, icon, hint, action], i) => v_flex()
        .when(key === "close" || (i > 0 && items[i - 1][0].startsWith("action-") && !key.startsWith("action-")), el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
        .child(h_flex().id(`tm-${key}`).h(31).px(8).gap(9).rounded(7).items_center().text_color(t.foreground)
          .hover(s => s.bg(t.hover))
          .on_click(() => { closeOverlay(props().overlay); action(); })
          .child(svg(icon.includes("/") ? icon : `mods/workspace-chrome/${icon}.svg`).size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().child(label))
          .child(div().text_size(11).text_color(t.dim).child(hint)))));
  }

  // _herdr: RESPONSIVE MODES: the phone "Panels" menu (Notes, Questions, Feedbacks, Review, PR, Jobs with their badges), a
  // popup copy of this mod. Review, Questions and Feedbacks open their dialog (PANEL VIEWS: one view on a phone).
  panelMenu(t) {
    const root = layout();
    const openPrs = Number(shared("pr-flow.open") ?? 0);
    const badge = (n) => (n ? (n > 9 ? "9+" : String(n)) : null);
    const active = spaces().find((s) => s.active), local = Boolean(active && !active.machine);
    const off = (id) => id === "review" && !this.reviewReady() && !reviewOpen(shared(REVIEW));
    const items = [
      ["notes", notesName(), notesIcon(), null],
      ["questions", "Questions", "mods/herdr-questions/message-circle-question.svg", badge(this.blockedQuestions(sidebarSnapshot()))],
      ["feedbacks", "Feedbacks", "mods/herdr-feedbacks/message-circle-warning.svg", badge(this.openFeedbacks())], // ORCHESTRATOR FEEDBACKS
      ["review", "Review", "mods/workspace-chrome/git-compare.svg", null], // REVIEW BUTTON: local space; off outside git
      ["pr", "PR", "mods/herdr-tabs/rocket.svg", badge(openPrs)],
      ["jobs", "Jobs", "mods/herdr-jobs/clock.svg", null],
    ].filter(([id]) => id === "questions" || (id === "feedbacks" ? hasOrchestrator() : id === "review" ? local : Boolean(find(root, id))));
    return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
      .children(items.map(([id, label, icon, count]) => h_flex().id(`pm-${id}`).h(31).px(8).gap(9).rounded(7).items_center().text_color(t.foreground)
        .when(off(id), el => el.opacity(0.5))
        .when(!off(id), el => el.hover(s => s.bg(t.hover))
          .on_click(() => { closeOverlay(props().overlay); if (["review", "questions", "feedbacks"].includes(id)) run(`herdr-tabs.toggle-${id}`); else openPanel(id); }))
        .child(svg(icon).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(label))
        .when(count != null, el => el.child(h_flex().h(15).min_w(15).px(4).rounded(99).items_center().justify_center()
          .bg(t.working).text_color(t.background).text_size(9.5).font_semibold().child(count)))));
  }

  render(cx) {
    beginSpinners(this.spin); // _herdr
    refreshSettings();
    const t = theme();
    if (props()?.tabMenu) return this.tabMenu(t, props().tabMenu);
    if (props()?.panelMenu) return this.panelMenu(t);
    const snapshot = sidebarSnapshot();
    this.summaries.begin(snapshot);
    const space = snapshot.spaces.find(p => p.active);
    const shown = space?.tabs ?? [];
    const aliases = orchestratorsOf(space?.id, snapshot);
    const focus = focused();
    const main = find(layout(), "main");
    if (!this.alias && main?.type === "stack" && main.children.some((c) => c.id === "orchestrator-view")) this.dismissAlias();
    if (this.alias && focus?.terminal === this.alias.terminal && !focus.pane) this.aliasFocused = true;
    const returnedToPane = this.aliasFocused && focus?.space === this.alias?.space && Boolean(focus?.pane);
    if (this.alias && (returnedToPane || this.alias.space !== space?.id || !shown.some((c) => c.id === this.alias.returnTab && c.active)
      || !aliases.some((c) => c.id === this.alias.id && c.terminal === this.alias.terminal))) this.dismissAlias(!returnedToPane && this.alias.space === space?.id && shown.some((c) => c.id === this.alias.returnTab && c.active));
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    // _herdr: RESPONSIVE MODES: shorter tab names in tablet and phone mode.
    const phone = isPhone(), compact = isCompact(), nameMax = phone ? 96 : compact ? 120 : 170;
    const item = (c, i) => {
      const tabPanes = snapshot.panesByTab.get(c.id) ?? [];
      const iconPane = tabPanes.find(p => isAgentPane(p)) ?? tabPanes[0];
      const program = displayProgram(iconPane);
      const orc = tabPanes.some(p => isOrchestratorTerminal(p, c, snapshot.children));
      const name = /^tb\d+$/.test(c.name) ? program?.name ?? "Terminal" : c.name;
      const pinned = isPinned(c.id);
      const active = c.active && !this.alias;
      // _herdr: the tab's terminal (its agent, else its first pane) for the hover card (local spaces only).
      const agentPane = space?.machine ? null : tabPanes.find(p => isAgentPane(p) && p.terminal);
      const term = space?.machine ? null : (agentPane ?? tabPanes.find(p => p.terminal))?.terminal;
      // _herdr: AGENT NAME BADGE: the tab's agent hc name, right after the title.
      const agentName = snapshot.byAddress.get(agentPane?.terminal)?.name ?? null;
      const issueContext = { spaceId: space?.id, terminals: tabPanes.filter(p => p.terminal).map(p => p.terminal) };
      const tab = h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        .border(1).border_color(active ? t.border : t.chrome).bg(active ? t.raised : t.chrome).text_color(active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          // _herdr: a drag stays inside the dragged tab's group (pinned first).
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: clampIndex(space, shown[from].id, space.tabs.findIndex(x => x.id === c.id) + 1) });
          else {
            this.dismissAlias();
            run("tab.select", { id: c.id });
          }
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "herdr-tabs", kind: "popup", width: fit(260).width, props: { tabMenu: { id: c.id, space: space.id, term, context: issueContext } } }); })
        .when(Boolean(program?.icon) || orc, el => el.child(terminalIcon(program, 14, t.muted, orc)))
        .child(div().max_w(nameMax).truncate().child(c.zoomed ? `${name} Z` : name))
        .children([agentNameBadge(t, c.id, agentName)].filter(Boolean))
        .when(c.status === "working", el => el.child(spinner("herdr-tabs", 12, t.working)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        // _herdr: a pinned tab shows its pin (hover: pin-off, click: unpin) in place of the close X.
        .when(pinned, el => el.child(div().id(`pin-${c.id}`).flex_none().rounded(4).text_color(active ? t.muted : t.dim).cursor_pointer()
          .hover(s => s.text_color(t.foreground)).tooltip("Unpin")
          .on_hover((on, cx) => { if (on) this.pinHover = c.id; else if (this.pinHover === c.id) this.pinHover = null; cx.notify(); })
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => { cx.stop_propagation(); setPin(space, c.id, false); this.pinHover = null; cx.notify(); })
          .child(svg(`mods/workspace-chrome/${this.pinHover === c.id ? "pin-off" : "pin"}.svg`).size(12))))
        .when(active && !pinned, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); this.closeTab(c.id); }).child(svg("mods/pane/close.svg").size(12))));
      // _herdr: the same hover card as a Spaces terminal row (title, branch, agent badges, Haiku summary), opened below the tab.
      this.follow.measure(`tab-${c.id}`, tab);
      return term ? this.summaries.wrap(`tab-${c.id}`, tab, `agent:${term}`, `${space.name} / ${name}`, t, "top_center", space.id) : tab;
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // A sidebar narrower than the window buttons (or hidden) leaves room for the traffic lights here.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    // _herdr: only our panels: "notes" (space-notes), the contained "review", "questions" and "feedbacks" (PANEL VIEWS),
    // "pr" (pr-flow) and "jobs"; the shipped Files and Diff panels and the Git panel are removed.
    const enabled = ["notes", "review", "questions", ...(hasOrchestrator() ? ["feedbacks"] : []), "pr", "jobs"];
    this.syncPanel(space, panel, body, enabled);
    // _herdr: ICONS ONLY: every width shows the icon alone, the label as tooltip. Outside wide the shown panel's button
    // hides it again (on demand there; medium and tablet: the panel overlay, PANEL OVERLAY).
    const panelButton = (id, label, icon, badge) => {
      const on = panelShows(id); // PANEL OVERLAY: the layout panel or the overlay over the terminals
      return h_flex().id(`panel-${id}`).relative().h(26).px(6).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .tooltip(label)
        .on_click(() => {
          if (!on) openPanel(id);
          else if (panelOnDemand()) closePanel();
        }).child(svg(icon).size(14))
        .children(badgeEl(badge));
    };
    // _herdr: a count badge on the bottom right (PR: open PRs from pr-flow, shared "pr-flow.open"; Questions: blocked agents)
    function badgeEl(badge) {
      return badge != null ? [h_flex().absolute().right(-3).bottom(-3).h(13).min_w(13).px(3).rounded(99)
        .items_center().justify_center().bg(t.working).text_color(t.background).text_size(9).font_semibold().child(badge)] : [];
    }
    // _herdr: PANEL VIEWS: Notes, Review, Questions and Feedbacks open in their view (toggleItem); selected while shown in
    // either; `works`: the spinner in place of the icon; `off`: dimmed, no click (Review outside a git repo). ICONS ONLY: the label is the tooltip (`tip`).
    const itemButton = (id, label, icon, { on, off = false, tip = label, badge = null, works = false }) => h_flex().id(id).relative().h(26).px(6)
      .flex_none().items_center().rounded(6).text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
      .tooltip(tip).on_mouse_down("left", stop)
      .when(!off, el => el.hover(s => s.bg(t.hover)).on_click((_e, cx) => { stop(_e, cx); this.pressItem(id.replace(/^(tab|panel)-/, "")); cx.notify(); }))
      .when(off, el => el.opacity(0.5))
      .child(works ? spinner("herdr-tabs", 14, t.working) : svg(icon).size(14))
      .children(badgeEl(badge));
    // Phone: the bar shows no tab strip (the tabs live in the sidebar region), so its items are not built.
    if (phone) {
      this.summaries.end();
      return this.phoneBar(t, { lightsPadding, button, body, w, stop });
    }
    const openPrs = Number(shared("pr-flow.open") ?? 0);
    const scrollItems = [
      ...aliases.map((c) => ({ key: `alias-${c.id}`, element: this.aliasItem(c, space, t) })),
      ...shown.map((c, i) => ({ key: `tab-${c.id}`, element: item(c, i) })),
    ];
    const selected = this.alias ? `alias-${this.alias.id}` : `tab-${shown.find((c) => c.active)?.id}`;
    this.summaries.end();
    const panelKey = (item) => shortcut(`herdr-tabs.toggle-${item}`) || shortcut(`tab-namer.${item}`); // PANEL KEYS: an older keys.json
    const reviewKey = panelKey("review"), questionsKey = panelKey("questions"), feedbacksKey = panelKey("feedbacks"), overseerKey = shortcut("herdr-tabs.toggle-overseer");
    const withKey = (label, key) => (key ? `${label} (${keyHint(key)})` : label);
    // _herdr: REVIEW BUTTON: right of Questions; off (dimmed, no click) unless the focused terminal is in a git repo; selected
    // while the Review shows; none on a remote space.
    const reviewOn = Boolean(reviewOpen(shared(REVIEW))) || panelShows("review"), reviewReady = this.reviewReady();
    const reviewButton = space && !space.machine && itemButton("tab-review", "Review", "mods/workspace-chrome/git-compare.svg", { on: reviewOn,
      off: !(reviewReady || reviewOn), tip: reviewReady || reviewOn ? withKey("Review", reviewKey) : "Review: the shown terminal is not in a git repo" });
    // _herdr: QUESTIONS FEED: the Questions button left of Review; its badge counts the blocked agents the feed shows.
    const blocked = this.blockedQuestions(snapshot);
    const questionsButton = itemButton("tab-questions", "Questions", "mods/herdr-questions/message-circle-question.svg", {
      on: Boolean(questionsOpen(shared(QUESTIONS))) || panelShows("questions"), tip: withKey("Questions", questionsKey),
      badge: blocked ? (blocked > 9 ? "9+" : String(blocked)) : null });
    // _herdr: ORCHESTRATOR FEEDBACKS: right of Questions, only with an Orchestrator folder; its badge counts the open warnings.
    const warnings = hasOrchestrator() ? this.openFeedbacks() : 0;
    const feedbacksButton = hasOrchestrator() && itemButton("tab-feedbacks", "Feedbacks", "mods/herdr-feedbacks/message-circle-warning.svg", {
      on: this.itemOpen("feedbacks") || panelShows("feedbacks"), tip: withKey("Feedbacks", feedbacksKey),
      badge: warnings ? (warnings > 9 ? "9+" : String(warnings)) : null });
    const notesButton = itemButton("panel-notes", notesName(), notesIcon(), { on: Boolean(this.notesDialog()) || panelShows("notes"),
      tip: withKey(notesName(), overseerKey), works: overseerWorks(snapshot.terminals) });
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome)
      .on_mouse_up("left", () => { this.pressed = null; })
      // _herdr: no wheel -> tab.prev / tab.next (the shipped bar switched tabs on any wheel event, so a
      // trackpad swipe through the tab strip changed the focused tab). Scrolling only scrolls the strip.
      // _herdr: SIDEBAR OPEN OR HIDDEN: with the sidebar hidden, its button at the left end shows it again.
      .when(!!sidebar?.hidden, el => el.child(button("sidebar-show", svg("mods/workspace-chrome/sidebar.svg").size(15), toggleSidebar).tooltip("Show sidebar")))
      // _herdr: SPACE LOGO: fixed left of the strip, so it stays while the tabs scroll.
      .when(Boolean(space), el => el.child(this.spaceLogo(space, snapshot.panes, t)))
      .child(div().relative().flex_1().min_w(0).h_full()
        .child(this.follow.view("tab-scroll", scrollItems, selected, { horizontal: true, context: space?.id, gap: 3 }))
        .child(div().absolute().bottom(0).left(0).right(0).h(6).child(this.follow.bar())))
      .child(button("tab-new", "+", () => openOverlay({ mod: "herdr-new-menu", kind: "popup", ...fit(250, 543) })))
      // _herdr: SPACE NOTES: the Notes button, left of Questions.
      .when(Boolean(find(root, "notes")), el => el.child(notesButton))
      .child(questionsButton)
      .when(Boolean(feedbacksButton), el => el.child(feedbacksButton))
      .when(Boolean(reviewButton), el => el.child(reviewButton))
      .when(Boolean(find(root, "pr")), el => el.child(panelButton("pr", "PR", "mods/herdr-tabs/rocket.svg", openPrs > 9 ? "9+" : String(openPrs))))
      .when(Boolean(find(root, "jobs")), el => el.child(panelButton("jobs", "Jobs", "mods/herdr-jobs/clock.svg")))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/herdr-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/herdr-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/herdr-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }

  // _herdr: RESPONSIVE MODES: the phone bar. Terminal: ☰ (Spaces), +, ⋯ (Panels menu); no tab strip: on a phone the
  // tabs show only in the Spaces sidebar. Panel region: ← (back to the terminal) and the
  // panel's name.
  phoneBar(t, { lightsPadding, button, body, w, stop }) {
    const names = { notes: notesName(), review: "Review", questions: "Questions", feedbacks: "Feedbacks", pr: "Pull requests", jobs: "Jobs" };
    const inPanel = region() === "panel";
    const bar = h_flex().size_full().min_w(0).px(8).pl(lightsPadding).gap(3).items_center().bg(t.chrome)
      .on_mouse_up("left", () => { this.pressed = null; });
    const windowButtons = (el) => el.when(w?.buttons, el => el.child(button("close-window", svg("mods/pane/close.svg").size(13), () => run("window.close"))));
    if (inPanel) {
      return windowButtons(bar
        .child(button("phone-back", svg("mods/workspace-chrome/chevron-left.svg").size(15), () => setRegion("terminal")).tooltip("Back to the terminal"))
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(names[body?.active] ?? "Panel"))
        .child(button("phone-panels", svg("mods/herdr-tabs/more.svg").size(15), (_e, cx) => { stop(_e, cx); this.openPanelMenu(cx); }).tooltip("Panels")));
    }
    return windowButtons(bar
      .child(button("phone-spaces", svg("mods/workspace-chrome/sidebar.svg").size(15), () => setRegion("sidebar")).tooltip("Spaces"))
      .child(div().flex_1())
      .child(button("tab-new", "+", () => openOverlay({ mod: "herdr-new-menu", kind: "popup", ...fit(250, 543) })))
      .child(button("phone-panels", svg("mods/herdr-tabs/more.svg").size(15), (_e, cx) => { stop(_e, cx); this.openPanelMenu(cx); }).tooltip("Panels")));
  }

  openPanelMenu(cx) {
    openOverlay({ mod: "herdr-tabs", kind: "popup", width: fit(200).width, props: { panelMenu: true } });
  }

  close() {
    this.feedbackReader?.close();
    this.summaries?.close();
    this.follow?.close();
  }
}
