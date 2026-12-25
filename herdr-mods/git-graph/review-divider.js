// _herdr: CHAT DIVIDER (herdr-dev skill, references/panels.md, REVIEW CHAT). The bar between the Review dialog's diff and
// its chat. Herdr moves only the dividers of the window's layout and of tabs, never one of an overlay, and cannot change
// an open overlay: this block follows the drag itself, shows where the edge will land (ReviewDividerLine) and, on release,
// keeps the diff's share (review-chat.js CHAT_SPLIT) and has the main copy re-open the dialog with it (resplit).
import { div } from "gpui-kit";
import { props, theme, settings, shared, setShared, openOverlay, closeOverlay } from "herdr";
import { viewport } from "./responsive.js";
import { CHAT_SPLIT, CHAT_SHARES, CHAT_MINS, CHAT_DIVIDER_PX, CHAT_HEAD_PX, CHAT_FOOT_PX, dialogRect } from "./review-chat.js";
import { reviewMain } from "./review.js";

const FRAME = 1; // the dialog's border
const MOVE_PX = 3; // a press that moves less is a click
const zoom = () => Number(settings()?.zoom) || 1;

// The running drag, shared by the bar and its line (module code is shared by copies): { owner, beside, rect, start, from,
// at, lo, hi, total, moved, line }: the diff's size in logical px as pressed (from) and now (at), start the pointer's.
let drag = null;

// The drag at the pointer's place; both copies see each move, in either order.
function follow(e) {
  const d = drag, by = (d.beside ? e.position.x : e.position.y) / zoom() - d.start;
  if (Math.abs(by) >= MOVE_PX) d.moved = true;
  if (d.moved) d.at = Math.round(Math.max(d.lo, Math.min(d.hi, d.from + by)));
}

export class ReviewDivider {
  init(cx) {
    this.spec = props() ?? {};
    this.waiting = false; // released: the dialog re-opens as soon as nothing holds it
    this.drawn = false;
    // The line's copy can end the drag too (Esc), with no context of this one: the bar follows its state by itself.
    cx.timer.every(40, (cx) => { if (this.drawn !== this.lit()) cx.notify(); });
  }

  lit() { return drag?.owner === this || this.waiting; }

  // The room both sides share, and the diff's size in it now; null without room for both minimums.
  measure() {
    const { arrange, box, share } = this.spec, rect = dialogRect(box), beside = arrange === "beside";
    if (!rect) return null;
    const total = (beside ? rect.width : rect.height - CHAT_HEAD_PX - CHAT_FOOT_PX) - 2 * FRAME - CHAT_DIVIDER_PX;
    const [lo, chatMin] = CHAT_MINS[arrange], hi = total - chatMin;
    if (hi <= lo) return null;
    return { beside, rect, total, lo, hi, from: Math.max(lo, Math.min(hi, share * total)) };
  }

  press(e, cx) {
    cx.stop_propagation();
    if (e.click_count >= 2) { this.cancel(); this.keep(CHAT_SHARES[this.spec.arrange]); return; }
    const m = this.measure();
    if (!m) return;
    drag = { ...m, owner: this, at: m.from, start: (m.beside ? e.position.x : e.position.y) / zoom(), moved: false, line: null };
    cx.notify();
  }

  move(e) {
    if (drag?.owner !== this) return;
    if (e.pressed_button !== "left") { this.cancel(); return; } // a release Herdr never reported
    follow(e);
    if (drag.moved && !drag.line) drag.line = openOverlay({ mod: "git-graph", kind: "popup", frame: "none", at: { x: 0, y: 0 }, width: 1, height: 1, props: { role: "review-divider-line" } });
  }

  release() {
    const d = drag;
    if (d?.owner !== this) return;
    this.cancel();
    if (d.moved && d.at !== Math.round(d.from)) this.keep(d.at / d.total);
  }

  // The drag ends with nothing kept; the line took the keyboard, which goes to the shown tab once it is gone.
  cancel() {
    if (drag?.owner !== this) return;
    const { line } = drag, main = reviewMain(this.spec.overlay);
    drag = null;
    if (!line) return;
    closeOverlay(line);
    main?.act(() => main.refocus())();
  }

  keep(share) {
    const next = Math.round(share * 10000) / 10000;
    if (next === this.spec.share && !this.waiting) return;
    setShared(CHAT_SPLIT, { ...shared(CHAT_SPLIT), [this.spec.arrange]: next });
    reviewMain(this.spec.overlay)?.resplit();
    this.waiting = true;
  }

  render() {
    const t = theme(), dragging = drag?.owner === this, beside = this.spec.arrange === "beside";
    this.drawn = this.lit();
    const bar = div().id("review-chat-divider").size_full().bg(this.drawn ? t.accent : t.border).hover((s) => s.bg(t.accent))
      .on_mouse_down("left", (e, cx) => this.press(e, cx))
      .when(dragging, (el) => el.on_window_mouse_move((e) => this.move(e)).on_window_mouse_up("left", () => this.release()));
    return beside ? bar.cursor_col_resize() : bar.cursor_row_resize();
  }

  close() { this.cancel(); }
}

// The line a drag shows where the diff will end, over the diff and the chat: a clear popup over the window. Herdr closes
// it on Esc, which cancels the drag.
export class ReviewDividerLine {
  init() {
    this.overlay = props()?.overlay ?? null;
    this.origin = null; // the popup's place in the window (Herdr insets it), known from the first move
    this.drawnAt = null; // the edge last drawn: the bar's copy may have moved drag.at already
  }

  move(e, cx) {
    if (!drag) return;
    const z = zoom(), x = (e.position.x - e.local_position.x) / z, y = (e.position.y - e.local_position.y) / z;
    follow(e);
    if (this.drawnAt === drag.at && this.origin.x === x && this.origin.y === y) return;
    this.origin = { x, y };
    this.drawnAt = drag.at;
    cx.notify();
  }

  render() {
    const t = theme(), v = viewport() ?? { width: 0, height: 0 }, d = drag, o = this.origin;
    // A popup is as tall as its content, so the size is given.
    const root = div().id("review-divider-line").relative().w(v.width).h(v.height).on_window_mouse_move((e, cx) => this.move(e, cx));
    if (!d || !o) return root;
    const line = div().absolute().bg(t.accent);
    if (d.beside) return root.cursor_col_resize().child(line.w(CHAT_DIVIDER_PX).h(d.rect.height - 2 * FRAME - CHAT_HEAD_PX - CHAT_FOOT_PX)
      .left(d.rect.x + FRAME + d.at - o.x).top(d.rect.y + FRAME + CHAT_HEAD_PX - o.y));
    return root.cursor_row_resize().child(line.h(CHAT_DIVIDER_PX).w(d.rect.width - 2 * FRAME)
      .left(d.rect.x + FRAME - o.x).top(d.rect.y + FRAME + CHAT_HEAD_PX + d.at - o.y));
  }

  close() {
    if (drag?.line && drag.line === this.overlay) drag.owner.cancel();
  }
}
