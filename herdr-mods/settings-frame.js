// SETTINGS DIALOG: the mods Settings dialog, centered in the window over a dim like every other dialog. Each tab is
// its own dialog with the same frame (title, Esc, the tab strip) and size: Orchestrator is the herdr-settings mod,
// Subscriptions a copy of t3-limits (role "subscriptions"). A tab click closes the open dialog and opens the other at
// the same place. Copied by bin/tab-namer-install.sh into herdr-settings, t3-limits, herdr-chrome and herdr-picker.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { openOverlay, closeOverlay, props } from "herdr";
// DIALOG MARGIN: the dialog's size inside the window.
import { fitDialog } from "./responsive.js";

export const SETTINGS_TABS = [["orchestrator", "Orchestrator"], ["subscriptions", "Subscriptions"]];
const SETTINGS_SIZE = [720, 560];
const TAB_MODS = { orchestrator: { mod: "herdr-settings", props: {} }, subscriptions: { mod: "t3-limits", props: { role: "subscriptions" } } };

// Opens the Settings dialog at a tab (default Orchestrator); returns the overlay id.
export function openSettings(tab = "orchestrator") {
  const to = TAB_MODS[tab] ?? TAB_MODS.orchestrator;
  return openOverlay({ mod: to.mod, kind: "dialog", ...fitDialog(...SETTINGS_SIZE), props: to.props });
}

// The frame around one tab's body: the title, Esc (closes the dialog), the tab strip and the body, which scrolls.
// `t`: the theme; `id`: the root element's id; `outside`: when given, a press on the dim closes the dialog while it
// returns true (the Subscriptions tab gives none: its account dialogs sit over it).
export function settingsFrame({ t, tab, body, id = "herdr-settings-card", handle = null, outside = null }) {
  const own = props()?.overlay;
  const close = () => { if (own) closeOverlay(own); };
  const tabs = h_flex().gap(4).children(SETTINGS_TABS.map(([key, name]) =>
    div().id(`herdr-settings-tab-${key}`).px(10).py(4).rounded(6).cursor_pointer()
      .text_color(tab === key ? t.foreground : t.muted).when(tab === key, (el) => el.bg(t.hover))
      .on_click(() => { if (tab === key) return; close(); openSettings(key); }).child(name)));
  let root = v_flex().id(id).size_full().min_h(0).p(18).gap(14).bg(t.popover).text_size(12.5).text_color(t.foreground);
  if (handle) root = root.track_focus(handle);
  if (outside) root = root.on_mouse_down_out(() => { if (outside()) close(); });
  return root
    .on_key_down((e) => { if (e.key === "escape") close(); })
    .child(h_flex().h(22).flex_none().items_center().justify_between()
      .child(div().text_size(15).font_semibold().text_color(t.foreground).child("Settings"))
      .child(div().id("herdr-settings-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(close).child("Esc")))
    .child(tabs)
    .child(v_flex().id(`${id}-body`).flex_1().min_h(0).overflow_y_scroll().child(body));
}
