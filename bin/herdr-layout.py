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
    side["children"] = [c for c in side.get("children", []) if c.get("id") != "tab-namer"]
    side["children"] = [c for c in side["children"] if c.get("id") != "t3-limits"]
    # t3-limits: usage bars, last in the lists column under Spaces; props.node lets it fit (and hide) its own block.
    # The shipped agents list (the old Orchestrators list, herdr-agents) is removed.
    lists = find(tree, "sidebar-lists") or side
    lists["children"] = [c for c in lists.get("children", []) if c.get("id") not in ("notices", "t3-limits", "agents")]
    for c in lists["children"]:
        if c.get("id") == "spaces": c["min"] = 32
    # herdr-notices: the Notifications list (agent events, in its sort menu's order) right above Usage; it sizes and hides its own block.
    lists["children"].append({"id": "notices", "type": "block", "size": {"px": 33}, "content": {"mod": "herdr-notices"}})
    lists["children"].append({"id": "t3-limits", "type": "block", "size": {"px": 33}, "content": {"mod": "t3-limits", "props": {"node": "t3-limits"}}})
    side["children"].append({"id": "tab-namer", "type": "block", "size": {"px": 1}, "content": {"mod": "tab-namer"}})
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
    # pr-flow: the PR panel, a third child of the side panel stack (button "PR" in herdr-tabs). It lists every open PR
    # of the workspace repos (props.workspace when given, else the Settings workspace) and every open PR of each logged-in
    # gh account (props.mine), grouped by owner.
    body = find(tree, "panel-body")
    if body is not None:
        # The shipped Diff ("changes") and Files ("files") panels are removed.
        body["children"] = [c for c in body.get("children", []) if c.get("id") not in ("changes", "files")]
        if body.get("active") in ("changes", "files", "graph"): body["active"] = "pr"
    if body is not None:
        body["children"] = [c for c in body.get("children", []) if c.get("id") != "pr"]
        pr_props = {"mine": True, **({"workspace": workspace} if workspace else {})}
        body["children"].append({"id": "pr", "type": "block", "content": {"mod": "pr-flow", "props": pr_props}})
    else:
        print("warning: no panel-body stack in layout main; pr-flow not set")
    # git-graph: no Git panel (removed): an old "graph" block is dropped; the mod's Review shows
    # in the "review" child below (PANEL VIEWS) and as the Review dialog (Cmd+Shift+R, a space row's right-click Review).
    if body is not None:
        body["children"] = [c for c in body["children"] if c.get("id") != "graph"]
    # space-notes: the Notes panel (one Markdown note; button "Notes" left of Questions in herdr-tabs). Its controller copy
    # puts the permanent Orchestrator's terminal beside the panel's stack (NOTES VIEW, herdr-mods/notes-view.js).
    if body is not None:
        body["children"] = [c for c in body["children"] if c.get("id") != "notes"]
        body["children"].append({"id": "notes", "type": "block", "content": {"mod": "space-notes"}})
    # PANEL VIEWS: the contained views of the Review (git-graph role "review") and the
    # Questions feed (herdr-questions), beside Notes, and the Orchestrators' warnings (herdr-feedbacks: ORCHESTRATOR
    # FEEDBACKS; the tab bar offers it only with an Orchestrator folder); the Review also opens expanded as its dialog. The Board's "board"
    # child (removed) is dropped.
    if body is not None:
        body["children"] = [c for c in body["children"] if c.get("id") not in ("board", "review", "questions", "feedbacks")]
        if body.get("active") == "board":
            body["active"] = "pr"
        body["children"].append({"id": "review", "type": "block", "content": {"mod": "git-graph", "props": {"role": "review", "view": "panel"}}})
        body["children"].append({"id": "questions", "type": "block", "content": {"mod": "herdr-questions", "props": {"view": "panel"}}})
        body["children"].append({"id": "feedbacks", "type": "block", "content": {"mod": "herdr-feedbacks", "props": {"view": "panel"}}})
    side["children"] = [c for c in side["children"] if c.get("id") != "notes-controller"]
    if body is not None:
        body["children"] = [c for c in body.get("children", []) if c.get("id") not in ("jobs", "schedules")]
        if body.get("active") == "schedules": body["active"] = "jobs"
        body["children"].append({"id": "jobs", "type": "block", "content": {"mod": "herdr-jobs"}})
    # The Browser panel (browser-tabs, added and removed: it could not show pages in Herdr): an old "browser"
    # child of the side panel stack is dropped; a stack left on it shows PR.
    if body is not None:
        body["children"] = [c for c in body["children"] if c.get("id") != "browser"]
        if body.get("active") == "browser":
            body["active"] = "pr"
    side["children"] = [c for c in side["children"] if c.get("id") not in ("job-controller", "schedule-controller")]
    side["children"].append({"id": "job-controller", "type": "block", "size": {"px": 1}, "content": {"mod": "herdr-jobs", "props": {"mode": "controller"}}})
    # herdr-responsive: RESPONSIVE MODES controller (window width -> wide / medium / tablet / phone; the only writer of the
    # mode). A copy starts only when its block first shows, so a second copy sits in `work`: it runs while the sidebar is
    # hidden (a restart in the phone terminal or panel region, a hidden sidebar), the sidebar copy otherwise.
    side["children"] = [c for c in side["children"] if c.get("id") != "responsive-controller"]
    side["children"].append({"id": "responsive-controller", "type": "block", "size": {"px": 1}, "content": {"mod": "herdr-responsive"}})
    work = find(tree, "work")
    if work is not None and isinstance(work.get("children"), list):
        work["children"] = [c for c in work["children"] if c.get("id") != "responsive-controller-work"]
        work["children"].append({"id": "responsive-controller-work", "type": "block", "size": {"px": 1},
                                 "content": {"mod": "herdr-responsive", "props": {"host": "work"}}})
        # t3-limits rotation runner (NO OS BACKGROUND JOBS): ticks even when an app start keeps the sidebar hidden; it sits
        # right before responsive-controller-work, which stays last.
        work["children"] = [c for c in work["children"] if c.get("id") != "rotation-runner"]
        work["children"].insert(len(work["children"]) - 1, {"id": "rotation-runner", "type": "block", "size": {"px": 1},
                                 "content": {"mod": "t3-limits", "props": {"role": "rotation-runner"}}})
        # git-graph PUSH RUNNER: runs every Review Push, so the Review dialog closes while one
        # runs (push-runner.js); it never closes. Right before rotation-runner.
        work["children"] = [c for c in work["children"] if c.get("id") != "push-runner"]
        work["children"].insert(len(work["children"]) - 2, {"id": "push-runner", "type": "block", "size": {"px": 1},
                                 "content": {"mod": "git-graph", "props": {"role": "push-runner"}}})
        # space-notes controller: keeps the permanent Orchestrator running and in the Notes view. Right before push-runner.
        work["children"] = [c for c in work["children"] if c.get("id") != "notes-controller"]
        work["children"].insert(len(work["children"]) - 3, {"id": "notes-controller", "type": "block", "size": {"px": 1},
                                 "content": {"mod": "space-notes", "props": {"mode": "controller"}}})
        work["children"] = [c for c in work["children"] if c.get("id") != "mem-guard"]
        work["children"].insert(len(work["children"]) - 4, {"id": "mem-guard", "type": "block", "size": {"px": 1},
                                 "content": {"mod": "mem-guard"}})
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
