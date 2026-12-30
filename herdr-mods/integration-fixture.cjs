// Mod check helper: the values a mod imports from config.js (HERDR_DIR, HERDR_STATE) and settings.js (the INTEGRATION
// CONTRACT: the Settings Orchestrator folder and the workflow values) for a vm context, as an install with the
// Orchestrator folder at `home` gives them. `over` replaces single values (e.g. { ORC_HOMES: [] }); `over.provider`
// maps "<verb> <args>" to the JSON a fake provider answers (providerJson). The values are neutral examples (project
// "acme"), never the values of a real workspace.
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function withHelpers(values) {
  const homes = values.ORC_HOMES ?? [];
  const answers = values.provider ?? {};
  return {
    ...values,
    inOrchestratorHome: (cwd) => {
      const c = cwd ? String(cwd).replace(/\/+$/, "") : "";
      return Boolean(c) && homes.some((h) => c === h || c.startsWith(`${h}/`));
    },
    hasOrchestrator: () => Boolean(values.ORCHESTRATOR_DIR),
    refreshSettings: () => false,
    loadSettings: async () => false,
    watchSettings: () => {},
    providerJson: async (args, fallback = null) => {
      if (!values.PROVIDER) return fallback;
      const key = args.join(" ");
      return key in answers ? answers[key] : fallback;
    },
  };
}

exports.integration = (herdrDir, over = {}, home = herdrDir) => withHelpers({
  HERDR_DIR: herdrDir, HERDR_STATE: herdrDir, ORCHESTRATOR_DIR: home, ORC_HOMES: [home],
  ORC_SPACES: [path.basename(home).toLowerCase(), "orchestrator"], PROVIDER: `${home}/bin/herdr-provider`,
  WORKSPACE: path.dirname(home), PROJECT_ICONS: { acme: "acme" }, APP_SPACE_PREFIXES: ["_apps-"],
  PROTECTED_BRANCHES: ["release", "main", "master"], INTEGRATION_BRANCHES: ["release"], ...over,
});
// No Orchestrator folder in the Settings: every Orchestrator value empty, workflow values generic.
exports.unregistered = (herdrDir, over = {}) => exports.integration(herdrDir, {
  ORCHESTRATOR_DIR: "", ORC_HOMES: [], ORC_SPACES: [], PROVIDER: "", WORKSPACE: "",
  PROJECT_ICONS: {}, APP_SPACE_PREFIXES: [], PROTECTED_BRANCHES: ["main", "master"], INTEGRATION_BRANCHES: [], ...over,
});

exports.element = (asset = null) => {
  const node = { key: null, asset, items: [], handlers: {}, style: {} };
  const proxy = new Proxy(node, { get(target, key) {
    if (key in target) return target[key];
    if (typeof key !== "string") return undefined;
    return (...args) => {
      if (key === "when") { if (args[0]) args[1](proxy); }
      else if (key === "id") node.key = args[0];
      else if (["child", "trigger", "content"].includes(key)) node.items.push(args[0]);
      else if (key === "children") node.items.push(...args[0]);
      else if (key.startsWith("on_")) {
        node.handlers[key] = args.at(-1);
        if (typeof args[0] === "string") node.handlers[`${key}:${args[0]}`] = args.at(-1);
      }
      else node.style[key] = args;
      return proxy;
    };
  } });
  return proxy;
};
const nodes = (node) => !node || typeof node !== "object" ? [] : [node, ...(node.items ?? node.children ?? []).flatMap(nodes)];
exports.nodes = nodes;
exports.spaceSquare = (context) => {
  const source = fs.readFileSync(path.join(__dirname, "space-icon.js"), "utf8").replace(/^import .*$|^export \{.*$/gm, "").replace(/^export /gm, "");
  return Object.assign(context, vm.runInContext(`((HERDR_DIR) => { ${source}\nreturn { spaceColor, keepSpaceColors, spaceAvatar }; })("")`, context));
};
exports.squares = (root) => nodes(root).filter((n) => n.style?.size?.[0] === 18 || n.style?.w?.[0] === 18)
  .map((n) => (n.asset ? [n.asset] : [n.style.bg[0], ...n.items]));
exports.find = (root, key) => nodes(root).find((node) => node.key === key || node.id === key) ?? null;
