// Local change (not upstream): the Accounts section's dialog, a part of this mod (props().role "acct-dialog"), opened
// from a row's ⋯ menu or "+ Add account" (Herdr's prompt / confirm look): it types a name (mode "input": Rename, Add)
// or confirms an action (mode "confirm": a removal, red; with tone "normal" and its own `confirm` label, e.g. a reset
// credit's "Use reset"). Props { provider, id, mode, cmd, title, detail, value, key, confirm, tone } (key: the unstored
// live login's). The choice goes to the Settings dialog's Subscriptions tab (the copy that opened the dialog), which
// runs it: request() puts it in shared("t3-limits.request") and sends the mod's "request" command. Names are typed in
// this dialog, not in the tab.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, openOverlay, theme, run, setShared } from "herdr";
// _herdr: RESPONSIVE MODES: the dialog fits the window.
import { fitDialog } from "./responsive.js";

export const REQUEST_KEY = "t3-limits.request";
// A confirm dialog ignores Enter this long after it opens: a held Enter that chose "Remove…" (or "Use a reset…") must
// not confirm it.
const ENTER_GUARD = 400;

function request(payload) {
  setShared(REQUEST_KEY, { ...payload, seq: `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`, at: Date.now() });
  run("t3-limits.request");
}

export function openAccountDialog(dialog) {
  const { width, height } = fitDialog(420, dialog.mode === "confirm" ? 200 : 190);
  openOverlay({ mod: "t3-limits", kind: "dialog", width, height, props: { role: "acct-dialog", ...dialog } });
}

export class AcctDialog {
  init(cx) {
    const p = props() ?? {};
    this.handle = cx.focus_handle();
    this.openedAt = Date.now();
    if (p.mode === "input") {
      this.text = p.value ?? "";
      this.input = InputState.new({ value: this.text, placeholder: "e.g. Work" });
      if (this.text) this.input.set_selected_range({ start: 0, end: this.text.length });
      this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
      this.input.on("submit", () => this.confirm());
      this.focused = true;
      this.input.on("focus", (_e, cx) => { this.focused = true; cx.notify(); });
      this.input.on("blur", (_e, cx) => { this.focused = false; cx.notify(); });
      this.input.focus();
      cx.timer.after(600, () => this.input.focus());
    } else this.handle.focus();
  }

  confirm() {
    const p = props(), label = (this.text ?? "").trim();
    if (p.mode === "input" && !label) return;
    closeOverlay(p.overlay);
    request({ provider: p.provider, id: p.id ?? null, cmd: p.cmd, ...(p.key ? { key: p.key } : {}),
      ...(p.mode === "input" ? { label } : {}) });
  }

  render() {
    const t = theme(), p = props() ?? {}, danger = p.mode === "confirm" && p.tone !== "normal";
    const ready = p.mode !== "input" || Boolean((this.text ?? "").trim());
    const button = (id, text, primary, action) => {
      const bg = primary ? (danger ? t.ansi1 : t.solid) : t.raised;
      const el = h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1().border_color(primary ? bg : t.input).bg(bg)
        .text_color(primary ? (danger ? t.background : t.solid_foreground) : t.foreground).text_size(12.5).font_medium()
        .when(primary && !ready, (e) => e.opacity(0.5)).child(text);
      return primary && !ready ? el : el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click(action);
    };
    return v_flex().id("limits-acct-dialog").track_focus(this.handle).size_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .on_key_down((e, cx) => {
        if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "enter" && p.mode === "confirm") { if (Date.now() - this.openedAt >= ENTER_GUARD) this.confirm(); }
        else return;
        cx.stop_propagation();
      })
      .child(h_flex().items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().child(p.title ?? ""))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .when(p.mode === "input", (el) => el
        .child(div().pt(16).pb(7).text_size(11.5).text_color(t.dim).child("Name"))
        .child(Input.new(this.input).h(36).px(10).rounded(9).border_1().border_color(this.focused ? t.accent : t.input)
          .bg(t.background).text_size(12.8).text_color(t.foreground)))
      .when(Boolean(p.detail), (el) => el.child(div().flex_1().min_h(0).pt(12).text_size(13).text_color(t.muted).child(p.detail)))
      .child(h_flex().pt(20).gap(8).justify_end()
        .child(button("limits-acct-dialog-cancel", "Cancel", false, () => closeOverlay(p.overlay)))
        .child(button("limits-acct-dialog-ok", p.confirm ?? (danger ? "Remove" : "Save"), true, () => this.confirm())));
  }
}
