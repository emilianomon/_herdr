import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { layout, run } from "herdr";
// RESPONSIVE MODES: the layout lookup has one source.
import { find } from "./responsive.js";

export const HEAD = 32;
const KEY = "fold.v1";
const WEIGHT = "fold.weight";
const validWeight = (weight) => Number.isFinite(weight) && weight > 0;

export class FoldSection {
  constructor({ node, open, legacy = null, divider = false }) {
    this.node = node;
    this.divider = divider;
    this.open = open;
    this.hidden = null;
    let saved = null;
    try { saved = localStorage.getItem(KEY); } catch {}
    if (saved === null && legacy) {
      try { saved = localStorage.getItem(legacy); } catch {}
    }
    this.weight = null;
    try {
      const weight = Number(localStorage.getItem(WEIGHT));
      if (validWeight(weight)) this.weight = weight;
    } catch {}
    this.savedWeight = this.weight;
    this.folded = saved === "true";
  }

  fit() {
    if (!this.node) return;
    const open = this.open();
    if (!open) {
      if (this.hidden !== true) run("layout.hide", { id: this.node });
      this.hidden = true;
      return;
    }
    if (this.hidden !== false) run("layout.show", { id: this.node });
    this.hidden = false;
    const edge = this.divider ? 1 : 0;
    const now = find(layout(), this.node)?.size ?? {};
    if (this.folded) {
      if (now.weight !== undefined) this.keep(now.weight);
      if (now.px !== HEAD + edge) run("layout.resize", { id: this.node, px: HEAD + edge });
    } else if (open.weight !== undefined) {
      if (validWeight(now.weight)) this.keep(now.weight);
      else run("layout.resize", { id: this.node, weight: this.weight ?? open.weight });
    } else if (now.px !== open.px + edge) {
      run("layout.resize", { id: this.node, px: open.px + edge });
    }
  }

  keep(weight) {
    if (!validWeight(weight)) return;
    this.weight = weight;
    if (weight === this.savedWeight) return;
    try {
      localStorage.setItem(WEIGHT, String(weight));
      this.savedWeight = weight;
    } catch {}
  }

  toggle(cx) {
    this.folded = !this.folded;
    try { localStorage.setItem(KEY, String(this.folded)); } catch {}
    this.fit();
    cx.notify();
  }

  view({ t, id, title, body, actions = [], summary = [], text = 13 }) {
    const frame = v_flex().id(id).size_full().min_h(0).bg(t.chrome).text_size(text)
      .when(this.divider, (el) => el.border_t(1).border_color(t.border));
    return frame
      .child(h_flex().id(`${id}-head`).h(HEAD).flex_none().pl(16).pr(12).gap(6).items_center()
        .cursor_pointer().role("button").accessibility_label(`${this.folded ? "Show" : "Fold"} ${title}`)
        .on_click((_e, cx) => this.toggle(cx))
        .child(div().text_size(11.5).font_medium().text_color(t.dim).child(title))
        .child(div().flex_1())
        .when(this.folded, (el) => el.children(summary))
        .children(actions)
        .child(svg(`mods/workspace-chrome/chevron-${this.folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim)))
      .when(!this.folded, (el) => el.child(body));
  }
}
