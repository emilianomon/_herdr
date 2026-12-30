import contextlib
import copy
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest


spec = importlib.util.spec_from_file_location("herdr_layout", Path(__file__).with_name("herdr-layout.py"))
layout = importlib.util.module_from_spec(spec)
spec.loader.exec_module(layout)


def source_layout():
    return {"id": "root", "type": "row", "children": [
        {"id": "sidebar", "type": "column", "size": {"px": 268}, "min": 44, "max": 480, "children": [
            {"id": "brand", "type": "block", "size": {"px": 46}, "content": {"mod": "workspace-chrome"}},
            {"id": "sidebar-lists", "type": "column", "children": [
                {"id": name, "size": {"weight": 1}, "content": {"mod": name}}
                for name in ("spaces", "agents")
            ]},
            {"id": "footer", "type": "block", "size": {"px": 69}, "content": {"mod": "workspace-chrome", "props": {"footer": True}}},
        ]},
        {"id": "work", "type": "column", "children": [
            {"id": "tabs", "content": {"mod": "tabs"}},
            {"id": "main", "type": "block", "content": {"tab": "active", "pane": {"gap": 8}}},
            {"id": "panel", "size": {"px": 368}, "min": 280, "max": 900, "hidden": True, "children": [
                {"id": "panel-body", "type": "stack", "active": "files", "children": [
                    {"id": "files", "content": {"mod": "files"}},
                    {"id": "changes", "content": {"mod": "changes"}},
                ]},
            ]},
        ]},
    ]}


def sheet_layout():
    # The shipped "main" of Herdr 0.1.19+ ("sheet" look): sheet-side / sheet-tabs blocks and options that patch nodes.
    pane_gap = {"main": {"background": "chrome", "content": {"pane": {"gap": 4}}}, "panel": {"padding": 0}}
    return {"id": "root", "type": "row", "options": {
        "pane_gaps": {"kind": "choice", "label": "Pane gaps", "default": "off",
                      "choices": [{"value": "off", "label": "Off"}, {"value": "4", "label": "4"}], "set": {"4": pane_gap}},
        "sidebar_button": {"kind": "choice", "label": "Sidebar button", "default": "rail",
                           "choices": [{"value": "rail", "label": "Fold"}, {"value": "hide", "label": "Hide"}]},
        "space_marks": {"kind": "choice", "label": "Space marks", "default": "color",
                        "choices": [{"value": "color", "label": "Color"}, {"value": "letter", "label": "Letter"}]},
        "helpers": {"kind": "choice", "label": "Helpers", "default": "show",
                    "choices": [{"value": "show", "label": "Show"}, {"value": "folded", "label": "Folded"}]},
    }, "children": [
        {"id": "sidebar", "type": "column", "size": {"px": 268}, "min": 44, "max": 480, "resizable": False, "children": [
            {"id": "sidebar-top", "type": "block", "size": {"px": 46}, "content": {"mod": "sheet-side", "props": {"part": "top"}}},
            {"id": "sidebar-lists", "type": "column", "children": [
                {"id": name, "type": "block", "size": {"weight": 1}, "min": 90, "content": {"mod": "sheet-side", "props": {"part": name}}}
                for name in ("spaces", "agents")
            ]},
            {"id": "sidebar-footer", "type": "block", "size": {"px": 32}, "content": {"mod": "sheet-side", "props": {"part": "foot"}}},
        ]},
        {"id": "work", "type": "column", "children": [
            {"id": "tabs", "type": "block", "size": {"px": 46}, "content": {"mod": "sheet-tabs"}},
            {"id": "work-body", "type": "row", "children": [
                {"id": "sheet", "type": "row", "children": [
                    {"id": "main", "type": "block", "background": "border", "content": {"tab": "active", "pane": {
                        "gap": 1, "lone": True, "header": {"content": {"mod": "sheet-pane"}, "program_background": True, "height": 32}}}},
                    {"id": "panel", "type": "column", "hidden": True, "size": {"px": 368}, "min": 280, "max": 900, "children": [
                        {"id": "panel-body", "type": "stack", "active": "files", "children": [
                            {"id": "files", "type": "block", "content": {"mod": "files", "props": {"bare": True}}},
                            {"id": "changes", "type": "block", "content": {"mod": "changes", "props": {"bare": True}}},
                        ]},
                    ]},
                ]},
            ]},
        ]},
    ]}


class LayoutTests(unittest.TestCase):
    def test_sheet_layout_places_the_mods_and_keeps_option_patches_valid(self):
        source = sheet_layout()
        before = copy.deepcopy(source)
        tree = layout.build(source, "/workspace")
        self.assertEqual(source, before)
        self.assertEqual(layout.find(tree, "sidebar-top")["content"], {"mod": "herdr-chrome"})
        self.assertEqual(layout.find(tree, "spaces")["content"], {"mod": "herdr-spaces"})
        self.assertEqual(layout.find(tree, "tabs")["content"], {"mod": "herdr-tabs"})
        self.assertEqual(layout.find(tree, "sidebar-footer")["content"], {"mod": "sheet-side", "props": {"part": "foot"}})
        self.assertIsNone(layout.find(tree, "agents"))
        self.assertIsNone(layout.find(tree, "files"))
        self.assertIsNone(layout.find(tree, "changes"))
        self.assertEqual([c["id"] for c in layout.find(tree, "sidebar-lists")["children"]], ["spaces", "notices", "t3-limits"])
        self.assertEqual([c["id"] for c in layout.find(tree, "panel-body")["children"]], ["pr", "notes", "review", "questions", "feedbacks", "jobs"])
        self.assertEqual(list(tree["options"]), ["pane_gaps"])
        patch = tree["options"]["pane_gaps"]["set"]["4"]
        self.assertNotIn("main", patch)
        self.assertEqual(patch["task-view"], {"background": "chrome", "content": {"pane": {"gap": 4}}})
        self.assertEqual(patch["panel"], {"padding": 0})
        main, view = layout.find(tree, "main"), layout.find(tree, "task-view")
        self.assertEqual((main["type"], main["active"]), ("stack", "task-view"))
        self.assertEqual(view["background"], "chrome")
        self.assertEqual(view["content"]["pane"]["header"]["content"], {"mod": "app-link"})
        self.assertTrue(view["content"]["pane"]["header"]["program_background"])

    def test_terminal_area_and_panel_are_rounded_containers_without_borders(self):
        source = sheet_layout()
        layout.find(source, "sheet").update({"background": "background", "corners": {"radii": [11] * 4, "outside": "chrome"},
                                             "divider": {"width": 1, "color": "border"}})
        source["options"]["pane_gaps"]["set"]["4"]["main"]["content"]["pane"]["border"] = {"width": 1, "color": "border"}
        tree = layout.build(layout.build(source, "/workspace"), "/workspace")
        sheet, panel, view = layout.find(tree, "sheet"), layout.find(tree, "panel"), layout.find(tree, "task-view")
        self.assertEqual(sheet["background"], "chrome")
        self.assertEqual(sheet["gap"], 8)
        self.assertNotIn("divider", sheet)
        self.assertNotIn("corners", sheet)
        corners = {"radii": [11, 11, 11, 11], "outside": "chrome"}
        self.assertEqual((panel["background"], panel["corners"], panel["padding"]), ("background", corners, 0))
        pane = view["content"]["pane"]
        self.assertEqual((view["background"], pane["gap"], pane["corners"]), ("chrome", 8, corners))
        self.assertEqual(pane["border"], {"width": 1, "color": "background"})
        self.assertNotIn("border", tree["options"]["pane_gaps"]["set"]["4"]["task-view"]["content"]["pane"])
        gaps = tree["options"]["pane_gaps"]
        self.assertEqual((gaps["default"], [c["value"] for c in gaps["choices"]]), ("8", ["4", "8"]))
        self.assertNotIn("8", gaps["set"])

    def test_unknown_blocks_are_left_shipped(self):
        source = sheet_layout()
        layout.find(source, "tabs")["content"] = {"mod": "sheet-tabs", "props": {"compact": True}}
        tree = layout.build(source, "/workspace")
        self.assertEqual(layout.find(tree, "tabs")["content"], {"mod": "sheet-tabs", "props": {"compact": True}})
        self.assertEqual(list(tree["options"]), ["pane_gaps", "sidebar_button"])  # sheet-tabs still reads it

    def test_a_layout_without_the_shipped_blocks_gets_warnings(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            tree = layout.build({"id": "root"})
        self.assertEqual([c["id"] for c in tree["children"]], ["notices", "t3-limits", "tab-namer", "job-controller", "responsive-controller"])
        self.assertEqual(out.getvalue().splitlines(), [f"warning: no {what} in layout main; {mod} not set" for what, mod in (
            ("spaces block of a shipped mod", "herdr-spaces"), ("tabs block of a shipped mod", "herdr-tabs"),
            ("brand / sidebar-top block of a shipped mod", "herdr-chrome"), ("panel-body stack", "pr-flow"),
            ("pane frame", "app-link header"), ("sheet / panel / task-view", "containers"))])

    def test_patches_of_removed_nodes_are_dropped(self):
        source = sheet_layout()
        source["options"]["helpers"]["set"] = {"folded": {"agents": {"hidden": True}}}
        source["options"]["pane_gaps"]["set"]["4"]["files"] = {"hidden": True}
        tree = layout.build(source, "/workspace")
        self.assertNotIn("helpers", tree["options"])
        self.assertEqual(sorted(tree["options"]["pane_gaps"]["set"]["4"]), ["panel", "task-view"])
        source = sheet_layout()
        source["options"]["pane_gaps"]["set"]["4"] = {"files": {"hidden": True}}
        self.assertEqual(layout.build(source, "/workspace")["options"]["pane_gaps"]["set"], {})

    def test_first_install_keeps_defaults_and_custom_structure(self):
        source = source_layout()
        before = copy.deepcopy(source)
        tree = layout.build(source, "/workspace")
        self.assertEqual(source, before)
        self.assertEqual(layout.find(tree, "sidebar")["size"], {"px": 336})
        self.assertEqual(layout.find(tree, "panel")["size"], {"px": 368})
        self.assertFalse(layout.find(tree, "panel")["hidden"])
        self.assertEqual(layout.find(tree, "spaces")["min"], 32)
        self.assertIsNone(layout.find(tree, "agents"))  # the Orchestrators list is removed
        self.assertIsNone(layout.find(tree, "files"))  # the Files panel is removed
        self.assertEqual(layout.find(tree, "panel-body")["active"], "pr")
        self.assertEqual([c["id"] for c in layout.find(tree, "panel-body")["children"]], ["pr", "notes", "review", "questions", "feedbacks", "jobs"])
        self.assertIsNone(layout.find(tree, "graph"))  # the Git panel is removed (Review dialog only)
        self.assertIsNone(layout.find(tree, "changes"))
        self.assertEqual(layout.find(tree, "pr")["content"]["props"]["workspace"], "/workspace")
        self.assertEqual(layout.find(layout.build(source), "pr")["content"]["props"], {"mine": True})
        self.assertEqual(layout.find(tree, "main")["active"], "task-view")
        self.assertEqual([c["id"] for c in layout.find(tree, "main")["children"]], ["task-view"])
        self.assertEqual(layout.find(tree, "task-view")["content"]["pane"]["header"]["content"], {"mod": "app-link"})
        self.assertEqual(layout.find(tree, "jobs")["content"], {"mod": "herdr-jobs"})
        self.assertEqual(layout.find(tree, "notes")["content"], {"mod": "space-notes"})  # SPACE NOTES
        # PANEL VIEWS: the contained Review and Questions
        self.assertEqual(layout.find(tree, "review")["content"], {"mod": "git-graph", "props": {"role": "review", "view": "panel"}})
        self.assertEqual(layout.find(tree, "questions")["content"], {"mod": "herdr-questions", "props": {"view": "panel"}})
        self.assertEqual(layout.find(tree, "feedbacks")["content"], {"mod": "herdr-feedbacks", "props": {"view": "panel"}})
        self.assertEqual(layout.find(tree, "notes-controller")["content"], {"mod": "space-notes", "props": {"mode": "controller"}})
        self.assertNotIn("notes-controller", [c["id"] for c in layout.find(tree, "sidebar")["children"]])  # runs with the sidebar hidden
        self.assertEqual([c["id"] for c in layout.find(tree, "work")["children"]][-5:],
                         ["mem-guard", "notes-controller", "push-runner", "rotation-runner", "responsive-controller-work"])
        self.assertIsNone(layout.find(tree, "job-terminal"))
        self.assertEqual(tree["toast"], "quiet-toast")
        self.assertEqual(tree["terminal_menu"], "herdr-menu")
        lists = [c["id"] for c in layout.find(tree, "sidebar-lists")["children"]]
        self.assertEqual(lists, ["spaces", "notices", "t3-limits"])
        self.assertEqual(layout.find(tree, "notices")["content"], {"mod": "herdr-notices"})
        self.assertEqual(layout.find(tree, "brand")["content"], {"mod": "herdr-chrome"})  # RESUME LIMITED BUTTON
        self.assertEqual(layout.find(tree, "footer")["content"], {"mod": "workspace-chrome", "props": {"footer": True}})

    def test_every_block_is_written_whole_and_in_order(self):
        def block(node_id, mod, px=None, **props):
            return json.dumps({"id": node_id, "type": "block", **({"size": {"px": px}} if px else {}),
                               "content": {"mod": mod, **({"props": props} if props else {})}})
        ours = {
            "sidebar-lists": [block("notices", "herdr-notices", 33), block("t3-limits", "t3-limits", 33, node="t3-limits")],
            "sidebar": [block("tab-namer", "tab-namer", 1), block("job-controller", "herdr-jobs", 1, mode="controller"),
                        block("responsive-controller", "herdr-responsive", 1)],
            "panel-body": [block("pr", "pr-flow", mine=True, workspace="/workspace"), block("notes", "space-notes"),
                           block("review", "git-graph", role="review", view="panel"), block("questions", "herdr-questions", view="panel"),
                           block("feedbacks", "herdr-feedbacks", view="panel"), block("jobs", "herdr-jobs")],
            "work": [block("mem-guard", "mem-guard", 1), block("notes-controller", "space-notes", 1, mode="controller"),
                     block("push-runner", "git-graph", 1, role="push-runner"), block("rotation-runner", "t3-limits", 1, role="rotation-runner"),
                     block("responsive-controller-work", "herdr-responsive", 1, host="work")],
        }
        for source in (source_layout(), sheet_layout()):
            tree = layout.build(source, "/workspace")
            for again in (tree, layout.build(tree, "/workspace")):
                shipped = {c["id"]: c for c in layout.find(source, "sidebar")["children"] + layout.find(source, "work")["children"]}
                for parent, blocks in ours.items():
                    children = layout.find(again, parent)["children"]
                    self.assertEqual([json.dumps(c) for c in children[-len(blocks):]], blocks)
                    self.assertLessEqual({c["id"] for c in children[:-len(blocks)]}, {*shipped, "spaces"}, parent)

    def test_blocks_of_removed_panels_are_dropped(self):
        for name, shown in (("files", "pr"), ("changes", "pr"), ("graph", "pr"), ("browser", "pr"), ("board", "pr"), ("schedules", "jobs")):
            source = source_layout()
            body = layout.find(source, "panel-body")
            body["children"].append({"id": name, "type": "block", "content": {"mod": name}})
            body["active"] = name
            tree = layout.build(source)
            self.assertIsNone(layout.find(tree, name))
            self.assertEqual(layout.find(tree, "panel-body")["active"], shown)
        source = source_layout()
        for name in ("t3-limits", "notes-controller", "schedule-controller"):
            layout.find(source, "sidebar")["children"].append({"id": name, "type": "block", "content": {"mod": name}})
        self.assertEqual([c["id"] for c in layout.find(layout.build(source), "sidebar")["children"]],
                         ["brand", "sidebar-lists", "footer", "tab-namer", "job-controller", "responsive-controller"])

    def test_preserves_each_size_without_copying_stale_structure(self):
        previous = layout.build(source_layout(), "/old")
        sizes = {"sidebar": {"px": 420}, "panel": {"px": 798},
                 "spaces": {"weight": 0.7}}
        for node_id, size in sizes.items():
            layout.find(previous, node_id)["size"] = size
        layout.find(previous, "panel")["max"] = 4000
        layout.find(previous, "panel")["hidden"] = True
        layout.find(previous, "main")["children"].append({"id": "orchestrator-view"})
        tree = layout.build(source_layout(), "/new", previous)
        for node_id, size in sizes.items():
            self.assertEqual(layout.find(tree, node_id)["size"], size)
        self.assertEqual(layout.find(tree, "panel")["max"], 900)
        self.assertFalse(layout.find(tree, "panel")["hidden"])
        self.assertIsNone(layout.find(tree, "orchestrator-view"))
        self.assertEqual(layout.find(tree, "pr")["content"]["props"]["workspace"], "/new")

    def test_preserves_collapsed_sizes_and_applies_current_limits(self):
        previous = layout.build(source_layout(), "/workspace")
        for node_id, value in (("spaces", 32), ("sidebar", 76), ("panel", 2000)):
            layout.find(previous, node_id)["size"] = {"px": value}
        tree = layout.build(source_layout(), "/workspace", previous)
        # SIDEBAR OPEN OR HIDDEN: an old rail opens at the sidebar's min.
        for node_id, value in (("spaces", 32), ("sidebar", 336), ("panel", 900)):
            self.assertEqual(layout.find(tree, node_id)["size"], {"px": value})

    def test_sidebar_min_is_fixed_and_a_wider_width_is_kept(self):
        # SIDEBAR OPEN OR HIDDEN: min 336 (the default); a wider width the user dragged is kept, a narrower one raised.
        previous = layout.build(source_layout(), "/workspace")
        layout.find(previous, "sidebar")["size"] = {"px": 386}
        tree = layout.build(source_layout(), "/workspace", previous)
        self.assertEqual(layout.find(tree, "sidebar")["min"], 336)
        self.assertEqual(layout.find(tree, "sidebar")["size"], {"px": 386})
        for size in ({"px": 76}, {"px": 300}, {"weight": 1}):
            layout.find(previous, "sidebar")["size"] = size
            tree = layout.build(source_layout(), "/workspace", previous)
            self.assertEqual(layout.find(tree, "sidebar")["min"], 336)
            self.assertEqual(layout.find(tree, "sidebar")["size"], {"px": 336}, size)

    def test_responsive_controller_once_and_sidebar_fills_a_phone_window(self):
        tree = layout.build(layout.build(source_layout(), "/workspace"), "/workspace")
        side = layout.find(tree, "sidebar")
        ids = [c.get("id") for c in side["children"]]
        self.assertEqual(ids.count("responsive-controller"), 1)
        self.assertEqual(layout.find(tree, "responsive-controller"),
                         {"id": "responsive-controller", "type": "block", "size": {"px": 1}, "content": {"mod": "herdr-responsive"}})
        self.assertEqual(side["max"], 740)
        work = layout.find(tree, "work")
        self.assertEqual([c.get("id") for c in work["children"]].count("responsive-controller-work"), 1)
        self.assertEqual(work["children"][-1], {"id": "responsive-controller-work", "type": "block", "size": {"px": 1},
                                                "content": {"mod": "herdr-responsive", "props": {"host": "work"}}})
        self.assertEqual([c.get("id") for c in work["children"]].count("rotation-runner"), 1)
        self.assertEqual(work["children"][-2], {"id": "rotation-runner", "type": "block", "size": {"px": 1},
                                                "content": {"mod": "t3-limits", "props": {"role": "rotation-runner"}}})
        self.assertEqual([c.get("id") for c in work["children"]].count("mem-guard"), 1)
        self.assertEqual(work["children"][-5], {"id": "mem-guard", "type": "block", "size": {"px": 1}, "content": {"mod": "mem-guard"}})
        self.assertEqual([c.get("id") for c in work["children"]].count("push-runner"), 1)
        self.assertEqual(work["children"][-3], {"id": "push-runner", "type": "block", "size": {"px": 1},
                                                "content": {"mod": "git-graph", "props": {"role": "push-runner"}}})

    def test_phone_weight_sizes_of_sidebar_and_panel_fall_back_to_px(self):
        previous = layout.build(source_layout(), "/workspace")
        layout.find(previous, "sidebar")["size"] = {"weight": 1}
        layout.find(previous, "panel")["size"] = {"weight": 1}
        layout.find(previous, "spaces")["size"] = {"weight": 0.4}
        tree = layout.build(source_layout(), "/workspace", previous)
        self.assertEqual(layout.find(tree, "sidebar")["size"], {"px": 336})
        self.assertEqual(layout.find(tree, "panel")["size"], {"px": 368})
        self.assertEqual(layout.find(tree, "spaces")["size"], {"weight": 0.4})

    def test_missing_or_invalid_sizes_use_defaults(self):
        for size in (None, [], {}, {"px": True}, {"px": "400"}, {"px": -1},
                     {"weight": 0}, {"px": float("nan")}, {"weight": float("inf")}, {"px": 10**400},
                     {"px": 300, "weight": 1}, {"other": 4}):
            with self.subTest(size=size):
                previous = {"id": "panel", "size": size}
                tree = layout.build(source_layout(), "/workspace", previous)
                self.assertEqual(layout.find(tree, "panel")["size"], {"px": 368})
        for previous in (None, [], {"children": None}, {"children": [None]}):
            self.assertEqual(layout.find(layout.build(source_layout(), "/workspace", previous), "sidebar")["size"], {"px": 336})

    def test_install_is_idempotent_and_does_not_touch_native_state(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source, destination = root / "main.json", root / "herdr.json"
            source.write_text(json.dumps(source_layout()))
            state = root / ".state"
            state.mkdir()
            saved = b'{"nodes":{"panel":{"size":{"px":798}}}}'
            (state / "herdr.json").write_bytes(saved)
            layout.install(source, destination, "/workspace")
            first = destination.stat().st_mtime_ns
            layout.install(source, destination, "/workspace")
            self.assertEqual(destination.stat().st_mtime_ns, first)
            self.assertEqual((state / "herdr.json").read_bytes(), saved)
            self.assertEqual(layout.find(json.loads(destination.read_text()), "panel")["size"], {"px": 368})

    def test_invalid_previous_file_recovers(self):
        with tempfile.TemporaryDirectory() as folder:
            source, destination = Path(folder) / "main.json", Path(folder) / "herdr.json"
            source.write_text(json.dumps(source_layout()))
            for invalid in (b"{", b"\xff"):
                destination.write_bytes(invalid)
                layout.install(source, destination, "/workspace")
                self.assertEqual(layout.find(json.loads(destination.read_text()), "panel")["size"], {"px": 368})


if __name__ == "__main__":
    unittest.main()
