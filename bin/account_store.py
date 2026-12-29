"""What bin/claude-account.py and bin/agent-account.py share: the list of stored accounts (accounts.json), an account's
folder, reading and writing their files. Each script keeps its own lock (`edit`) and all that touches a login."""

import json
import os
import re
import tempfile
from pathlib import Path

ID_RE = re.compile(r"^[0-9a-f]{12}$")


class Fail(Exception):
    pass


def read_json(path):
    try:
        data = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def write_json_atomic(path, data, mode=0o600):
    path = Path(os.path.realpath(path))
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def option(args, name):
    if name in args:
        i = args.index(name)
        return args[i + 1] if i + 1 < len(args) else ""
    return None


class StorePaths:
    def account_dir(self, account_id):
        if not ID_RE.match(account_id or ""):
            raise Fail(f"invalid account id: {account_id!r}")
        return self.root / account_id


class Store:
    def load(self):
        data = read_json(self.file) or {}
        return [a for a in data.get("accounts", []) if isinstance(a, dict) and ID_RE.match(str(a.get("id")))]

    def save(self, accounts):
        write_json_atomic(self.file, {"version": 1, "accounts": accounts}, 0o644)

    def find(self, accounts, account_id):
        for a in accounts:
            if a["id"] == account_id:
                return a
        raise Fail(f"no account {account_id}")

    def dir(self, a):
        return self.p.account_dir(a["id"])

    def rename(self, account_id, label):
        label = (label or "").strip()
        if not label:
            raise Fail("empty label")
        with self.edit():
            accounts = self.load()
            self.find(accounts, account_id)["label"] = label[:60]
            self.save(accounts)
        return {"id": account_id}

    def move(self, account_id, way):
        with self.edit():
            accounts = self.load()
            i = accounts.index(self.find(accounts, account_id))
            j = i - 1 if way == "up" else i + 1
            if 0 <= j < len(accounts):
                accounts[i], accounts[j] = accounts[j], accounts[i]
                self.save(accounts)
        return {"id": account_id}
