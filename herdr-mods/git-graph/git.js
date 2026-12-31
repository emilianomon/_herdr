// Git for the Review dialog and its diff dialog, with no herdr imports so node can test it. Commands are argv
// arrays, never a shell line. (The Git panel's history, labels, menus and actions went with the panel.)

// Reads write nothing under .git (no index refresh or lock, no fsmonitor
// cookie), so a folder watch never wakes for the dialog's own reads. Exception: the two file-list reads of
// reviewFilesArgs, which may refresh .git/index once (STAT-ONLY REWRITES).
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
export const STATUS = ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"];
export const objectId = (s) => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s);

// `git status --porcelain=v1 -z --no-renames`: one NUL-terminated "XY path" per file.
export function parseStatus(text) {
  return text.split("\0").filter(Boolean).map((entry) => {
    const xy = entry.slice(0, 2), path = entry.slice(3);
    const status = xy === "??" ? "A" : xy.includes("U") || xy === "AA" || xy === "DD" ? "U" : xy.includes("D") ? "D" : xy.includes("A") ? "A" : "M";
    return { path, status, untracked: xy === "??" };
  }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// REVIEW DIALOG (references/panels.md): `base`, the merge base of the branch and its target: the working tree is then
// compared with that commit instead of HEAD (commits, staged, unstaged together).
function baseOf(base = null) {
  if (base !== null && !objectId(base)) throw new Error("Invalid commit identity");
  return base ?? "HEAD";
}

// The files the working tree changes against a review base: name-status and numstat, NUL-separated (-z: no quoted
// names), joined by joinFilesZ. STAT-ONLY REWRITES (panels.md, REVIEW DIALOG): these two reads turn
// diff.autoRefreshIndex back on (the later -c wins over READ's), so git compares the content of a file whose timestamp
// alone changed (a tool that rewrites files with the same text) and leaves it out; READ's off value
// made git list every such file as M. Git may then save the fresh timestamps in .git/index once, as a plain git diff does.
export function reviewFilesArgs(base) {
  if (!objectId(base)) throw new Error("Invalid commit identity");
  const diff = ["-c", "diff.autoRefreshIndex=true", "diff", "-z", "--no-renames", "--no-ext-diff", base];
  return { status: [...diff, "--name-status"], numstat: [...diff, "--numstat"] };
}

// For -z output: name-status `S\0path\0`, numstat `add\tdel\tpath\0`.
export function joinFilesZ(statusText, numstatText) {
  const stats = new Map();
  for (const record of numstatText.split("\0").filter(Boolean)) {
    const [a, d, ...path] = record.split("\t");
    stats.set(path.join("\t"), { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" });
  }
  const parts = statusText.split("\0"), files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const s = parts[i], p = parts[i + 1];
    if (!s || !p) continue;
    files.push({ path: p, status: s[0], ...(stats.get(p) ?? { add: 0, del: 0 }) });
  }
  return files;
}

export function diffArgs(base, path) {
  return ["diff", "--no-color", "--no-ext-diff", "--no-textconv", baseOf(base), "--", path];
}

// The listed files' changes in one patch, no context lines, for the diff dialog's search.
export function diffAllArgs(base, paths) {
  return ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U0", "--src-prefix=a/", "--dst-prefix=b/",
    baseOf(base), "--", ...paths.map((p) => `:(literal)${p}`)];
}

// path -> its added and removed lines (lowercase, at most maxText characters) from a diffAllArgs patch,
// only for the wanted paths. Quoted paths (special characters) are skipped; the dialog reads those one by one.
export function diffContent(patch, wanted, maxText = 400000) {
  const parts = new Map();
  let file = null, hunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const rest = line.slice(11), n = (rest.length - 5) / 2, p = rest.slice(2, 2 + n);
      const path = Number.isInteger(n) && rest === `a/${p} b/${p}` && wanted.has(p) ? p : null;
      file = path === null ? null : parts.get(path) ?? { lines: [], size: 0 };
      if (file) parts.set(path, file);
      hunk = false;
    } else if (!file) continue;
    else if (line.startsWith("@@")) hunk = true;
    else if (hunk && (line[0] === "+" || line[0] === "-") && file.size < maxText) {
      const text = line.slice(1, 1 + maxText - file.size).toLowerCase();
      file.lines.push(text);
      file.size += text.length + 1;
    }
  }
  return new Map([...parts].map(([path, f]) => [path, f.lines.join("\n")]));
}

export const rawArgs = (base, file) => (file.status === "D" ? ["show", `${baseOf(base)}:${file.path}`] : null);
