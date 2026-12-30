#!/usr/bin/env python3
"""bin/mod-files.py: which file goes into which mod, what an install writes and removes, what the check names.
Run: python3 bin/test-mod-files.py"""
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

BIN = Path(__file__).resolve().parent
SOURCES = {
    "one/mod.json": "{}",
    "one/main.js": 'import { own } from "./own.js";\nimport {\n  a,\n  b,\n} from "./shared.js";\nexport { c } from \'./shared.js\';\n',
    "one/own.js": "export const own = 1;\n",
    "one/one.svg": "<svg one/>",
    "one/photo.png": "png one",
    "one/icons/graph.svg": "<svg graph/>",
    "one/icons/LICENSE.txt": "free",
    "one/check-one.cjs": "test",
    "one/UPSTREAM": "from there",
    "two/mod.json": "{}",
    "two/main.js": 'const picture = "mods/one/one.svg";\n',
    "shared.js": 'import { deeper } from "./deeper.js";\nimport { spinner } from "./spinner.js";\n'
                 'const crown = "mods/two/crown.svg", badge = "mods/two/badge.png";\n',
    "deeper.js": 'import { HERDR_DIR } from "./config.js";\nimport \'./effect.js\';\nconst late = await import("./late.js");\n',
    "effect.js": "window.effect = 1;\n",
    "late.js": "export const late = 1;\n",
    "spinner.js": "export const spinner = 8;\n",
    "spin-ring.svg": "<svg ring/>",
    "crown.svg": "<svg crown/>",
    "badge.png": "png badge",
    "nobody.js": 'import { own } from "./gone.js";\n',
    "check-shared.cjs": "test",
}
ONE = {"mod.json", "main.js", "own.js", "one.svg", "photo.png", "icons/graph.svg", "icons/LICENSE.txt", "shared.js", "deeper.js", "config.js",
       "effect.js", "late.js", "spinner.js", "spin-ring.svg", *(f"spin/{i}.svg" for i in range(8))}
TWO = {"mod.json", "main.js", "crown.svg", "badge.png"}


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def files(folder):
    return {p.relative_to(folder).as_posix() for p in folder.rglob("*") if p.is_file()}


class ModFiles(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="mod files ")
        self.addCleanup(tmp.cleanup)
        self.repo, self.app = Path(tmp.name, "repo"), Path(tmp.name, "app")
        self.mods, self.source = self.app / "mods", self.repo / "herdr-mods"
        for name, text in SOURCES.items():
            write(self.source / name, text)
        (self.repo / "bin").mkdir()
        for name in ("mod-files.py", "integration.py"):
            shutil.copy(BIN / name, self.repo / "bin")
        self.env = {**os.environ, "HERDR_APP_HOME": str(self.app), "HERDR_STATE": str(self.app / "state")}

    def run_script(self, command, script=None):
        return self.run_command(sys.executable, "-B", script or self.repo / "bin/mod-files.py", command, self.app)

    def run_command(self, *args):
        return subprocess.run([str(a) for a in args], capture_output=True, text=True, env=self.env)

    def install(self):
        r = self.run_script("install")
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        return r.stdout

    def check(self):
        r = self.run_script("check")
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        return r.stdout.splitlines()

    def test_a_mod_gets_its_own_files_and_what_its_imports_reach(self):
        self.assertEqual(self.install(), f"mod copied to {self.mods}/one\nmod copied to {self.mods}/two\n")
        self.assertEqual((files(self.mods / "one"), files(self.mods / "two")), (ONE, TWO))
        for name in ONE & set(SOURCES):
            self.assertEqual((self.mods / "one" / name).read_text(), SOURCES[name])
        self.assertEqual((self.mods / "one/config.js").read_text(),
                         f'export const HERDR_DIR = "{self.repo}";\nexport const HERDR_STATE = "{(self.app / "state").resolve()}";\n')
        turned = [re.search(r"rotate\((\S+) 12 12\)", (self.mods / f"one/spin/{i}.svg").read_text())[1] for i in range(8)]
        self.assertEqual(turned, ["0", "45", "90", "135", "180", "225", "270", "315"])

    def test_only_different_files_are_written_and_none_is_deleted_first(self):
        self.install()
        one = self.mods / "one"
        for name in files(one):
            os.utime(one / name, (1000, 1000))
        node = (one / "shared.js").stat().st_ino
        self.install()
        self.assertEqual({(one / name).stat().st_mtime for name in files(one)}, {1000})
        write(self.source / "shared.js", SOURCES["shared.js"] + "more\n")
        write(one / "spin/3.svg", "broken")
        self.install()
        self.assertEqual({name for name in files(one) if (one / name).stat().st_mtime != 1000}, {"shared.js", "spin/3.svg"})
        self.assertEqual((one / "shared.js").read_text(), SOURCES["shared.js"] + "more\n")
        self.assertEqual((one / "shared.js").stat().st_ino, node)

    def test_the_manifest_comes_first_and_the_own_code_last(self):
        self.install()
        order = sorted(files(self.mods / "one"), key=lambda name: (self.mods / "one" / name).stat().st_mtime_ns)
        self.assertEqual((order[0], set(order[-2:])), ("mod.json", {"main.js", "own.js"}))

    def test_a_failed_copy_stops_the_install(self):
        (self.mods / "one/own.js").mkdir(parents=True)
        write(self.mods / "herdr-files/main.js", "a removed mod, dropped by the next step")
        for name in ("_lib.sh", "tab-namer-install.sh", "herdr-settings.py"):
            shutil.copy(BIN / name, self.repo / "bin")
        for r in (self.run_script("install"), self.run_command("bash", self.repo / "bin/tab-namer-install.sh")):
            self.assertEqual((r.returncode, r.stdout, "own.js" in r.stderr), (1, "", True))
            self.assertEqual(sorted(p.name for p in self.mods.iterdir()), ["herdr-files", "one"])

    def test_a_file_the_repo_lacks_stops_the_install_before_it_writes(self):
        def fails(name):
            for command in ("install", "check"):
                r = self.run_script(command)
                self.assertEqual((r.returncode, r.stdout, r.stderr[:2], name in r.stderr), (1, "", "❌ ", True), (command, r.stderr))
            self.assertFalse(self.mods.exists())
        for text, name in (('import { gone } from "./gone.js";\n', "herdr-mods/gone.js"), ('const gone = "mods/two/gone.svg";\n', "herdr-mods/gone.svg")):
            write(self.source / "two/main.js", text)
            fails(name)
        for name in ("main.js", "mod.json"):
            write(self.source / "two/main.js", SOURCES["two/main.js"])
            (self.source / "two" / name).unlink()
            fails(f"two/{name}")
        shutil.rmtree(self.source)
        fails("no mod in")

    def test_a_linked_folder_becomes_a_real_one(self):
        write(self.app / "elsewhere/main.js", "linked")
        self.mods.mkdir()
        (self.mods / "two").symlink_to(self.app / "elsewhere")
        self.install()
        self.assertFalse((self.mods / "two").is_symlink())
        self.assertEqual(files(self.mods / "two"), TWO)
        self.assertEqual({name: (self.app / "elsewhere" / name).read_text() for name in files(self.app / "elsewhere")}, {"main.js": "linked"})

    def test_leftovers_go_and_the_files_of_the_app_stay(self):
        stay = ("jsconfig.json", "gpui-kit.d.ts", "LICENSE", "check-old.cjs", ".hidden.js", "favicons/acme.svg", "favicons/code.js", "icons/old.txt")
        for name in (*stay, "old.js", "old.svg", "old.png", "icons/old.svg", "spin/8.svg", "spin/29.svg"):
            write(self.mods / "one" / name, "old")
        write(self.mods / "mine/old.js", "not ours")
        self.install()
        self.assertEqual(files(self.mods / "one"), ONE | set(stay))
        self.assertEqual(files(self.mods / "mine"), {"old.js"})

    def test_the_cleaning_keeps_folders_linked_folders_and_the_file_under_another_case(self):
        write(self.mods / "one/old.js/inside.js", "a folder")
        write(self.app / "elsewhere/mine.svg", "mine")
        (self.mods / "one/spin").symlink_to(self.app / "elsewhere")
        write(self.mods / "two/Main.js", "old")
        self.install()
        self.assertEqual((self.mods / "one/old.js/inside.js").read_text(), "a folder")
        self.assertEqual((self.app / "elsewhere/mine.svg").read_text(), "mine")
        self.assertEqual((self.mods / "two/main.js").read_text(), SOURCES["two/main.js"])
        self.assertEqual(self.check(), ["✅ mod one (up to date)", "✅ mod two (up to date)"])

    def test_the_check_names_what_is_missing_or_different(self):
        self.assertEqual(self.check(), ["❌ mod one missing", "❌ mod two missing"])
        self.install()
        self.assertEqual(self.check(), ["✅ mod one (up to date)", "✅ mod two (up to date)"])
        (self.mods / "one/deeper.js").unlink()
        write(self.mods / "one/spin/7.svg", "broken")
        write(self.mods / "two/config.js", "not needed")
        self.assertEqual(self.check(), ["❌ mod one missing or outdated: deeper.js, spin/7.svg", "✅ mod two (up to date)"])

    def test_the_setup_check_counts_these_rows_and_a_script_that_fails(self):
        functions = re.search(r"^ok\(\) .*?^}\n", (BIN / "setup-check.sh").read_text(), re.M | re.S)[0]
        script = f'HERDR_DIR="$1"; fails=0\n{functions}rows mod-files.py check "$2"; echo "$fails"'

        def rows():
            return self.run_command("bash", "-uc", script, "-", self.repo, self.app).stdout.splitlines()
        self.assertEqual(rows(), ["❌ mod one missing", "❌ mod two missing", "2"])
        self.install()
        for locale in (os.environ.get("LC_ALL", ""), "en_US.ISO8859-1"):
            self.env["LC_ALL"] = locale
            self.assertEqual(rows(), ["✅ mod one (up to date)", "✅ mod two (up to date)", "0"])
        write(self.source / "two/main.js", 'import { gone } from "./gone.js";\n')
        self.assertRegex("\n".join(rows()), r"^❌ mod files: .*gone\.js.*\n1$")
        write(self.repo / "bin/mod-files.py", "broken(")
        self.assertRegex("\n".join(rows()), r"^❌ mod-files.py failed: SyntaxError.*\n1$")
        (self.repo / "bin/mod-files.py").unlink()
        self.assertRegex("\n".join(rows()), r"^❌ mod-files.py failed: .*No such file.*\n1$")

    def test_every_mod_of_this_repo_gets_what_it_imports_and_names(self):
        r = self.run_script("install", BIN / "mod-files.py")
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        for mod in self.mods.iterdir():
            here = files(mod)
            self.assertLessEqual({"mod.json", "main.js"}, here)
            for code in mod.glob("*.js"):
                self.assertLessEqual(set(re.findall(r"""^(?:import|export|\}).*["']\./(.+?)["'];?""", code.read_text(), re.M)), here, code)
                for other, name in re.findall(r"mods/([\w-]+)/((?:icons/)?[\w-]+\.svg)", code.read_text()):
                    self.assertTrue((self.mods / other / name).exists() or not (self.mods / other).exists(), f"{code}: {other}/{name}")


if __name__ == "__main__":
    unittest.main()
