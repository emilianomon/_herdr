#!/usr/bin/env python3
"""The model constants of _herdr (models.json at the repo root): the ONE place that names the models.

  p1Model     agents (workers, Orchestrators, Cmd+P, transfers): harness, model, effort
  p2Model     Codex agents, only when the user picks Codex (AGENTS.md, NO AUTO HARNESS SWITCH)
  cheapModel  quick routines: commit message, PR text, hover summaries, tab titles (`claude -p`: a Claude model,
              at its effort, low: cheap_args)
  claudeReviewModel / codexReviewModel
              the reviewer subagents of this repo's own review chain on that harness (AGENTS.md, REVIEWS INSIDE THE HARNESS)
  claudeImpartialityModel
              the impartiality-check reviewer on Claude (AGENTS.md, IMPARTIALITY CHECK); on Codex it takes codexReviewModel
  claudeAutoCompactWindow
              the auto-compact window (tokens, >= 100000) every Claude session starts with (AGENTS.md, CLAUDE AUTOCOMPACT)

  models.py get <role>[.<field>]   prints a value (JSON for a whole role)
  models.py sync-user [--check]    writes (checks) the user CLI defaults: ~/.claude/settings.json "model" and
                                   "effortLevel" + modelSettings.<model>.effortLevel (AGENTS.md, CLAUDE EFFORT HIGH),
                                   and ~/.codex/config.toml model / model_reasoning_effort, from the first of
                                   p1Model / p2Model on each harness (a plain `claude` / `codex` runs the same
                                   pinned model); with
                                   claudeAutoCompactWindow also "autoCompactEnabled": true and "autoCompactWindow"
                                   in ~/.claude/settings.json, no modelSettings.<model>.autoCompactWindow; and
                                   Claude Code's built-in sidebar plan plugin off, enabledPlugins
                                   "cc-plugin-plan@builtin": false (AGENTS.md, PLAN MODE PLANS: /plan stays plan mode,
                                   so plans can be auto-approved); and Claude Code's grey prompt suggestions off,
                                   "promptSuggestionEnabled": false (AGENTS.md, NO PROMPT SUGGESTIONS: a suggestion
                                   reads as a typed draft on screen). Permission rules and hooks another tool
                                   writes (e.g. an Orchestrator's own settings script) are left alone
  models.py sync-agents [--check] [--dir D]
                                   writes (checks) the reviewer model into this repo's (or D's) role files: .claude/agents/*.md
                                   model / effort (claudeReviewModel; impartiality-check: claudeImpartialityModel),
                                   .codex/agents/*.toml model / model_reasoning_effort (codexReviewModel)
  models.py args claude|codex [-- <launcher args>]
                                   default model flags for that harness's launcher (bin/herdr-claude, bin/herdr-codex),
                                   one per line: from the first of p1Model / p2Model on that harness; a flag
                                   the launcher args already set (model, effort; Codex profile: none) is left out;
                                   Codex also gets -c mcp_servers.<server>.default_tools_approval_mode="approve"
                                   for each promptFreeMcp server (integration contract; default chrome-devtools)
                                   when ~/.codex/config.toml has that server
                                   (a launch flag, not stored config: it stays here so herdr-codex and job runs
                                   keep the same flags with or without an Orchestrator home)
"""
import json
import os
import re
import stat
import sys

FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "models.json")
ROLES = ("cheapModel", "cheapFallbackModel", "p1Model", "p2Model", "claudeReviewModel", "codexReviewModel",
         "claudeImpartialityModel")
# Reviewer roles on a slot of their own (harness, role file name): every other role takes that harness's review slot.
ROLE_SLOTS = {("claude", "impartiality-check"): "claudeImpartialityModel"}
ALIASES = {"default", "best", "fable", "opus", "sonnet", "haiku", "opusplan"}
CLAUDE_SETTINGS = os.path.expanduser("~/.claude/settings.json")
# Claude Code's built-in sidebar plan plugin, kept off (PLAN MODE PLANS, sync_user).
PLAN_PLUGIN = "cc-plugin-plan@builtin"
CODEX_CONFIG = os.path.expanduser("~/.codex/config.toml")
SLOTS = ("p1Model", "p2Model")
# The agent harnesses, in default priority order: label, launcher (bin/herdr-*) and the names Herdr gives their
# terminals. herdr-mods/terminal-icon.js HARNESSES is the same list for the mods.
HARNESSES = {
    "claude": {"label": "Claude", "launcher": "herdr-claude", "apps": ("claude-code", "claude")},
    "codex": {"label": "Codex", "launcher": "herdr-codex", "apps": ("codex",)},
}
APP_HARNESS = {app: key for key, h in HARNESSES.items() for app in h["apps"]}


def is_alias(model):
    return isinstance(model, str) and model.strip().lower().removesuffix("[1m]") in ALIASES


def load():
    with open(FILE) as f:
        data = json.load(f)
    for role in ROLES:
        if not (data.get(role) or {}).get("model") or not data[role].get("harness"):
            raise ValueError(f"models.json: {role} needs harness and model")
        if is_alias(data[role]["model"]):
            raise ValueError(f"models.json: {role} model {data[role]['model']!r} is an alias; use a specific version")
    return data


def default_for(harness, data=None):
    data = data or load()
    return next((data[r] for r in SLOTS if data[r]["harness"] == harness), None)


def harness_of_app(name):
    """claude | codex for a Herdr app / program name ("claude-code", "Claude Code", "codex"), else None. The same as
    herdr-mods/terminal-icon.js harnessOfApp."""
    return APP_HARNESS.get(re.sub(r"\s+", "-", str(name or "").strip().lower()))


def cheap_model():
    return load()["cheapModel"]["model"]


def cheap_args():
    """`--model` (and `--effort` when set) of cheapModel for a `claude -p` routine: without `--effort` Claude Code
    takes modelSettings.<model>.effortLevel (high, CLAUDE EFFORT HIGH), which made quick routines slow."""
    m = load()["cheapModel"]
    return ["--model", m["model"]] + (["--effort", m["effort"]] if m.get("effort") else [])


def harness_args(harness, given=()):
    data = load()
    m = default_for(harness, data)
    if not m:
        return []
    has = lambda *flags: any(a == f or a.startswith(f + "=") for a in given for f in flags)
    conf = lambda key: any(f"{key}=" in a for a in given)
    effort, out = m.get("effort"), []
    if harness == "claude":
        if not has("--model"):
            out += ["--model", m["model"]]
        if effort and not has("--effort"):
            out += ["--effort", effort]
    elif harness == "codex" and not has("-p", "--profile"):
        if not has("-m", "--model"):
            out += ["-m", m["model"]]
        for key in ("model_reasoning_effort", "plan_mode_reasoning_effort"):
            if effort and not conf(key):
                out += ["-c", f"{key}={effort}"]
    if harness == "codex":
        out += codex_approve_args(given)
    return out


TOML_KEY = re.compile(r"""[\s\ufeff]*(["']?)([A-Za-z0-9_-]+)\1\s*=\s*(.*)""")
TOML_TABLE = re.compile(r"""\s*\[\[?[^\]]+\]\]?\s*(#.*)?""")
TOML_STRING = re.compile(r"""(["'])(.*?)\1\s*(#.*)?""")


def codex_top_level(text):
    keys, depth, fence = [], 0, None
    for i, line in enumerate(text.splitlines()):
        if fence:
            fence = None if line.count(fence) % 2 else fence
            continue
        if depth == 0 and TOML_TABLE.fullmatch(line):
            break
        key = TOML_KEY.fullmatch(line) if depth == 0 else None
        body = key.group(3) if key else line
        for quote in ('"""', "'''"):
            if body.count(quote) % 2:
                fence = quote
        if key:
            value = None if '"""' in body or "'''" in body else TOML_STRING.fullmatch(body)
            keys.append((i, key.group(2), value.group(2) if value else None))
        depth = max(0, depth + body.count("[") - body.count("]"))
    return keys


def codex_set(text, values):
    lines = text.splitlines(keepends=True)
    todo = dict(values)
    for i, key, _ in codex_top_level(text):
        if key in todo:
            ending = "\r\n" if lines[i].endswith("\r\n") else "\n"
            lines[i] = f"{key} = {json.dumps(todo.pop(key))}{ending}"
    return "".join([f"{k} = {json.dumps(v)}\n" for k, v in todo.items()] + lines)


def write_atomic(path, text, mode=0o644):
    path = os.path.realpath(path)
    tmp = path + ".herdr.tmp"
    with open(tmp, "w") as f:
        f.write(text)
    os.chmod(tmp, stat.S_IMODE(os.stat(path).st_mode) if os.path.exists(path) else mode)
    os.replace(tmp, path)


def claude_role_set(text, model, effort):
    """A Claude role file (.claude/agents/*.md) with `model:` / `effort:` as the last frontmatter lines."""
    head, sep, body = text.partition("\n---\n")
    if not text.startswith("---\n") or not sep:
        raise ValueError("no frontmatter")
    lines = [l for l in head.split("\n") if not re.match(r"(model|effort):", l)]
    return "\n".join(lines + [f"model: {model}"] + ([f"effort: {effort}"] if effort else [])) + sep + body


def sync_agents(check=False, root=None):
    """Writes (checks) the reviewer model of each harness into the role files of _herdr (or of `root`, e.g. the
    Orchestrator home): `model:` / `effort:` of .claude/agents/*.md from claudeReviewModel, `model` /
    `model_reasoning_effort` of .codex/agents/*.toml from codexReviewModel; a role of ROLE_SLOTS from its own slot.
    One row per harness (also with no role files) and one per ROLE_SLOTS slot that has role files."""
    data, rows, root = load(), [], root or os.path.dirname(FILE)
    for harness, slot, folder, ext in (("claude", "claudeReviewModel", ".claude/agents", ".md"),
                                       ("codex", "codexReviewModel", ".codex/agents", ".toml")):
        groups = {slot: []}
        for name in sorted(os.listdir(os.path.join(root, folder))):
            if name.endswith(ext):
                groups.setdefault(ROLE_SLOTS.get((harness, name[:-len(ext)]), slot), []).append(name)
        for role_slot, names in sorted(groups.items(), key=lambda item: item[0] != slot):
            role, stale = data[role_slot], []
            for name in names:
                path = os.path.join(root, folder, name)
                with open(path) as f:
                    text = f.read()
                new = (claude_role_set(text, role["model"], role.get("effort")) if harness == "claude" else
                       codex_set(text, {"model": role["model"], **(
                           {"model_reasoning_effort": role["effort"]} if role.get("effort") else {})}))
                if new != text:
                    stale.append(name)
                    if not check:
                        write_atomic(path, new)
            what = "reviewer roles" if role_slot == slot else ", ".join(n[:-len(ext)] for n in names)
            label = f"{harness} {what} {role['model']} {role.get('effort') or 'default effort'}"
            rows.append((not (check and stale), label + (f" (outdated: {', '.join(stale)})" if check and stale else "")))
    return rows


def sync_user(check=False):
    data, rows = load(), []
    claude = default_for("claude", data)
    if claude:
        try:
            with open(CLAUDE_SETTINGS) as f:
                settings = json.load(f)
        except FileNotFoundError:
            settings = {}
        if not isinstance(settings, dict):
            raise ValueError(f"{CLAUDE_SETTINGS} is not a JSON object")
        current, changed = settings.get("model"), False
        if current != claude["model"] and not check:
            settings["model"] = current = claude["model"]
            changed = True
        rows.append((current == claude["model"], f"claude user model {claude['model']}"
                     + ("" if current == claude["model"] else f" (settings.json has {current or 'none'})")))
        effort = claude.get("effort")
        if effort:
            # Claude Code reads the default effort per model (modelSettings.<model>.effortLevel, where /effort saves
            # it); a top-level effortLevel alone is not applied. Every model already listed there
            # and every Claude model of models.json gets it; the top-level key is kept in step.
            model_settings = settings.get("modelSettings")
            model_settings = model_settings if isinstance(model_settings, dict) else {}
            names = list(dict.fromkeys(list(model_settings) + [m["model"] for m in data.values()
                                                               if isinstance(m, dict) and m.get("harness") == "claude"]))
            wrong = [name for name in names if not isinstance(model_settings.get(name), dict)
                     or model_settings[name].get("effortLevel") != effort]
            good = settings.get("effortLevel") == effort and not wrong
            if not good and not check:
                settings["effortLevel"] = effort
                settings["modelSettings"] = model_settings
                for name in wrong:
                    model_settings[name] = {**(model_settings.get(name) if isinstance(model_settings.get(name), dict) else {}),
                                            "effortLevel": effort}
                changed = good = True
            rows.append((good, f"claude user effort {effort}" + ("" if good else (
                f" (settings.json effortLevel {settings.get('effortLevel') or 'none'}"
                + (f", other or no effort on: {', '.join(wrong)}" if wrong else "") + ")"))))
        window = data.get("claudeAutoCompactWindow")
        if window is not None:
            if type(window) is not int or window < 100000:
                rows.append((False, f"claude auto-compact: models.json claudeAutoCompactWindow {window!r} is not an int >= 100000"))
            else:
                model_settings = settings.get("modelSettings")
                per_model = [name for name, value in (model_settings if isinstance(model_settings, dict) else {}).items()
                             if isinstance(value, dict) and "autoCompactWindow" in value]
                good = settings.get("autoCompactEnabled") is True and settings.get("autoCompactWindow") == window \
                    and not per_model
                label = f"claude auto-compact on, window {window}"
                if not good and not check:
                    settings["autoCompactEnabled"], settings["autoCompactWindow"] = True, window
                    for name in per_model:
                        del settings["modelSettings"][name]["autoCompactWindow"]
                    changed = good = True
                rows.append((good, label + ("" if good else (
                    f" (settings.json has autoCompactEnabled {settings.get('autoCompactEnabled')}, autoCompactWindow "
                    f"{settings.get('autoCompactWindow')}" + (f", per-model window: {', '.join(per_model)}" if per_model else "")
                    + ")"))))
        # PLAN MODE PLANS (AGENTS.md): Claude Code 2.1.347's built-in "plan" plugin ("Comment on Claude's plan") turns
        # /plan into a sidebar plan with no plan mode and no approval dialog, so AUTO-APPROVE PLANS and ensure_plan
        # never see a plan. Off, /plan turns plan mode on again.
        plugins = settings.get("enabledPlugins")
        if plugins is not None and not isinstance(plugins, dict):
            rows.append((False, f"claude plan mode plans: {CLAUDE_SETTINGS} enabledPlugins is not an object"))
        else:
            good = (plugins or {}).get(PLAN_PLUGIN) is False
            if not good and not check:
                settings["enabledPlugins"] = {**(plugins or {}), PLAN_PLUGIN: False}
                changed = good = True
            rows.append((good, f"claude plan mode plans ({PLAN_PLUGIN} off)" + (
                "" if good else f" (settings.json enabledPlugins has {json.dumps((plugins or {}).get(PLAN_PLUGIN))})")))
        # NO PROMPT SUGGESTIONS (AGENTS.md): Claude Code's grey suggestion in an empty input box reads on screen as text
        # typed there (no colours in `hc read`), so the Questions panel and delivery refused every reply to it.
        good = settings.get("promptSuggestionEnabled") is False
        if not good and not check:
            settings["promptSuggestionEnabled"] = False
            changed = good = True
        rows.append((good, "claude prompt suggestions off" + (
            "" if good else f" (settings.json promptSuggestionEnabled {json.dumps(settings.get('promptSuggestionEnabled'))})")))
        if changed:
            write_atomic(CLAUDE_SETTINGS, json.dumps(settings, indent=2) + "\n")
    codex = default_for("codex", data)
    if codex:
        try:
            with open(CODEX_CONFIG) as f:
                text = f.read()
        except FileNotFoundError:
            text = ""
        values = {"model": codex["model"], **({"model_reasoning_effort": codex["effort"]} if codex.get("effort") else {})}
        current = {key: value for _, key, value in codex_top_level(text) if key in values}
        if current != values and not check:
            os.makedirs(os.path.dirname(CODEX_CONFIG), exist_ok=True)
            write_atomic(CODEX_CONFIG, codex_set(text, values), 0o600)
            current = values
        label = " ".join(values.values())
        rows.append((current == values, f"codex user model {label}"
                     + ("" if current == values else f" (config.toml has {' '.join(str(current.get(k) or 'none') for k in values)})")))
    return rows


# MCP servers whose every tool runs without a permission prompt, plan mode included: the integration contract's
# promptFreeMcp (bin/integration.py; default chrome-devtools: browser navigation is inspection, not work). Claude: the
# Orchestrator home writes the allow rules and PermissionRequest hooks; Codex: codex_approve_args (herdr-codex -c).
def _prompt_free_mcp():
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import integration
        return tuple(integration.VALUES["promptFreeMcp"])
    except Exception:  # an unreadable contract: the generic default
        return ("chrome-devtools",)


PROMPT_FREE_MCP = _prompt_free_mcp()
APPROVE_KEY = "default_tools_approval_mode"


def codex_has_server(name, path=None):
    """True when ~/.codex/config.toml has a [mcp_servers.<name>] table. Codex refuses to start on a -c override for a
    server it does not know (invalid transport), so herdr-codex adds the approve flag only then."""
    try:
        with open(path or CODEX_CONFIG) as f:
            text = f.read()
    except OSError:
        return False
    return any(TOML_TABLE.fullmatch(line) and line.strip().split("#")[0].strip() == f"[mcp_servers.{name}]"
               for line in text.splitlines())


def codex_approve_args(given=()):
    """-c mcp_servers.<server>.default_tools_approval_mode="approve" for each PROMPT_FREE_MCP server Codex has, unless
    the launcher args already set it. Never in config.toml: a tool that manages a server's block may rewrite it."""
    out = []
    for server in PROMPT_FREE_MCP:
        key = f"mcp_servers.{server}.{APPROVE_KEY}"
        if not any(f"{key}=" in a for a in given) and codex_has_server(server):
            out += ["-c", f'{key}="approve"']
    return out


def main(argv):
    if len(argv) == 2 and argv[0] == "get":
        role, _, field = argv[1].partition(".")
        v = load()[role]
        print(v.get(field, "") if field else json.dumps(v))
    elif argv[:1] == ["sync-agents"] and len(argv) >= 3 and argv[-2] == "--dir" and argv[1:-2] in ([], ["--check"]):
        try:
            rows = sync_agents(check=bool(argv[1:-2]), root=os.path.abspath(argv[-1]))
        except Exception as e:
            rows = [(False, f"reviewer roles: {e}")]
        for good, label in rows:
            print(f"{'✅' if good else '❌'} {label}")
        sys.exit(0 if all(good for good, _ in rows) else 1)
    elif argv[:1] in (["sync-user"], ["sync-agents"]) and argv[1:] in ([], ["--check"]):
        sync, what = (sync_user, "user CLI default models") if argv[0] == "sync-user" else (sync_agents, "reviewer roles")
        try:
            rows = sync(check=bool(argv[1:]))
        except Exception as e:
            rows = [(False, f"{what}: {e}")]
        for good, label in rows:
            print(f"{'✅' if good else '❌'} {label}")
        sys.exit(0 if all(good for good, _ in rows) else 1)
    elif len(argv) >= 2 and argv[0] == "args" and (len(argv) == 2 or argv[2] == "--"):
        print("\n".join(harness_args(argv[1], argv[3:])))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
