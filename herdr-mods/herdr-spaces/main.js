// Modified from Herdr's `spaces` mod (Apache-2.0); see NOTICE.
// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. _herdr: a row shows the avatar, the name and
// its marks (spaceMarks), no count of its terminals, no repo / branch. Click to switch, right-click for its menu, drag
// to reorder. _herdr: resting the pointer on a row opens a card with a one-paragraph summary of its
// work (hover-summary.js, Claude Haiku, made on hover and cached), after 3 s (CARD AFTER 3 S); its actions are in the
// right-click menus (RIGHT-CLICK ACTIONS: the space menu, herdr-menu; a terminal row opens herdr-tabs' tab menu).
// _herdr: only the pinned spaces come first (tab-namer keeps the order; tab-pins.js SPACE PINS), then a
// divider line, then the rest. A drag reorders a space inside its group and saves the order (tab-pins.js SPACE ORDER);
// a drop across the divider is refused. _herdr: SPACE PRIORITIES (tab-pins.js): below the divider the spaces are grouped
// P1 ... P5, then "No priority", each group under a small header once any space has a priority (set from the right-click
// menu, herdr-menu); a drop on a row of another group gives the space that group's priority ("No priority" clears it).
// _herdr: after the spaces, one root row per live terminal that no space shows in a pane (herdr-dev skill,
// references/sidebar.md, SPACE-LESS TERMINALS): no header, no nesting; a click peeks at it.
// _herdr: under each local space row, one row per terminal of the space (references/sidebar.md, SPACE TERMINAL ROWS):
// its single Orchestrator first (alias row or own tab), then each tab's terminals in tab order (agent-rows.js: crown,
// mode badge, an agent's uncommitted file count (uncommitted.js), status). The space row shows,
// on hover, a fold chevron; a task space (space-icon.js isTaskSpace) starts folded until the user opens it, any other
// space starts open; the choice is kept per space (localStorage "spaceFolds", "spaceOpens").
// Folded, the space row also shows its agents' `needs you` badge and working spinner (FOLDED MARKS). A space with a
// terminal row a job run started shows the job clock after its name, open or folded (SPACE JOB BADGE).
// _herdr: key commands "herdr-spaces.next" / ".prev" (Cmd+Option+Down / Up) step through the rows; "herdr-spaces.reveal"
// shows a Notifications click's row (a folded space stays folded); an alias row asks herdr-tabs to show the alias here ("herdr-tabs.show-alias").

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, machines, panes, agents, terminals, focused, run, openOverlay, exec, hc, theme, shared, setShared, watchFolder, window, nextCommand, settings } from "herdr";
import { KEY as FAVICONS, COLLECTOR, WORKSPACE, favicons, repoOf, repoIcon, spaceDirs, spaceIcon, isTaskSpace } from "./space-icon.js";
import { HoverSummaries, AGENT_INFO, sidebarSnapshot, naturalCompare, orchestratorsOf, orchestratorOf, refreshSpacePrsFor } from "./hover-summary.js";
import { terminalIcon, displayProgram, isAgentPane, isOrchestratorTerminal, agentLike, isReviewChat, isOverseer } from "./terminal-icon.js";
// _herdr: the terminal rows (agent-rows.js), their spinners, pins (tab-pins.js) and the _herdr path.
import { kidStatus, parkedState, statusMark, modeBadge, cardBadges, dirtyBadge, spaceDirtyBadge, foldedMarks, foldChevron, treeLines } from "./agent-rows.js";
import { UncommittedCounts } from "./uncommitted.js";
import { SpinPool, beginSpinners } from "./spinner.js";
import { pins, setPin, spacePins, setSpacePin, isTopSpace, setSpaceOrder, spacePriorities, setSpacePriority, spaceGroup, NO_PRIORITY } from "./tab-pins.js";
import { HERDR_DIR } from "./config.js";
import { FadeScrollbar } from "./fade-scrollbar.js";
import { FoldSection } from "./fold-section.js";
import { FollowScroll } from "./follow-scroll.js";
// _herdr: RESPONSIVE MODES: the phone regions and fitted popups (one source: responsive.js).
import { isPhone, region, setRegion, fit } from "./responsive.js";
const AUTO_PLANS = "herdr-plans.auto"; // _herdr: AUTO-APPROVE PLANS switch; same key as notices.js AUTO_PLANS (tab-namer)

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const rowHeight = ({ tree }) => (tree ? 28 : 30);
// _herdr: the agents' reader (model, effort, mode, parked jobs).
const EFFORT_SCRIPT = `${HERDR_DIR}/bin/agent-effort.py`;
const FOLD_KEEP_MS = 30 * 86400000; // the fold choice of a space gone this long is dropped
// _herdr: BADGE SQUEEZE (RESPONSIVE MODES): in a Spaces list narrower than SQUEEZE the terminal rows drop their plan
// badge. The name, the status, `needs you` and the uncommitted count stay. Measured on the list (on_size_change). Phone
// only: a desktop sidebar dragged narrow keeps every badge.
const SQUEEZE = 260;
// _herdr: RESPONSIVE MODES: in phone mode a row that shows a terminal leaves the sidebar region for the terminal.
const toTerminal = () => { if (isPhone() && region() === "sidebar") setRegion("terminal"); };
// _herdr: a focus as one string (the cursor's landing check).
const focusKey = (f) => `${f?.space ?? ""}:${f?.pane ?? ""}:${f?.terminal ?? ""}`;
// _herdr: a press on a row control (pin, chevron) neither starts a drag nor selects the space.
const stop = (_e, cx) => cx.stop_propagation();
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// checkNew runs 4 times a second, so that it sees a short command end; new avatars can wait for every fourth look.
const FAVICON_LOOKS = 4;

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

export default class Spaces extends View {
  init(_props, cx) {
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.looks = 0; // how often checkNew ran (FAVICON_LOOKS)
    this.watching = new Set(); // local repos' git folders
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.pressedId = null; // _herdr: the pressed space (drags by id)
    this.overId = null;
    this.over = null;
    this.machines = [];
    this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
    for (const state of Object.values(this.reconnecting)) state.busy = false;
    this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // `git status` walks the whole tree, on another machine a process there:
    // only when its answer could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
    // _herdr: favicons for the space avatars (space-icon.js). Every repo a local space
    // works in is offered to the collector once per run; it adds its project's favicon.
    this.favTried = new Set();
    this.favQueue = new Set();
    this.favBusy = false;
    this.collectFavicons(cx);
    this.summaries = new HoverSummaries({ badges: cardBadges }); // CARD AGENT BADGES
    this.bar = new FadeScrollbar(); // _herdr: the list's bar shows only while it scrolls
    this.follow = new FollowScroll();
    this.fold = new FoldSection({ node: "spaces", open: () => ({ weight: 1 }) });
    this.fold.fit();
    // _herdr: the terminal rows under each space (SPACE TERMINAL ROWS).
    this.spin = new SpinPool(cx);
    this.efforts = {}; // agent-effort.py's last answer by address (mode badge, parked jobs, AGENT_INFO)
    this.dirty = new UncommittedCounts(); // uncommitted files of the agents' repos (UNCOMMITTED COUNT)
    cx.timer.every(5000, (cx) => this.readEfforts(cx));
    this.readEfforts(cx);
    const saved = (key) => {
      try {
        const v = JSON.parse(localStorage.getItem(key) ?? "{}");
        return v && typeof v === "object" && !Array.isArray(v) ? v : {};
      } catch { return {}; /* broken: no choice kept */ }
    };
    this.spaceFolds = saved("spaceFolds"); // spaces the user folded: {space id: last seen, ms}
    // Task spaces the user opened: {space id: {name, seen}}; the name finds the space again after a restore.
    this.spaceOpens = Object.fromEntries(Object.entries(saved("spaceOpens"))
      .filter(([, e]) => typeof e?.name === "string" && Number.isFinite(e.seen)));
    this.hoveredSpace = null;
    this.hoveredTerm = null;
    // _herdr: the rows as last drawn, for the next / prev keys (KEYBOARD NAVIGATION).
    this.rows = [];
    this.cursor = null;
    cx.spawn?.(async () => {
      for (;;) {
        const c = await nextCommand();
        if (c === "next") this.step(1);
        else if (c === "prev") this.step(-1);
        else if (c === "reveal") this.reveal();
        else if (c === "auto-plans") setShared(AUTO_PLANS, shared(AUTO_PLANS) === false); // _herdr: flip the switch
      }
    });
  }

  // _herdr: a row the focus is on: an alias row while herdr-tabs shows that alias, a terminal row by its pane (no alias
  // shown), a space row by its space.
  rowMatches(r, f, alias = this.alias) {
    if (!f) return false;
    if (r.alias) return alias?.space === r.space && alias?.terminal === r.terminal;
    if (r.pane) return !alias && r.pane === f.pane;
    return r.space === f.space;
  }

  // _herdr: open a space from the Spaces list (a click on its row, or a key step onto it): its single Orchestrator (its
  // own tab, else its alias view here); a space with none: its first tab going down (`dir` > 0), its last going up,
  // else (a click) its last active tab.
  openSpace(spaceId, dir = 0) {
    const snap = this.snap ?? sidebarSnapshot();
    const orc = orchestratorOf(spaceId, snap);
    if (orc) {
      if (snap.tabSpace.get(orc.id)?.id === spaceId) run("pane.focus", { pane: orc.pane });
      else this.showAlias(spaceId, orc.id, orc.terminal);
      return;
    }
    const space = snap.bySpace.get(spaceId);
    const tabs = space?.tabs ?? [];
    if (!dir || !tabs.length) { run("space.select", { id: spaceId }); return; }
    if (!space.active) run("space.select", { id: spaceId });
    run("tab.select", { id: (dir > 0 ? tabs[0] : tabs[tabs.length - 1]).id });
  }

  // _herdr: a Notifications click shows its terminal (notices.js openNotice) and asks here ("herdr-spaces.reveal",
  // shared "herdr-spaces.reveal" = { space }) to show that terminal's row and let the keys continue from it. A folded
  // space stays folded: its space row is the one kept in view.
  reveal() {
    if (shared("herdr-spaces.reveal")) setShared("herdr-spaces.reveal", null);
    this.cursor = null;
  }

  // _herdr: show an alias row's Orchestrator in that task space, as its alias tab does (herdr-tabs "show-alias"),
  // without moving to the Orchestrator's own space.
  showAlias(space, tab, terminal) {
    setShared("herdr-tabs.show-alias", { space, id: tab, terminal });
    run("herdr-tabs.show-alias");
  }

  // _herdr: the rows the keys step through, in drawn order ({ key, space, pane | alias, tab, terminal }), built only when
  // a key or the cursor asks (not every render).
  navOrder() {
    return this.rows.filter((r) => r.nav).map((r) => ({ key: r.key, ...r.nav }));
  }
  navRow(key) {
    const r = this.rows.find((x) => x.key === key && x.nav);
    return r ? { key: r.key, ...r.nav } : null;
  }

  // _herdr: the row last stepped to, while the focus is still where that step put it.
  cursorRow(f) {
    const r = this.cursor && this.navRow(this.cursor.key);
    if (!r) return null;
    if (Date.now() - this.cursor.at < 500) return r;
    return this.cursor.landed === focusKey(f) ? r : null;
  }

  // _herdr: step `d` rows down (up) from the current one: a terminal row shows its pane, an alias row shows the alias
  // in its task space. A space row is a step only when its space shows no terminal rows (folded or empty): it
  // opens the space (openSpace, in the travel direction). So a step from one space's last row reaches the next space's
  // first row (down; the reverse up) in one press. The current row: the focused one first, then the cursor; wraps.
  step(d) {
    const rows = this.navOrder();
    if (!rows.length) return; // nothing drawn (the Spaces section is folded)
    const f = focused();
    const alias = shared("herdr-tabs.alias");
    // A press within 500 ms of the last step goes on from that step (its focus change may not show yet: key repeat);
    // later the focused row wins, then the cursor while the focus stays where it landed, then the focused space.
    const pending = this.cursor && Date.now() - this.cursor.at < 500 ? this.navRow(this.cursor.key) : null;
    const current = pending ?? rows.find((r) => (r.pane || r.alias) && this.rowMatches(r, f, alias)) ?? this.cursorRow(f)
      ?? rows.find((r) => Boolean(f) && r.space === f.space);
    const at = current ? rows.findIndex((r) => r.key === current.key) : -1;
    const row = rows[at < 0 ? (d > 0 ? 0 : rows.length - 1) : (at + d + rows.length) % rows.length];
    this.cursor = { key: row.key, at: Date.now(), landed: null };
    try {
      if (row.alias) this.showAlias(row.space, row.tab, row.terminal);
      else if (row.pane) run("pane.focus", { pane: row.pane });
      else this.openSpace(row.space, d);
    } catch (e) { console.log(`herdr-spaces: step failed: ${e}`); }
  }

  // _herdr: a pin / unpin button for a hovered row.
  pinButton(t, id, pinned, toggle) {
    return div().id(id).flex_none().p(2).rounded(4).text_color(t.dim).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(pinned ? "Unpin" : "Pin to the top")
      .on_mouse_down("left", stop).on_mouse_up("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); toggle(); cx.notify(); })
      .child(svg(`mods/workspace-chrome/${pinned ? "pin-off" : "pin"}.svg`).size(13));
  }

  // _herdr: model, effort, mode and parked job state of every local agent in one bin/agent-effort.py run every 5 s
  // (screens every 6th run); redraws only when one changed. Terminals started as Claude or Codex (label or
  // launcher) go too (agentLike). Their folders go to the uncommitted count (UNCOMMITTED COUNT).
  readEfforts(cx) {
    const list = [...new Set([
      ...agents().map((a) => a.address),
      ...terminals().filter((t) => t.state === "live" && agentLike(t)).map((t) => t.address),
    ])].filter((x) => !x.includes("/"));
    const mine = new Set(list);
    this.dirty.want(panes().filter((p) => p.cwd && mine.has(p.terminal)).map((p) => p.cwd), cx);
    if (this.readingEfforts) return;
    if (!list.length) {
      if (Object.keys(this.efforts).length) { this.efforts = {}; cx.notify(); }
      this.publishAgentInfo();
      return;
    }
    this.readingEfforts = true;
    cx.spawn(async (cx) => {
      try {
        const screens = (this.effortRuns = (this.effortRuns ?? 0) + 1) % 6 === 1;
        const r = await exec("python3", [EFFORT_SCRIPT, ...(screens ? ["--screens"] : []), ...list]);
        const next = r.code === 0 ? JSON.parse(r.stdout || "{}") : null;
        if (next && typeof next === "object" && !Array.isArray(next)) {
          // A Claude footer hides its mode while the prompt holds text: keep a known `exec` (no badge), so typing does
          // not redraw every 5 s. A `plan` is never kept, so its badge cannot outlive plan mode.
          for (const [address, info] of Object.entries(next)) {
            const was = this.efforts?.[address]?.mode;
            if (was === "exec" && info && typeof info === "object" && info.mode == null) info.mode = was;
          }
          if (JSON.stringify(next) !== JSON.stringify(this.efforts)) { this.efforts = next; cx.notify(); }
          this.publishAgentInfo();
        }
      } catch (e) {
        console.log(`herdr-spaces: effort read failed: ${e}`);
      }
      this.readingEfforts = false;
    });
  }

  // _herdr: CARD AGENT BADGES: every agent's model and effort for the hover cards here and in herdr-tabs (hover-summary.js
  // AGENT_INFO). Compared with the shared value, in any key order, so it is written only on a change (a write redraws
  // every mod) and again after herdr-tabs cleared it.
  publishAgentInfo() {
    const fields = ["model", "model_name", "effort", "ultracode"];
    const pick = (map) => Object.keys(map ?? {}).sort().flatMap((address) => {
      const info = fields.filter((f) => map[address]?.[f] != null).map((f) => [f, map[address][f]]);
      return info.length ? [[address, info]] : [];
    });
    const next = pick(this.efforts);
    if (JSON.stringify(next) === JSON.stringify(pick(shared(AGENT_INFO)))) return;
    setShared(AGENT_INFO, Object.fromEntries(next.map(([address, info]) => [address, Object.fromEntries(info)])));
  }

  // _herdr: whether a space hides its terminal rows: the user folded it, or it is a task space the user never opened.
  isFolded(w) {
    return w.id in this.spaceFolds || (!(w.id in this.spaceOpens) && isTaskSpace(w));
  }

  // _herdr: folds or opens a space's terminal rows, and saves it.
  toggleSpaceFold(w, cx) {
    const now = Date.now();
    if (this.isFolded(w)) {
      delete this.spaceFolds[w.id];
      if (isTaskSpace(w)) this.spaceOpens[w.id] = { name: w.name, seen: now };
    } else {
      delete this.spaceOpens[w.id];
      this.spaceFolds[w.id] = now;
    }
    this.saveSpaceFolds();
    cx.notify();
  }

  saveSpaceFolds() {
    localStorage.setItem("spaceFolds", JSON.stringify(this.spaceFolds));
    localStorage.setItem("spaceOpens", JSON.stringify(this.spaceOpens));
  }

  // _herdr: stamps the fold choices of the spaces shown now (at most once an hour) and drops the ones gone for 30 days.
  // Only by age: the list alone is empty right after a start. An opened space keeps its current name, and one a restore
  // gave a new id is found again by that name, never a space that was already listed beside it under the same name.
  keepSpaceFolds(sp, now) {
    const open = new Map(sp.map((s) => [s.id, s]));
    const before = this.listedSpaces;
    this.listedSpaces = open;
    let dirty = false;
    for (const [id, at] of Object.entries(this.spaceFolds)) {
      if (open.has(id)) {
        if (now - at > 3600000) { this.spaceFolds[id] = now; dirty = true; }
      } else if (now - at > FOLD_KEEP_MS) {
        delete this.spaceFolds[id];
        dirty = true;
      }
    }
    for (const [id, e] of Object.entries(this.spaceOpens)) {
      const s = open.get(id)
        ?? sp.find((x) => x.name === e.name && !x.machine && !(x.id in this.spaceOpens) && !(x.id in this.spaceFolds)
          && before?.get(x.id)?.name !== e.name);
      if (s) {
        if (s.id === id && s.name === e.name && now - e.seen <= 3600000) continue;
        delete this.spaceOpens[id];
        this.spaceOpens[s.id] = { name: s.name, seen: now };
        dirty = true;
      } else if (now - e.seen > FOLD_KEEP_MS) {
        delete this.spaceOpens[id];
        dirty = true;
      }
    }
    if (dirty) this.saveSpaceFolds();
  }

  // _herdr: the terminals of a local space, for its rows: its single Orchestrator first (its alias row, or its own tab),
  // then the terminals of each tab, in tab order (panes of a split tab in pane order). Cached for one render.
  kidsOf(w) {
    if (w.machine || !this.snap) return [];
    const hit = this.kids.get(w.id);
    if (hit) return hit;
    const snap = this.snap, out = [], seen = new Set();
    for (const c of orchestratorsOf(w.id, snap)) {
      const pane = snap.byTerminal.get(c.terminal);
      if (!pane || seen.has(c.terminal)) continue;
      seen.add(c.terminal);
      out.push({ address: c.terminal, pane, tab: snap.byTab.get(c.id), name: c.name, alias: true });
    }
    // The space's own Orchestrator tab first (one Orchestrator per space), then the other tabs in tab order.
    const orc = orchestratorOf(w.id, snap);
    const own = orc && snap.tabSpace.get(orc.id)?.id === w.id ? orc.id : null;
    const tabs = own ? [...(w.tabs ?? []).filter((tab) => tab.id === own), ...(w.tabs ?? []).filter((tab) => tab.id !== own)] : (w.tabs ?? []);
    for (const tab of tabs) {
      for (const pane of snap.panesByTab.get(tab.id) ?? []) {
        if (!pane.terminal || seen.has(pane.terminal)) continue;
        seen.add(pane.terminal);
        out.push({ address: pane.terminal, pane, tab, name: tab.name, alias: false });
      }
    }
    this.kids.set(w.id, out);
    return out;
  }

  // _herdr: the terminal record of a row (terminals()); its pane fills a program the record does not carry.
  termOf(kid) {
    const r = this.snap.byAddress.get(kid.address);
    if (r && (r.program || !kid.pane?.program)) return r;
    return { ...r, address: kid.address, program: kid.pane?.program, status: r?.status ?? kid.pane?.status };
  }

  // _herdr: the rows under space `w` (none when folded or for a machine space).
  termRows(w, t) {
    if (w.machine || this.isFolded(w)) return [];
    const kids = this.kidsOf(w);
    return kids.map((kid, n) => ({ key: `st-${w.id}-${kid.address}`, build: () => this.termRow(w, kid, n === kids.length - 1, t), extent: 26,
      nav: !kid.pane ? null : kid.alias ? { space: w.id, alias: true, tab: kid.tab?.id, terminal: kid.address } : { space: w.id, pane: kid.pane.pane } }));
  }

  // _herdr: one terminal row: tree line, icon (crown for an Orchestrator), tab name, the
  // alias arrow, the mode badge, a pin for a pinned tab, status. A click shows its tab (an alias: the alias view in
  // this task space, as its alias tab does; never the Orchestrator's own space); a double click on a real tab renames
  // it. Hovered, a real tab's row shows its pin / unpin button (the tab bar's pin).
  termRow(w, kid, last, t) {
    const k = this.termOf(kid);
    const st = kidStatus(k, this.listed, this.efforts);
    const id = `st-${w.id}-${kid.address}`;
    const pic = terminalIcon(displayProgram(kid.pane ?? k), 14, t.foreground, isOrchestratorTerminal(kid.pane, kid.tab, this.snap.children),
      { background: t.raised, badgeColor: t.muted });
    const alias = this.alias;
    const f = this.focus;
    const on = kid.alias ? alias?.space === w.id && alias?.terminal === kid.address : !alias && Boolean(f?.pane) && f.pane === kid.pane?.pane;
    const pinnable = !kid.alias && Boolean(kid.tab);
    const pinned = pinnable && kid.tab.id in this.tabPins;
    const agent = Boolean(agentLike(k) || parkedState(this.efforts, kid.address));
    const dirty = agent ? this.dirty.of(kid.pane?.cwd) : 0;
    const row = h_flex()
      .id(id)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_hover((over, cx) => {
        const next = over ? id : this.hoveredTerm === id ? null : this.hoveredTerm;
        if (next !== this.hoveredTerm) { this.hoveredTerm = next; cx.notify(); }
      })
      .on_click((e) => {
        if (!kid.pane) return;
        this.cursor = null;
        try {
          if (kid.alias) this.showAlias(w.id, kid.tab?.id, kid.address);
          else if (e.click_count === 2 && kid.tab) run("tab.rename", { id: kid.tab.id });
          else run("pane.focus", { pane: kid.pane.pane });
          toTerminal();
        } catch (err) { console.log(`herdr-spaces: open failed: ${err}`); }
      })
      // _herdr: RIGHT-CLICK ACTIONS: the tab bar's tab menu for this row's tab, starting with the
      // actions its hover card had (Go to <Orchestrator tab>, provider links, PR); an alias row (or one with no tab):
      // the actions only.
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "herdr-tabs", kind: "popup", width: fit(260).width,
          props: { tabMenu: { id: kid.tab?.id ?? null, space: w.id, term: kid.address, actionsOnly: kid.alias || !kid.tab } } });
      })
      .children(treeLines(t, [last ? "└" : "├"]))
      .when(Boolean(pic), (el) => el.child(div().mr(8).child(pic)))
      .child(h_flex().flex_1().min_w(0).gap(5).items_center()
        .child(div().min_w(0).truncate().text_color(on ? t.foreground : t.muted).child(kid.name || k.name || kid.address))
        .when(Boolean(k.labels?.["job.id"]), (el) => el.child(div().id(`job-badge-${id}`).flex_none().text_color(t.muted)
          .tooltip("Started by a job").child(svg("mods/herdr-jobs/clock.svg").size(12)))) // JOB BADGE
        .when(kid.alias, (el) => el.child(svg("mods/herdr-tabs/shortcut.svg").size(11).flex_none().text_color(t.dim)))
        .when(agent, (el) => el.child(modeBadge(t, this.efforts, kid.address, st, id, this.narrow))))
      .when(pinnable && this.hoveredTerm === id, (el) => el.child(this.pinButton(t, `pin-${id}`, pinned, () => setPin(w, kid.tab.id, !pinned))))
      .when(pinnable && pinned && this.hoveredTerm !== id, (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(11).flex_none().mx(2).text_color(t.dim)))
      .when(dirty > 0, (el) => el.child(dirtyBadge(t, id, dirty))) // UNCOMMITTED COUNT: left of the status mark
      .child(statusMark("herdr-spaces", t, { status: st }));
    return this.summaries.wrap(id, row, `agent:${kid.address}`, `${w.name} / ${kid.name || kid.address}`, t, "left_center", w.id);
  }

  // _herdr: a space row's marks: the job clock when one of its terminals was started by a job (SPACE JOB BADGE), the Git
  // badge (SPACE GIT BADGE) and, folded, its needs-you badge and working spinner (FOLDED MARKS); no spinner while hovered
  // (the chevron takes its place). `foldable`: it has terminal rows, so it gets the chevron.
  spaceMarks(w, t, hovered) {
    const rows = this.kidsOf(w);
    const kids = rows.map((kid) => this.termOf(kid));
    if (!kids.length) return { foldable: false, job: null, badge: null, spin: null, git: null };
    const jobs = kids.filter((k) => k.labels?.["job.id"]).length;
    const job = jobs ? div().id(`space-job-${w.id}`).flex_none().text_color(t.muted)
      .tooltip(`${jobs} terminal${jobs === 1 ? "" : "s"} started by a job`).child(svg("mods/herdr-jobs/clock.svg").size(12)) : null;
    const folded = this.isFolded(w);
    const fns = {
      isAgent: (k) => agentLike(k) || this.listed.has(k.address),
      statusOf: (k) => kidStatus(k, this.listed, this.efforts),
    };
    // SPACE GIT BADGE: open or folded, while an agent row of the space shows an uncommitted
    // count (the same test and count as termRow's UNCOMMITTED COUNT; no git call of its own).
    const dirty = rows.flatMap((kid, n) => {
      const k = kids[n];
      if (!(agentLike(k) || parkedState(this.efforts, kid.address))) return [];
      const files = this.dirty.of(kid.pane?.cwd);
      return files > 0 ? [`${k.name || kid.name || kid.address}: ${files} uncommitted file${files === 1 ? "" : "s"}`] : [];
    });
    const git = dirty.length ? spaceDirtyBadge(t, w.id, dirty.join(" · ")) : null;
    return { foldable: true, job, git, ...(folded ? foldedMarks("herdr-spaces", t, `space-${w.id}`, kids, { ...fns, spin: !hovered }) : { badge: null, spin: null }) };
  }

  // Offers new repos of local spaces to bin/favicon-collect.py, then publishes the map.
  queueFavicons(sp, ps, cx) {
    const map = favicons();
    for (const s of sp) {
      if (s.machine) continue;
      for (const d of spaceDirs(s, ps)) {
        const repo = repoOf(d);
        if (!repo || this.favTried.has(repo) || repoIcon(repo, map)) continue;
        this.favTried.add(repo);
        this.favQueue.add(`${WORKSPACE}/${repo}`);
      }
    }
    if (this.favQueue.size && !this.favBusy) this.collectFavicons(cx);
  }

  collectFavicons(cx) {
    const dirs = [...this.favQueue];
    this.favQueue.clear();
    this.favBusy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", [COLLECTOR, ...dirs]);
        const map = r.code === 0 ? JSON.parse(r.stdout.trim().split("\n").pop()) : null;
        if (map && JSON.stringify(map) !== JSON.stringify(favicons())) setShared(FAVICONS, map);
      } catch {}
      this.favBusy = false;
      if (this.favQueue.size) this.collectFavicons(cx);
      cx.notify();
    });
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const ps = panes();
    if (this.looks++ % FAVICON_LOOKS === 0) this.queueFavicons(sp, ps, cx);
    const due = this.due(now, sp, ps);
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id))) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || isAgentPane(p));
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      const before = JSON.stringify(this.machines);
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      if (JSON.stringify(this.machines) !== before) cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        for (const key of keys) await this.check(key, cx);
      }
      const used = new Set(Object.values(this.git).filter(Boolean).map((g) => JSON.parse(g.repo)).filter(([on]) => !on).map(([, repo]) => repo));
      for (const repo of this.watching) if (!used.has(repo)) this.watching.delete(repo);
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // No optional locks: a status that touched the index would wake the watch again.
      // Writes nothing under .git (index lock, fsmonitor cookie): watch() would wake on it.
      const r = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch"], { cwd, on });
      if (r.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.stderr)) this.unsure.add(key);
        this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
      const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on });
      const repo = common.stdout.trim();
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const info = { name, branch: null, ahead: 0, behind: 0, repo: JSON.stringify([on, repo]), linked: repo !== `${top.stdout.trim()}/.git` };
      for (const line of r.stdout.split("\n")) {
        if (line.startsWith("# branch.head ")) info.branch = line.slice(14);
        else if (line.startsWith("# branch.ab ")) {
          const [a, b] = line.slice(12).split(" ");
          info.ahead = Math.abs(parseInt(a, 10)) || 0;
          info.behind = Math.abs(parseInt(b, 10)) || 0;
        }
      }
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    this.watching.add(repo);
    cx.spawn(async (cx) => {
      try {
        while (this.watching.has(repo)) {
          await watchFolder(repo);
          const mine = JSON.stringify([null, repo]);
          if (this.watching.has(repo)) this.refreshGit(Object.keys(this.git).filter((k) => this.git[k]?.repo === mine), cx);
        }
      } catch { this.watching.delete(repo); }
    });
  }

  // _herdr: a drop saves the new order (SPACE ORDER, tab-pins.js), then moves the space at once; tab-namer keeps it.
  // A drop on a row of another priority group gives the space that group's priority first (SPACE PRIORITIES).
  dropSpace(from, to) {
    const sp = spaces();
    const source = sp[from], target = sp[to];
    if (source && target && !source.machine && !isTopSpace(source, this.pinnedSpaces)) {
      const prio = spacePriorities(sp);
      // A nested worktree row shows inside its main checkout's group: that group counts (grouped() drawnGroup).
      const g = this.drawnGroup?.get(target.id) ?? spaceGroup(target, this.pinnedSpaces, prio);
      if (g !== spaceGroup(source, this.pinnedSpaces, prio)) setSpacePriority(source, g === NO_PRIORITY ? null : g);
    }
    const ids = sp.map((s) => s.id);
    const [id] = ids.splice(from, 1);
    ids.splice(to, 0, id);
    setSpaceOrder(ids, sp);
    run("space.move", { id, index: to + 1 });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    const { width, height } = fit(260, 560); // _herdr: RESPONSIVE MODES: fitted to the window; room for the actions and priorities
    openOverlay({ mod: "herdr-menu", kind: "popup", width, height, props: { tab: "space", target: { id: w.id } } }); // _herdr: recorded Close (CLOSED TERMINALS)
    refreshSpacePrsFor(w.id).catch((e) => console.log(`herdr-spaces: space PRs read failed: ${e}`)); // _herdr: SPACE PRS, in this copy (the popup's calls end with it)
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null })).filter((r) => this.shown.has(r.w.id));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    return out;
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t) {
    const rows = this.ordered();
    // _herdr: a space row is a key step only while it shows no terminal rows (step()).
    const rowOf = (r, terms) => ({ key: `space-${r.w.id}`, build: () => this.row(r, t), extent: rowHeight(r),
      nav: terms.length ? null : { space: r.w.id } });
    // _herdr: a space row, then its terminal rows (SPACE TERMINAL ROWS).
    const rowsOf = (r) => {
      const terms = this.termRows(r.w, t);
      return [rowOf(r, terms), ...terms];
    };
    // _herdr: one divider after the top spaces: only the pinned ones (SPACE PINS; "_" spaces only when pinned).
    const top = (r) => Boolean(r) && isTopSpace(r.w, this.pinnedSpaces);
    const divider = (r) => ({ key: `space-divider-${r.w.id}`, element: div().id(`space-divider-${r.w.id}`).flex_none().py(4).px(8).child(div().h(1).w_full().bg(t.border)), extent: 9 });
    // _herdr: SPACE PRIORITIES: a header over each group below the divider (P1 ... P5, No priority), local spaces only,
    // once any space has a priority; none: the list as before.
    const prio = this.priorities;
    const grouping = prio.size > 0;
    const groupOf = (r) => spaceGroup(r.w, this.pinnedSpaces, prio);
    const header = (r, g) => ({ key: `space-group-${r.w.id}`, element: div().id(`space-group-${r.w.id}`).h(22).flex_none().px(8).pt(6)
      .text_size(11).text_color(t.dim).child(g === NO_PRIORITY ? "No priority" : `P${g}`), extent: 22 });
    // A nested worktree row (ordered()) stays under its main checkout, in that row's group: a header compares with the
    // last main row, and a drop on a nested row takes the group it is drawn in (dropSpace).
    this.drawnGroup = new Map();
    let block = null; // the group of the last main row drawn
    const draw = (r, n, list) => {
      const prev = n > 0 ? list[n - 1] : null;
      if (n === 0) block = null;
      const g = groupOf(r);
      const head = [];
      if (prev && top(prev) && !top(r)) head.push(divider(r));
      if (!r.tree) {
        if (grouping && !r.w.machine && g > 0 && block !== g) head.push(header(r, g));
        block = g;
      }
      if (!r.w.machine) this.drawnGroup.set(r.w.id, r.tree && block !== null && block !== 0 ? block : g); // under a pinned main: its own group
      return [...head, ...rowsOf(r)];
    };
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => ({ key: `machine-loading-${m ?? "local"}`, element: div().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(8).text_size(12).text_color(t.dim).child("Loading…"), extent: 28 });
    if (!remote.length) return loading(null) && !rows.length ? [loadingRow(null)] : rows.flatMap(draw);
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const folded = this.folded.has(m);
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(8).gap(7).items_center().text_size(11).text_color(t.dim)
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none())
        .child(div().flex_1().truncate().child(m ?? "This computer"))
        .when(!connected && !rebuilt, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
        .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
          .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
          .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
            .hover(s => s.text_color(t.foreground))
            .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
            .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
            .child(repair?.busy ? "Connecting…" : "Connect"))))
        .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
        .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none());
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there");
      const heading = { key: `machine-${m ?? "local"}`, element: head, extent: 26 };
      if (rebuilt) return [heading];
      return [heading, ...(folded ? [] : mine.length ? mine.flatMap(draw) : [loading(m) ? loadingRow(m) : { key: `machine-new-${m ?? "local"}`, element: empty, extent: 28 }])];
    });
  }

  // _herdr: every live local terminal that no space shows in a pane (sub-agents, chrome-debug, job runs without a tab),
  // A-Z by name (SPACE-LESS TERMINALS). A Review chat (only in its Review dialog) and the
  // permanent Orchestrator (only in the Notes view) never show here.
  loose(snapshot) {
    return snapshot.terminals
      .filter((k) => k.state === "live" && !k.address.includes("/") && !snapshot.byTerminal.has(k.address) && !isReviewChat(k) && !isOverseer(k))
      .map((k) => ({ k, name: k.name || k.title || k.program?.name || k.address }))
      .sort((x, y) => naturalCompare(x.name, y.name));
  }

  // _herdr: the space-less terminals as root rows under one divider line (none: no rows).
  looseRows(snapshot, t, divided) {
    const rows = this.loose(snapshot).map(({ k, name }) => ({ key: `loose-${k.address}`, build: () => this.looseRow(k, name, t), extent: 30 }));
    if (!rows.length || !divided) return rows;
    return [{ key: "loose-divider", element: div().id("loose-divider").flex_none().py(4).px(8).child(div().h(1).w_full().bg(t.border)), extent: 9 }, ...rows];
  }

  looseRow(k, name, t) {
    const peek = () => { run("terminal.peek", { terminal: k.address }); toTerminal(); };
    const mark = div().flex_none().text_color(tone(t, k.status)).child(glyph(k.status));
    const program = displayProgram(k);
    const pic = terminalIcon(program, 16, program.icon ? t.foreground : t.dim, false,
      { detached: true, background: t.raised, badgeColor: t.muted });
    return h_flex().id(`loose-${k.address}`).px(8).h(30).flex_none().gap(9).items_center().rounded(8).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(peek)
      .child(h_flex().size(18).flex_none().items_center().justify_center().child(pic))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(name))
      .child(mark);
  }

  row({ w, i, g, tree }, t) {
    const on = w.active;
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    const icon = spaceIcon(w, this.renderPanes ?? panes());
    const hovered = this.hoveredSpace === w.id; // _herdr
    const { foldable, job, badge, spin, git } = w.machine ? {} : this.spaceMarks(w, t, hovered); // _herdr
    const row = v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree }))
      .flex_none()
      .justify_center()
      .rounded(8)
      .when(on, (el) => el.bg(t.selected))
      .when(this.pressedId === w.id && this.overId !== w.id, (el) => el.opacity(0.5)) // _herdr: by id (drags by id)
      .when(this.pressed !== null && this.overId === w.id && this.pressedId !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(this.pressed < i, line => line.bottom(0))
          .when(this.pressed > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = i;
        this.pressedId = w.id; // _herdr: the drag follows the space, not its row (SPACE ACTIVITY ORDER reorders mid-drag)
        this.over = i;
        this.overId = w.id;
      })
      .on_mouse_move((_e, cx) => {
        // _herdr: the list may have moved since the press (SPACE ACTIVITY ORDER): find the pressed space again.
        if (this.pressedId) {
          const at = spaces().findIndex((s) => s.id === this.pressedId);
          if (at !== this.pressed) { this.pressed = at < 0 ? null : at; cx.notify(); }
        }
        const source = this.pressed === null ? null : spaces()[this.pressed];
        // _herdr: a drop only on the source's side of the divider (SPACE ORDER); another priority group is fine
        // (SPACE PRIORITIES: the drop gives the space that group's priority).
        const over = source && (source.machine ?? null) === (w.machine ?? null)
          && isTopSpace(source, this.pinnedSpaces) === isTopSpace(w, this.pinnedSpaces) ? i : null;
        if (this.pressed !== null && (this.over !== over || this.overId !== (over === null ? null : w.id))) {
          this.over = over;
          this.overId = over === null ? null : w.id;
          cx.notify();
        }
      })
      .on_mouse_up("left", (e, cx) => {
        // _herdr: source and target by space id, their indexes read now (the list may have moved since the press).
        const pressedId = this.pressedId, overId = this.overId;
        this.pressed = null;
        this.pressedId = null;
        this.over = null;
        this.overId = null;
        const sp = pressedId ? spaces() : [];
        const from = sp.findIndex((s) => s.id === pressedId), to = sp.findIndex((s) => s.id === w.id);
        if (from >= 0 && to >= 0 && overId === w.id && pressedId !== w.id) this.dropSpace(from, to);
        else if (pressedId === w.id && e.click_count === 2 && !w.machine) run("space.rename", { id: w.id }); // _herdr: SIDEBAR SPACE RENAME
        else if (pressedId === w.id) { this.cursor = null; this.openSpace(w.id); }
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .on_hover((over, cx) => { // _herdr: the pin and the fold chevron show while the row is hovered
        const next = over ? w.id : this.hoveredSpace === w.id ? null : this.hoveredSpace;
        if (next !== this.hoveredSpace) { this.hoveredSpace = next; cx.notify(); }
      })
      // _herdr: the hover card's summary is made when the pointer comes in (local spaces only).
      .child(
        h_flex()
          .w_full()
          .min_w(0)
          .gap(9)
          .items_center()
          .when(Boolean(tree), el => el.pl(22).child(svg("mods/workspace-chrome/branch.svg").size(13).text_color(t.dim)))
          .when(!tree && Boolean(icon), el => el.child(image(icon).w(18).h(18).flex_none().rounded(5)))
          .when(!tree && !icon, el => el.child(h_flex().size(18).flex_none().rounded(5).bg(fill).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child([...w.name][0]?.toUpperCase() ?? "?")))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(w.name))
          .when(Boolean(job), (el) => el.child(job)) // SPACE JOB BADGE
          .when(Boolean(badge), (el) => el.child(badge)) // FOLDED MARKS: needs you
          .when(Boolean(git), (el) => el.child(git)) // SPACE GIT BADGE
          .when(!w.machine && hovered, (el) => el.child(
            this.pinButton(t, `space-pin-${w.id}`, this.pinnedSpaces.has(w.id), () => setSpacePin(w, !this.pinnedSpaces.has(w.id)))))
          .when(Boolean(spin), (el) => el.child(spin)) // FOLDED MARKS: none while hovered (the chevron)
          .when(Boolean(foldable) && hovered, (el) => el.child(
            // A press on the chevron does not start a drag or select the space.
            div().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_mouse_up("left", (_e, cx) => cx.stop_propagation())
              .child(foldChevron(t, `space-${w.id}`, !this.isFolded(w), (cx) => this.toggleSpaceFold(w, cx))))),
      );
    return w.machine ? row : this.summaries.wrap(`space-${w.id}`, row, `space:${w.id}`, w.name, t, "left_center", w.id);
  }

  render() {
    this.narrow = isPhone() && Boolean(this.squeezed); // BADGE SQUEEZE
    beginSpinners(this.spin); // _herdr
    const t = theme();
    this.fold.fit();
    const add = () => div().id("space-new").size(22).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); run("space.new"); }).child(svg("mods/workspace-chrome/plus.svg").size(14));
    // _herdr: AUTO-APPROVE PLANS switch (tab-namer reads it; missing = on).
    const auto = shared(AUTO_PLANS) !== false;
    const autoPlans = () => div().id("spaces-auto-plans").size(22).flex_none().flex().items_center().justify_center().rounded(6)
      .text_color(auto ? t.accent : t.dim).hover(s => s.bg(t.hover))
      .tooltip(`Auto-approve plans: ${auto ? "on" : "off"}`)
      .on_mouse_down("left", stop).on_mouse_up("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); setShared(AUTO_PLANS, !auto); cx.notify(); })
      .child(svg("mods/herdr-spaces/auto-plan.svg").size(14));
    if (this.fold.folded) {
      this.summaries.clearHover();
      this.rows = []; // _herdr: no rows to step through
      return this.fold.view({ t, id: "spaces-section", title: "Spaces", actions: [autoPlans(), add()], body: null });
    }
    this.renderPanes = panes();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const snapshot = sidebarSnapshot(sp, this.renderPanes);
    this.summaries.begin(snapshot);
    // _herdr: what the terminal rows read (SPACE TERMINAL ROWS).
    this.snap = snapshot;
    this.kids = new Map();
    this.focus = focused();
    this.listed = new Map(agents().map((a) => [a.address, a.status]));
    for (const k of snapshot.terminals) {
      const parked = this.listed.has(k.address) ? null : parkedState(this.efforts, k.address);
      if (parked) this.listed.set(k.address, parked);
    }
    this.keepSpaceFolds(sp, Date.now());
    this.pinnedSpaces = spacePins(sp);
    this.priorities = spacePriorities(sp); // SPACE PRIORITIES
    this.alias = shared("herdr-tabs.alias"); // read once per render (rows and the focused row use it)
    this.tabPins = pins();
    // A step's focus change lands within 500 ms: the cursor then holds while the focus stays there.
    if (this.cursor && Date.now() - this.cursor.at < 500) this.cursor.landed = focusKey(this.focus);
    const ids = new Set(sp.map(p => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    const spaceRows = this.grouped(t);
    const rows = [...spaceRows, ...this.looseRows(snapshot, t, spaceRows.length > 0)];
    const active = sp.find((s) => s.active);
    // _herdr: the rows the keys step through, in drawn order; the row kept in view: the one stepped to, else the
    // focused terminal's row, else the active space.
    this.rows = rows;
    const cursor = this.cursorRow(this.focus);
    // The focused terminal's row by its key (no scan): the shown alias, else the focused pane's terminal.
    const f = this.focus;
    const focusAddr = this.alias ? this.alias.terminal : snapshot.byPane.get(f?.pane)?.terminal;
    const want = focusAddr && `st-${this.alias ? this.alias.space : f?.space}-${focusAddr}`;
    const termKey = want && rows.some((r) => r.key === want) ? want : null;
    const selected = cursor?.key ?? termKey ?? (active && (rows.some((r) => r.key === `space-${active.id}`) ? `space-${active.id}` : `machine-${active.machine ?? "local"}`));
    const view = this.fold.view({
      t, id: "spaces-section", title: "Spaces", actions: [autoPlans(), add()],
      body: v_flex().id("space-list-body").flex_1().min_h(0)
        // _herdr: BADGE SQUEEZE: the list's width; a redraw only when it crosses SQUEEZE.
        .on_size_change((size, cx) => {
          const width = size?.width / (Number(settings()?.zoom) || 1); // window px -> logical px
          const next = width > 0 && width < SQUEEZE;
          if (!Number.isFinite(width) || next === Boolean(this.squeezed)) return;
          this.squeezed = next;
          cx.notify();
        })
        .child(this.bar.area("space-list", this.follow.view("space-list", rows, selected, { padding: 8, bottom: 14 })
          .on_mouse_up("left", (_e, cx) => { this.pressed = null; this.pressedId = null; this.overId = null; cx.notify(); }),
        { scrollbar: this.follow.bar() })),
    });
    this.summaries.end();
    return view;
  }

  close() {
    this.summaries?.close();
    this.follow?.close();
  }
}
