// _herdr: NO IN-APP TOASTS (herdr-dev skill, references/system.md): layout "herdr" picks this mod as its "toast", so
// Herdr's own agent notes and every notify() close at once and show nothing. Agent events reach the user as macOS
// notifications (bin/agent-notify.py); those that wait on the user are also in the sidebar Notifications list
// (herdr-notices).

import { View, div } from "gpui-kit";
import { props, closeOverlay } from "herdr";

export default class QuietToast extends View {
  init() {
    this.closed = null; // the toast overlay already closed
    this.shut();
  }

  // Also on render, in case Herdr hands this copy a new toast.
  shut() {
    const overlay = props()?.overlay;
    if (!overlay || overlay === this.closed) return;
    this.closed = overlay;
    closeOverlay(overlay);
  }

  render() {
    this.shut();
    return div();
  }
}
