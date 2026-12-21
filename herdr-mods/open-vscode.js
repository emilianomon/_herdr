// _herdr: opens a folder, or a file of it, in the Visual Studio Code app (local folders only).
import { exec, notify } from "herdr";

const VSCODE_ID = "com.microsoft.VSCode";
const CLI_IN_APP = "Contents/Resources/app/bin/code";
// The bundled CLI of the installed app, wherever it is (Spotlight by bundle id), found once; null: none found.
let cliPath;
async function vscodeCli() {
  if (cliPath !== undefined) return cliPath;
  const r = await exec("mdfind", [`kMDItemCFBundleIdentifier == '${VSCODE_ID}'`]).catch(() => null);
  const app = String(r?.code === 0 ? r.stdout : "").split("\n").map((x) => x.trim()).find((x) => x.endsWith(".app"));
  cliPath = app ? `${app}/${CLI_IN_APP}` : null;
  return cliPath;
}
const fail = (body) => notify({ title: "Open in VS Code failed", body, level: "error" });

// With a file: the folder is the window and the file its active tab (VS Code's bundled CLI
// `code <folder> <file>`, `-g <file>:<line>` with a line; `open -b com.microsoft.VSCode <folder> <file>`
// when the CLI is missing or fails). A file missing from the working tree (deleted, renamed) opens nothing: VS Code
// would show an empty new file. An absolute `file` (a copy outside the folder) opens as is.
export function openInVSCode(root, file, line) {
  const open = (args) => exec("open", ["-b", VSCODE_ID, ...args]).then((r) => { if (r.code !== 0) fail(r.stderr || r.stdout); });
  if (!file) return open([root]).catch((e) => fail(String(e)));
  const full = file.startsWith("/") ? file : `${root}/${file}`;
  const fallback = () => open([root, full]);
  const cli = () => vscodeCli().then((bin) => !bin ? fallback() : exec(bin, line ? [root, "-g", `${full}:${line}`] : [root, full])
    .then((r) => r.code === 0 ? null : fallback(), fallback));
  return exec("test", ["-e", full])
    .then((t) => t.code === 0 ? cli() : notify({ title: "Not in the working tree", body: file, level: "warning" }), cli)
    .catch((e) => fail(String(e)));
}
