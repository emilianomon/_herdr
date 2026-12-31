import { exec } from "herdr";
import { cheapModel, cheapEffort } from "./models.js";

const GENERATE_SYSTEM = [
  "You write git commit messages that follow the common git convention (git and Linux kernel docs, the \"seven rules\").",
  "The input is git output for one repository: branch, recent commit subjects, status, diff stat, diff and the start",
  "of new files. Reply with ONLY the commit message: no quotes, code fences, comments or explanation.",
  "SUBJECT (first line): \"<type>: <description>\" with no emoji (the emoji is added for you). Type is exactly one of:",
  "- feature: new or changed behaviour, a new option, screen, command or endpoint",
  "- bugfix: a fix of wrong behaviour",
  "- chore: docs, config, refactors, dependencies, tooling, tests, formatting; nothing a user sees",
  "- hotfix: ONLY when the branch starts with \"hotfix/\" (an urgent fix for production)",
  "No scope in parentheses, no other prefix (ignore prefixes such as \"Herdr:\" in the recent subjects). The",
  "description starts with a lowercase imperative verb (it completes \"If applied, this commit will ...\": \"add\", not",
  "\"added\" or \"adds\"; names and acronyms keep their case), names the effect of the whole change, not a list of files;",
  "the whole line is 50 characters or fewer, never more than 72; no period at the end.",
  "BODY: leave it out only for a tiny, obvious change. Otherwise add one blank line, then these sections in this",
  "order, each a heading line alone with its text right under it and one blank line between sections:",
  "💡 Why",
  "1-3 short sentences: the problem or the reason for the change.",
  "🔧 Changes",
  "\"- \" bullets of what changed, each starting with the area it touches (\"Diff: ...\", \"Jobs panel: ...\").",
  "📝 Docs",
  "\"- \" bullets of documentation-only changes (README, AGENTS.md, guides); leave the section out when there are none.",
  "Wrap lines at 72 columns. Say WHAT changed and WHY, not HOW the code does it. If the diff holds several unrelated",
  "changes, the subject names the main one and Changes lists the others. No other emoji, no Markdown headings, bold",
  "or links; backticks only around code names. A breaking change adds a last line \"BREAKING CHANGE: <what breaks>\".",
  "NEVER name an AI agent or assistant (Claude, Codex, Grok, Copilot, ChatGPT, an LLM) as author, helper or tool of the",
  "commit: no co-author, sign-off or \"generated with\" lines.",
].join("\n");
const GENERATE = [
  "export ENABLE_CLAUDEAI_MCP_SERVERS=false CLAUDE_CODE_AUTO_CONNECT_IDE=0 CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL=1",
  "g() { git --no-optional-locks -c core.fsmonitor=false \"$@\"; }",
  "{",
  "  echo '### Branch'; g rev-parse --abbrev-ref HEAD 2>/dev/null",
  "  echo '### Recent commit subjects'; g log -12 --format=%s 2>/dev/null",
  // $3 model, $4 effort (empty: none passed). GH013 RECUT: arguments 5 and 6 = the target commit and the tree of the
  // work, whose diff the message describes.
  "  base=$5 tree=$6",
  "  if [ -n \"$base\" ]; then d() { g diff \"$base\" \"$tree\" \"$@\"; }; else d() { g diff --cached \"$@\"; }; echo '### Status'; g status --short --untracked-files=all; fi",
  "  echo '### Diff stat'; d --stat --no-color --no-ext-diff --no-textconv",
  "  echo '### Diff'; d --no-color --no-ext-diff --no-textconv",
  "} | head -c 80000 | claude -p --model \"$3\" ${4:+--effort \"$4\"} --no-session-persistence --settings '{\"disableAllHooks\":true}' " +
    "--strict-mcp-config --mcp-config '{\"mcpServers\":{}}' --tools '' --system-prompt \"$1\" \"$2\"",
].join("\n");
const SUBJECT_MAX = 72, BODY_WIDTH = 72, BODY_LINES = 40, CODE = /^(\t| {4})/, BULLET = /^\s*(?:[-*]|\d+[.)])\s+/;
const TRAILER = /^([A-Za-z]\w*-[\w-]+|BREAKING[ -]CHANGE|Refs|Closes|Fixes|Resolves): \S/i;
const unquote = (s) => { const m = s.match(/^(["'`])([\s\S]*)\1$/); return m && !m[2].includes(m[1]) ? m[2] : s; };
const AI = /\b(ai|llm|claude|anthropic|codex|openai|chatgpt|gpt[-\w.]*|copilot|gemini|grok|xai)\b/i;
const credit = (l) => /^\s*(\u{1F916}\s*)?([\w-]+-by:|generated (with|by)\b)/iu.test(l) && AI.test(l);
const TYPES = { feature: "feature", feat: "feature", bugfix: "bugfix", fix: "bugfix", hotfix: "bugfix", chore: "chore",
  docs: "chore", style: "chore", refactor: "chore", perf: "chore", test: "chore", build: "chore", ci: "chore", revert: "chore" };
const EMOJI = { feature: "✨", bugfix: "🐛", hotfix: "🚑", chore: "🧹" };
const LEAD_EMOJI = /^(?:[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\uFE0F\u200D]|:[a-z0-9_+-]+:)+\s*/u;
function withType(subject, branch) {
  subject = subject.replace(LEAD_EMOJI, "");
  const PREFIX = /^([A-Za-z][\w-]*)(\([^)]*\))?!?:(\s+|$)/;
  let m = subject.match(PREFIX);
  if (m && !TYPES[m[1].toLowerCase()]) {
    const inner = subject.slice(m[0].length).match(PREFIX);
    if (inner && TYPES[inner[1].toLowerCase()]) { subject = subject.slice(m[0].length); m = inner; }
  }
  let type = m ? TYPES[m[1].toLowerCase()] : undefined;
  const kind = /^(feature|bugfix|chore|hotfix)\//.exec(branch ?? "")?.[1];
  if (kind === "hotfix") type = "hotfix";
  const rest = (m ? subject.slice(m[0].length) : subject).replace(/^[A-Z](?=[a-z]+\b)/, (c) => c.toLowerCase());
  if (!rest.trim()) return "";
  type ??= kind ?? "chore";
  return `${EMOJI[type]} ${type}: ${rest}`;
}
const SECTIONS = { why: "💡 Why", changes: "🔧 Changes", docs: "📝 Docs" };
const HEADING = /^(#+\s*|[\p{Extended_Pictographic}\uFE0F]+\s*|\*\*)?(why|changes|docs)(\s*:?\s*\*\*\s*:?|\s*:)?\s*$/iu;
const isHeading = (l) => Object.values(SECTIONS).includes(l);
function wrapLine(line) {
  if (line.length <= BODY_WIDTH || CODE.test(line) || TRAILER.test(line)) return [line];
  const lead = line.match(/^\s*/)[0], indent = " ".repeat((line.match(BULLET) ?? [lead])[0].length);
  const out = [];
  let cur = lead;
  for (const word of line.trim().split(/\s+/)) {
    if (cur.trim() && cur.length + 1 + word.length > BODY_WIDTH) { out.push(cur); cur = indent + word; }
    else cur = cur.trim() ? `${cur} ${word}` : cur + word;
  }
  out.push(cur);
  return out;
}
export function cleanMessage(text, branch) {
  const lines = unquote(text.replace(/\r/g, "").trim()).split("\n")
    .filter((l) => !l.trim().startsWith("```")).map((l) => l.trimEnd());
  while (lines.length && !lines[0].trim()) lines.shift();
  let subject = unquote((lines.shift() ?? "").trim());
  if (subject) subject = withType(subject, branch);
  if (subject.length > SUBJECT_MAX) {
    const cut = subject.slice(0, SUBJECT_MAX + 1), space = cut.lastIndexOf(" ");
    subject = space > SUBJECT_MAX / 2 ? cut.slice(0, space) : cut.slice(0, SUBJECT_MAX).replace(/[\uD800-\uDBFF]$/, "");
  }
  subject = subject.replace(/[\s.,;:]+$/, "");
  const paras = [];
  for (const raw of lines.filter((x) => !credit(x))) {
    const prev = paras.at(-1), h = raw.match(HEADING);
    const l = h && (h[1] || h[3] || !prev?.trim() || isHeading(prev)) ? SECTIONS[h[2].toLowerCase()] : raw;
    if (prev?.trim() && l.trim() && !isHeading(prev) && !isHeading(l) && !CODE.test(prev) && !CODE.test(l)
      && !TRAILER.test(prev) && !TRAILER.test(l) && !BULLET.test(l))
      paras[paras.length - 1] = `${prev} ${l.trim()}`;
    else paras.push(l);
  }
  const body = [];
  for (const l of paras) {
    if (isHeading(l) && body.length && body.at(-1) !== "") body.push("");
    if (l.trim()) body.push(...wrapLine(l));
    else if (body.length && body.at(-1) !== "" && !isHeading(body.at(-1))) body.push("");
  }
  const kept = body.filter((l, i) => !isHeading(l) || !isHeading(body.slice(i + 1).find((x) => x !== "") ?? SECTIONS.why))
    .filter((l, i, a) => l !== "" || (i > 0 && a[i - 1] !== ""));
  body.splice(0, body.length, ...kept);
  while (body.at(-1) === "") body.pop();
  return subject && body.length ? `${subject}\n\n${body.slice(0, BODY_LINES).join("\n").trimEnd()}` : subject;
}

export async function generateMessage({ root, on, branch, range }) {
  const ask = range ? "Write the commit message for the whole change in the diff." : "Write the commit message for the staged changes.";
  const result = await exec("sh", ["-c", GENERATE, "sh", GENERATE_SYSTEM, ask, await cheapModel(), await cheapEffort(), ...(range ?? [])], { cwd: root, on, timeout: 120_000 });
  const message = cleanMessage(result.stdout, branch);
  if (result.code !== 0 || !message) throw new Error((result.stderr || result.stdout).trim() || "Commit message generation failed");
  return message;
}
