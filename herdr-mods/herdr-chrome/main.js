// Modified from Herdr's `workspace-chrome` mod (Apache-2.0); see NOTICE.
// _herdr clone of the shipped "workspace-chrome" sidebar header (layout block "brand", or "sidebar-top" since Herdr
// 0.1.19; the footer block keeps the shipped mod). Same logo (Herdr's original icon, SIDEBAR LOGO) and sidebar toggle as the shipped header;
// its search icon opens the action bar (herdr-picker, Cmd+P) instead of the shipped picker. Plus
// the RESUME LIMITED BUTTON (herdr-dev skill, references/sidebar.md) left of search: one click runs
// `bin/limit-resume.py continue --json --notify`, which continues every live agent session whose session file shows
// it stopped on a usage limit, or a Claude turn a lost connection cut (screen-only guesses are skipped). The result
// goes to a macOS notification and to the button's tooltip. Copied in by bin/tab-namer-install.sh (with config.js
// and the spinner).

import { View, div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, run, window, exec, nextCommand } from "herdr";
import { HERDR_DIR } from "./config.js";
import { SpinPool, beginSpinners, spinner } from "./spinner.js";
import { toggleSidebar, isPhone, setRegion, responsiveCommand } from "./responsive.js"; // RESPONSIVE MODES; SIDEBAR OPEN OR HIDDEN
import { openSettings } from "./settings-frame.js"; // SETTINGS DIALOG

const MOD = "herdr-chrome";
const RUN_MS = 180000; // limit-resume.py: scan + parallel sends, each with its own re-check

// limit-resume.py --json rows -> the tooltip line (same counts as its summary() in the notification).
function resultLine(rows) {
  if (!rows.length) return "No session is stopped by a usage limit or a lost connection";
  const count = (test) => rows.filter(test).length;
  const parts = [`${count((r) => r.action === "continued")} resumed`];
  for (const [label, test] of [
    ["sent, not working yet", (r) => r.action === "sent"],
    ["waiting on you", (r) => r.why === "waiting on the user"],
    ["already working", (r) => r.why === "already working"],
    ["unconfirmed", (r) => String(r.why).startsWith("unconfirmed")],
    ["failed", (r) => r.action === "failed"],
  ]) {
    const n = count(test);
    if (n) parts.push(`${n} ${label}`);
  }
  return parts.join(" · ");
}

const clock = () => new Date().toTimeString().slice(0, 5);

export default class HerdrChrome extends View {
  init(_props, cx) {
    this.spin = new SpinPool(cx, 1);
    this.running = false;
    this.last = null; // tooltip text of the last run
    // RESPONSIVE MODES: "herdr-chrome.responsive-<region | mode>" while the sidebar region is the shown one (phone).
    cx.spawn(async () => {
      for (;;) responsiveCommand(await nextCommand());
    });
  }

  button(id, label, action) {
    const t = theme();
    return div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(label);
  }

  resume(cx) {
    if (this.running) return;
    this.running = true;
    cx.notify();
    cx.spawn(async (cx) => {
      let line;
      try {
        const r = await exec(`${HERDR_DIR}/bin/limit-resume.py`, ["continue", "--json", "--notify"], { cwd: HERDR_DIR, timeout: RUN_MS });
        let rows = null;
        try { rows = JSON.parse(r.stdout); } catch { rows = null; }
        line = Array.isArray(rows) ? resultLine(rows) : (r.stderr.trim().split("\n").pop() || `exit ${r.code}`);
      } catch (e) {
        line = `failed: ${String(e?.message ?? e).slice(0, 80)}`;
      }
      this.running = false;
      this.last = `Last: ${line} · ${clock()}`;
      cx.notify();
    });
  }

  render() {
    beginSpinners(this.spin);
    const t = theme();
    // RESPONSIVE MODES: in phone mode the sidebar fills the window; → goes back to the terminal (the mode owns the
    // sidebar, so its toggle is not shown).
    const phone = isPhone();
    const tip = this.running ? "Resuming stopped sessions…"
      : `Resume stopped sessions (usage limits, lost connections)${this.last ? ` (${this.last})` : ""}`;
    const resume = this.button("resume-limited", this.running ? spinner(MOD, 13, t.muted) : svg(`mods/${MOD}/resume.svg`).size(15), (_e, cx) => this.resume(cx))
      .tooltip(tip);
    return h_flex().size_full().bg(t.chrome).pl(14).pr(10).gap(4).items_center().text_size(13.5)
      .when(window()?.platform === "macos" && !window()?.fullscreen, el => el.pl(76))
      .child(h_flex().flex_1().gap(8).items_center().child(image("frame/welcome/herdr.png").size(20).rounded(5)).child(div().font_semibold().text_color(t.foreground).child("Herdr")))
      .child(resume)
      .child(this.button("mod-settings", svg("mods/workspace-chrome/settings.svg").size(15), () => openSettings()).tooltip("Settings (mods)"))
      // The Cmd+P "Go to…" (herdr-picker in search mode), not the shipped picker: spaces and tabs (actions: Cmd+Shift+P).
      .child(this.button("search", svg("mods/workspace-chrome/search.svg").size(15), () => run("mod.open", { name: "herdr-picker" })).tooltip("Go to… (⌘P)"))
      // SIDEBAR OPEN OR HIDDEN: hides the whole sidebar; the tab bar's button shows it again.
      .when(!phone, el => el.child(this.button("sidebar-toggle", svg("mods/workspace-chrome/sidebar.svg").size(15), toggleSidebar).tooltip("Hide sidebar")))
      .when(phone, el => el.child(this.button("phone-terminal", svg("mods/workspace-chrome/chevron-right.svg").size(15), () => setRegion("terminal")).tooltip("Back to the terminal")));
  }
}
