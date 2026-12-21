// _herdr: opens a local repository in the Fork app (Git header and file diff dialog, right of VS Code).
import { exec, notify } from "herdr";

const fail = (body) => notify({ title: "Open in Fork failed", body, level: "error" });

export function openInFork(root) {
  return exec("open", ["-a", "Fork", root])
    .then((r) => { if (r.code !== 0) fail(r.stderr || r.stdout); })
    .catch((e) => fail(String(e?.message ?? e)));
}
