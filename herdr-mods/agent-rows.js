// Terminal rows of the Spaces list (_herdr): the rows under each space (references/sidebar.md, SPACE TERMINAL ROWS).
// Copied into herdr-spaces and herdr-tabs by bin/tab-namer-install.sh. The marks: the status mark (spinner, ring, dot,
// dash), the agent name badge (also on tab bar tabs), the model / effort / mode badges and the uncommitted file count
// of an agent, the count badges of a row with sub-rows, a folded row's needs-you badge and spinner, the fold chevron
// and the tree lines of a nested row.
// `efforts`: agent-effort.py's answer by address (model, effort, mode, needs_input, parked), read by herdr-spaces
// every 5 s.
import { div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spinner } from "./spinner.js";

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const EFFORT_LABEL = { medium: "med", minimal: "min" };
const EFFORT_HIGH = new Set(["xhigh", "max"]);
const MODE_COLOR = { plan: "#a78bfa", blocked: "#f87171" };
const WARNING = "#fbbf24"; // the uncommitted count: amber, in the needs-you badge's style

const responseStatus = (address, status, efforts) =>
  status !== "working" && efforts?.[address]?.needs_input === true ? "blocked" : status;
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
export const kidStatus = (k, listed, efforts) => {
  const s = responseStatus(k.address, listed.get(k.address) ?? k.status, efforts);
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};

// The job state of a Claude session parked as a background job (agent-effort.py), else null.
export function parkedState(efforts, address) {
  const s = address ? efforts?.[address]?.parked : null;
  return typeof s === "string" && Object.hasOwn(RANK, s) ? s : null;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function agentIcon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// The status mark at the right of a row. `mod`: the mod whose spinner frames to use.
export function statusMark(mod, t, a) {
  const color = t[a.status] ?? t.dim;
  // A plain terminal reports no status: a short dim dash.
  if (a.status == null) return div().w(7).h(1.5).mx(3).flex_none().rounded(1).bg(t.dim);
  if (a.status === "working") return spinner(mod, 12, t.working).mx(1);
  if (a.status === "blocked") return div().absolute().size(0);
  // Idle: a ring; done: a dot.
  if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
  return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
}

// The plan / needs-you badge: gray border, 10 px text in the state's color at 60% opacity, no background.
const stateBadge = (t, key, state, tip) => div().id(key).flex_none().px(4).rounded(4).border_1()
  .border_color(t.border).text_size(10).text_color(MODE_COLOR[state] + "99")
  .tooltip(tip).child(state === "blocked" ? "needs you" : state);

function modeBadge(t, efforts, address, status, id = address) {
  const mode = efforts?.[address]?.mode;
  const state = status === "blocked" ? "blocked" : mode === "plan" ? "plan" : null;
  if (!state) return div().absolute().size(0);
  return stateBadge(t, `mode-${id}`, state, state === "blocked" ? "Response required" : "Plan mode");
}

function modelBadge(t, efforts, address, id = address) {
  const info = efforts?.[address];
  const model = typeof info?.model === "string" ? info.model : null;
  if (!model) return null;
  const name = (typeof info?.model_name === "string" ? info.model_name : model).toLowerCase();
  return div().id(`model-${id}`).flex_none().max_w(100).px(4).rounded(4).border_1()
    .border_color(t.border).text_size(10).text_color(t.dim).truncate().tooltip(`Model: ${model}`).child(name);
}

function effortBadge(t, efforts, address, id = address) {
  const info = efforts?.[address];
  const effort = typeof info?.effort === "string" ? info.effort : null;
  if (!effort) return null;
  const ultra = info?.ultracode === true;
  return h_flex().id(`ef-${id}`).flex_none().gap(3).items_center().px(4).rounded(4).border_1()
    .border_color(EFFORT_HIGH.has(effort) || ultra ? t.accent : t.border).text_size(10).text_color(t.dim)
    .tooltip(`Effort: ${effort}${ultra ? " · Ultracode on" : ""}`)
    .child(EFFORT_LABEL[effort] ?? effort)
    .when(ultra, el => el.child(div().text_color(t.accent).child("uc")));
}

// AGENT NAME BADGE (references/tabs-panes.md): an agent's hc name shows whole; none without a name.
const agentCodename = (name) => (typeof name === "string" && name ? name : null);

// The agent name badge, right after the title of a Spaces terminal row and of a tab bar tab: the model badge's style.
export function agentNameBadge(t, id, name) {
  const codename = agentCodename(name);
  if (!codename) return null;
  return div().id(`agent-name-${id}`).flex_none().max_w(100).px(4).rounded(4).border_1()
    .border_color(t.border).text_size(10).text_color(t.dim).truncate().tooltip(`Agent: ${name}`).child(codename);
}

// The model, effort and mode badges of an agent row, in that order. `squeeze` (BADGE SQUEEZE, a narrow Spaces list):
// 1 drops the effort badge and the plan badge (`needs you` stays), 2 the model badge too.
export function agentBadges(t, efforts, address, status, id = address, squeeze = 0) {
  const plan = squeeze > 0 && status !== "blocked";
  return [squeeze < 2 ? modelBadge(t, efforts, address, id) : null, squeeze < 1 ? effortBadge(t, efforts, address, id) : null,
    plan ? null : modeBadge(t, efforts, address, status, id)].filter(Boolean);
}

// The uncommitted file count of an agent's repo (UNCOMMITTED COUNT), left of the status: the needs-you badge's style
// (gray border, 10 px text at 60% opacity, no background) in a warning color; the git icon (git-graph/icons/graph.svg), then the
// count.
export function dirtyBadge(t, id, n) {
  const color = WARNING + "99";
  return h_flex().id(`dirty-${id}`).flex_none().gap(3).items_center().px(4).mr(4).rounded(4).border_1()
    .border_color(t.border).text_size(10).text_color(color)
    .tooltip(`${n} uncommitted file${n === 1 ? "" : "s"}`)
    .child(svg("mods/git-graph/icons/graph.svg").size(10).flex_none().text_color(color))
    .child(String(n));
}

// SPACE GIT BADGE: a space row's mark while one or more of its agent terminals have uncommitted files: the dirtyBadge
// style with the Git icon only (the counts stay on the terminal rows); `tip`: one line per such agent.
export function spaceDirtyBadge(t, id, tip) {
  const color = WARNING + "99";
  return h_flex().id(`space-dirty-${id}`).flex_none().items_center().px(4).h(16).rounded(4).border_1()
    .border_color(t.border).text_color(color).tooltip(tip)
    .child(svg("mods/git-graph/icons/graph.svg").size(10).flex_none().text_color(color));
}

// One count badge each for the sub-agents and the plain terminals under a row (open or folded): the agent's icon +
// count (accent border), the terminal glyph + count. Folded, the agent badge takes the most urgent sub-agent's color.
// A tooltip gives the counts; no click (the chevron folds). `kids`: the sub-row terminals; `isAgent(k)`, `statusOf(k)`.
export function countBadges(t, id, kids, { folded, isAgent, statusOf }) {
  const bots = kids.filter(isAgent);
  const top = bots.map(statusOf).reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
  const shells = kids.length - bots.length;
  const botColor = folded ? (t[top] ?? t.dim) : t.dim;
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const tip = [bots.length && plural(bots.length, "agent"), shells && plural(shells, "terminal")].filter(Boolean).join(" · ");
  const badge = (key, pic, n, border, color) => h_flex().id(key).flex_none().gap(3).items_center()
    .px(4).h(16).rounded(4).border_1().border_color(border).text_size(10).text_color(color)
    .when(Boolean(pic), (el) => el.child(pic)).child(String(n));
  return h_flex().id(`counts-${id}`).flex_none().gap(3).items_center().tooltip(tip)
    .when(bots.length > 0, (el) => el.child(badge(`count-ag-${id}`, agentIcon(bots[0].program, 10, botColor), bots.length, t.accent, botColor)))
    .when(shells > 0, (el) => el.child(badge(`count-sh-${id}`,
      svg("mods/workspace-chrome/terminal.svg").size(10).flex_none().text_color(t.dim), shells, t.border, t.dim)));
}

// FOLDED MARKS: a folded row's `needs you` badge (one or more blocked sub-agents) and working spinner (one or more
// working sub-agents), each null when none. `mod`: the mod whose spinner frames to use; `spin: false` (a hovered row,
// where the chevron shows) takes no spinner slot.
export function foldedMarks(mod, t, id, kids, { isAgent, statusOf, spin = true }) {
  let blocked = 0;
  let working = false;
  for (const k of kids) {
    if (!isAgent(k)) continue;
    const s = statusOf(k);
    if (s === "blocked") blocked++;
    else if (s === "working") working = true;
  }
  return {
    badge: blocked ? stateBadge(t, `needs-${id}`, "blocked", `${blocked} agent${blocked === 1 ? " needs" : "s need"} you`) : null,
    spin: working && spin ? spinner(mod, 12, t.working).mx(1) : null,
  };
}

// The fold chevron, at the far right in place of the status while the row is hovered; a click folds / unfolds.
export function foldChevron(t, id, open, toggle) {
  return div()
    .id(`fold-${id}`)
    .size(16)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded(4)
    .text_color(t.dim)
    .tooltip(open ? "Collapse" : "Expand")
    .cursor_pointer()
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click((_e, cx) => {
      cx.stop_propagation();
      toggle(cx);
    })
    .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none());
}

// The tree lines in front of a nested row: "│" a parent line, "├" / "└" a branch, "" a gap.
export function treeLines(t, lines) {
  return lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
    .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
    .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6)));
}
