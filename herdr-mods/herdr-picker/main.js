// Modified from Herdr's `picker` mod (Apache-2.0); see NOTICE.
// _herdr clone of the shipped "picker" (Cmd+P, keys.json "mod.open:herdr-picker", bound by
// bin/tab-namer-install.sh). Two modes: Cmd+P = search (Spaces, tabs, agents; no actions); Cmd+Shift+P =
// actions (herdr-tabs.palette writes shared MODE, then opens this mod; only the Actions group).
// The Actions group, for the folder of the focused terminal:
// open it in VS Code, "New Orchestrator" (the Cmd+Shift+O command, tab-namer.orc-tab; only with a Settings Orchestrator folder), "Settings (mods)", and "Default agent: <A> → switch to <B>" (Claude or Codex: the agent a new agent tab
// starts, e.g. the Review dialog's Prompt; ./default-agent.js). "New Claude / Codex terminal" also makes that agent the default (most recently selected). Actions follow the filter like tabs do. VS Code: local spaces only.
// "See shortcuts" (last action) opens the herdr-help sheet (the Cmd+/ shortcuts).
// Search mode: a "Spaces" group (one row per space, Enter shows it), then the tabs. Re-clone (mod.clone {name: "picker"}) and re-add the actions if the shipped picker changes.
//
// Go to a tab. Drops from the Terminals layout's space chip (popup, at: "top"). Spaces with
// something that needs you come first, quiet spaces (no agent running)
// fold into "earlier". Type to filter, ↑/↓ and Enter to go, ctrl+d to close
// a tab, Esc to leave. Last rows: new work (a tab here, a space on this
// computer or on each connected machine).

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spinner, SpinPool, beginSpinners } from "./spinner.js"; // _herdr: stepped spinner views (spinner.js)
import { agents, spaces, terminals, panes, run, hc, exec, notify, knownAgents, theme, settings, props, closeOverlay, shared, setShared } from "herdr";
import { spaceIcon } from "./space-icon.js";
import { AGENTS, defaultAgent, otherAgent, setDefaultAgent } from "./default-agent.js";
import { displayProgram, notesIcon, workFocus } from "./terminal-icon.js";
import { closeTab } from "./tab-pins.js"; // _herdr: Ctrl+D records the tab (CLOSED TERMINALS); an Orchestrator asks first (ORCHESTRATOR CLOSE CONFIRM)
import { openPanel, FORCE, viewport } from "./responsive.js"; // _herdr: RESPONSIVE MODES
import { hasOrchestrator, refreshSettings } from "./settings.js"; // _herdr: the Settings Orchestrator folder
import { openSettings } from "./settings-frame.js"; // _herdr: SETTINGS DIALOG

// _herdr: the actions. `need`: "local" = a folder on this machine (VS Code); "space" = the shown space is local (Review).
const LAYOUT_WORDS = ["layout", "responsive", "mobile"];
export function layoutMatch(a, f) {
  if (f.length < 3) return false;
  if (LAYOUT_WORDS.some((w) => w.startsWith(f))) return true;
  const word = LAYOUT_WORDS.find((w) => f.startsWith(`${w} `));
  return !!word && a.label.toLowerCase().slice("layout: ".length).includes(f.slice(word.length + 1).trim());
}

// _herdr: REVIEW DIALOG / PANEL VIEWS: the "Review changes", "Answer questions", "Open feedbacks" and "Open notes" / "Open Overseer" actions run herdr-tabs
// show-<item>: the item in its view (contained in the side panel or its dialog, the one used last), never closed by the
// action; the Review is shown only while the shown tab's terminal is in a git repo (this.git, checked as the picker
// opens).
// REVIEW DIALOG: true when `cwd` sits in a git work tree (the Review action shows only there, as Cmd+Shift+R).
export async function inGitRepo(cwd) {
  if (!cwd) return false;
  try {
    const r = await exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd });
    return r?.code === 0 && String(r.stdout ?? "").trim() === "true";
  } catch { return false; }
}

const ACTIONS = [
  { id: "pr", label: "Open pull requests", keys: "pr", icon: { svg: "mods/herdr-tabs/rocket.svg" } },
  { id: "jobs", label: "Open Jobs", icon: { svg: "mods/herdr-jobs/clock.svg" } },
  { id: "notes", label: "Open notes", keys: "notes" }, // its icon, and "Open Overseer" with an Orchestrator folder: actionList
  // REVIEW DIALOG: the Review action is in the actions list too.
  { id: "review", label: "Review changes", keys: "review git diff push fetch", icon: { svg: "mods/workspace-chrome/git-compare.svg" }, need: "space" },
  // _herdr: QUESTIONS FEED: the Questions dialog, as Cmd+Shift+E.
  { id: "questions", label: "Answer questions", keys: "questions answer pending permissions plans feed", icon: { svg: "mods/herdr-questions/message-circle-question.svg" } },
  // _herdr: ORCHESTRATOR FEEDBACKS: listed only while an Orchestrator folder is set (actionList).
  { id: "feedbacks", label: "Open feedbacks", keys: "feedback warnings", icon: { svg: "mods/herdr-feedbacks/message-circle-warning.svg" } },
  ...Object.entries(AGENTS).map(([key, h]) => ({ id: key, label: `New ${h.label} terminal`, agent: key, fallback: [h.launcher] })),
  // _herdr: NEW ORCHESTRATOR: the Cmd+Shift+O command (tab-namer.orc-tab: p1Model's harness, in the Orchestrator folder
  // and space of the Settings); listed only while a folder is set; it does not change the default agent.
  { id: "orchestrator", label: "New Orchestrator", icon: { svg: "mods/herdr-tabs/crown.svg", color: "#e8b34b" } },
  { id: "default-agent" }, // label and icon per render (actionList)
  // _herdr: RESPONSIVE MODES: force a window mode, or go back to the window's own (auto). Listed only while typing
  // (e.g. "layout"), so the Actions group keeps its size.
  // Matched only on a deliberate filter: 3+ letters of "layout" / "responsive" / "mobile", or "layout <mode>", so a filter
  // such as "tab" or "desk" still selects its tab or space first.
  { id: "layout-auto", label: "Layout: auto (by window width)", keys: "responsive mobile", layout: "auto", icon: { svg: "mods/workspace-chrome/monitor.svg" } },
  { id: "layout-wide", label: "Layout: desktop", keys: "responsive wide", layout: "wide", icon: { svg: "mods/workspace-chrome/monitor.svg" } },
  { id: "layout-tablet", label: "Layout: tablet", keys: "responsive", layout: "tablet", icon: { svg: "mods/workspace-chrome/monitor.svg" } },
  { id: "layout-phone", label: "Layout: phone", keys: "responsive mobile", layout: "phone", icon: { svg: "mods/workspace-chrome/monitor.svg" } },
  { id: "vscode", label: "Open in VS Code", icon: { image: "mods/herdr-picker/vscode.svg" }, need: "local" },
  // _herdr: the mods Settings dialog (tab Orchestrator: the Orchestrator folder).
  { id: "settings", label: "Settings (mods)", keys: "settings preferences orchestrator folder subscriptions accounts", icon: { svg: "mods/workspace-chrome/settings.svg" } },
  { id: "shortcuts", label: "See shortcuts", keys: "keys keybinds keyboard help", icon: { svg: "mods/herdr-picker/keyboard.svg" } },
  // Cmd+Shift+P opens these actions now, so Herdr's own command palette (app.palette, its old key) is reached here.
  { id: "palette", label: "Command palette", keys: "herdr commands", icon: { svg: "mods/herdr-picker/keyboard.svg" } },
];
// _herdr: ACTIONS MODE: herdr-tabs.palette (Cmd+Shift+P) writes { mode: "actions", at } and opens this mod (mod.open
// takes no props); a value under 2 s old opens the actions mode and is cleared, anything else the search mode.
export const MODE = "herdr-picker.mode", MODE_FRESH_MS = 2000;
export function takeMode(now = Date.now()) {
  const m = shared(MODE);
  if (!m) return "search";
  setShared(MODE, null);
  return m.mode === "actions" && typeof m.at === "number" && now - m.at < MODE_FRESH_MS ? "actions" : "search";
}
// _herdr: the actions with the default-agent toggle filled in (label: the current default, icon: the one it switches to).
function actionList() {
  return ACTIONS.filter((a) => !["orchestrator", "feedbacks"].includes(a.id) || hasOrchestrator()).map((a) => (a.id === "notes" ? { ...a, label: hasOrchestrator() ? "Open Overseer" : a.label, icon: { svg: notesIcon() } } : a.id !== "default-agent" ? a : {
    ...a,
    label: `Default agent: ${AGENTS[defaultAgent()].label} → switch to ${AGENTS[otherAgent()].label}`,
    agentIcon: otherAgent(),
  }));
}
// _herdr: the list may grow to 560px (shipped: 320) so the Actions group shows without scrolling.
const MAX_LIST = 560;
// _herdr: RESPONSIVE MODES: the overlay is 0.96 of the window with no frame (mod.json); the view draws its own card,
// 640 px at most (the shipped popup width), centered, so a 360-480 px window still fits it. A press beside it closes.
const CARD = 640, SHARE = 0.96;
const cardWidth = (max = CARD) => {
  const v = viewport();
  return v ? Math.min(max, Math.floor(v.width * SHARE)) : max;
};
const isPick = (r) => r && (r.kind === "ctx" || r.kind === "new" || r.kind === "space" || r.kind === "action" || r.kind === "goto" || r.kind === "earlier");
// _herdr: the row a filter selects, as the shipped picker does: the first matching tab, else the first row (an empty
// filter keeps the first row, the first action).
export function firstPick(pickable, filter) {
  return filter ? Math.max(0, pickable.findIndex((r) => r.kind === "ctx")) : 0;
}

function openApp(app, path) {
  exec("open", ["-a", app, path])
    .then((r) => { if (r.code !== 0) notify({ title: `Open in ${app} failed`, body: r.stderr || r.stdout, level: "error" }); })
    .catch((e) => notify({ title: `Open in ${app} failed`, body: String(e), level: "error" }));
}

const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

// Space colors, kept by space id in shared "space.colors": a theme
// color name ("ansi6") or a picked #rrggbb. A space seen without one gets
// the theme color fewest spaces use, once; every mod does the same in the
// same order, so they agree, and adding or renaming spaces moves nothing.
const PROJECT_COLORS = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
function spaceColors() {
  const ids = new Set(spaces().map((p) => p.id));
  const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
  let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
  for (const p of spaces()) {
    if (kept[p.id] || p.name === "~") continue;
    const uses = (c) => Object.values(kept).filter((v) => v === c).length;
    kept[p.id] = PROJECT_COLORS.reduce((best, c) => (uses(c) < uses(best) ? c : best));
    changed = true;
  }
  if (changed) setShared("space.colors", kept);
  return kept;
}
function spaceColor(t, p) {
  if (p.name === "~") return t.dim;
  const c = spaceColors()[p.id] ?? PROJECT_COLORS[0];
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
}

export default class Picker extends View {
  init(_props, cx) {
    this.spin = new SpinPool(cx); // _herdr: stepped spinners
    this.filter = "";
    this.mode = takeMode(); // _herdr: "search" (Cmd+P) or "actions" (Cmd+Shift+P)
    this.input = InputState.new({ placeholder: this.mode === "actions" ? "Run an action…" : "Go to a tab, space or agent…" });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      this.at = firstPick(this.rows().filter(isPick), this.filter); // _herdr: typing selects the first matching tab
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.go(this.rows().filter(isPick)[this.at], cx));
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.at = null;
    this.scroll = 0;
    this.showEarlier = false;
    this.machines = [];
    this.handle = cx.focus_handle();
    // _herdr: the folder the actions use = the focused terminal's, else the shown space's folder.
    const f = workFocus(), space = spaces().find((s) => s.active);
    this.cwd = f?.cwd || space?.folder || null;
    this.machine = space?.machine ?? null;
    this.known = [];
    // REVIEW DIALOG: Review changes only while the shown tab's terminal is in a git repo.
    this.git = false;
    if (this.mode === "actions" && f?.cwd && !this.machine) cx.spawn(async (cx) => { this.git = await inGitRepo(f.cwd); cx.notify(); });
    cx.spawn(async (cx) => {
      try { this.known = await knownAgents({ on: this.machine }); } catch {}
      cx.notify();
    });
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => m.state === "connected" && !m.temporary).map((m) => m.name);
      } catch {}
      cx.notify();
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  // _herdr: ACTIONS MODE (Cmd+Shift+P): only the Actions group. Hidden filter words (`keys`) match from their start only.
  actionRows(f) {
    const out = [];
    const local = this.git && spaces().some((s) => s.active && !s.machine); // Review: a git terminal of a shown local space
    const acts = actionList().filter((a) => (a.need !== "local" || (this.cwd && !this.machine)) && (a.need !== "space" || local) && (a.layout ? layoutMatch(a, f) : (!f || a.label.toLowerCase().includes(f) || (a.keys ?? "").split(" ").some((w) => w.startsWith(f)))));
    if (acts.length) {
      out.push({ kind: "acthead" });
      for (const a of acts) out.push({ kind: "action", a });
    }
    return out;
  }

  rows() {
    const f = this.filter.toLowerCase();
    if (this.mode === "actions") return this.actionRows(f);
    const all = agents();
    const live = terminals().filter((x) => x.state === "live");
    const teamOf = (addrs) => {
      let n = 0;
      const walk = (a) => live.filter((x) => x.parent === a).forEach((k) => (n++, walk(k.address)));
      addrs.forEach(walk);
      return n;
    };
    const groups = spaces().map((w) => {
      const ctxs = w.tabs
        .map((ctx) => {
          const mine = all.filter((a) => a.tab === ctx.id);
          return { w, ctx, mine, team: teamOf(mine.map((a) => a.address)) };
        })
        .filter((c) => !f || [w.name, c.ctx.name, ...c.mine.map((a) => displayProgram(a).name ?? "")].join(" ").toLowerCase().includes(f));
      return { w, ctxs };
    });
    const busy = groups.filter((p) => p.w.status && p.ctxs.length);
    const quiet = groups.filter((p) => !p.w.status && p.ctxs.length);
    busy.sort((a, b) => (b.w.status === "blocked") - (a.w.status === "blocked"));
    const out = [];
    // _herdr: SEARCH MODE: the Spaces group (go to a space) first, then the tabs; no actions.
    const gos = spaces().filter((w) => !f || (w.name ?? "").toLowerCase().includes(f));
    if (gos.length) {
      out.push({ kind: "spacehead" });
      for (const w of gos) out.push({ kind: "goto", w });
    }
    const add = (p) => {
      out.push({ kind: "head", w: p.w });
      for (const c of p.ctxs) out.push({ kind: "ctx", ...c });
    };
    busy.forEach(add);
    if (quiet.length) {
      out.push({ kind: "earlier", count: quiet.length });
      if (this.showEarlier || f) quiet.forEach(add);
    }
    out.push({ kind: "new" });
    out.push({ kind: "space", machine: null });
    for (const m of this.machines) out.push({ kind: "space", machine: m });
    return out;
  }

  go(r, cx) {
    if (!r) return;
    // _herdr: as in the shipped picker, Enter (or a click) on "earlier" folds / unfolds the quiet spaces and stays open.
    if (r.kind === "earlier") {
      this.showEarlier = !this.showEarlier;
      this.at = this.rows().filter(isPick).findIndex((x) => x.kind === "earlier");
      this.input.focus();
      cx?.notify();
      return;
    }
    this.close();
    if (r.kind === "ctx") run("tab.select", { id: r.ctx.id });
    else if (r.kind === "new") run("tab.new");
    else if (r.kind === "space") run("space.new", { machine: r.machine ?? "" });
    else if (r.kind === "action") this.act(r.a);
    else if (r.kind === "goto") run("space.select", { id: r.w.id });
  }

  // _herdr: runs one action in this.cwd.
  act(a) {
    try {
      if (a.id === "default-agent") {
        const next = otherAgent();
        setDefaultAgent(next);
        notify({ title: `Default agent: ${AGENTS[next].label}`, body: `New agent tabs start ${AGENTS[next].label}` });
      } else if (a.id === "orchestrator") {
        run("tab-namer.orc-tab");
      } else if (["review", "questions", "feedbacks", "notes"].includes(a.id)) {
        run(`herdr-tabs.show-${a.id}`); // PANEL VIEWS
      } else if (["pr", "jobs"].includes(a.id)) {
        openPanel(a.id); // RESPONSIVE MODES: below 1100 px it opens on demand (phone: the panel region)
      } else if (a.layout) {
        setShared(FORCE, a.layout); // RESPONSIVE MODES: Layout: auto / desktop / tablet / phone
      } else if (a.agent) {
        // The most recently selected agent becomes the default agent.
        if (a.agent in AGENTS) setDefaultAgent(a.agent);
        const known = this.known.find((k) => k.key === a.agent && k.installed);
        let argv = known?.run ?? a.fallback;
        // _herdr: on this machine, start it through its launcher (bin/herdr-claude / herdr-codex): it drops a Claude
        // session env the terminal may have inherited, else claude saves no transcript and cannot be resumed.
        const launcher = AGENTS[a.agent]?.launcher;
        if (!this.machine && launcher && argv?.[0] === a.agent) argv = [launcher, ...argv.slice(1)];
        run("tab.new", { argv, ...(this.cwd ? { folder: this.cwd } : {}) });
      } else if (a.id === "palette") {
        run("app.palette");
      } else if (a.id === "shortcuts") {
        run("mod.open", { name: "herdr-help" });
      } else if (a.id === "settings") {
        openSettings();
      } else if (a.id === "vscode") {
        openApp("Visual Studio Code", this.cwd);
      }
    } catch (e) {
      notify({ title: `${a.label} failed`, body: String(e), level: "error" });
    }
  }

  // _herdr: an action's icon: its own svg / png, the agent's program icon, else "›".
  actIcon(t, a) {
    if (a.icon?.svg) return svg(a.icon.svg).size(14).flex_none().text_color(a.icon.color ?? t.muted);
    if (a.icon?.image) return image(a.icon.image).w(14).h(14).flex_none();
    const key = a.agent ?? a.agentIcon;
    const k = key && this.known.find((x) => x.key === key);
    if (k?.icon) return k.tint ? svg(k.icon).size(14).flex_none().text_color(k.color ?? t.muted) : image(k.icon).w(14).h(14).flex_none();
    return div().w(14).flex_none().text_color(t.muted).child("›");
  }

  glyph(t, st) {
    if (st === "working") return spinner("herdr-picker", 12, t.working);
    return div().w(12).flex_none().text_color(t[st] ?? t.dim).child(st === "idle" ? "○" : st ? "●" : "·");
  }

  render() {
    refreshSettings();
    beginSpinners(this.spin); // _herdr
    const t = theme();
    const cardW = cardWidth(), narrowCard = cardW < CARD;
    const rows = this.rows();
    const pickable = rows.filter(isPick);
    // _herdr: opens on the first row of the list (the first action); the arrows move it.
    if (this.at === null) this.at = 0;
    this.at = Math.min(this.at, pickable.length - 1);
    const sel = pickable[this.at];
    // One continuous strip: each row (and the group title before it) at a fixed
    // y. Scrolling moves the strip only as far as it takes to keep the selected
    // row in view, so the arrows can't run the selection off the list.
    const H = { head: 29, earlier: 35, new: 36, ctx: 32, space: 32, acthead: 22, action: 32, spacehead: 26, goto: 32 };
    const tops = [];
    let y = 0;
    rows.forEach((r) => { tops.push(y); y += H[r.kind] ?? 32; });
    const total = y;
    const height = Math.min(MAX_LIST, this.listHeight ?? MAX_LIST);
    const fixed = total > height;
    const maxScroll = Math.max(0, total - height);
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));
    const si = rows.indexOf(sel);
    if (si >= 0) {
      if (tops[si] < this.scroll) this.scroll = tops[si];
      if (tops[si] + (H[sel.kind] ?? 32) > this.scroll + height) this.scroll = tops[si] + (H[sel.kind] ?? 32) - height;
    }
    const place = (el, i) =>
      fixed
        ? el.absolute().left(0).right(0).top(tops[i] - this.scroll).bottom(height - (tops[i] + (H[rows[i].kind] ?? 32) - this.scroll))
        : el;
    const visible = (i) => !fixed || (tops[i] + (H[rows[i].kind] ?? 32) > this.scroll && tops[i] < this.scroll + height);

    // _herdr: a space's favicon in place of its letter (space-icon.js).
    const ps = panes();
    const icons = new Map(spaces().map((w) => [w.id, spaceIcon(w, ps)]));
    const avatar = (w) => icons.get(w.id)
      ? image(icons.get(w.id)).w(18).h(18).flex_none().rounded(5)
      : h_flex().size(18).flex_none().rounded(5).bg(spaceColor(t, w)).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child([...(w.name ?? "")][0]?.toUpperCase() ?? "?");
    const row = (r) => {
      if (r.kind === "spacehead") {
        return h_flex().px(10).pt(8).pb(3).items_center()
          .text_size(11).font_semibold().text_color(t.dim).child("Spaces");
      }
      if (r.kind === "goto") {
        const on = r === sel;
        return h_flex()
          .id(`pk-go-${r.w.id}`)
          .mx(4)
          .px(10)
          .h(32)
          .items_center()
          .rounded(7)
          .gap(10)
          .cursor_pointer()
          .when(on, (el) => el.bg(t.hover))
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.go(r))
          .child(avatar(r.w))
          .child(div().flex_1().truncate().text_color(t.foreground).when(r.w.active, (d) => d.font_semibold()).child(r.w.name))
          .when(r.w.active, (el) => el.child(div().text_size(11).text_color(t.dim).child("here")))
          .when(Boolean(r.w.status), (el) => el.child(this.glyph(t, r.w.status)));
      }
      if (r.kind === "head") {
        return h_flex()
          .px(10)
          .pt(10)
          .pb(3)
          .gap(8)
          .items_center()
          .text_size(11)
          .font_semibold()
          .text_color(t.dim)
          .child(avatar(r.w))
          .child(r.w.name);
      }
      if (r.kind === "earlier") {
        return h_flex()
          .id("pk-earlier")
          .mt(6)
          .px(10)
          .py(6)
          .border_t(1)
          .border_color(t.border)
          .text_size(12)
          .text_color(t.dim)
          .cursor_pointer()
          .when(r === sel, (el) => el.text_color(t.foreground).bg(t.hover))
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => this.go(r, cx))
          .child(`earlier: ${r.count} quiet space${r.count > 1 ? "s" : ""} ${this.showEarlier ? "▴" : "▾"}`);
      }
      const on = r === sel;
      if (r.kind === "acthead") {
        const where = this.cwd ? this.cwd.replace(/\/+$/, "").split("/").pop() : "";
        return h_flex().px(10).pt(4).pb(3).gap(8).items_center()
          .text_size(11).font_semibold().text_color(t.dim)
          .child("Actions").when(Boolean(where), (el) => el.child(div().font_normal().truncate().child(`· ${where}`)));
      }
      if (r.kind === "action") {
        return h_flex()
          .id(`pk-act-${r.a.id}`)
          .mx(4)
          .px(10)
          .h(32)
          .items_center()
          .rounded(7)
          .gap(10)
          .text_color(t.foreground)
          .cursor_pointer()
          .when(on, (el) => el.bg(t.hover))
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.go(r))
          .child(this.actIcon(t, r.a))
          .child(div().flex_1().truncate().child(r.a.label));
      }
      if (r.kind === "new" || r.kind === "space") {
        const label = r.kind === "new" ? "new tab" : r.machine ? `new space on ${r.machine}` : "new space";
        return h_flex()
          .id(r.kind === "new" ? "pk-new" : `pk-space-${r.machine ?? "here"}`)
          .mx(4)
          .when(r.kind === "new", (el) => el.mt(4))
          .px(10)
          .h(32)
          .items_center()
          .rounded(7)
          .gap(8)
          .text_color(t.muted)
          .cursor_pointer()
          .when(on, (el) => el.bg(t.hover))
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.go(r))
          .child(div().w(12).child("+"))
          .child(label);
      }
      const who = r.mine.map((a) => displayProgram(a).name ?? "agent").join(" · ");
      const here = r.w.active && r.ctx.active;
      return h_flex()
        .id(`pk-${r.ctx.id}`)
        .mx(4)
        .px(10)
.h(32)
        .rounded(7)
        .gap(10)
        .items_center()
        .cursor_pointer()
        .when(on, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover))
        .on_click(() => this.go(r))
        .child(this.glyph(t, r.ctx.status))
        .child(div().flex_1().truncate().text_color(t.foreground).when(here, (d) => d.font_semibold()).child(r.ctx.name))
        .when(r.ctx.status === "blocked", (el) => el.child(div().text_size(11).text_color(t.blocked).child("needs you")))
        .when(r.ctx.status === "done", (el) => el.child(div().text_size(11).text_color(t.done).child("finished")))
        // _herdr: on a narrow card the agent names truncate, so the tab name keeps its room.
        .child(div().text_size(11).text_color(t.dim).when(narrowCard, (d) => d.max_w(Math.round(cardW * 0.3)).truncate()).child(who + (r.team ? `  +${r.team}` : "")));
    };

    // _herdr: the card (RESPONSIVE MODES): the look of Herdr's popup frame, drawn here (mod.json frame "none").
    const card = v_flex()
      .id("picker")
      .track_focus(this.handle)
      .w_full()
      .max_w(CARD)
      .min_h(0)
      .p(18)
      .gap(10)
      .bg(t.popover)
      .border_1()
      .border_color(t.border)
      .rounded_lg()
      .shadow_lg()
      .overflow_hidden()
      .text_size(13)
      .on_mouse_down_out(() => this.close())
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") return this.close();
        if ((k === "down" || k === "up") && !pickable.length) return; // _herdr: actions mode with no match: nothing to move to
        if (k === "down") this.at = (this.at + 1) % pickable.length;
        else if (k === "up") this.at = (this.at + pickable.length - 1) % pickable.length;
        else if (k === "d" && e.modifiers.control) {
          if (sel?.kind === "ctx") {
            this.close();
            closeTab(sel.ctx.id, null, { askPinned: false });
          }
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child(this.mode === "actions" ? "Actions" : "Go to…")).child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(
        h_flex().h(36).flex_none().px(10).gap(8).items_center().rounded(9).border_1().border_color(t.accent).bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
      )
      .child(
        v_flex()
          .id("pk-list")
          .on_size_change((size, cx) => {
            this.listHeight = size.height / settings().zoom;
            cx.notify();
          })
          .h(Math.min(MAX_LIST, total))
          .min_h(0)
          .mb(6)
          .when(fixed, (el) =>
            el.overflow_hidden().on_scroll_wheel((e, cx) => {
              this.scroll = Math.max(0, Math.min(this.scroll - e.delta.y, maxScroll));
              // The selection follows the wheel, so the next frame doesn't scroll back to it.
              while (this.at < pickable.length - 1 && tops[rows.indexOf(pickable[this.at])] < this.scroll) this.at++;
              while (this.at > 0 && tops[rows.indexOf(pickable[this.at])] + (H[pickable[this.at].kind] ?? 32) > this.scroll + height) this.at--;
              cx.notify();
            }))
          .children(rows.map((r, i) => (visible(i) ? place(row(r), i) : null)).filter(Boolean)),
      );
    return v_flex().id("picker-frame").w_full().min_h(0).items_center().child(card);
  }
}
