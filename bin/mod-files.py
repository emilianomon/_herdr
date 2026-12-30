#!/usr/bin/env python3
"""Which file goes into which mod: Herdr loads a mod from a folder of its own, <app home>/mods/<mod>, never through a link.

  mod-files.py install <app home>   write what is missing or different, remove what no mod needs
  mod-files.py check <app home>     one line per mod: up to date, or the files that are missing or outdated

A folder of herdr-mods/ with a mod.json and a main.js is a mod. It gets its own *.js, *.svg, *.png and icons/*, every shared
file of herdr-mods/ its imports reach, the shared pictures the code names as mods/<mod>/<file>, config.js (this repo and
its state folder) when a file imports it, and with spinner.js the ring and its frames.
"""
import json
from pathlib import Path
import re
import sys

import integration

HERDR_DIR = Path(__file__).absolute().parent.parent
SOURCE = HERDR_DIR / "herdr-mods"
CONFIG = (f"export const HERDR_DIR = {json.dumps(str(HERDR_DIR))};\n"
          f"export const HERDR_STATE = {json.dumps(integration.HERDR_STATE)};\n").encode()
FRAMES = 8  # spinner.js STEPS: the ring with its arc turned 360/8 degrees a frame
FRAME = ('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" '
         'stroke="currentColor" stroke-width="3.2" stroke-linecap="round">'
         '<circle cx="12" cy="12" r="9.4" stroke-opacity="0.24"/>'
         '<path d="M12 2.6a9.4 9.4 0 0 1 9.4 9.4" transform="rotate({:g} 12 12)"/></svg>\n')


def listed(folder, *patterns):
    """{name below folder: path} of the files that match, hidden ones left out."""
    return {p.relative_to(folder).as_posix(): p for pattern in patterns for p in sorted(folder.glob(pattern))
            if not p.name.startswith(".") and not p.is_dir()}


def needed():
    """{mod: {file: its bytes}}, in the order of writing: mod.json first (it docks a new folder), the mod's own files last."""
    pictures = sorted({pair for p in SOURCE.rglob("*.js") for pair in re.findall(r"mods/([\w-]+)/([\w-]+\.(?:svg|png))", p.read_text("utf-8"))})
    mods = {}
    for folder in sorted({p.parent for name in ("mod.json", "main.js") for p in SOURCE.glob(f"*/{name}")}):
        own = {name: p.read_bytes() for name, p in listed(folder, "*.svg", "*.png", "icons/*", "*.js").items()}
        shared = {name: (SOURCE / name).read_bytes() for mod, name in pictures if mod == folder.name and name not in own}
        todo = [body for name, body in own.items() if name.endswith(".js")]
        while todo:
            for name in re.findall(r"""\b(?:from|import)[\s(]*["']\./([\w./-]+)["']""", todo.pop().decode()):
                if name not in own and name not in shared:
                    shared[name] = CONFIG if name == "config.js" else (SOURCE / name).read_bytes()
                    todo.append(shared[name])
        if "spinner.js" in shared:
            shared["spin-ring.svg"] = (SOURCE / "spin-ring.svg").read_bytes()
            shared.update((f"spin/{i}.svg", FRAME.format(i * 360 / FRAMES).encode()) for i in range(FRAMES))
        mods[folder.name] = {"mod.json": (folder / "mod.json").read_bytes(), **shared, **own, "main.js": (folder / "main.js").read_bytes()}
    if not mods:
        raise FileNotFoundError(f"no mod in {SOURCE}")
    return mods


def differs(path, body):
    return not path.is_file() or path.read_bytes() != body


def install(mods):
    for mod, files in needed().items():
        folder = mods / mod
        if folder.is_symlink():
            folder.unlink()
        for name, body in files.items():
            path = folder / name
            if differs(path, body):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(body)
        kept = {name.lower() for name in files}
        for name, path in listed(folder, "*.js", "*.svg", "*.png", "icons/*.svg", "spin/*.svg").items():
            if name.lower() not in kept and not path.parent.is_symlink():
                path.unlink()
        print(f"mod copied to {folder}")


def check(mods):
    for mod, files in needed().items():
        wrong = ", ".join(name for name, body in files.items() if differs(mods / mod / name, body))
        if not wrong:
            print(f"✅ mod {mod} (up to date)")
        else:
            print(f"❌ mod {mod} missing" + (f" or outdated: {wrong}" if (mods / mod).exists() else ""))


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("install", "check"):
        sys.exit(__doc__)
    try:
        (install if sys.argv[1] == "install" else check)(Path(sys.argv[2], "mods"))
    except OSError as e:
        sys.exit(f"❌ mod files: {e}")
