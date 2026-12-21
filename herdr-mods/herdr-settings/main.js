// The mods Settings dialog (Cmd+Shift+P "Settings (mods)", the gear of the sidebar header). Herdr's own Settings (Cmd+,) keeps its
// fixed sections; this dialog holds what the mods need. SETTINGS DIALOG (settings-frame.js): centered over a dim, one
// dialog per tab in the same frame. This mod is tab Orchestrator: the Orchestrator folder (INTEGRATION CONTRACT,
// bin/integration.py). Save and Clear run bin/herdr-settings.py (the one writer), then reload the shared copy so every
// mod sees the change at once (settings.js). Tab Subscriptions is t3-limits (role "subscriptions"). Esc or a press
// beside the card closes it (not while Browse's folder chooser is open).

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { theme, exec } from "herdr";
import { HERDR_DIR } from "./config.js";
import { loadSettings } from "./settings.js";
import { settingsFrame } from "./settings-frame.js"; // SETTINGS DIALOG

const SCRIPT = () => `${HERDR_DIR}/bin/herdr-settings.py`;

// One status line from `herdr-settings.py status`: what works with the folder as saved.
export function statusLine(s) {
  if (!s) return "Reading the settings…";
  if (!s.folder) return "No Orchestrator folder: the Orchestrator features are off.";
  if (!s.exists) return "The folder is missing.";
  if (!s.provider) return "No bin/herdr-provider in the folder: only the Orchestrator space and crown work.";
  if (s.error) return `The provider answered with an error: ${s.error}`;
  return s.workflow ? "Provider found: the Orchestrator features are on." : "Provider found, no workflow values (defaults in use).";
}

// The folder a choose-folder dialog returns, without its trailing slash; "" when cancelled.
export const chosenFolder = (stdout) => String(stdout ?? "").trim().replace(/\/+$/, "");

export default class Settings extends View {
  init(_props, cx) {
    this.busy = false;
    this.message = "";
    this.status = null;
    this.folder = InputState.new({ placeholder: "Folder of your Orchestrator (holds bin/herdr-provider)" });
    this.handle = cx.focus_handle();
    this.browsing = false;
    this.folder.focus();
    cx.timer.after(600, () => this.folder.focus());
    this.read(cx);
  }

  read(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-B", SCRIPT(), "status"], { timeout: 15000 });
        this.status = JSON.parse(r.stdout);
        if (!this.folder.value()) this.folder.set_value(this.status.folder || "");
      } catch (e) {
        this.message = `Could not read the settings: ${String(e?.message ?? e).slice(0, 80)}`;
      }
      cx.notify();
    });
  }

  act(cx, args, done) {
    if (this.busy) return;
    this.busy = true;
    this.message = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-B", SCRIPT(), ...args], { timeout: 30000 });
        this.message = r.code === 0 ? done : (r.stderr.trim().split("\n").pop() || `exit ${r.code}`);
        const warning = r.code === 0 && r.stderr.trim().split("\n").pop();
        if (warning) this.message = `${done} ${warning.replace(/^warning: /, "")}`;
        await loadSettings();
      } catch (e) {
        this.message = String(e?.message ?? e).slice(0, 120);
      }
      this.busy = false;
      this.folder.set_value("");
      this.read(cx);
    });
  }

  browse(cx) {
    if (this.browsing) return;
    this.browsing = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("osascript", ["-e", 'POSIX path of (choose folder with prompt "Orchestrator folder")'], { timeout: 600000 });
        const dir = chosenFolder(r.stdout);
        if (r.code === 0 && dir) this.folder.set_value(dir);
      } catch {}
      this.browsing = false;
      cx.notify();
    });
  }

  button(id, label, action, t, primary = false) {
    return div().id(id).h(30).px(12).flex().items_center().rounded(7).border_1().cursor_pointer()
      .border_color(primary ? t.accent : t.border).text_color(primary ? t.accent : t.foreground)
      .when(this.busy, (el) => el.opacity(0.5))
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => action(cx)).child(label);
  }

  orchestratorTab(t) {
    return v_flex().gap(12)
      .child(div().text_color(t.muted).child("Agents opened in this folder are Orchestrators: the crown, the New Orchestrator action, the PR panel's Fix, the menus' Orchestrator links and jobs use it. Leave it empty to turn these features off."))
      .child(h_flex().gap(8).items_center()
        .child(Input.new(this.folder).flex_1().h(34).px(10).rounded(8).border_1().border_color(t.accent).bg(t.background).text_color(t.foreground))
        .child(this.button("herdr-settings-browse", "Browse…", (cx) => this.browse(cx), t)))
      .child(h_flex().gap(8)
        .child(this.button("herdr-settings-save", "Save", (cx) => {
          const dir = this.folder.value().trim();
          if (dir) this.act(cx, ["set", "orchestrator-folder", dir], "Saved.");
        }, t, true))
        .child(this.button("herdr-settings-clear", "Clear", (cx) => this.act(cx, ["clear", "orchestrator-folder"], "Cleared."), t))
        .child(this.button("herdr-settings-refresh", "Reload provider", (cx) => this.act(cx, ["refresh"], "Reloaded."), t)))
      .child(div().text_color(t.dim).child(statusLine(this.status)))
      .when(Boolean(this.message), (el) => el.child(div().text_color(t.foreground).child(this.message)));
  }

  render() {
    const t = theme();
    return settingsFrame({ t, tab: "orchestrator", body: this.orchestratorTab(t), handle: this.handle, outside: () => !this.browsing });
  }
}
