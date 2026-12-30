import argparse
import copy
import json
import math
import os
from pathlib import Path
import tempfile


SIZE_NODES = ("sidebar", "panel", "spaces")
# RESPONSIVE MODES (references/responsive.md): phone mode sizes the sidebar or the panel by weight to fill the
# window; a reinstall then keeps the layout's own px instead (herdr-responsive restores the saved desktop sizes).
PX_ONLY = ("sidebar", "panel")
SIDEBAR_MAX = 740  # phone mode: the sidebar fills the window (phone ends at 700 + 40 px); `max` caps a weight size too
# SIDEBAR OPEN OR HIDDEN: the sidebar is open at its width or hidden, never squeezed narrower.
# Its `min` and default width: 336 px; a wider width the user dragged is kept.
SIDEBAR_MIN = 336
# Options of the shipped "main" (Herdr 0.1.19+) and the blocks whose sheet mods read them (agents: always removed).
# Dropped once all their readers are replaced, else they would be dead controls in Settings > Look.
SHEET_OPTIONS = {"sidebar_button": ("brand", "tabs"), "space_marks": ("spaces",), "helpers": ()}


def find(node, node_id):
    if not isinstance(node, dict):
        return None
    if node.get("id") == node_id:
        return node
    children = node.get("children", [])
    if not isinstance(children, list):
        return None
    for child in children:
        found = find(child, node_id)
        if found is not None:
            return found
    return None


def block(node_id, mod, px=None, **props):
    return {"id": node_id, "type": "block", **({"size": {"px": px}} if px else {}),
            "content": {"mod": mod, **({"props": props} if props else {})}}


def put(parent, *blocks, drop=()):
    gone = [*drop, *(b["id"] for b in blocks)]
    parent["children"] = [c for c in parent.get("children", []) if c.get("id") not in gone] + list(blocks)


def preserve_sizes(tree, previous):
    for node_id in SIZE_NODES:
        old, new = find(previous, node_id), find(tree, node_id)
        if old is None or new is None:
            continue
        size = old.get("size")
        if not isinstance(size, dict) or len(size) != 1:
            continue
        unit, value = next(iter(size.items()))
        if unit not in ("px", "weight") or type(value) not in (int, float):
            continue
        if unit == "weight" and node_id in PX_ONLY:
            continue
        try:
            finite = math.isfinite(value)
        except OverflowError:
            continue
        if not finite or value <= 0:
            continue
        if unit == "px":
            value = max(new.get("min", 0), min(new.get("max", value), value))
        new["size"] = {unit: value}


def swap(tree, ids, shipped, mod):
    # Point the first block of ids that runs one of the shipped contents (old layout, or the 0.1.19+ "sheet" one) at mod.
    for node_id in ids:
        block = find(tree, node_id)
        if block is not None and block.get("content") in shipped:
            block["content"] = {"mod": mod}
            return True
    print(f"warning: no {' / '.join(ids)} block of a shipped mod in layout main; {mod} not set")
    return False


def drop_dangling_patches(tree):
    # Herdr rejects the whole layout when an option patches a node id the tree lacks (e.g. a removed block).
    options = tree.get("options")
    for key, option in options.items() if isinstance(options, dict) else ():
        patches = option.get("set") if isinstance(option, dict) else None
        for value, patch in list(patches.items()) if isinstance(patches, dict) else ():
            for node_id in [n for n in patch if find(tree, n) is None] if isinstance(patch, dict) else ():
                print(f"warning: option {key}={value} patches node {node_id}, not in layout herdr; patch dropped")
                del patch[node_id]
                if not patch:
                    del patches[value]  # no entry = the layout as written


def build(source, workspace=None, previous=None):
    tree = copy.deepcopy(source)
    # quiet-toast: Herdr's own toasts and every notify() close at once (agent events go to macOS and the Notifications list).
    tree["toast"] = "quiet-toast"
    # herdr-menu: the terminal right-click menu; its Close pane is recorded for Cmd+Shift+T (CLOSED TERMINALS).
    tree["terminal_menu"] = "herdr-menu"
    side = find(tree, "sidebar") or tree
    put(side, drop=("t3-limits",))
    # The lists column: Spaces, then herdr-notices (the Notifications list: agent events, in its sort menu's order), then
    # t3-limits (usage bars); both size and hide their own block. The shipped agents list is removed.
    lists = find(tree, "sidebar-lists") or side
    put(lists, block("notices", "herdr-notices", 33), block("t3-limits", "t3-limits", 33, node="t3-limits"), drop=("agents",))
    for c in lists["children"]:
        if c.get("id") == "spaces": c["min"] = 32
    placed = {"spaces": swap(tree, ("spaces",), ({"mod": "spaces"}, {"mod": "sheet-side", "props": {"part": "spaces"}}), "herdr-spaces"),
              "tabs": swap(tree, ("tabs",), ({"mod": "tabs"}, {"mod": "sheet-tabs"}), "herdr-tabs")}
    # herdr-chrome: the sidebar header (logo, resume-limited button, search, sidebar toggle; RESUME LIMITED BUTTON).
    # Only the header: the footer block keeps the shipped footer (workspace-chrome footer, or sheet-side "foot").
    placed["brand"] = swap(tree, ("brand", "sidebar-top"), ({"mod": "workspace-chrome"}, {"mod": "sheet-side", "props": {"part": "top"}}), "herdr-chrome")
    options = tree.get("options")
    if isinstance(options, dict):
        for key, readers in SHEET_OPTIONS.items():
            if all(placed[r] for r in readers):
                options.pop(key, None)
    # The side panel stack (the buttons of herdr-tabs). pr-flow lists every open PR of the workspace repos (props.workspace
    # when given, else the Settings workspace) and of each logged-in gh account (props.mine), grouped by owner. PANEL VIEWS:
    # the contained views of the Review (also a dialog) and the Questions, beside Notes and the Orchestrators' warnings
    # (ORCHESTRATOR FEEDBACKS; the tab bar offers them only with an Orchestrator folder).
    # The panels of drop are removed (Diff, Files, Git, Board, Browser, Schedules): a stack left on one shows PR or Jobs.
    body = find(tree, "panel-body")
    if body is not None:
        put(body, block("pr", "pr-flow", mine=True, **({"workspace": workspace} if workspace else {})), block("notes", "space-notes"),
            block("review", "git-graph", role="review", view="panel"), block("questions", "herdr-questions", view="panel"),
            block("feedbacks", "herdr-feedbacks", view="panel"), block("jobs", "herdr-jobs"),
            drop=("changes", "files", "graph", "board", "browser", "schedules"))
        if body.get("active") in ("changes", "files", "graph", "board", "browser"): body["active"] = "pr"
        if body.get("active") == "schedules": body["active"] = "jobs"
    else:
        print("warning: no panel-body stack in layout main; pr-flow not set")
    # The mods that run without a view, 1 px each. A copy starts only when its block first shows, so what must run while the
    # sidebar is hidden (a restart in the phone terminal or panel region too) sits in `work`: mem-guard, the space-notes
    # controller (keeps the permanent Orchestrator running and in the Notes view, herdr-mods/notes-view.js), the git-graph
    # PUSH RUNNER (runs every Review Push, so the Review dialog closes while one runs; it never closes), the t3-limits rotation
    # runner (NO OS BACKGROUND JOBS) and a second RESPONSIVE MODES controller (window width -> wide / medium / tablet / phone;
    # the only writer of the mode; the sidebar copy runs otherwise).
    put(side, block("tab-namer", "tab-namer", 1), block("job-controller", "herdr-jobs", 1, mode="controller"),
        block("responsive-controller", "herdr-responsive", 1), drop=("notes-controller", "schedule-controller"))
    work = find(tree, "work")
    if work is not None and isinstance(work.get("children"), list):
        put(work, block("mem-guard", "mem-guard", 1), block("notes-controller", "space-notes", 1, mode="controller"),
            block("push-runner", "git-graph", 1, role="push-runner"), block("rotation-runner", "t3-limits", 1, role="rotation-runner"),
            block("responsive-controller-work", "herdr-responsive", 1, host="work"))
    if isinstance(side.get("max"), (int, float)):
        side["max"] = SIDEBAR_MAX
    # SIDEBAR OPEN OR HIDDEN: a fixed `min`, so Herdr never squeezes it under 336 px (the toggle hides it instead).
    if side is not tree:
        side["min"] = SIDEBAR_MIN
    panel = find(tree, "panel")
    if panel is not None:
        panel["hidden"] = False
    main = find(tree, "main")
    pane = (main or {}).get("content", {}).get("pane")
    if pane is not None:
        pane.setdefault("header", {"height": 30, "position": "top"})
        pane["header"]["content"] = {"mod": "app-link"}
        pane["header"]["reveal"] = "always"
        pane["lone"] = True
    else:
        print("warning: no pane frame in layout main; app-link header not set")
    if main is not None and main.get("content", {}).get("tab") == "active":
        task_view = dict(main, id="task-view")
        main.clear()
        main.update({"id": "main", "type": "stack", "active": "task-view", "children": [task_view]})
        # Option patches by node id (pane_gaps sets main's content.pane) must reach the tab block, else Herdr
        # rejects the whole layout ("content.pane requires an existing pane style on a tab block").
        options = tree.get("options")
        for option in options.values() if isinstance(options, dict) else ():
            patches = option.get("set") if isinstance(option, dict) else None
            for patch in patches.values() if isinstance(patches, dict) else ():
                if isinstance(patch, dict) and "main" in patch:
                    patch["task-view"] = patch.pop("main")
    containers(tree)
    drop_dangling_patches(tree)
    preserve_sizes(tree, previous)
    # SIDEBAR OPEN OR HIDDEN: a size the clamp skipped (a phone weight size, an old rail) is written as the min.
    side = find(tree, "sidebar")
    if side is not None and isinstance(side.get("min"), (int, float)):
        size = side.get("size")
        if not (isinstance(size, dict) and type(size.get("px")) in (int, float) and size["px"] >= side["min"]):
            side["size"] = {"px": side["min"]}
    return tree


# SHEET CONTAINERS: the terminal area and the side panel are two rounded containers on the chrome background, 8 px
# apart, with no divider or border lines where they meet (the shipped single sheet with a 1 px divider crossed its own
# rounded corners). Split panes are rounded containers too. The Pane gaps option keeps changing the gaps, never adds a
# border.
CONTAINER_GAP = 8
CORNERS = {"radii": [11, 11, 11, 11], "outside": "chrome"}


def containers(tree):
    sheet, panel, view = find(tree, "sheet"), find(tree, "panel"), find(tree, "task-view")
    if sheet is None or panel is None or view is None:
        print("warning: no sheet / panel / task-view in layout main; containers not set")
        return
    for key in ("corners", "divider"):
        sheet.pop(key, None)
    sheet.update({"background": "chrome", "gap": CONTAINER_GAP})
    panel.update({"background": "background", "corners": copy.deepcopy(CORNERS), "padding": 0})
    view["background"] = "chrome"
    pane = view.get("content", {}).get("pane")
    if isinstance(pane, dict):
        pane.update({"gap": CONTAINER_GAP, "corners": copy.deepcopy(CORNERS), "border": {"width": 1, "color": "background"}})
    options = tree.get("options")
    gaps = options.get("pane_gaps") if isinstance(options, dict) else None
    if isinstance(gaps, dict) and isinstance(gaps.get("choices"), list):
        # No "Off": the containers always keep a gap; the layout as written is the 8 px one.
        gaps["choices"] = [c for c in gaps["choices"] if not (isinstance(c, dict) and c.get("value") == "off")]
        if gaps.get("default") == "off":
            gaps["default"] = str(CONTAINER_GAP)
            if isinstance(gaps.get("set"), dict):
                gaps["set"].pop(str(CONTAINER_GAP), None)
                if not any(isinstance(c, dict) and c.get("value") == str(CONTAINER_GAP) for c in gaps["choices"]):
                    gaps["choices"].append({"value": str(CONTAINER_GAP), "label": str(CONTAINER_GAP)})
    for option in options.values() if isinstance(options, dict) else ():
        patches = option.get("set") if isinstance(option, dict) else None
        for patch in patches.values() if isinstance(patches, dict) else ():
            pane_patch = patch.get("task-view", {}).get("content", {}).get("pane") if isinstance(patch, dict) else None
            if isinstance(pane_patch, dict):
                pane_patch.pop("border", None)


def install(source, destination, workspace=None):
    source, destination = Path(source), Path(destination)
    previous = None
    try:
        previous = json.loads(destination.read_text())
    except FileNotFoundError:
        pass
    except (ValueError, UnicodeError):
        print(f"warning: invalid layout {destination}; using default sizes")
    tree = build(json.loads(source.read_text()), workspace, previous)
    text = json.dumps(tree, indent=2) + "\n"
    if destination.exists() and destination.read_bytes() == text.encode():
        print(f"layout unchanged: {destination}")
        return
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=destination.parent, delete=False) as output:
            temporary = Path(output.name)
            output.write(text)
        os.replace(temporary, destination)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    print(f"layout written: {destination}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("source")
    parser.add_argument("destination")
    parser.add_argument("workspace", nargs="?", default=None, help="fixed workspace folder of the PR panel (default: the Settings one)")
    args = parser.parse_args()
    install(args.source, args.destination, args.workspace)


if __name__ == "__main__":
    main()
