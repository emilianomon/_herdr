import { h_flex } from "gpui-base";

// The buttons of the diff dialog footer and the Review's own footer.
export function agentButton(t, id, text, primary, action, disabled = false) {
  return h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1()
    .border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium()
    .when(disabled, (e) => e.opacity(0.5))
    .when(!disabled, (e) => e.cursor_pointer().hover((st) => st.opacity(0.88)).on_click(action))
    .child(text);
}
