import { View } from "gpui-kit";
import { props } from "herdr";
import { ReviewDialog } from "./review.js"; // _herdr: REVIEW DIALOG (Cmd+Shift+R, the space row's right-click Review)
import { ReviewPart } from "./review-parts.js"; // _herdr: REVIEW CHAT IN THE DIALOG
import { ReviewDivider, ReviewDividerLine } from "./review-divider.js"; // _herdr: CHAT DIVIDER
import { PushRunner } from "./push-runner.js"; // _herdr: PUSH RUNNER

// One mod, opened only as an overlay (props.role "review"; the Git panel was removed): the Review
// dialog (its project tabs embed the file diff dialog, diff-dialog.js). REVIEW CHAT: the dialog is a layout
// of copies (review-chat.js reviewSpec): "review" (the main copy), "review-head", "review-foot" and "review-chat-card"
// (review-parts.js), with the space's chat terminal beside or below the diff and "review-divider" between them
// (review-divider.js; "review-divider-line" is the line a drag shows).
// PANEL VIEWS: also the contained Review, the panel-body child "review" (props.view "panel").
// PUSH RUNNER: the 1 px "push-runner" copy in `work` runs every Review Push (push-runner.js).
const PARTS = { "push-runner": PushRunner, "review-head": ReviewPart, "review-foot": ReviewPart, "review-chat-card": ReviewPart,
  "review-divider": ReviewDivider, "review-divider-line": ReviewDividerLine };

export default class GitGraph extends View {
  init(_props, cx) {
    this.part = new (PARTS[props()?.role] ?? ReviewDialog)();
    this.part.init(cx);
  }

  render(cx) { return this.part.render(cx); }

  close() {
    this.part.close?.();
  }
}
