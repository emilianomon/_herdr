import { EditorState } from "gpui-base";
import { theme, settings, readTextFile, writeTextFile } from "herdr";
import { syntaxColors } from "./syntax.js";

const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
export const MAX_EDIT = 400000;

// `options`: more EditorState options (space-notes: soft_wrap, line_numbers, folding).
export function newEditor(value, path, readonly, options = {}) {
  const ext = path.includes(".") ? path.split(".").pop() : "txt";
  return EditorState.new({ language: LANG[ext] ?? ext, readonly, value,
    font_family: settings().font_family, font_size: 12,
    syntax: syntaxColors(theme()), ...options });
}

export async function writeFile(full, value, { disk, crlf, force }) {
  const text = crlf ? value.replace(/\r?\n/g, "\r\n") : value;
  await writeTextFile(full, text, force ? await readTextFile(full) : disk);
  return text;
}
