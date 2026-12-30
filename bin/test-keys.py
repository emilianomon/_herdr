#!/usr/bin/env python3
"""The keys.json step of bin/tab-namer-install.sh and the panel keys of bin/setup-check.sh (PANEL KEYS, OLDER PANEL KEYS, .agents/skills/herdr-dev/references/keys-picker.md),
run on files of its own. Run: python3 bin/test-keys.py"""
import json, os, re, subprocess, sys, tempfile, unittest

SCRIPT = os.path.join(os.path.dirname(os.path.realpath(__file__)), "tab-namer-install.sh")
with open(SCRIPT) as f:
    STEP = re.search(r"""^python3 - "\$APP_HOME/keys\.json" <<'PY'\n(.*?)^PY$""", f.read(), re.S | re.M).group(1)
PANELS = {"cmd-shift-e": "herdr-tabs.toggle-questions", "cmd-shift-r": "herdr-tabs.toggle-review",
          "cmd-shift-f": "herdr-tabs.toggle-feedbacks", "cmd-shift-g": "herdr-tabs.toggle-overseer"}
OLDER = {"cmd-shift-e": "tab-namer.questions", "cmd-shift-r": "tab-namer.review", "cmd-shift-f": "tab-namer.feedbacks"}
COMMANDS = {
    "cmd-shift-o": ("tab-namer.orc-tab",),
    "cmd-shift-n": ("tab-namer.next-notice",),
    "cmd-shift-w": ("tab-namer.close-pane", "pane.close"),
    "cmd-shift-m": ("tab-namer.freeze-mark",),
    "cmd-shift-r": ("herdr-tabs.toggle-review",),
    "cmd-shift-e": ("herdr-tabs.toggle-questions",),
    "cmd-shift-f": ("herdr-tabs.toggle-feedbacks", "tab-namer.file-search"),
    "cmd-shift-g": ("herdr-tabs.toggle-overseer",),
    "cmd-shift-t": ("tab-namer.reopen-closed", "tab-namer.agent-tab", "tab-namer.claude-tab"),
    "cmd-shift-p": ("herdr-tabs.palette", "app.palette", "tab-namer.palette"),
    "cmd-p": ("mod.open:herdr-picker", "mod.open:picker"),
    "cmd-/": ("mod.open:herdr-help", "app.help"),
    "cmd-shift-/": ("mod.open:herdr-help", "app.help"),
    "cmd-w": ("tab-namer.close-tab", "tab.close"),
    "ctrl-tab": ("tab-namer.last-tab", "tab.next"),
    "ctrl-shift-tab": ("tab-namer.prev-tab", "tab.prev"),
    "cmd-alt-up": ("herdr-spaces.prev", "pane.go:up", "agent.prev", "herdr-agents.prev"),
    "cmd-alt-down": ("herdr-spaces.next", "pane.go:down", "agent.next", "herdr-agents.next"),
    "cmd-alt-left": ("herdr-tabs.prev", "pane.go:left", "tab.prev"),
    "cmd-alt-right": ("herdr-tabs.next", "pane.go:right", "tab.next"),
    **{f"cmd-ctrl-{way}": (f"pane.go:{way}",) for way in ("up", "down", "left", "right")},
    "cmd-1": ("herdr-tabs.tab-1", "tab.select:1", "herdr-tabs.board"),
    **{f"cmd-{n}": (f"herdr-tabs.tab-{n}", f"tab.select:{n}", f"herdr-tabs.tab-{n - 1}") for n in range(2, 10)},
    "cmd-b": ("herdr-responsive.toggle-sidebar", "layout.toggle:sidebar", "herdr-tabs.board", "tab-namer.toggle-sidebar"),
}
with open(os.path.join(os.path.dirname(SCRIPT), "setup-check.sh")) as f:
    CHECK = re.search(r"^  # PANEL KEYS .*?^  done$", f.read(), re.S | re.M).group(0)


class Keys(unittest.TestCase):
    def install(self, bound=None, runs=1):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "keys.json")
            if bound is not None:
                with open(p, "w") as f:
                    json.dump({"global": bound}, f)
            for _ in range(runs):
                out = subprocess.run([sys.executable, "-c", STEP, p], capture_output=True, text=True, check=True).stdout
            with open(p) as f:
                return json.load(f)["global"], out

    def panels(self, g):
        return {k: v for k, v in g.items() if k in (*PANELS, "cmd-e", "cmd-r", "cmd-j")}

    def test_a_new_install_gets_the_new_keys_only(self):
        self.assertEqual(self.panels(self.install()[0]), PANELS)

    def test_every_key_gets_its_command_in_this_order(self):
        g, out = self.install()
        self.assertEqual(list(g.items()), [(key, command) for key, (command, *_) in COMMANDS.items()])
        self.assertEqual(out.splitlines(), [f"key {key} -> {command}" for key, command in g.items()])

    def test_shipped_and_older_commands_are_replaced(self):
        for n in range(1, 4):
            bound = {key: names[n] for key, names in COMMANDS.items() if len(names) > n}
            g, out = self.install(bound)
            self.assertEqual({key: g[key] for key in bound}, {key: COMMANDS[key][0] for key in bound})
            self.assertNotIn("warning", out)

    def test_another_command_stays_with_a_warning(self):
        for other in ("tab.new", {"command": "tab.new"}):
            g, out = self.install({key: other for key in COMMANDS})
            self.assertEqual(g, {key: other for key in COMMANDS})
            self.assertEqual(out.splitlines(), [f"warning: {key} already bound to {other}; not changed" for key in COMMANDS])

    def test_the_older_keys_move(self):
        for old in (OLDER,
                    {**OLDER, "cmd-e": "tab-namer.questions"},
                    {"cmd-e": "tab-namer.questions", "cmd-r": "tab-namer.review"},
                    {"cmd-j": "tab-namer.questions", "cmd-shift-f": "tab-namer.file-search"},
                    {"cmd-j": "tab-namer.questions", "cmd-e": "tab-namer.questions"}):
            with self.subTest(old=old):
                self.assertEqual(self.panels(self.install(old)[0]), PANELS)

    def test_a_key_the_user_bound_stays(self):
        old = {"cmd-e": "tab-namer.questions", "cmd-r": "tab.new", "cmd-shift-e": "pane.zoom", "cmd-shift-f": "terminal.search",
               "cmd-shift-g": "terminal.search_next"}
        g, out = self.install(old)
        self.assertEqual(self.panels(g), {**old, "cmd-e": "herdr-tabs.toggle-questions", "cmd-shift-r": "herdr-tabs.toggle-review"})
        for key in ("cmd-shift-e", "cmd-shift-f", "cmd-shift-g"):
            self.assertIn(f"warning: {key} already bound", out)

    def test_a_key_the_user_chose_for_a_panel_moves_too(self):
        g, _ = self.install({"f5": "tab-namer.review", "f6": {"command": "tab.new"}, "f7": "tab-namer.fps"})
        self.assertEqual((g["f5"], g["f6"], g["f7"]), ("herdr-tabs.toggle-review", {"command": "tab.new"}, "tab-namer.fps"))
        self.assertEqual(self.panels(g), PANELS)

    def test_a_second_run_changes_nothing(self):
        old = {"cmd-e": "tab-namer.questions", "cmd-r": "tab-namer.review"}
        self.assertEqual(self.install(old)[0], self.install(old, runs=2)[0])

    def check(self, bound):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "keys.json"), "w") as f:
                json.dump({"global": bound}, f, indent=2)
            stubs = "set -uo pipefail\n" + "".join(f'{n}() {{ echo "{n} $1"; }}\n' for n in ("ok", "warn", "bad"))
            out = subprocess.run(["bash", "-c", stubs + CHECK], env={**os.environ, "APP_HOME": d}, capture_output=True, text=True, check=True).stdout
            return [line.split()[0] for line in out.splitlines()]

    def test_setup_check_tells_an_older_or_missing_key_from_one_of_the_users(self):
        self.assertEqual(self.check(PANELS), ["ok"] * 3)
        self.assertEqual(self.check(OLDER), ["bad"] * 3)
        self.assertEqual(self.check({}), ["bad"] * 3)
        self.assertEqual(self.check({"cmd-shift-e": "pane.zoom", "cmd-shift-r": {"command": "tab.new"}, "cmd-shift-f": "tab-namer.file-search"}),
                         ["warn", "warn", "bad"])


if __name__ == "__main__":
    unittest.main()
