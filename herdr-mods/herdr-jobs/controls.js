import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, NumberInput, Popover, Switch, Toggle } from "gpui-base";
// RESPONSIVE MODES: popovers kept inside a narrow panel (responsive.js, copied by bin/tab-namer-install.sh)
import { panelOnDemand, fitWidth } from "./responsive.js";

export function button(id, text, action, t, disabled = false) {
  return div().id(id).h(28).px(10).flex().items_center().rounded(6).text_size(12).bg(t.raised).border_1().border_color(t.border)
    .text_color(disabled ? t.dim : t.foreground)
    .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click(action)).child(text);
}

export function primaryButton(id, text, action, t, disabled = false) {
  return div().id(id).h(28).px(14).flex().items_center().rounded(6).text_size(12).font_semibold()
    .bg(disabled ? t.raised : t.solid).text_color(disabled ? t.dim : t.solid_foreground)
    .when(!disabled, el => el.cursor_pointer().hover(s => s.opacity(0.9)).on_click(action)).child(text);
}

export function section(id, title, rows, t) {
  const head = h_flex().w_full().h(20).items_center()
    .child(div().flex_1().text_size(10.5).font_semibold().text_color(t.muted).child(title.toUpperCase()));
  return v_flex().id(id).w_full().gap(10).p(12).rounded(8).bg(t.surface).border_1().border_color(t.border).child(head).children(rows);
}

export function row(label, control, t, hint = "") {
  return v_flex().w_full().gap(5)
    .child(div().text_size(11).text_color(t.muted).child(label))
    .child(control)
    .when(Boolean(hint), el => el.child(div().text_size(10.5).text_color(t.dim).child(hint)));
}

export function field(state, t, multiline = null) {
  const editor = multiline ?? Input.new(state).h(26);
  return div().w_full().px(8).py(3).rounded(6).border_1().border_color(t.input ?? t.border).bg(t.background)
    .child(editor.w_full().text_size(12).text_color(t.foreground));
}

export function segmented(id, options, value, choose, t) {
  return h_flex().id(id).flex_wrap().p(2).gap(2).rounded(7).bg(t.background).border_1().border_color(t.border)
    .children(options.map(([key, label]) => {
      const on = key === value;
      return div().id(`${id}-${key}`).h(24).px(10).flex().items_center().rounded(5).text_size(11.5).cursor_pointer()
        .bg(on ? t.raised : t.background).text_color(on ? t.foreground : t.muted).when(on, el => el.border_1().border_color(t.border))
        .hover(s => s.text_color(t.foreground)).on_click((_e, cx) => choose(key, cx)).child(label);
    }));
}

export function toggleSwitch(id, on, choose, t) {
  const knob = div().absolute().top(2).left(on ? 14 : 2).size(12).rounded(99).bg(on ? t.accent_foreground ?? t.background : t.muted)
    .transition("left", { duration: 140, easing: "ease-out" });
  const track = div().relative().w(28).h(16).flex_none().rounded(99).bg(on ? t.accent : t.border).child(knob);
  return Switch.new(id).checked(on).on_change((value, cx) => choose(Boolean(value), cx))
    .h(22).flex_none().px(4).rounded(6).cursor_pointer()
    .child(h_flex().h_full().items_center().child(track));
}

export function chips(id, options, selected, flip, t) {
  return h_flex().id(id).gap(4).children(options.map(([key, label]) => {
    const on = selected.includes(key);
    return Toggle.new(`${id}-${key}`).pressed(on).on_change((_value, cx) => flip(key, cx))
      .w(30).h(26).flex().items_center().justify_center().rounded(6).text_size(11.5).cursor_pointer().border_1()
      .border_color(on ? t.accent : t.border).bg(on ? t.accent : t.background).text_color(on ? t.accent_foreground ?? t.foreground : t.muted)
      .hover(s => s.border_color(t.accent)).child(label);
  }));
}

export function stepper(id, state, min, max, t, unit = "", changed = () => {}) {
  const step = (action, cx) => {
    const current = Number(state.value()) || 0;
    state.set_value(String(Math.min(max, Math.max(min, current + (action === "increment" ? 1 : -1)))));
    changed(cx);
  };
  const face = text => h_flex().w(24).h(24).items_center().justify_center().rounded(5).text_size(13).text_color(t.muted)
    .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).child(div().child(text));
  return h_flex().id(id).gap(6).items_center()
    .child(div().w(120).px(4).py(2).rounded(6).border_1().border_color(t.input ?? t.border).bg(t.background)
      .child(NumberInput.new(state).on_step(step).decrement_button(face("−")).increment_button(face("+"))
        .w_full().h(24).text_size(12).text_color(t.foreground)))
    .when(Boolean(unit), el => el.child(div().text_size(11.5).text_color(t.muted).child(unit)));
}

// RESPONSIVE MODES (jobs.md): outside wide mode a dropdown's popover keeps 8 px inside each side of the panel's measured
// width (view.panelWidth, set by the Jobs panel; the window's when not measured yet). Wide: 320 as before.
export function popoverWidth(view) {
  if (!panelOnDemand()) return 320;
  const room = Number(view?.panelWidth) > 0 ? view.panelWidth - 16 : fitWidth(320);
  return Math.max(160, Math.min(320, room));
}

export function dropdown(id, options, value, choose, t, view, search = null) {
  const open = view.openMenu === id;
  const current = options.find(([key]) => key === value);
  const trigger = h_flex().id(`${id}-trigger`).w_full().h(30).px(10).gap(8).items_center().rounded(6).cursor_pointer()
    .border_1().border_color(open ? t.accent : t.input ?? t.border).bg(t.background).hover(s => s.border_color(t.accent))
    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(current ? t.foreground : t.muted).child(current ? current[1] : "Choose…"))
    .when(Boolean(current?.[2]), el => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(current[2])))
    .child(svg("mods/herdr-jobs/chevron.svg").size(12).flex_none().text_color(t.muted));
  const close = cx => {
    if (view.openMenu !== id) return;
    view.openMenu = null;
    view.shut = { id, at: Date.now() };
    search?.set_value("");
    cx.notify();
  };
  const popover = Popover.new(id).anchor("top_left").open(open)
    .on_open_change((value, cx) => {
      if (!value) return close(cx);
      if (view.shut?.id === id && Date.now() - view.shut.at < 400) return;
      view.openMenu = id;
      cx.notify();
    })
    .trigger(trigger);
  if (!open) return popover.content(div());
  const query = (search?.value() ?? "").trim().toLowerCase();
  const shown = options.filter(([key, label, note]) => !query || [key, label, note].some(text => String(text ?? "").toLowerCase().includes(query)));
  const list = v_flex().id(`${id}-list`).max_h(260).overflow_y_scrollbar().gap(1).children(shown.slice(0, 200).map(([key, label, note]) =>
    h_flex().id(`${id}-option-${key}`).h(28).px(8).gap(8).items_center().rounded(5).cursor_pointer()
      .when(key === value, el => el.bg(t.selected ?? t.raised)).hover(s => s.bg(t.hover))
      .on_click((_e, cx) => { close(cx); choose(key, cx); })
      .child(div().w(12).flex_none().text_size(11).text_color(t.accent).child(key === value ? "✓" : ""))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(label))
      .when(Boolean(note), el => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(note)))));
  const content = v_flex().w(popoverWidth(view)).p(4).gap(4).rounded(8).bg(t.popover ?? t.surface).border_1().border_color(t.border).shadow_lg()
    .when(Boolean(search), el => el.child(div().px(6).py(2).rounded(6).border_1().border_color(t.border).bg(t.background)
      .child(Input.new(search).h(24).w_full().text_size(12).text_color(t.foreground))))
    .child(shown.length ? list : div().p(8).text_size(11.5).text_color(t.muted).child("No matches"));
  return popover.content(content);
}
