// NOTES VIEW (_herdr; herdr-dev skill, references/panels.md): the permanent Orchestrator's terminal (bin/overseer.py)
// beside or above the one note, in the side panel (its stack "notes-terminal" stands before "panel-body", shown only with
// the child "notes") and in the expanded Notes. Used by herdr-tabs (opens and closes the views) and by space-notes (its
// controller keeps both in step with the terminal and the window). Copied into both by bin/tab-namer-install.sh.
import { layout, run, shared, setShared, openOverlay, closeOverlay, focused } from "herdr";
import { find, notesTerminal, mode, isPhone, overlayMode, panelGeometry, fitDialog, panelOverlay, openPanelOverlay, closePanelOverlay } from "./responsive.js";
import { hasOrchestrator } from "./settings.js";
import { overseerTerminal, workFocus } from "./terminal-icon.js";

// { overlay, terminal, arrange, width, height } of the open expanded Notes, else null.
export const NOTES_DIALOG = "space-notes.dialog";
export const TERMINAL_KEYS = "space-notes.terminal-keys"; // when the open Notes were asked to give the terminal the keyboard
const NOTES_SPLIT = "space-notes.split"; // { row, column }: the two sizes the user dragged the divider to
const NOTES_SIDE_MIN = 640; // from this width the terminal sits left of the note, below it above the note
const NOTES_HYSTERESIS = 40;

function notesArrangement(width, prev = null) {
  if (!(width > 1)) return "row"; // no window size known
  return width >= NOTES_SIDE_MIN - (prev === "row" ? NOTES_HYSTERESIS : 0) ? "row" : "column";
}

const validSplit = (s) => Array.isArray(s) && s.length === 2 && s.every((x) => Number(x?.weight) > 0);

const DIVIDER = { width: 1, color: "border", hover: "accent", active: "accent" };

// The two blocks' sizes: the dragged ones of this arrangement, else half each.
function split(arrange) {
  const saved = shared(NOTES_SPLIT)?.[arrange], min = arrange === "row" ? 240 : 140;
  return (validSplit(saved) ? saved : [{ weight: 1 }, { weight: 1 }]).map((size) => ({ size, min }));
}

// What stands beside the note: a stack of the terminal and of space-notes with one line that says when the terminal is
// back. Herdr takes the terminal's block out as soon as it ends; the stack stays, so the note keeps its place.
// No Orchestrator folder set: nothing (the note alone).
const hasBeside = (terminal) => Boolean(terminal) || hasOrchestrator();
function besideBlock(terminal, arrange) {
  const children = [...(terminal ? [{ id: "notes-overseer", type: "block", content: { terminal } }] : []),
    { id: "notes-line", type: "block", content: { mod: "space-notes", props: { view: "overseer" } } }];
  return { id: "notes-terminal", type: "stack", ...split(arrange)[0], active: children[0].id, children };
}

// The layout of a dialog with the terminal (or its line) and the note.
function notesBody(terminal, arrange, props) {
  return { type: arrange, divider: DIVIDER, children: [besideBlock(terminal, arrange),
    { id: "notes-editor", type: "block", ...split(arrange)[1], content: { mod: "space-notes", props } }] };
}

function panelWidth(root) {
  if (isPhone()) return NOTES_SIDE_MIN / 2; // one region fills the window: always stacked
  return mode() === "wide" ? Number(find(root, "panel")?.size?.px) || panelGeometry().width : panelGeometry().width;
}

// The side panel as it should be now. The terminal shows only with the note, and not while the expanded Notes shows it
// (one terminal is never drawn at two sizes). It stands beside "panel-body", not inside its child: Herdr refuses a mod's
// command whose arguments nest more than 16 levels, which a block inside that child exceeds.
export function syncNotesPanel(terminal = overseerTerminal()) {
  const root = layout(), panel = find(root, "panel"), body = panel?.children?.find((c) => c.id === "panel-body");
  if (!body?.children?.some((c) => c.id === "notes")) return;
  const node = panel.children.find((c) => c.id === "notes-terminal"), show = body.active === "notes" && !shared(NOTES_DIALOG)?.arrange;
  if (node) {
    const sizes = [node.size, body.size], saved = shared(NOTES_SPLIT) ?? {};
    if (validSplit(sizes) && JSON.stringify(sizes) !== JSON.stringify(saved[panel.type])) setShared(NOTES_SPLIT, { ...saved, [panel.type]: sizes });
  }
  const arrange = notesArrangement(panelWidth(root), node ? panel.type : null), beside = hasBeside(terminal);
  const active = terminal ? "notes-overseer" : "notes-line";
  const placed = beside ? node?.active === active && notesTerminal(node) === terminal && panel.type === arrange : !node;
  if (placed) {
    if (node && Boolean(node.hidden) === show) run(show ? "layout.show" : "layout.hide", { id: "notes-terminal" });
    return;
  }
  const next = JSON.parse(JSON.stringify(root)), target = find(next, "panel"), rest = target.children.filter((c) => c.id !== "notes-terminal");
  target.children = beside ? [{ ...besideBlock(terminal, arrange), hidden: !show }, ...rest] : rest;
  target.type = beside ? arrange : "column";
  if (beside) {
    target.divider = DIVIDER;
    Object.assign(find(next, "panel-body"), split(arrange)[1]);
  } else delete target.divider;
  run("layout.set", { layout: next });
}

function dialogPlan(terminal, prev) {
  if (!hasBeside(terminal)) return { terminal: null, arrange: null, width: 1, height: 1 };
  const box = isPhone() ? { width: 1, height: 1 } : fitDialog();
  return { terminal, arrange: isPhone() ? "column" : notesArrangement(box.width, prev), ...box };
}

// The expanded Notes: a dialog of both blocks, else (no Orchestrator folder) space-notes alone: it draws its own margin.
export function openNotesDialog({ prev = null, terminal = overseerTerminal() } = {}) {
  const plan = dialogPlan(terminal, prev), { width, height } = plan;
  const props = { view: "dialog" };
  const spec = plan.arrange ? { kind: "dialog", width, height, layout: notesBody(terminal, plan.arrange, { ...props, framed: true }) }
    : { mod: "space-notes", kind: "dialog", width, height, frame: "none", props };
  setShared(NOTES_DIALOG, { overlay: null, ...plan });
  syncNotesPanel(terminal); // the panel's copy of the terminal goes first
  let overlay = null;
  try { overlay = openOverlay(spec) ?? null; } finally { setShared(NOTES_DIALOG, overlay ? { overlay, ...plan } : null); }
}

export function closeNotesDialog(open = shared(NOTES_DIALOG)) {
  setShared(NOTES_DIALOG, null);
  try { closeOverlay(open?.overlay); } catch { /* already gone */ }
}

// Runs `close` (it closes the side panel or a view of the Notes); when the Orchestrator's terminal had the keyboard,
// the shown tab's terminal (or alias) has it again.
export function closeWithKeys(close) {
  const terminal = overseerTerminal(), had = terminal && focused()?.terminal === terminal;
  const alias = shared("herdr-tabs.alias")?.terminal, pane = workFocus()?.pane;
  close();
  if (had && (alias || pane)) run("pane.focus", alias ? { terminal: alias } : { pane });
}

// The controller's step for an open view: opened again when its terminal, arrangement or the window's size is no longer
// the one it was opened for. `seen`: what the last step saw open; a view that closed because its terminal ended opens
// again. Returns what is open now.
export function refitNotesViews(seen, live, terminal = overseerTerminal()) {
  const open = shared(NOTES_DIALOG), card = panelOverlay(), notesCard = card?.child === "notes" ? card : null;
  const ended = (was) => Boolean(was) && !live(was);
  if (open?.overlay) {
    const plan = dialogPlan(terminal, open.arrange);
    if (["terminal", "arrange", "width", "height"].some((k) => (open[k] ?? null) !== plan[k])) {
      closeNotesDialog(open);
      openNotesDialog({ prev: open.arrange, terminal });
    }
  } else if (!open && ended(seen?.dialog)) openNotesDialog({ terminal });
  if (notesCard && (notesCard.terminal ?? null) !== terminal) {
    closePanelOverlay();
    openPanelOverlay("notes");
  } else if (!card && overlayMode() && ended(seen?.card)) openPanelOverlay("notes");
  return { dialog: shared(NOTES_DIALOG)?.terminal ?? null, card: panelOverlay()?.child === "notes" ? panelOverlay().terminal ?? null : null };
}
