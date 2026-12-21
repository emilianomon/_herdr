import { div } from "gpui-kit";
import { h_flex, SliderState, Slider, SliderTrack, SliderIndicator, SliderThumb } from "gpui-base";
import { theme } from "herdr";

export class FollowScroll {
  constructor() {
    this.extents = new Map();
    this.selected = null;
    this.context = null;
    this.pending = true;
    this.following = true;
    this.viewport = 0;
    this.offset = 0;
    this.total = 0;
    this.horizontal = false;
    this.slider = SliderState.new({ min: 0, max: 1, step: 0.000001, value: 1 });
    this.slider.on("change", (value, cx) => {
      // A press on a track with no length (nothing to scroll) can report NaN: a NaN offset would never clamp
      // back and would hide every item (the tab strip went blank).
      if (!Number.isFinite(value)) { cx.notify(); return; } // the next render resets the slider
      const offset = (this.horizontal ? value : 1 - value) * this.maximum();
      if (Math.abs(offset - this.offset) < 0.01) return;
      this.cancel();
      this.offset = offset;
      cx.notify();
    });
  }

  maximum() {
    return Math.max(0, this.total - this.viewport);
  }

  cancel() {
    this.following = false;
    this.pending = false;
  }

  measure(key, element) {
    return element.on_size_change((size, cx) => {
      if (!Number.isFinite(size.width) || size.width <= 0 || Math.abs((this.extents.get(key) ?? 280) - size.width) < 0.5) return;
      this.extents.set(key, size.width);
      if (this.following) this.pending = true;
      cx.notify();
    });
  }

  view(id, items, selected, { horizontal = false, context = null, gap = 0, padding = 0, bottom = 0 } = {}) {
    this.horizontal = horizontal;
    if (selected !== this.selected || context !== this.context) {
      this.selected = selected;
      this.context = context;
      this.pending = true;
      this.following = true;
    }
    const keys = new Set(items.map((item) => item.key));
    for (const key of this.extents.keys()) if (!keys.has(key)) this.extents.delete(key);
    const sizes = items.map((item) => item.extent ?? this.extents.get(item.key) ?? 280);
    // A NaN offset never clamps back (Math.min / Math.max keep NaN): start over and reveal the selection.
    if (!Number.isFinite(this.offset)) {
      this.offset = 0;
      this.pending = true;
      this.following = true;
    }
    this.total = sizes.reduce((sum, size) => sum + size, 0) + Math.max(0, items.length - 1) * gap + bottom;
    const at = items.findIndex((item) => item.key === selected);
    if (this.pending && at >= 0 && this.viewport > 0) {
      const start = sizes.slice(0, at).reduce((sum, size) => sum + size, 0) + at * gap;
      const end = start + sizes[at];
      if (start < this.offset) this.offset = start;
      else if (end > this.offset + this.viewport) this.offset = Math.min(start, end - this.viewport);
      this.pending = false;
    }
    this.offset = Math.max(0, Math.min(this.maximum(), this.offset));
    const fraction = this.maximum() ? this.offset / this.maximum() : 0;
    const value = horizontal ? fraction : 1 - fraction;
    if (!(Math.abs(this.slider.value() - value) <= 0.000001)) this.slider.set_value(value); // a NaN value is reset too
    const starts = [];
    let position = 0;
    for (const size of sizes) { starts.push(position); position += size + gap; }
    let first = 0, last = items.length;
    if (!horizontal && this.viewport > 0) {
      while (first < items.length && starts[first] + sizes[first] <= this.offset) first++;
      last = first;
      while (last < items.length && starts[last] < this.offset + this.viewport) last++;
      first = Math.max(0, first - 2);
      last = Math.min(items.length, last + 2);
    } else if (!horizontal) last = Math.min(items.length, 2);
    const build = item => item.build ? item.build() : item.element;
    const content = horizontal
      ? h_flex().absolute().left(-this.offset).top(0).h_full().w(this.total).gap(gap).items_center()
        .children(items.map((item, index) => h_flex().id(`${id}-cell-${item.key}`).w(sizes[index]).h_full().flex_none().items_center().child(build(item))))
      : div().absolute().top(-this.offset).left(0).right(0).h(this.total).px(padding)
        .children(items.slice(first, last).map((item, index) => div().id(`${id}-cell-${item.key}`)
          .absolute().top(starts[first + index]).left(padding).right(padding).h(sizes[first + index]).flex_none().child(build(item))));
    return div().id(id).relative().size_full().min_w(0).min_h(0).overflow_hidden()
      .on_scroll_wheel((event, cx) => {
        const delta = horizontal ? event.delta.x || event.delta.y : event.delta.y;
        if (!Number.isFinite(delta)) return;
        this.cancel();
        const next = Math.max(0, Math.min(this.maximum(), this.offset - delta));
        if (next === this.offset) return;
        this.offset = next;
        cx.notify();
      })
      .on_size_change((size, cx) => {
        const extent = horizontal ? size.width : size.height;
        if (!Number.isFinite(extent) || extent <= 0 || extent === this.viewport) return;
        this.viewport = extent;
        this.pending = true;
        this.following = true;
        cx.notify();
      })
      .child(content);
  }

  bar() {
    const horizontal = this.horizontal;
    // Nothing to scroll: no slider at all (a hidden one still took presses on a track of no length).
    if (!this.maximum()) return div().size_full();
    const thumb = Math.min(this.viewport, Math.max(18, this.total ? this.viewport * this.viewport / this.total : this.viewport));
    const axis = horizontal ? "horizontal" : "vertical";
    return Slider.new(this.slider).axis(axis).size_full()
      .child(SliderTrack.new(this.slider).axis(axis).size_full()
        .when(horizontal, (el) => el.px(thumb / 2).py(2))
        .when(!horizontal, (el) => el.py(thumb / 2).px(2))
        .child(SliderIndicator.new(this.slider).axis(axis).relative().size_full()
          .child(SliderThumb.new(this.slider).axis(axis).rounded(4).bg(theme().muted)
            .when(horizontal, (el) => el.w(thumb).h(4).ml(-thumb / 2))
            .when(!horizontal, (el) => el.h(thumb).w(4).mb(-thumb / 2)))));
  }

  close() {
    this.slider.release();
  }
}
