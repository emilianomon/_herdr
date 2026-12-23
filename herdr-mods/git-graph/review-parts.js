// _herdr: REVIEW CHAT IN THE DIALOG (herdr-dev skill, references/panels.md, REVIEW CHAT). The
// Review dialog is a layout of git-graph copies (review-chat.js reviewSpec): this view is its head (role "review-head":
// the project tabs and the diff header), its foot ("review-foot": Edit, Fetch, Push) or the chat card
// ("review-chat-card": Start chat). It draws from the main copy (review.js, role "review", the same overlay), which owns
// every state: it redraws when the main copy did; a press here reaches the main copy through its queue (act) or poke.
import { div } from "gpui-kit";
import { props, theme } from "herdr";
import { reviewMain } from "./review.js";
import { SpinPool, beginSpinners } from "./spinner.js";

export class ReviewPart {
  init(cx) {
    this.spec = props() ?? {};
    this.seen = -1;
    this.spin = new SpinPool(cx, 2); // the Push, Fetch and Start chat spinners drawn here
    cx.timer.every(40, (cx) => {
      const rev = reviewMain(this.spec.overlay)?.rev ?? -1;
      if (rev === this.seen) return;
      this.seen = rev;
      cx.notify();
    });
  }

  render() {
    beginSpinners(this.spin);
    const t = theme(), main = reviewMain(this.spec.overlay);
    if (!main) return div().id(`git-graph-${this.spec.role}`).size_full().bg(t.popover);
    const part = this.spec.role === "review-head" ? main.headPart(t) : this.spec.role === "review-foot" ? main.footPart(t) : main.chatCard(t);
    // The keyboard goes back to the shown tab after a press here (its ↑↓, ⌘F and Esc keep working).
    return div().id(`git-graph-${this.spec.role}`).size_full().on_mouse_up("left", () => { main.poke(); main.refocus(); }).child(part);
  }

  close() {
    this.spin?.stop?.();
  }
}
