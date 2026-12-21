// _herdr: the "working" spinner, shared by herdr-spaces, herdr-tabs, app-link, herdr-picker,
// tab-switcher, pr-flow, git-graph, herdr-chrome and herdr-questions (copied in by bin/tab-namer-install.sh, which also
// writes the frames spin/0.svg .. spin/<STEPS-1>.svg into each of those mods).
//
// Each spinner is a small retained view that shows a pre-rotated frame of the ring (no rotated
// image corners: the stray dots of the native spin). The ring turns in STEPS steps a turn,
// 4 a second. Every step redraws the whole window and rebuilds the mod that
// holds the spinner (GPUI marks the parent views dirty): at 60 steps a second that kept the UI thread
// 76-84% busy and held typed keys; at 12 a second, with 16-23 ms a redraw, the steps
// alone still took 19-36% of it (bin/ui-load.py). Steps start on wall-clock
// boundaries, so the pools of all mods step together: one window redraw a step, not one per pool.
// The step timer runs only while spinners are shown.
//
// Use, per view (pool per view: one app-link copy per pane):
//   init(_p, cx) { this.spin = new SpinPool(cx); }
//   render()     { beginSpinners(this.spin); ... spinner(MOD, 12, t.working) ... }
// spinner() takes a slot of the pool that is rendering now; with no free slot (or no pool)
// it falls back to the native spin. A short pool grows on the next watch tick.
import { View, div, svg } from "gpui-kit";

const TURN_MS = 2000; // one turn
const STEPS = 8; // steps a turn = frame files spin/0.svg .. spin/7.svg, 45 degrees apart: 4 window redraws a second
const STEP_MS = TURN_MS / STEPS;
const WATCH_MS = 250; // starts the step timer, grows the pool
const IDLE_MS = 700; // a spinner not drawn for this long is not shown: the step timer stops (longer than a step and a watch tick)

const stepNow = () => Math.floor((Date.now() % TURN_MS) / STEP_MS) % STEPS;

const slots = new Map(); // slot id -> { mod, size, color, seen }
let nextId = 1;

class SpinView extends View {
  init(props) { this.id = props?.id; }
  render() {
    const s = slots.get(this.id);
    if (!s || !s.mod) return div();
    s.seen = Date.now();
    return svg(`mods/${s.mod}/spin/${stepNow()}.svg`).size(s.size).flex_none().text_color(s.color);
  }
}

let current = null; // the pool of the view rendering now

export class SpinPool {
  constructor(cx, size = 8) {
    this.items = []; // { id, entity }
    this.used = 0; // slots taken in the last render
    this.short = 0; // slots missing in the last render
    this.timer = null;
    this.step = -1;
    this.grow(cx, size);
    this.watching = cx.timer.every(WATCH_MS, (cx) => this.watch(cx));
  }

  // A pool whose view goes while its window stays (a re-read Review tab) stops its watch.
  stop() {
    this.watching?.cancel?.();
    this.watching = null;
  }

  grow(cx, n) {
    for (let k = 0; k < n; k++) {
      const id = nextId++;
      slots.set(id, { mod: null, size: 12, color: null, seen: 0 });
      this.items.push({ id, entity: cx.new(SpinView, { id }) });
    }
  }

  begin() {
    this.used = 0;
    this.short = 0;
  }

  take(mod, size, color) {
    if (this.used >= this.items.length) { this.short++; return null; }
    const it = this.items[this.used++];
    const s = slots.get(it.id);
    s.mod = mod; s.size = size; s.color = color;
    return it.entity;
  }

  shown() {
    const now = Date.now();
    for (let k = 0; k < this.used; k++) if (now - slots.get(this.items[k].id).seen < IDLE_MS) return true;
    return false;
  }

  arm(cx) {
    const wait = Math.ceil(STEP_MS - (Date.now() % TURN_MS) % STEP_MS) + 1;
    this.timer = cx.timer.after(wait, (cx) => this.tick(cx));
  }

  tick(cx) {
    this.timer = null;
    if (!this.shown()) { this.step = -1; return; }
    const step = stepNow();
    if (step !== this.step) {
      this.step = step;
      for (let k = 0; k < this.used; k++) cx.notify(this.items[k].entity);
    }
    this.arm(cx);
  }

  watch(cx) {
    if (this.short > 0) { this.grow(cx, this.short + 4); this.short = 0; cx.notify(); return; }
    if (!this.used) return;
    // Wakes the slots now and then: a spinner shown again renders, and the step timer starts.
    if (!this.timer) {
      for (let k = 0; k < this.used; k++) cx.notify(this.items[k].entity);
      if (this.shown()) this.arm(cx);
    }
  }
}

// The working spinner element: a box of `size` holding a spinner view of the pool that
// renders now, else the native spin (clipped, so its turning corners stay hidden).
export function spinner(mod, size, color) {
  const entity = current?.take(mod, size, color);
  if (entity) return div().size(size).flex_none().child(entity);
  const big = size * 1.5;
  const off = (big - size) / 2;
  return div().relative().size(size).flex_none().overflow_hidden()
    .child(svg(`mods/${mod}/spin-ring.svg`).absolute().left(-off).top(-off).size(big).text_color(color).spin(TURN_MS));
}

// Call first in render(): spinner() then takes slots of `pool` (none: native spin).
export function beginSpinners(pool) {
  current = pool ?? null;
  pool?.begin();
}
