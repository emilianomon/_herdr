// Terminal rows of the Spaces list (_herdr): the rows under each space (references/sidebar.md, SPACE TERMINAL ROWS).
// Copied into herdr-spaces and herdr-tabs by bin/tab-namer-install.sh. The marks: the status mark (spinner, ring,
// dash), the mode badge (needs you, a task mark or plan) and the uncommitted file count of an agent, a folded row's
// needs-you or task mark badge and spinner, the fold chevron and the tree line of a nested row. Also the agent name badge
// of a tab bar tab and the agent name, model and effort badges of a terminal's hover card (cardBadges).
// `efforts`: agent-effort.py's answer by address (model, effort, mode, needs_input, parked), read by herdr-spaces
// every 5 s.
import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spinner } from "./spinner.js";

const STATES = new Set(["blocked", "done", "working", "idle"]);
const EFFORT_LABEL = { medium: "med", minimal: "min" };
const EFFORT_HIGH = new Set(["xhigh", "max"]);
const MODE_COLOR = { plan: "#a78bfa", blocked: "#f87171", ready: "#4ade80", done: "#60a5fa" };
const MODE_TIP = { plan: "Plan mode", blocked: "Response required", ready: "Ready for review or merge", done: "Task closed" };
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
  return typeof s === "string" && STATES.has(s) ? s : null;
}

// The status mark at the right of a row. `mod`: the mod whose spinner frames to use.
export function statusMark(mod, t, a) {
  // A plain terminal reports no status: a short dim dash.
  if (a.status == null) return div().w(7).h(1.5).mx(3).flex_none().rounded(1).bg(t.dim);
  if (a.status === "working") return spinner(mod, 12, t.working).mx(1);
  if (a.status === "blocked") return div().absolute().size(0);
  // Idle: a ring; any other word: its empty place.
  if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
  return div().size(7).mx(3).flex_none();
}

// The plan / needs-you / task mark badge: gray border, 10 px text in the state's color at 60% opacity, no background.
const stateBadge = (t, key, state, tip) => div().id(key).flex_none().px(4).rounded(4).border_1()
  .border_color(t.border).text_size(10).text_color(MODE_COLOR[state] + "99")
  .tooltip(tip).child(state === "blocked" ? "needs you" : state);

// The mode badge of an agent row: `needs you`, else its task mark (TASK MARKS: "ready" | "done" | null), else `plan`.
// `narrow` (BADGE SQUEEZE, a narrow Spaces list) drops `plan` only.
export function modeBadge(t, efforts, address, status, id, narrow, mark) {
  const plan = !narrow && efforts?.[address]?.mode === "plan";
  const state = status === "blocked" ? "blocked" : mark ?? (plan ? "plan" : null);
  if (!state) return div().absolute().size(0);
  return stateBadge(t, `mode-${id}`, state, MODE_TIP[state]);
}

// A name or model badge: gray border, 10 px dim text, cut at its max width.
const infoBadge = (t, key, tip, text) => div().id(key).flex_none().px(4).rounded(4).border_1()
  .border_color(t.border).text_size(10).text_color(t.dim).truncate().tooltip(tip).child(text);

// AGENT NAME BADGE (references/tabs-panes.md): an agent's hc name shows whole; none without a name. Right after the
// title of a tab bar tab and first on the hover card.
export function agentNameBadge(t, id, name) {
  return typeof name === "string" && name ? infoBadge(t, `agent-name-${id}`, `Agent: ${name}`, name).max_w(100) : null;
}

function modelBadge(t, id, info) {
  const model = typeof info?.model === "string" ? info.model : null;
  if (!model) return null;
  const name = (typeof info.model_name === "string" ? info.model_name : model).toLowerCase();
  return infoBadge(t, `model-${id}`, `Model: ${model}`, name);
}

function effortBadge(t, id, info) {
  const effort = typeof info?.effort === "string" ? info.effort : null;
  if (!effort) return null;
  const ultra = info.ultracode === true;
  return h_flex().id(`ef-${id}`).flex_none().gap(3).items_center().px(4).rounded(4).border_1()
    .border_color(EFFORT_HIGH.has(effort) || ultra ? t.accent : t.border).text_size(10).text_color(t.dim)
    .tooltip(`Effort: ${effort}${ultra ? " · Ultracode on" : ""}`)
    .child(EFFORT_LABEL[effort] ?? effort)
    .when(ultra, el => el.child(div().text_color(t.accent).child("uc")));
}

// CARD AGENT BADGES (references/sidebar.md): an agent's name, model and effort on its hover card, in that order, each
// left out when unknown; a long one is cut at the card's width only. `info`: { model, model_name, effort, ultracode }.
export function cardBadges(t, id, name, info) {
  return [agentNameBadge(t, id, name)?.max_w_full(), modelBadge(t, id, info)?.max_w_full(), effortBadge(t, id, info)].filter(Boolean);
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

// FOLDED MARKS: a folded row's badge (`needs you` for one or more blocked sub-agents, else the task mark of one or more,
// `ready` before `done`; `markOf`) and working spinner (one or more working sub-agents), each null when none. `mod`: the
// mod whose spinner frames to use; `spin: false` (a hovered row, where the chevron shows) takes no spinner slot.
export function foldedMarks(mod, t, id, kids, { isAgent, statusOf, markOf, spin = true }) {
  let blocked = 0;
  const marks = { ready: 0, done: 0 };
  let working = false;
  for (const k of kids) {
    if (!isAgent(k)) continue;
    const s = statusOf(k);
    if (s === "blocked") blocked++;
    else if (s === "working") working = true;
    const mark = markOf(k);
    if (mark) marks[mark]++;
  }
  const mark = marks.ready ? "ready" : marks.done ? "done" : null;
  const tip = (n, text) => `${n} task${n === 1 ? "" : "s"} ${text}`;
  return {
    badge: blocked ? stateBadge(t, `needs-${id}`, "blocked", `${blocked} agent${blocked === 1 ? " needs" : "s need"} you`)
      : mark ? stateBadge(t, `mark-${id}`, mark, tip(marks[mark], mark === "ready" ? "ready for review or merge" : "closed")) : null,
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

// The tree line in front of a nested row.
export function treeLines(t) {
  return div().self_start().mt(-4).w(9).h(17).mr(4).flex_none().border_l(1.5).border_color(t.input).border_b(1.5).rounded_bl(6);
}
