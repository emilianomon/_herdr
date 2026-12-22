const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

function load(file, names, env = {}) {
  const source = fs.readFileSync(path.join(__dirname, file), "utf8").replace(/^import [\s\S]*?;.*\n/gm, "").replace(/^export /gm, "");
  return vm.runInNewContext(`${source}\n({${names}})`, env);
}

const syntax = load("syntax.js", "lexLine, highlightRows, highlighter, rowSpans, languageOf, syntaxColors");
const view = load("diff-view.js", "diffRows, wrapRows, rowWidths, sliceSpans", { rowSpans: syntax.rowSpans });
const painted = (text, path) => syntax.highlightRows(view.diffRows(text), path);
const { parseDiff } = load("pr-flow/diff.js", "parseDiff", view);

const colored = (lang, line, state = null) => {
  const r = syntax.lexLine(line, lang, state);
  return { spans: [...r.spans].filter((s) => s.kind).map((s) => `${s.kind}:${s.text.trim()}`), state: r.state };
};

test("file names map to their grammar, unknown ones to none", () => {
  const cases = { "a/b.ts": "ts", "c.tsx": "tsx", "x.mjs": "ts", "p.svelte": "svelte", "m.py": "python", "m.pyi": "python", "d.json": "json",
    "README.md": "markdown", "App.swift": "swift", "0001.up.sql": "sql", "pyproject.toml": "toml", "ci.yml": "yaml", "run.sh": "shell",
    ".env.local": "shell", "Dockerfile": "shell", "main.tf": "hcl", "a.css": "css", "a.scss": "scss", "Makefile": null, "x.unknown": null, ".nvmrc": null };
  for (const [file, lang] of Object.entries(cases)) assert.equal(syntax.languageOf(file), lang, file);
});

test("each grammar colors its keywords, strings, comments, numbers, calls and types", () => {
  assert.deepEqual(colored("ts", "export const x: Promise<string> = await fetch(\"/a\", /a\\/b/g); // hi").spans,
    ["keyword:export", "keyword:const", "type:Promise", "type:string", "keyword:await", "function:fetch", "string:\"/a\"", "string:/a\\/b/g", "comment:// hi"]);
  assert.deepEqual(colored("ts", "return a / b / 2 + Foo.bar<T>(x)").spans, ["keyword:return", "number:2", "type:Foo"]);
  assert.deepEqual(colored("python", "    return f\"hi {name}\", None, 0x1F  # c").spans, ["keyword:return", "string:f\"hi {name}\"", "constant:None", "number:0x1F", "comment:# c"]);
  assert.deepEqual(colored("json", "  \"name\": \"herdr\", \"n\": 12, \"ok\": true,").spans, ["function:\"name\"", "string:\"herdr\"", "function:\"n\"", "number:12", "function:\"ok\"", "constant:true"]);
  assert.deepEqual(colored("yaml", "  - name: build # step").spans, ["function:name", "comment:# step"]);
  assert.deepEqual(colored("yaml", "    run: echo \"#x\"").spans, ["function:run", "string:\"#x\""]);
  assert.deepEqual(colored("toml", "[tool.poe.tasks]").spans, ["type:[tool.poe.tasks]"]);
  assert.deepEqual(colored("shell", "export FOO=\"$HOME\" # c").spans, ["keyword:export", "function:FOO", "string:\"$HOME\"", "comment:# c"]);
  assert.deepEqual(colored("sql", "select count(*) from users where id = 'x' -- c").spans, ["keyword:select", "function:count", "keyword:from", "keyword:where", "string:'x'", "comment:-- c"]);
  assert.deepEqual(colored("swift", "@MainActor final class Foo: View {").spans, ["function:@MainActor", "keyword:final", "keyword:class", "type:Foo", "type:View"]);
  assert.deepEqual(colored("css", ".btn:hover { color: #fff !important; width: 12px; }").spans, ["type:btn", "function:color", "number:#fff", "keyword:!important", "function:width", "number:12px"]);
  assert.deepEqual(colored("css", "#add { background: url(http://x); }").spans, ["function:background", "function:url"]);
  assert.deepEqual(colored("ts", "  <b && c"), { spans: [], state: null });
  assert.deepEqual(colored("tsx", "  return <Button label=\"x\">").spans, ["keyword:return", "keyword:Button", "type:label", "string:\"x\""]);
  assert.deepEqual(colored("markdown", "- **Bold** and `code`").spans, ["keyword:-", "type:**Bold**", "string:`code`"]);
  assert.deepEqual(colored("markdown", "## Title").spans, ["keyword:## Title"]);
});

test("markup tags keep their state across lines, and svelte blocks are keywords", () => {
  assert.deepEqual(colored("svelte", "<div class=\"a\" on:click={() => save(item)}>"),
    { spans: ["keyword:div", "type:class", "string:\"a\"", "type:on:click", "function:save"], state: null });
  assert.deepEqual(colored("svelte", "  <Input"), { spans: ["keyword:Input"], state: "tag" });
  assert.deepEqual(colored("svelte", "    bind:value={name} />", "tag"), { spans: ["type:bind:value"], state: null });
  assert.deepEqual(colored("svelte", "{#if items.length > 0}").spans, ["keyword:#if", "number:0"]);
  assert.deepEqual(colored("svelte", "<!-- note"), { spans: ["comment:<!-- note"], state: "end:comment:-->" });
  assert.equal(colored("svelte", "<p>Don`t use</p>").state, null);
});

test("block comments and multi-line strings carry into the next line", () => {
  assert.deepEqual(colored("ts", "/** doc start"), { spans: ["comment:/** doc start"], state: "end:comment:*/" });
  assert.deepEqual(colored("ts", " end */ const", "end:comment:*/"), { spans: ["comment:end */", "keyword:const"], state: null });
  assert.deepEqual(colored("ts", "const s = `a ${x}"), { spans: ["keyword:const", "string:`a ${x}"], state: "end:string:`" });
  assert.deepEqual(colored("python", "    \"\"\"doc"), { spans: ["string:\"\"\"doc"], state: "end:string:\"\"\"" });
  assert.deepEqual(colored("python", "end\"\"\" + 1", "end:string:\"\"\""), { spans: ["string:end\"\"\"", "number:1"], state: null });
});

test("diff rows keep old and new side states apart and reset at each hunk", () => {
  const rows = painted(["@@ -1,3 +1,3 @@", "+/* open", "-const a = 1", " end */ x", "@@ -9 +9 @@", " const b"].join("\n"), "a.ts");
  const kinds = [...rows].map((r) => r.spans && [...syntax.rowSpans(r)].map((s) => s.kind ?? "").join(","));
  assert.deepEqual(kinds, [undefined, "comment", "keyword,,number", "comment,", undefined, "keyword,"]);
});

test("a highlighter colors rows in batches and packs spans that unpack to the row text", () => {
  const rows = view.diffRows(`@@ -0,0 +1,5 @@\n${["const a = 1", "/* x", "y */ let", "b", "c"].map((l) => `+${l}`).join("\n")}`);
  const h = syntax.highlighter(rows, "a.ts");
  assert.equal(h.step(2), false);
  assert.equal(rows[3].spans, undefined);
  assert.equal(h.step(10), true);
  assert.deepEqual([...syntax.rowSpans(rows[3])].map((s) => `${s.kind}:${s.text}`), ["comment:y */", "null: ", "keyword:let"]);
  assert.equal([...syntax.rowSpans(rows[1])].map((s) => s.text).join(""), "const a = 1");
  assert.equal(syntax.highlighter(rows, "a.unknown"), null);
});

test("pathological lines lex in linear time", () => {
  for (const [lang, line] of [["css", "-".repeat(999)], ["markdown", "[".repeat(999)], ["markdown", "*a".repeat(499)], ["ts", "(/".repeat(499)], ["yaml", "a: ".repeat(333)], ["shell", "${".repeat(499)]]) {
    const started = process.hrtime.bigint();
    for (let i = 0; i < 300; i++) syntax.lexLine(line, lang);
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 300, `${lang} too slow`);
  }
});

test("unknown files and very long lines stay plain; tabs become four spaces", () => {
  const plain = painted("@@ -1 +1 @@\n+const a = 1", "notes.unknown");
  assert.equal(plain[1].spans, undefined);
  const long = painted(`@@ -1 +1 @@\n+const a = "${"x".repeat(1200)}"`, "a.ts");
  assert.equal(long[1].spans, undefined);
  const tabs = view.diffRows("@@ -1 +1 @@\n+\tconst a");
  assert.equal(tabs[1].text, "    const a");
  const cut = view.diffRows(`@@ -0,0 +1,3100 @@\n${Array.from({ length: 3100 }, (_, i) => `+l${i}`).join("\n")}`);
  assert.equal(cut.length, 3001);
  assert.equal(cut[3000].text, "… 101 more lines not shown");
});

test("the PR diff parser gives each file its status, counts and shared rows", () => {
  const files = parseDiff([
    "diff --git a/src/a.ts b/src/a.ts", "index 1..2 100644", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,2 @@", " const a = 1", "-const b = 2", "+const b = 3",
    "diff --git a/new.py b/new.py", "new file mode 100644", "--- /dev/null", "+++ b/new.py", "@@ -0,0 +1 @@", "+import os",
    "diff --git a/old.md b/old.md", "deleted file mode 100644", "--- a/old.md", "+++ /dev/null", "@@ -1 +0,0 @@", "-# Title",
    "diff --git a/x b/y", "similarity index 90%", "rename from x", "rename to y",
    "diff --git a/i.png b/i.png", "Binary files a/i.png and b/i.png differ", ""].join("\n"));
  assert.deepEqual([...files].map((f) => [f.path, f.status, f.add, f.del, f.binary]),
    [["src/a.ts", "M", 1, 1, false], ["new.py", "A", 1, 0, false], ["old.md", "D", 0, 1, false], ["y", "R", 0, 0, false], ["i.png", "M", 0, 0, true]]);
  assert.deepEqual([...files[0].rows].map((r) => `${r.kind}${r.number ?? ""}:${r.text}`), ["@:@@ -1,2 +1,2 @@", " 1:const a = 1", "-2:const b = 2", "+2:const b = 3"]);
  assert.equal(files[1].rows[1].spans, undefined);
  assert.equal(syntax.rowSpans(syntax.highlightRows(files[1].rows, files[1].path)[1])[0].kind, "keyword");
  assert.equal(files[4].rows[0].text, "Binary file not shown.");
  assert.equal(files[3].rows[0].text, "No text changes");
});

test("WORD WRAP: long diff rows split into visual rows that keep their source row and colors", () => {
  const plain = (rows, cols) => [...view.wrapRows(rows, cols)].map((v) => `${v.first ? "" : "↪"}${v.row.text.slice(v.start, v.end)}`);
  const parts = (rows, cols) => {
    const out = plain(rows, cols); // with the row widths (the diff pane's path) the result is the same
    assert.deepEqual([...view.wrapRows(rows, cols, view.rowWidths(rows))].map((v) => `${v.first ? "" : "↪"}${v.row.text.slice(v.start, v.end)}`), out);
    return out;
  };
  const row = (text) => ({ kind: "+", number: 1, text });
  assert.deepEqual(parts([row("short")], 20), ["short"]);
  assert.deepEqual(parts([row("x".repeat(500))], Infinity), ["x".repeat(500)]);
  assert.deepEqual(parts([row("alpha beta gamma delta epsilon")], 20), ["alpha beta gamma ", "↪delta epsilon"]);
  assert.deepEqual(parts([row("a" + "b".repeat(44))], 20), ["a" + "b".repeat(19), "↪" + "b".repeat(20), "↪bbbbb"]);
  assert.deepEqual(parts([row("x " + "y".repeat(30))], 20), ["x " + "y".repeat(18), "↪" + "y".repeat(12)]);
  assert.deepEqual(parts([row("界".repeat(15))], 20), ["界".repeat(10), "↪界界界界界"]);
  assert.deepEqual(parts([row("😀".repeat(15))], 20), ["😀".repeat(10), "↪😀😀😀😀😀"]);
  assert.deepEqual(parts([row("a" + "😀".repeat(15))], 20), ["a" + "😀".repeat(9), "↪" + "😀".repeat(6)]);
  assert.deepEqual([...view.rowWidths([row("a—b…"), row("界a"), row("😀")])], [4, 3, 2]);
  assert.deepEqual(parts([row("—".repeat(25))], 20), ["—".repeat(20), "↪—————"]);
  const wrapped = [...view.wrapRows([row("x".repeat(45))], 20)];
  assert.equal(wrapped.map((v) => v.end - v.start).join(), "20,20,5");
  assert.ok(wrapped.every((v) => v.row === wrapped[0].row));
  assert.deepEqual([...view.wrapRows([row("a"), row("x".repeat(25))], 20)].map((v) => v.index), [0, 1, 1], "each visual row names its source row");
  const spans = [{ text: "const ", kind: "keyword" }, { text: "name", kind: null }, { text: " = 1", kind: "number" }];
  assert.deepEqual([...view.sliceSpans(spans, 4, 12)].map((s) => `${s.kind}:${s.text}`), ["keyword:t ", "null:name", "number: ="]);
  assert.equal(view.sliceSpans(null, 0, 5), null);
});
