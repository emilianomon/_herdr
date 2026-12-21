const MAX_LINE = 1000, MAX_SPANS = 200;
const KINDS = [null, "keyword", "string", "comment", "function", "type", "number", "constant"];
const words = (s) => new Set(s.split(" "));

const TS = {
  line: ["//"], block: [["/*", "*/"]], quotes: "\"'`", multi: "`", regex: true, decorators: true, capTypes: true,
  keywords: words("abstract as async await break case catch class const continue debugger declare default delete do else enum export extends finally for from function get if implements import in infer instanceof interface is keyof let namespace new of override package private protected public readonly return satisfies set static super switch throw try type typeof var void while with yield"),
  types: words("any bigint boolean never number object string symbol unknown"),
  constants: words("true false null undefined this NaN Infinity"),
};

const GRAMMARS = {
  ts: TS,
  tsx: { ...TS, markup: true },
  svelte: { ...TS, markup: true, svelte: true, multi: "", block: [["<!--", "-->"], ["/*", "*/"]] },
  python: {
    line: ["#"], quotes: "\"'", triple: ["\"\"\"", "'''"], prefixes: /^[rRbBuUfF]{1,2}$/, decorators: true, capTypes: true,
    keywords: words("and as assert async await break class continue def del elif else except finally for from global if import in is lambda match case nonlocal not or pass raise return try while with yield"),
    types: words("int str float bool list dict set tuple bytes object type complex frozenset"),
    constants: words("True False None self cls"),
  },
  swift: {
    line: ["//"], block: [["/*", "*/"]], quotes: "\"", triple: ["\"\"\""], decorators: true, capTypes: true, directives: true,
    keywords: words("actor associatedtype async await break case catch class continue default defer deinit do else enum extension fallthrough fileprivate final for func guard if import in init inout internal is let mutating nonisolated open operator override private protocol public repeat required rethrows return some any static struct subscript super switch throw throws try typealias var weak where while lazy convenience get set willSet didSet"),
    constants: words("true false nil self Self"),
  },
  json: { line: ["//"], block: [["/*", "*/"]], quotes: "\"", keys: true, constants: words("true false null") },
  sql: {
    line: ["--"], block: [["/*", "*/"]], quotes: "'", caseless: true,
    keywords: words("add all alter and as asc begin between by cascade case check column commit constraint create cross default delete desc distinct do drop else end exists extension for foreign from function grant group having if in index inner insert into is join key language left like limit not null offset on or order outer primary references rename replace returning returns revoke right rollback schema select set table then to transaction trigger truncate union unique update using values view when where with"),
    types: words("bigint bigserial bool boolean bytea char date decimal double float int integer interval json jsonb numeric real serial smallint text time timestamp timestamptz uuid varchar"),
    constants: words("true false"),
  },
  yaml: { line: ["#"], quotes: "\"'", keys: true, constants: words("true false null yes no on off") },
  toml: { line: ["#"], quotes: "\"'", triple: ["\"\"\"", "'''"], keys: true, tables: true, constants: words("true false") },
  shell: {
    line: ["#"], quotes: "\"'", shell: true, keys: true,
    keywords: words("if then else elif fi for while until do done case esac in function return export local readonly unset source exit FROM RUN CMD COPY ADD ENV ARG WORKDIR EXPOSE ENTRYPOINT USER VOLUME LABEL HEALTHCHECK SHELL ONBUILD STOPSIGNAL AS"),
    constants: words("true false"),
  },
  css: { block: [["/*", "*/"]], quotes: "\"'", css: true },
  scss: { line: ["//"], block: [["/*", "*/"]], quotes: "\"'", css: true },
  hcl: {
    line: ["#", "//"], block: [["/*", "*/"]], quotes: "\"", keys: true,
    keywords: words("resource data variable output module provider locals terraform for in if"),
    constants: words("true false null"),
  },
  markdown: { markdown: true },
};

const BY_EXT = {
  ts: "ts", tsx: "tsx", mts: "ts", cts: "ts", js: "ts", jsx: "tsx", mjs: "ts", cjs: "ts",
  svelte: "svelte", vue: "svelte", html: "svelte", htm: "svelte",
  py: "python", pyi: "python", swift: "swift",
  json: "json", jsonc: "json", json5: "json", sql: "sql",
  yaml: "yaml", yml: "yaml", toml: "toml",
  sh: "shell", bash: "shell", zsh: "shell",
  css: "css", scss: "scss", tf: "hcl", tfvars: "hcl", hcl: "hcl", md: "markdown", mdx: "markdown",
};

export function syntaxColors(t) {
  return { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 };
}

export function languageOf(path) {
  const name = String(path ?? "").split("/").pop();
  if (/^\.env(\.|$)/.test(name) || /^Dockerfile/.test(name) || /\.dockerfile$/i.test(name)) return "shell";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? BY_EXT[name.slice(dot + 1).toLowerCase()] ?? null : null;
}

const IDENT = /[A-Za-z_$][\w$]*/y, KEY = /[A-Za-z_$][\w$-]*/y, NUMBER = /(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?n?|\.\d+)/y;
const ATTR = /[\w$:@.\-|]+/y, CSS_IDENT = /-*[A-Za-z_][\w-]*/y, HEX = /#[\da-fA-F]{3,8}\b/y;
const isWord = (c) => c !== undefined && /[\w$]/.test(c);
const nextChar = (text, at) => { while (text[at] === " ") at++; return text[at]; };

function match(re, text, at) {
  re.lastIndex = at;
  return re.exec(text)?.[0] ?? null;
}

function closeQuote(text, at, quote) {
  for (let i = at; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text.startsWith(quote, i)) return i + quote.length;
  }
  return -1;
}

function regexEnd(text, at) {
  let cls = false;
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === "[") cls = true;
    else if (c === "]") cls = false;
    else if (c === "/" && !cls) return i + 1 + (match(/[a-z]*/y, text, i + 1)?.length ?? 0);
  }
  return -1;
}

export function lexLine(text, lang, state = null) {
  const g = GRAMMARS[lang];
  if (!g) return { spans: [{ text, kind: null }], state };
  if (g.markdown) return markdownLine(text, state);
  const spans = [];
  let at = 0, prev = null, regexOk = Boolean(g.regex);
  const lead = /^\s*(?:-\s+)?/.exec(text)[0].length, colon = text.indexOf(":");
  const push = (end, kind) => {
    if (end <= at) return;
    const last = spans[spans.length - 1];
    if (last && last.kind === kind) last.text += text.slice(at, end);
    else spans.push({ text: text.slice(at, end), kind });
    if (kind || text.slice(at, end).trim()) prev = kind ?? text.slice(at, end).trim().slice(-1);
    at = end;
  };
  const lineStart = () => at <= lead;

  while (at < text.length) {
    if (state?.startsWith("end:")) {
      const [, kind, close] = state.split(":");
      const found = text.indexOf(close, at);
      const end = kind !== "comment" ? closeQuote(text, at, close) : found < 0 ? -1 : found + close.length;
      if (end < 0) { push(text.length, kind); break; }
      push(end, kind);
      state = null;
      continue;
    }
    if (state?.startsWith("tag")) {
      const depth = Number(state.slice(4)) || 0, c = text[at];
      if (depth === 0) {
        if (c === ">" || text.startsWith("/>", at)) { push(at + (c === ">" ? 1 : 2), null); state = null; continue; }
        if (c === "{") { push(at + 1, null); state = "tag:1"; continue; }
        if (c === "\"" || c === "'") { const end = closeQuote(text, at + 1, c); push(end < 0 ? text.length : end, "string"); continue; }
        const name = match(ATTR, text, at);
        if (name) { push(at + name.length, "type"); continue; }
        push(at + 1, null);
        continue;
      }
      if (c === "{" || c === "}") { push(at + 1, null); state = `tag:${depth + (c === "{" ? 1 : -1)}`; continue; }
    }
    const c = text[at];
    const space = match(/\s+/y, text, at);
    if (space) { push(at + space.length, null); continue; }
    if (g.line?.some((m) => text.startsWith(m, at) && (m !== "#" || !at || /\s/.test(text[at - 1])))) { push(text.length, "comment"); break; }
    const block = g.block?.find(([open]) => text.startsWith(open, at));
    if (block) {
      const end = text.indexOf(block[1], at + block[0].length);
      if (end < 0) { push(text.length, "comment"); state = `end:comment:${block[1]}`; break; }
      push(end + block[1].length, "comment");
      continue;
    }
    const triple = g.triple?.find((q) => text.startsWith(q, at));
    if (triple) {
      const end = closeQuote(text, at + 3, triple);
      if (end < 0) { push(text.length, "string"); state = `end:string:${triple}`; break; }
      push(end, "string");
      continue;
    }
    if (g.quotes?.includes(c)) {
      const end = closeQuote(text, at + 1, c);
      if (end < 0) {
        push(text.length, "string");
        if (g.multi?.includes(c)) state = `end:string:${c}`;
        break;
      }
      const kind = g.keys && nextChar(text, end) === ":" ? "function" : "string";
      push(end, kind);
      continue;
    }
    if (regexOk && c === "/" && (prev === null || prev === "keyword" || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev))) {
      const end = regexEnd(text, at);
      if (end > 0) { push(end, "string"); continue; }
      regexOk = false;
    }
    if (g.markup && c === "<" && /[A-Za-z/]/.test(text[at + 1] ?? "") && (prev === null || prev === "keyword" || /[(,=:[!&|?{};>]/.test(prev))) {
      const close = text[at + 1] === "/" ? 2 : 1, name = match(/[A-Za-z][\w.:-]*/y, text, at + close);
      if (name) {
        push(at + close, null);
        push(at + name.length, "keyword");
        state = "tag";
        continue;
      }
    }
    if (g.svelte && c === "{") {
      const block = match(/\{[#:/@][a-z]+/y, text, at);
      if (block) { push(at + 1, null); push(at + block.length - 1, "keyword"); continue; }
    }
    if (g.css) {
      if (c === "@") { const name = match(/@[\w-]+/y, text, at); if (name) { push(at + name.length, "keyword"); continue; } }
      if (c === "#" && colon >= 0 && colon < at) { const hex = match(HEX, text, at); if (hex) { push(at + hex.length, "number"); continue; } }
      if (c === "!") { const imp = match(/!important/y, text, at); if (imp) { push(at + imp.length, "keyword"); continue; } }
      const num = /\d/.test(c) || (c === "." && /\d/.test(text[at + 1] ?? "")) ? match(/\d*\.?\d+(?:[a-z]+|%)?/y, text, at) : null;
      if (num) { push(at + num.length, "number"); continue; }
      const id = match(CSS_IDENT, text, at);
      if (id) {
        const after = nextChar(text, at + id.length);
        push(at + id.length, text[at - 1] === "." ? "type" : after === "(" || (after === ":" && !/[:(]/.test(text[at - 1] ?? "")) ? "function" : null);
        continue;
      }
      if (c === "-") { push(at + match(/-+/y, text, at).length, null); continue; }
    }
    if (g.tables && c === "[" && lineStart()) { push(text.indexOf("]") < 0 ? text.length : text.lastIndexOf("]") + 1, "type"); continue; }
    if (g.shell && c === "$") {
      const v = match(/\$(?:\{[^}]{0,64}\}|\w+|[@#?*!$0-9])/y, text, at);
      if (v) { push(at + v.length, "constant"); continue; }
    }
    if (g.directives && c === "#") { const d = match(/#\w+/y, text, at); if (d) { push(at + d.length, "keyword"); continue; } }
    if (g.decorators && c === "@") {
      const d = match(/@[A-Za-z_][\w.]*/y, text, at);
      if (d) { push(at + d.length, "function"); continue; }
    }
    if (!isWord(text[at - 1])) {
      const num = match(NUMBER, text, at);
      if (num && !isWord(text[at + num.length])) { push(at + num.length, "number"); continue; }
    }
    const id = match(g.keys ? KEY : IDENT, text, at);
    if (id) {
      if (g.prefixes?.test(id) && g.quotes.includes(text[at + id.length] ?? "")) { push(at + id.length, "string"); continue; }
      const w = g.caseless ? id.toLowerCase() : id, after = nextChar(text, at + id.length);
      let kind = null;
      if (g.keys && (after === ":" || after === "=") && (lineStart() || prev === "keyword" || prev === "{" || prev === ",")) kind = "function";
      else if (g.keywords?.has(w)) kind = "keyword";
      else if (g.constants?.has(w)) kind = "constant";
      else if (g.types?.has(w)) kind = "type";
      else if (after === "(") kind = "function";
      else if (g.capTypes && /^[A-Z][a-z0-9]/.test(id)) kind = "type";
      else if (g.shell && lineStart()) kind = "function";
      push(at + id.length, kind);
      continue;
    }
    push(at + 1, null);
  }
  return { spans, state };
}

function markdownLine(text, state) {
  if (/^\s*(```|~~~)/.test(text)) return { spans: [{ text, kind: "string" }], state: state === "fence" ? null : "fence" };
  if (state === "fence") return { spans: [{ text, kind: "string" }], state };
  if (/^\s*#{1,6}\s/.test(text)) return { spans: [{ text, kind: "keyword" }], state };
  if (/^\s*>/.test(text)) return { spans: [{ text, kind: "comment" }], state };
  const spans = [], add = (s, kind) => { if (s) spans.push({ text: s, kind }); };
  const list = /^(\s*)([-*+]|\d+\.)(\s+)/.exec(text);
  let at = 0;
  if (list) { add(list[1], null); add(list[2], "keyword"); add(list[3], null); at = list[0].length; }
  const found = {};
  const find = (mark, from) => {
    const k = found[mark];
    return k !== undefined && (k < 0 || k >= from) ? k : (found[mark] = text.indexOf(mark, from));
  };
  let from = at;
  for (let i = at; i < text.length; i++) {
    const c = text[i], two = text.startsWith("**", i) ? "**" : text.startsWith("__", i) ? "__" : null;
    let end = -1, kind = null;
    if (c === "`") { const k = find("`", i + 1); if (k > i + 1) { end = k + 1; kind = "string"; } }
    else if (two) { const k = find(two, i + 2); if (k > i + 2) { end = k + 2; kind = "type"; } }
    else if (c === "*" && text[i + 1] && !/\s/.test(text[i + 1])) { const k = find("*", i + 1); if (k > i + 1) { end = k + 1; kind = "type"; } }
    else if (c === "[") {
      const k = find("]", i + 1), p = k > 0 && text[k + 1] === "(" ? find(")", k + 2) : -1;
      if (p > 0) { end = p + 1; kind = "function"; }
    }
    if (end < 0) continue;
    add(text.slice(from, i), null);
    add(text.slice(i, end), kind);
    from = end;
    i = end - 1;
  }
  at = from;
  add(text.slice(at), null);
  return { spans, state };
}

export function rowSpans(row) {
  const packed = row.spans;
  if (!packed) return null;
  const spans = [];
  for (let i = 0, start = 0; i < packed.length; i += 2) {
    spans.push({ text: row.text.slice(start, packed[i]), kind: KINDS[packed[i + 1]] });
    start = packed[i];
  }
  return spans;
}

function pack(spans) {
  const packed = new Uint16Array(spans.length * 2);
  let end = 0;
  spans.forEach((s, i) => {
    end += s.text.length;
    packed[i * 2] = end;
    packed[i * 2 + 1] = KINDS.indexOf(s.kind);
  });
  return packed;
}

export function highlighter(rows, path) {
  const lang = languageOf(path);
  if (!lang || !rows?.length) return null;
  let olds = null, news = null, index = 0;
  return {
    step(count) {
      for (const stop = Math.min(rows.length, index + count); index < stop; index++) {
        const row = rows[index];
        if (row.kind === "@") { olds = news = null; continue; }
        if ((row.kind !== "+" && row.kind !== "-" && row.kind !== " ") || row.text.length > MAX_LINE) continue;
        const r = lexLine(row.text, lang, row.kind === "-" ? olds : news);
        if (row.kind === " " && olds !== news) olds = lexLine(row.text, lang, olds).state;
        else if (row.kind !== "+") olds = r.state;
        if (row.kind !== "-") news = r.state;
        if (r.spans.length <= MAX_SPANS) row.spans = pack(r.spans);
      }
      return index >= rows.length;
    },
  };
}

export function highlightRows(rows, path) {
  highlighter(rows, path)?.step(Infinity);
  return rows;
}
