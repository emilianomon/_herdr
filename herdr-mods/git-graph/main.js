import { View } from "gpui-kit";
import { props } from "herdr";
import { ReviewDialog } from "./review.js"; // _herdr: REVIEW DIALOG (Cmd+R, the space row's right-click Review)
import { ReviewPart } from "./review-parts.js"; // _herdr: REVIEW CHAT IN THE DIALOG
import { PushRunner } from "./push-runner.js"; // _herdr: PUSH RUNNER

// One mod, opened only as an overlay (props.role "review"; the Git panel was removed): the Review
// dialog (its project tabs embed the file diff dialog, diff-dialog.js). REVIEW CHAT: the dialog is a layout
// of copies (review-chat.js reviewSpec): "review" (the main copy), "review-head", "review-foot" and "review-chat-card"
// (review-parts.js), with the space's chat terminal beside or below the diff.
// PANEL VIEWS: also the contained Review, the panel-body child "review" (props.view "panel").
// PUSH RUNNER: the 1 px "push-runner" copy in `work` runs every Review Push (push-runner.js).
const PARTS = new Set(["review-head", "review-foot", "review-chat-card"]);

export default class GitGraph extends View {
  init(_props, cx) {
    const role = props()?.role;
    this.part = role === "push-runner" ? new PushRunner() : PARTS.has(role) ? new ReviewPart() : new ReviewDialog();
    this.part.init(cx);
  }

  render(cx) { return this.part.render(cx); }

  close() {
    this.part.close?.();
  }
}
