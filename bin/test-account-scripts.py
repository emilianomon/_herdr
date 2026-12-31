#!/usr/bin/env python3
"""Runs the built-in self-tests of the account and costs scripts, each with its own home, app home and state folder,
and checks the account list both account scripts keep, and how claude-account.py reads the usage endpoint (a stand-in on
this machine) and CC Switch's database.
Run: python3 -B bin/test-account-scripts.py"""
import contextlib
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = os.path.dirname(os.path.realpath(__file__))


def script(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), os.path.join(HERE, f"{name}.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


C, A = script("claude-account"), script("agent-account")


class SelfTests(unittest.TestCase):
    def check(self, script):
        with tempfile.TemporaryDirectory() as root:
            env = {**os.environ, "HOME": root, "HERDR_APP_HOME": os.path.join(root, "app"),
                   "HERDR_STATE": os.path.join(root, "state")}
            r = subprocess.run([sys.executable, "-B", os.path.join(HERE, script), "--self-test"], env=env,
                               capture_output=True, text=True)
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "self-test ok"), r.stderr)

    def test_claude_account(self):
        self.check("claude-account.py")

    def test_agent_account(self):
        self.check("agent-account.py")

    def test_agent_costs(self):
        self.check("agent-costs.py")


class AccountList(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        for p in (patch.dict(os.environ, {"HOME": folder.name}), patch.object(C.F, "on", lambda *args: False),
                  patch.object(C, "KeychainStore", C.MemoryStore)):
            p.start()
            self.addCleanup(p.stop)
        os.environ.pop("CODEX_HOME", None)

    def each_script(self):
        for module, name in ((C, "claude"), (A, "codex")):
            def ask(*args):
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    code = module.main([*(["codex"] if module is A else []), *args])
                return code, json.loads(out.getvalue())
            with self.subTest(name):
                yield module, ask, self.home / ".config/herdr-app/data/t3-limits/accounts" / name

    def test_its_commands(self):
        for module, ask, root in self.each_script():
            rows = lambda: [(a["id"], a["label"], a["pending"]) for a in ask("list")[1]["accounts"]]
            self.assertEqual((rows(), root.exists()), ([], False))
            one, two, three = [ask("add", *label)[1]["id"] for label in (["--label", "One"], [], ["--label"])]
            self.assertEqual(rows(), [(one, "One", True), (two, "New account", True), (three, "New account", True)])
            self.assertEqual(ask("list")[1]["accounts"][0]["dir"], str(root / one))
            self.assertEqual([(root / f).stat().st_mode & 0o777 for f in ("accounts.json", one)], [0o644, 0o700])
            for args in (["rename", two, " Two ", "b" * 60, " "], ["move", one, "up"], ["move", three, "down"],
                         ["move", one, "down"], ["move", three, "up"]):
                self.assertEqual(ask(*args), (0, {"ok": True, "id": args[1]}))
            self.assertEqual(rows(), [(two, "Two  " + "b" * 55, True), (three, "New account", True), (one, "One", True)])

    def test_what_they_refuse(self):
        for module, ask, _ in self.each_script():
            one = ask("add")[1]["id"]
            unknown = "unknown command: " + ("codex " if module is A else "")
            for args, error in ((["rename", one, " "], "empty label"), (["rename", "x", "y"], "no account x"),
                                (["move", "x", "up"], "no account x"), (["switch", "x"], "no account x"),
                                (["remove", "x"], "no account x"), (["register", "x"], "no account x"),
                                (["deactivate", "x"], "no account x"), (["activate", "x"], "no account x"),
                                (["switch", one], "this account is not signed in yet"),
                                (["deactivate", one], "this account is not signed in yet"),
                                (["move", one, "left"], f"{unknown}move {one} left"),
                                (["rename", one], f"{unknown}rename {one}"), (["nothing"], f"{unknown}nothing")):
                self.assertEqual(ask(*args), (1, {"ok": False, "error": error}))

    def test_a_damaged_list(self):
        good = {"id": "0123456789ab", "label": "Good", "key": None}
        for _, ask, root in self.each_script():
            root.mkdir(parents=True)
            mixed = json.dumps({"accounts": ["x", {}, {"id": "../../outside"}, {"id": 12}, good]})
            for text, wanted in ((mixed, ["Good"]), ("[]", []), ("{", []), ("{}", [])):
                (root / "accounts.json").write_text(text)
                self.assertEqual([a["label"] for a in ask("list")[1]["accounts"]], wanted)

    def test_a_change_of_the_list_holds_its_lock(self):
        for module, ask, _ in self.each_script():
            one, edit, held = ask("add")[1]["id"], module.Accounts.edit, []
            with patch.object(module.Accounts, "edit", lambda accounts: held.append(1) or edit(accounts)):
                for args in (["rename", one, "x"], ["move", one, "up"], ["deactivate", one], ["activate", one]):
                    ask(*args)
            self.assertEqual(held, [1, 1, 1, 1])

    def test_the_folder_of_an_account(self):
        for module, paths in ((C, C.Paths(self.home)), (A, A.Paths(A.Codex, self.home))):
            self.assertEqual(paths.account_dir("0123456789ab"), paths.root / "0123456789ab")
            for bad in (None, "", "..", "0123456789AB", "0123456789ab/x", "0123456789abc"):
                with self.assertRaisesRegex(module.Fail, "invalid account id"):
                    paths.account_dir(bad)

    def test_a_file_is_written_whole_or_not_at_all(self):
        for module, _, root in self.each_script():
            file, link = root / "deep" / "auth.json", root / "link.json"
            module.write_json_atomic(file, {"name": "J\u00f3 \u2713"})
            self.assertEqual((file.read_bytes().decode("utf-8"), file.stat().st_mode & 0o777),
                             ('{\n  "name": "J\u00f3 \u2713"\n}', 0o600))
            link.symlink_to(file)
            module.write_json_atomic(link, {"n": 2}, 0o644)
            self.assertTrue(link.is_symlink())
            self.assertEqual((module.read_json(file), file.stat().st_mode & 0o777), ({"n": 2}, 0o644))
            with self.assertRaises(TypeError):
                module.write_json_atomic(file, {"n": object()})
            self.assertEqual((module.read_json(file), [f.name for f in file.parent.iterdir()]), ({"n": 2}, ["auth.json"]))
            for text in ("[1]", "{", ""):
                file.write_text(text)
                self.assertIsNone(module.read_json(file))
            self.assertIsNone(module.read_json(root / "none"))


class Deactivate(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name)

    def claude(self):
        home, store = self.base / "claude", C.MemoryStore()
        acc = C.Accounts(C.Paths(home=home, root=home / "store"), store)

        def sign_in(service, profile, name):
            store.write(service, {"claudeAiOauth": {"accessToken": f"at-{name}", "refreshToken": name},
                                  "organizationUuid": "org"})
            C.write_json_atomic(profile, {"oauthAccount": {
                "accountUuid": name, "organizationUuid": "org", "emailAddress": f"{name}@example.com"}})

        def held(folder=None):
            slot = store.read(C.service_of(folder) if folder else C.DEFAULT_SERVICE) or {}
            return (slot.get("claudeAiOauth") or {}).get("refreshToken")
        return acc, held, lambda name: sign_in(C.DEFAULT_SERVICE, home / ".claude.json", name), \
            lambda folder, name: sign_in(C.service_of(folder), Path(folder) / ".claude.json", name)

    def codex(self):
        home = self.base / "codex"
        acc = A.Accounts(A.Codex, A.Paths(A.Codex, home=home, cli_home=home / "cli", root=home / "store"),
                         running=lambda: True)

        def sign_in(file, name):
            doc = A.codex_login(name)
            doc["tokens"]["refresh_token"] = name
            A.write_json_atomic(file, doc)

        def held(folder=None):
            doc = A.read_json(Path(folder) / "auth.json" if folder else acc.p.auth) or {}
            return (doc.get("tokens") or {}).get("refresh_token")
        return acc, held, lambda name: sign_in(acc.p.auth, name), \
            lambda folder, name: sign_in(Path(folder) / "auth.json", name)

    def each(self, names="abc"):
        for name in ("claude", "codex"):
            acc, held, sign_in_live, sign_in = getattr(self, name)()
            sign_in_live(names[0])
            ids = [(acc.capture() if name == "claude" else acc.capture(names[0]))["id"]]
            acc.rename(ids[0], names[0])
            for n in names[1:]:
                new = acc.add(n)
                sign_in(new["dir"], n)
                acc.register(new["id"])
                ids.append(new["id"])
            with self.subTest(name):
                yield name, acc, held, sign_in_live, ids

    def off(self, acc):
        return [a["label"] for a in acc.list()["accounts"] if a.get("deactivated")]

    def live(self, acc):
        return next((a["label"] for a in acc.list()["accounts"] if a["live"]), None)

    def test_a_parked_account_keeps_its_login_and_place(self):
        for _, acc, held, _, (_, b, _) in self.each():
            self.assertEqual(acc.deactivate(b), {"id": b, "switchedTo": None})
            self.assertEqual((self.off(acc), self.live(acc), held(acc.p.account_dir(b))), (["b"], "a", "b"))
            self.assertEqual([a["label"] for a in acc.list()["accounts"]], ["a", "b", "c"])
            acc.rename(b, "B")
            acc.move(b, "up")
            self.assertEqual(self.off(acc), ["B"])
            with self.assertRaisesRegex((C.Fail, A.Fail), "B is deactivated: activate it first"):
                acc.switch(b)
            self.assertEqual((self.live(acc), held()), ("a", "a"))
            self.assertEqual(acc.activate(b), {"id": b})
            self.assertEqual((self.off(acc), self.live(acc)), ([], "a"))
            self.assertTrue(acc.switch(b)["switched"])

    def test_the_live_account_hands_over_to_the_next_one_in_use(self):
        for name, acc, held, _, (a, b, c) in self.each():
            acc.deactivate(b)
            out = acc.deactivate(a)
            self.assertEqual((out["switchedTo"], "warning" in out), (c, name == "codex"))
            self.assertEqual((self.off(acc), self.live(acc)), (["a", "b"], "c"))
            self.assertEqual((held(), held(acc.p.account_dir(a)), held(acc.p.account_dir(b))), ("c", "a", "b"))

    def test_with_nobody_to_take_over_nothing_changes(self):
        for _, acc, held, _, (a, b) in self.each("ab"):
            acc.deactivate(b)
            before = acc.file.read_text()
            with self.assertRaisesRegex((C.Fail, A.Fail), "^No other account can take over: a stays active$"):
                acc.deactivate(a)
            self.assertEqual((acc.file.read_text(), held(), held(acc.p.account_dir(b))), (before, "a", "b"))

    def test_a_failed_switch_leaves_the_account_in_use(self):
        for _, acc, held, _, (a, _, _) in self.each():
            with patch.object(acc, "switch_locked", side_effect=C.Fail("no")), self.assertRaises(C.Fail):
                acc.deactivate(a)
            self.assertEqual((self.off(acc), self.live(acc), held()), ([], "a", "a"))

    def test_removing_the_live_account_never_brings_a_deactivated_one_back(self):
        for _, acc, held, _, (a, b, c) in self.each():
            acc.deactivate(b)
            self.assertEqual(acc.remove(a)["switchedTo"], c)
            out = acc.remove(c)
            self.assertEqual((out["switchedTo"], out["signedOut"], held()), (None, True, None))
            self.assertEqual((self.off(acc), held(acc.p.account_dir(b))), (["b"], "b"))

    def test_a_login_outside_herdr_stays_marked_until_activated(self):
        for _, acc, _, sign_in_live, (_, b, _) in self.each():
            acc.deactivate(b)
            sign_in_live("b")
            self.assertEqual((self.off(acc), self.live(acc)), (["b"], "b"))
            acc.activate(b)
            self.assertEqual((self.off(acc), self.live(acc)), ([], "b"))

    def test_signing_in_again_keeps_it_deactivated(self):
        for _, acc, _, _, (_, b, _) in self.each():
            acc.deactivate(b)
            acc.register(b)
            self.assertEqual(self.off(acc), ["b"])


class CodexSwitch(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        base = Path(folder.name)
        self.paths = A.Paths(A.Codex, home=base, cli_home=base / "cli", root=base / "store")
        self.accounts = A.Accounts(A.Codex, self.paths, running=lambda: False)
        A.write_json_atomic(self.paths.auth, A.codex_login(1))
        self.one, self.two = self.accounts.capture("One")["id"], self.accounts.add("Two")["id"]
        A.write_json_atomic(self.copy(self.two), A.codex_login(2))
        self.accounts.register(self.two)

    def copy(self, account):
        return self.paths.account_dir(account) / "auth.json"

    def tokens(self):
        docs = [A.read_json(path) for path in (self.paths.auth, self.copy(self.one), self.copy(self.two))]
        return [doc and doc["tokens"]["refresh_token"] for doc in docs]

    def refreshed(self, n, token):
        doc = A.codex_login(n)
        doc["last_refresh"], doc["tokens"]["refresh_token"] = "2026-12-01T00:00:00Z", token
        return doc

    def test_a_login_changed_meanwhile_is_not_replaced(self):
        def park(*args):
            A.write_json_atomic(self.paths.auth, self.refreshed(1, "rt-1-new"))
        with patch.object(self.accounts, "park", park), self.assertRaisesRegex(A.Fail, "changed its login meanwhile"):
            self.accounts.switch(self.two)
        self.assertEqual(self.tokens(), ["rt-1-new", None, "rt-2"])

    def test_a_failed_write_loses_no_login(self):
        write = A.write_json_atomic

        def full(path, *rest):
            if path == self.paths.auth:
                raise OSError("disk full")
            write(path, *rest)
        with patch.object(A, "write_json_atomic", full), self.assertRaises(OSError):
            self.accounts.switch(self.two)
        self.assertEqual(self.tokens(), ["rt-1", "rt-1", "rt-2"])

    def test_a_newer_login_in_the_folder_stays(self):
        A.write_json_atomic(self.copy(self.one), self.refreshed(1, "rt-1-new"))
        self.accounts.switch(self.two)
        self.assertEqual(self.tokens(), ["rt-2", "rt-1-new", None])


class Endpoint(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.seen.append((self.path, self.headers.get("Authorization"), self.headers.get("anthropic-beta")))
        code, body = self.server.answer
        self.send_response(code)
        self.send_header("Location", "/elsewhere")
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *args):
        pass


class ResetPart(unittest.TestCase):
    def setUp(self):
        self.server = http.server.HTTPServer(("127.0.0.1", 0), Endpoint)
        self.server.seen = []
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        for p in (patch.object(C, "USAGE_URL", f"http://127.0.0.1:{self.server.server_port}/usage?x=1"),
                  patch.dict(os.environ, {"no_proxy": "*"})):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def ask(self, code, body):
        self.server.answer = code, body
        try:
            return C.fetch_reset_part({"claudeAiOauth": {"accessToken": "a-token"}})
        except C.Fail as e:
            return str(e)

    def test_answers(self):
        self.assertEqual(self.ask(200, '{"cedar_ember": {"available": 2}, "five_hour": {}}'), {"available": 2})
        self.assertEqual(self.ask(200, '{"cedar_ember": null}'), None)
        self.assertEqual(self.ask(200, '{"five_hour": {}}'), "usage endpoint sent no reset part")
        self.assertEqual(self.ask(200, "[]"), "usage endpoint answered no object")
        self.assertEqual(self.ask(200, "<html>"), "usage endpoint not reached: JSONDecodeError")
        self.assertEqual(self.ask(401, "{}"), "usage endpoint answered 401")
        self.assertEqual(self.ask(302, "{}"), "usage endpoint redirected (302); not followed")
        self.assertEqual(self.server.seen, [("/usage?x=1", "Bearer a-token", "oauth-2025-04-20")] * 7)

    def test_not_reached(self):
        self.server.shutdown()
        self.server.server_close()
        self.assertEqual(self.ask(200, "{}"), "usage endpoint not reached: URLError")


class CcSwitchLabels(unittest.TestCase):
    def test_names_from_its_database(self):
        with tempfile.TemporaryDirectory() as root:
            accounts = C.Accounts(SimpleNamespace(root=Path(root), cc=Path(root)), None)
            self.assertEqual(accounts.cc_labels(), {})
            db = Path(root) / "cc-switch.db"
            db.write_text("not a database, but long enough to be read as one" * 20)
            self.assertEqual(accounts.cc_labels(), {})
            db.unlink()
            con = sqlite3.connect(db)
            con.execute("create table providers (name, meta, app_type)")
            bound = [json.dumps({"authBinding": {"source": s, "accountId": a}}) for s, a in
                     (("managed_account", "k1"), ("managed_account", "k1"), ("other", "k2"), ("managed_account", None))]
            con.executemany("insert into providers values (?, ?, ?)", [("One", bound[0], "claude"), ("Again", bound[1], "claude"),
                            ("Other", bound[2], "claude"), ("None", bound[3], "claude"), ("Empty", None, "claude"),
                            ("Broken", "{", "claude"), ("Codex", bound[0], "codex")])
            con.commit()
            con.close()
            self.assertEqual(accounts.cc_labels(), {"k1": "One"})


if __name__ == "__main__":
    unittest.main()
