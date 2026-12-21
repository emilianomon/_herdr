// Fade scrollbar (_herdr). Copied into herdr-spaces by bin/tab-namer-install.sh.
// A vertical scroll area whose bar shows only while the list scrolls (or the pointer is on the bar),
// fading in and out with an opacity transition. The built-in `overflow_y_scrollbar()` bar cannot fade,
// so the area scrolls with `overflow_y_scroll()` and a placed `Scrollbar` (matched by id) draws the bar.
import { div } from "gpui-kit";
import { v_flex, Scrollbar } from "gpui-base";

const HOLD = 900; // ms the bar stays after the last scroll
const FADE = { duration: 220, easing: "ease-out" };

export class FadeScrollbar {
  constructor() {
    this.shown = false;
    this.over = false; // pointer on the bar
    this.task = null;
  }

  // A scroll (or the pointer leaving the bar): show the bar, hide it HOLD ms after the last one.
  poke(cx) {
    this.task?.cancel();
    if (!this.shown) { this.shown = true; cx.notify(); }
    this.task = cx.timer.after(HOLD, (cx) => {
      this.task = null;
      if (this.over) return;
      this.shown = false;
      cx.notify();
    });
  }

  // `list`: the rows' container (no id, no overflow). Returns it as a scroll area with the fading bar.
  area(id, list, { scrollbar = null } = {}) {
    return v_flex().relative().flex_1().min_h(0)
      .on_scroll_wheel((_e, cx) => this.poke(cx))
      .child(scrollbar ? list : list.id(id).size_full().overflow_y_scroll().on_scroll_wheel((_e, cx) => this.poke(cx)))
      .child(div().id(`${id}-bar`).absolute().top(0).bottom(0).right(0).w(10)
        .opacity(this.shown ? 1 : 0).transition("opacity", FADE)
        .on_hover((on, cx) => {
          this.over = on;
          if (on) { this.task?.cancel(); if (!this.shown) { this.shown = true; cx.notify(); } }
          else this.poke(cx);
        })
        .child(scrollbar ?? Scrollbar.vertical(id).mode("always").size_full()));
  }
}
