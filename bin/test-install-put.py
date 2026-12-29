import os
from pathlib import Path
import subprocess
import tempfile
import unittest

LIB = Path(__file__).with_name("_lib.sh")


def put(*args):
    body = LIB.read_text().split("\nput() {", 1)[1].split("\n}\n", 1)[0]
    return subprocess.run(["bash", "-c", "set -euo pipefail\nput() {" + body + '\n}\nput "$@"\necho done', "bash", *map(str, args)],
                          capture_output=True, text=True)


class Put(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="install put ")
        self.addCleanup(tmp.cleanup)
        self.src, self.dst = Path(tmp.name, "src"), Path(tmp.name, "dst")
        self.src.mkdir()
        self.dst.mkdir()
        for name in ("same.js", "changed.js", "new.js"):
            (self.src / name).write_text(name)
        (self.dst / "same.js").write_text("same.js")
        (self.dst / "changed.js").write_text("changed.jz")
        for name in ("same.js", "changed.js"):
            os.utime(self.dst / name, (1000, 1000))

    def test_only_different_files_are_written(self):
        r = put(self.src / "same.js", self.src / "changed.js", self.src / "new.js", f"{self.dst}/")
        self.assertEqual((r.returncode, r.stdout, r.stderr), (0, "done\n", ""))
        self.assertEqual((self.dst / "same.js").stat().st_mtime, 1000)
        self.assertNotEqual((self.dst / "changed.js").stat().st_mtime, 1000)
        self.assertEqual({f.name: f.read_text() for f in self.dst.iterdir()}, {n: n for n in ("same.js", "changed.js", "new.js")})

    def test_a_failed_copy_stops_the_install(self):
        r = put(self.src / "missing.js", self.src / "new.js", self.dst)
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn("done", r.stdout)
        self.assertFalse((self.dst / "new.js").exists())


if __name__ == "__main__":
    unittest.main()
