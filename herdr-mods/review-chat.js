// _herdr: REVIEW CHAT (herdr-dev skill, references/panels.md). The Review dialog (Cmd+Shift+R, the
// space row's Review, the contained Review's expand button) is one layout overlay in parts:
// on top the project tabs and the diff header (git-graph role "review-head"), at the bottom the buttons ("review-foot"),
// between them the diff ("review", the main copy that owns the state) and, beside it (a wide dialog) or below it (a
// narrow one, a phone), the space's chat terminal: a Claude session bin/review-chat.py starts once per space on the
// user's first click in the chat card ("review-chat-card") (hc label review.chat=<space id>, no pane, no herdr.space
// label, so no space, tab or Spaces row shows it). It answers questions on the code under review and sends the user's
// instructions to the space's Orchestrator. It ends with its space (herdr-tabs prunes it) or when the Orchestrator's cleanup calls bin/review-chat.py close.
// Herdr cannot change an open overlay: a window resize, a mode change or a moved CHAT DIVIDER re-opens it (refitReview,
// review.js), the chat and what the Review shows kept. Copied into herdr-tabs, herdr-menu and git-graph by bin/tab-namer-install.sh.
import { exec, openOverlay, closeOverlay, setShared, shared, terminals, spaces } from "herdr";
import { fitDialog, isPhone, viewport, takeCarry } from "./responsive.js";
import { HERDR_DIR } from "./config.js";
import { isReviewChat, agentLike, workFocus, inOrchestratorHome } from "./terminal-icon.js";

const CHAT_REVIEW_FLAG = "git-graph.review"; // review.js REVIEW (the Review dialog's open flag)
export const CHAT_ROOT = `${HERDR_DIR.replace(/\/+$/, "").replace(/\/[^/]+$/, "")}/.review-chat`;
const CHAT_SCRIPT = `${HERDR_DIR}/bin/review-chat.py`;
const CHAT_ENSURE_MS = 30000;
export const CHAT_HEAD_PX = 74, CHAT_FOOT_PX = 48; // the tab strip (34) + the diff header (40); the buttons row
// A dialog this wide shows the chat beside the diff, else below it; 40 px of hysteresis keeps a resize near the edge
// from flipping it back and forth.
const CHAT_BESIDE_PX = 1000, CHAT_BESIDE_HYSTERESIS = 40;
// CHAT DIVIDER: Herdr never moves a divider of an overlay's layout, so the bar between the diff and the chat is a block of
// ours (git-graph role "review-divider", review-divider.js) and no boundary here is resizable. The diff's share of the
// room, dragged once per arrangement, is kept for every space; both sides keep their minimum.
export const CHAT_SPLIT = "git-graph.review-chat-split"; // { beside, below }
export const CHAT_SHARES = { beside: 0.7, below: 0.6 };
export const CHAT_MINS = { beside: [480, 320], below: [200, 160] }; // px: the diff, the chat
export const CHAT_DIVIDER_PX = 5;

// The Orchestrator the user looks at in the reviewed space (an agent with its folder in an Orchestrator home), so the chat sends to
// it; null otherwise, also when the focus sits in another space (the space row's Review): bin/review-chat.py then finds
// the space's own, as hover-summary.js orchestratorOf does.
function shownOrchestrator(space) {
  const f = workFocus();
  const cwd = String(f?.cwd ?? "");
  if (!f?.terminal || f.space !== space || f.terminal.includes("/") || !inOrchestratorHome(cwd)) return null;
  const record = (terminals() ?? []).find((t) => t?.address === f.terminal);
  return record && agentLike(record) && !isReviewChat(record) ? f.terminal : null;
}

// The space's live chat in Herdr's snapshot (it can still list one ended a moment ago: ensure --no-start confirms it).
function listedChat(space, all = terminals()) {
  return (all ?? []).find((t) => t?.state === "live" && isReviewChat(t) && t.labels["review.chat"] === space)?.address ?? null;
}

// "beside" or "below" for a dialog `width` px wide (a share of the window: the whole of it, a phone).
function chatArrangement(width, prev = null) {
  if (isPhone() || !(width > 1)) return "below";
  const at = CHAT_BESIDE_PX + (prev === "below" ? CHAT_BESIDE_HYSTERESIS : prev === "beside" ? -CHAT_BESIDE_HYSTERESIS : 0);
  return width >= at ? "beside" : "below";
}

function chatShare(arrange) {
  const saved = Number(shared(CHAT_SPLIT)?.[arrange]);
  return saved > 0 && saved < 1 ? saved : CHAT_SHARES[arrange];
}

// The dialog's overlay: head, the diff with the chat (or its card) beside or below, foot. opts: orc (the Orchestrator
// to send to), opened (presses after it reach the dialog), carry (review.js viewState: what the dialog showed), prev (the
// arrangement it had).
function reviewSpec(space, chat, { orc = null, opened = Date.now(), carry = null, prev = null } = {}) {
  const box = isPhone() ? { width: 1, height: 1 } : fitDialog();
  const arrange = chatArrangement(box.width, prev);
  const mod = (role, extra = {}) => ({ type: "block", content: { mod: "git-graph", props: { role, space, ...extra } } });
  const body = mod("review", { parts: true, orc, opened, carry, arrange, box, ...(chat ? { chat } : {}) });
  const side = chat ? { type: "block", content: { terminal: chat } } : mod("review-chat-card");
  const share = chatShare(arrange), [bodyMin, sideMin] = CHAT_MINS[arrange];
  const middle = { type: arrange === "beside" ? "row" : "column", resizable: false, children: [
    { ...body, size: { weight: share }, min: bodyMin },
    { ...mod("review-divider", { arrange, box, share }), size: { px: CHAT_DIVIDER_PX } },
    { ...side, size: { weight: 1 - share }, min: sideMin }] };
  const layout = { type: "column", resizable: false, children: [{ ...mod("review-head"), size: { px: CHAT_HEAD_PX } }, middle, { ...mod("review-foot"), size: { px: CHAT_FOOT_PX } }] };
  return { kind: "dialog", modal: true, ...box, layout };
}

// The dialog box in logical px (window px / zoom; Herdr centers a dialog): only a press outside it closes the Review.
export function dialogRect(box) {
  const v = viewport();
  if (!v || !box) return null;
  const px = (want, size) => (want > 1 ? Math.min(want, size) : size * (want ?? 1));
  const width = px(box.width, v.width), height = px(box.height, v.height);
  return { x: (v.width - width) / 2, y: (v.height - height) / 2, width, height };
}

// Open the space's Review with its chat. A space whose chat runs shows it (bin/review-chat.py ensure --no-start confirms
// it first, about 60 ms: never from terminals() alone); otherwise the dialog opens at once with the chat card, and the
// chat starts on the user's first click there (review.js startChat). The REVIEW flag is written at once (a second Cmd+Shift+R
// while it waits cancels the open); `opened` lets the dialog take the Cmd+Shift+P and Cmd+Opt+arrow presses made
// meanwhile. The view an expand handed over is taken now, before any wait.
export function openReviewWithChat(space) {
  const orc = shownOrchestrator(space), carry = takeCarry("review");
  const seen = Date.now(), fromShown = spaces().find((s) => s.active)?.id === space;
  const open = (chat) => {
    const overlay = openOverlay(reviewSpec(space, chat, { orc, opened: seen, carry }));
    setShared(CHAT_REVIEW_FLAG, { overlay: overlay ?? null, space, seen: Date.now() });
  };
  if (!listedChat(space)) { open(null); return; }
  setShared(CHAT_REVIEW_FLAG, { overlay: null, space, seen });
  const settle = (chat) => {
    const flag = shared(CHAT_REVIEW_FLAG);
    if (!flag || flag.seen !== seen || flag.overlay) return; // closed meanwhile (Cmd+Shift+R again), or another open won
    // Another space shows now: the open is dropped (GIT TERMINAL ONLY keeps it closed then too).
    if (fromShown && spaces().find((s) => s.active)?.id !== space) { setShared(CHAT_REVIEW_FLAG, null); return; }
    open(chat);
  };
  exec("python3", [CHAT_SCRIPT, "ensure", "--space", space, "--no-start"], { timeout: CHAT_ENSURE_MS }).then((r) => {
    let chat = null;
    try { chat = r.code === 0 ? JSON.parse(r.stdout).terminal ?? null : null; } catch { chat = null; }
    settle(chat);
  }, () => settle(null));
}

// Start the space's chat (the card's click): {terminal} or {error}.
export function startChat(space, orc = null) {
  return exec("python3", [CHAT_SCRIPT, "ensure", "--space", space, ...(orc ? ["--prefer", orc] : [])], { timeout: CHAT_ENSURE_MS }).then((r) => {
    try {
      const chat = r.code === 0 ? JSON.parse(r.stdout).terminal ?? null : null;
      if (chat) return { terminal: chat };
    } catch { /* the error below */ }
    return { error: (r.stderr || r.stdout || "").trim().split("\n").pop() || "the chat did not start" };
  }, (e) => ({ error: String(e?.message ?? e) }));
}

// Re-open the dialog `overlay` (a resize, a mode change, the chat started, a moved CHAT DIVIDER): the flag moves to
// the new overlay, so the old copy's close() leaves it; the chat terminal keeps running. Returns the new overlay id.
export function refitReview(overlay, space, chat, opts) {
  setShared(CHAT_REVIEW_FLAG, { overlay: null, space, seen: Date.now() });
  closeOverlay(overlay);
  const next = openOverlay(reviewSpec(space, chat, { ...opts, opened: Date.now() }));
  setShared(CHAT_REVIEW_FLAG, { overlay: next ?? null, space, seen: Date.now() });
  return next;
}

// The chats whose space is gone (closed, or its task finished): true when bin/review-chat.py prune has work.
export function orphanChats(spaceIds, all = terminals()) {
  return (all ?? []).some((t) => t?.state === "live" && isReviewChat(t) && !spaceIds.has(t.labels["review.chat"]));
}

export function pruneChats() {
  return exec("python3", [CHAT_SCRIPT, "prune"], { timeout: 60000 }).catch(() => null);
}
