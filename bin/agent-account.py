#!/usr/bin/env python3
"""Codex subscription accounts for Herdr's Usage card (mod t3-limits): store, switch and manage them.

The Codex side of bin/claude-account.py, with the same commands and JSON answers. The CLI keeps its login in a file,
so every slot is a file:
- Codex: $CODEX_HOME/auth.json (default ~/.codex), a ChatGPT login (tokens.account_id, id_token, refresh_token).
- Every account has its own folder under the store, used as the CLI's home (CODEX_HOME) to sign in and to read its
  usage; a parked login sits in <folder>/auth.json.
- The LIVE account sits in the CLI's own home; its folder holds no login while it is live, so one copy of a login
  exists at a time (refresh tokens rotate). A switch moves the live login into its owner's folder and the target's
  login into the home, then deletes the target's copy, under the store lock and an flock on the CLI's auth lock file.

Secrets never leave the files: not printed, not logged. Every command prints one JSON object ({"ok": true, ...} or
{"ok": false, "error": "..."}, exit 1).

  codex list                       accounts, the live one, the live login when it is not stored
  codex add [--label L]            makes a pending account folder; the caller signs in there, then `register`
  codex register <id>              takes the login written in the folder (a new account, or a new login of a stored one)
  codex capture [--label L]        stores the live login as an account
  codex switch <id>                makes the account live
  codex rename <id> <label>        changes the label
  codex move <id> up|down          changes the order
  codex remove <id>                deletes an account's folder (never revokes the login); the live one: the next stored
                                   account becomes live first, or the CLI is signed out when none can
  codex remove-live [<key>]        the same for the live login, stored or not (with <key>: only while it is live)
  codex reset <id|live>            uses one of the account's free rate limit reset credits (the one that expires first;
                                   only while the Reset credits switch is on):
                                   {"outcome": reset | nothingToReset | noCredit | alreadyRedeemed, "available": N}
  --self-test                      runs the slot logic against temporary homes
"""

import base64
import fcntl
import hashlib
import json
import os
import re
import secrets
import select
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import features as F  # noqa: E402  (bin/features.py: ACCOUNT FEATURES)

ID_RE = re.compile(r"^[0-9a-f]{12}$")
CODEX_STORE = re.compile(r"""^\s*cli_auth_credentials_store\s*=\s*["']?(\w+)""", re.M)


class Fail(Exception):
    pass


# --- Files ---------------------------------------------------------------------------------------------------------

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


def read_text(path):
    try:
        return Path(path).read_text()
    except OSError:
        return ""


def fingerprint(data):
    return None if data is None else hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


class FileLock:
    """An flock on a lock file (the CLI's own auth lock file, or the store's), waiting `wait` seconds at most."""

    def __init__(self, path, wait=10):
        self.path, self.wait, self.fd = Path(path), wait, None

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
        end = time.time() + self.wait
        while True:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return self
            except BlockingIOError:
                if time.time() > end:
                    os.close(self.fd)
                    raise Fail(f"{self.path} is busy; try again") from None
                time.sleep(0.1)

    def __exit__(self, *exc):
        try:
            fcntl.flock(self.fd, fcntl.LOCK_UN)
        finally:
            os.close(self.fd)


def jwt_claims(token):
    """The payload of a JWT, decoded, never verified (only email and plan are read from it)."""
    try:
        part = token.split(".")[1]
        data = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
    except (AttributeError, IndexError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


# --- Providers -------------------------------------------------------------------------------------------------------

class Codex:
    name, label, env, home_dir, process = "codex", "Codex", "CODEX_HOME", ".codex", "codex"

    @staticmethod
    def login_part(doc):
        """The account part of an auth.json: the whole file (Codex keeps nothing else there)."""
        return dict(doc) if Codex.has_login(doc) else {}

    @staticmethod
    def has_login(doc):
        tokens = (doc or {}).get("tokens")
        return isinstance(tokens, dict) and bool(tokens.get("refresh_token")) and bool(tokens.get("account_id"))

    @staticmethod
    def identity(doc):
        """(key, info) of a ChatGPT login, key = account id[:user id]; None for no login or an API-key login."""
        mode = str((doc or {}).get("auth_mode") or "chatgpt").lower()
        if not Codex.has_login(doc) or mode not in ("chatgpt", "chatgpt_auth_tokens"):
            return None
        tokens = doc["tokens"]
        claims = jwt_claims(tokens.get("id_token"))
        auth = claims.get("https://api.openai.com/auth")
        auth = auth if isinstance(auth, dict) else {}
        user = str(auth.get("chatgpt_user_id") or auth.get("user_id") or "").strip()
        key = f"{tokens['account_id']}:{user}" if user else str(tokens["account_id"])
        return key, {"email": claims.get("email") if isinstance(claims.get("email"), str) else None,
                     "plan": auth.get("chatgpt_plan_type") if isinstance(auth.get("chatgpt_plan_type"), str) else None}

    @staticmethod
    def occupied(doc):
        """The file holds a login of any kind (a ChatGPT login, an API key)."""
        return bool((doc or {}).get("tokens") or (doc or {}).get("OPENAI_API_KEY"))

    @staticmethod
    def fresh(doc):
        return str((doc or {}).get("last_refresh") or "")

    @staticmethod
    def merge(base, part):
        return dict(part)

    @staticmethod
    def strip(doc):
        return {}

    @staticmethod
    def blocked(home):
        m = CODEX_STORE.search(read_text(home / "config.toml"))
        if m and m.group(1).lower() != "file":
            return f"Codex keeps its login in the {m.group(1)} store; accounts need cli_auth_credentials_store = \"file\""
        return None

    @staticmethod
    def prepare(folder):
        # The folder's own config keeps its login in auth.json, whatever the CLI's default store is.
        (folder / "config.toml").write_text('cli_auth_credentials_store = "file"\n')


PROVIDERS = {"codex": Codex}


class Paths:
    def __init__(self, provider, home=None, cli_home=None, root=None):
        self.home = Path(home or Path.home())
        env_home = os.environ.get(provider.env) if cli_home is None and home is None else None
        self.cli = Path(cli_home or env_home or self.home / provider.home_dir)
        self.root = Path(root or self.home / f".config/herdr-app/data/t3-limits/accounts/{provider.name}")

    @property
    def auth(self):
        return self.cli / "auth.json"

    @property
    def auth_lock(self):
        return self.cli / "auth.json.lock"

    def account_dir(self, account_id):
        if not ID_RE.match(account_id or ""):
            raise Fail(f"invalid account id: {account_id!r}")
        return self.root / account_id


def sessions(process):
    """True when a session of the CLI runs: its program, not Herdr's own probes (`codex app-server`)."""
    try:
        out = subprocess.run(["ps", "-axo", "args="], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        return False
    for line in out.splitlines():
        argv = line.split()
        if argv and os.path.basename(argv[0]) == process and (argv[1:2] or [""])[0] not in ("app-server", "models"):
            return True
    return False


# --- The store -------------------------------------------------------------------------------------------------------

class Accounts:
    def __init__(self, provider, paths, running=None):
        self.pv, self.p = provider, paths
        self.file = paths.root / "accounts.json"
        self.running = running or (lambda: sessions(provider.process))

    def load(self):
        data = read_json(self.file) or {}
        return [a for a in data.get("accounts", []) if isinstance(a, dict) and ID_RE.match(str(a.get("id")))]

    def save(self, accounts):
        write_json_atomic(self.file, {"version": 1, "accounts": accounts}, 0o644)

    def edit(self):
        return FileLock(self.p.root / ".store.lock", 30)

    def find(self, accounts, account_id):
        for a in accounts:
            if a["id"] == account_id:
                return a
        raise Fail(f"no account {account_id}")

    def dir(self, a):
        return self.p.account_dir(a["id"])

    def live_doc(self):
        return read_json(self.p.auth)

    def live(self):
        return self.pv.identity(self.live_doc())

    def check(self):
        reason = self.pv.blocked(self.p.cli)
        if reason:
            raise Fail(reason)

    def new_folder(self, accounts):
        taken = {a["id"] for a in accounts}
        while True:
            account_id = secrets.token_hex(6)
            if account_id not in taken and not self.p.account_dir(account_id).exists():
                break
        d = self.p.account_dir(account_id)
        d.mkdir(parents=True, mode=0o700)
        self.pv.prepare(d)
        return account_id, d

    @staticmethod
    def entry(account_id, label, key, info):
        return {"id": account_id, "label": label or info.get("email") or key, "key": key,
                "email": info.get("email"), "plan": info.get("plan")}

    def adopt(self, accounts, key, info, label=None):
        """A stored account for the live login (its folder stays empty while it is live)."""
        account_id, _ = self.new_folder(accounts)
        a = self.entry(account_id, label, key, info)
        accounts.append(a)
        return a

    # Commands ------------------------------------------------------------------------------------------------------

    def list(self):
        accounts, live = self.load(), self.live()
        live_key = live[0] if live else None
        rows = []
        for a in accounts:
            is_live = bool(live_key) and a.get("key") == live_key
            rows.append({**a, "dir": str(self.dir(a)), "live": is_live, "readDir": None if is_live else str(self.dir(a)),
                         "pending": not a.get("key")})
        stored = {a.get("key") for a in accounts}
        unknown = {"key": live_key, "email": live[1].get("email")} if live and live_key not in stored else None
        return {"accounts": rows, "liveKey": live_key, "unknownLive": unknown, "ccSwitch": 0,
                "blocked": self.pv.blocked(self.p.cli)}

    def add(self, label):
        self.check()
        with self.edit():
            accounts = self.load()
            account_id, d = self.new_folder(accounts)
            accounts.append({"id": account_id, "label": (label or "").strip()[:60] or "New account", "key": None})
            self.save(accounts)
        return {"id": account_id, "dir": str(d)}

    def register(self, account_id):
        """Takes the login the CLI wrote in the account's folder."""
        with self.edit():
            accounts = self.load()
            a = self.find(accounts, account_id)
            d = self.dir(a)
            doc = read_json(d / "auth.json")
            found = self.pv.identity(doc)
            if not found:
                raise Fail("not signed in yet: finish the login in its tab")
            key, info = found
            twin = next((o for o in accounts if o["id"] != account_id and o.get("key") == key), None)
            if twin:
                if not a.get("key"):
                    shutil.rmtree(d, ignore_errors=True)
                    accounts.remove(a)
                    self.save(accounts)
                raise Fail(f"Already added: {twin['label']}")
            if a.get("key") and a["key"] != key:
                raise Fail(f"this folder is now signed in to {info.get('email') or key}, not {a['label']}; "
                           "sign in to the right account")
            a.update(self.entry(account_id, a.get("label"), key, info))
            self.save(accounts)
            replaced = self.replace_live(key, d, doc)
        return {"id": account_id, "live": replaced}

    def replace_live(self, key, d, doc):
        """A new login of the live account replaces the home's login; its folder's copy goes."""
        with FileLock(self.p.auth_lock):
            live = self.live_doc()
            found = self.pv.identity(live)
            if not found or found[0] != key:
                return False
            write_json_atomic(self.p.auth, self.pv.merge(live, self.pv.login_part(doc)))
            self.drop_login(d)
        return True

    def capture(self, label):
        self.check()
        with self.edit():
            accounts, live = self.load(), self.live()
            if not live:
                raise Fail(f"{self.pv.label} is not signed in with a subscription login")
            if any(a.get("key") == live[0] for a in accounts):
                raise Fail("the live login is already stored")
            a = self.adopt(accounts, live[0], live[1], label)
            self.save(accounts)
        return {"id": a["id"]}

    def drop_login(self, d):
        """Deletes a folder's copy of its login."""
        f = d / "auth.json"
        rest = self.pv.strip(read_json(f))
        if rest:
            write_json_atomic(f, rest)
        else:
            f.unlink(missing_ok=True)

    def switch(self, account_id):
        self.check()
        with self.edit():
            accounts = self.load()
            out = self.switch_locked(accounts, self.find(accounts, account_id))
        if out.get("switched") and self.running():
            out["warning"] = f"running {self.pv.label} sessions keep the old account until they restart"
        return out

    def switch_locked(self, accounts, a):
        """Makes `a` live; the caller holds the store lock (`edit`, not re-entrant) and owns `accounts`."""
        account_id = a["id"]
        if not a.get("key"):
            raise Fail("this account is not signed in yet")
        d = self.dir(a)
        with FileLock(self.p.auth_lock):
            live = self.live_doc()
            owner = self.pv.identity(live)
            if owner and owner[0] == a["key"]:
                return {"id": account_id, "already": True}
            if not owner and self.pv.occupied(live):
                raise Fail(f"{self.pv.label} is signed in with a login Herdr can't store (e.g. an API key); "
                           "sign out of it first")
            target = read_json(d / "auth.json")
            found = self.pv.identity(target)
            if not self.pv.has_login(target):
                raise Fail(f"{a['label']} is signed out: Sign in again")
            if not found or found[0] != a["key"]:
                raise Fail(f"{a['label']}'s folder is signed in to another account; sign in to it again")
            if live is not None:
                write_json_atomic(self.p.root / ".backup-auth.json", live)
            # 1. Park the live login in its owner's folder (stored first when it is not).
            if owner:
                o = next((x for x in accounts if x.get("key") == owner[0]), None)
                if not o:
                    o = self.adopt(accounts, owner[0], owner[1])
                    self.save(accounts)
                self.park(live, owner[0], self.dir(o))
            # 2. The home gets the target's login; its other entries stay.
            if fingerprint(self.live_doc()) != fingerprint(live):
                raise Fail(f"{self.pv.label} changed its login meanwhile; nothing was switched, try again")
            write_json_atomic(self.p.auth, self.pv.merge(live, self.pv.login_part(target)))
            # 3. The target's own copy goes: from now on the CLI refreshes the one in its home.
            self.drop_login(d)
        return {"id": account_id, "switched": True, "from": owner[0] if owner else None}

    def park(self, live, owner, d):
        """The live login into its owner's folder, unless that folder holds a newer login of the same account (signed
        in again there and not registered yet)."""
        existing = read_json(d / "auth.json")
        found = self.pv.identity(existing)
        if found and found[0] == owner and self.pv.fresh(existing) > self.pv.fresh(live):
            return
        write_json_atomic(d / "auth.json", self.pv.merge(existing, self.pv.login_part(live)))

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

    def remove(self, account_id):
        """A parked account: its folder goes. The live one: retire_live."""
        with self.edit():
            accounts, live = self.load(), self.live()
            a = self.find(accounts, account_id)
            if a.get("key") and live and live[0] == a["key"]:
                out = self.retire_live(accounts, a)
            else:
                self.drop(accounts, a)
                return {"id": account_id, "removed": True, "switchedTo": None, "signedOut": False}
        return self.warn(out)

    def remove_live(self, expected=None):
        """The live login, stored or not: retire_live. With `expected` (its key), only while that login is live."""
        with self.edit():
            accounts, live = self.load(), self.live()
            if expected and live and live[0] != expected:
                raise Fail("the live login changed meanwhile; nothing was removed")
            if not live:
                raise Fail(f"{self.pv.label} is not signed in with a subscription login")
            out = self.retire_live(accounts, next((x for x in accounts if x.get("key") == live[0]), None))
        return self.warn(out)

    def warn(self, out):
        if self.running():
            out["warning"] = f"running {self.pv.label} sessions keep the old account until they restart"
        return out

    def retire_live(self, accounts, a):
        """Removes the live login (`a`, or None when it is not stored); the caller holds the store lock. Another
        stored account that holds its login becomes live first (the next one after `a` in the list); with none, the
        CLI is signed out on this machine (its home loses the login, kept in the store's backup, never revoked)."""
        self.check()
        live = self.live()
        start = accounts.index(a) + 1 if a else 0
        target = next((c for c in accounts[start:] + accounts[:start]
                       if c is not a and c.get("key") and c["key"] != (live[0] if live else None)
                       and self.holds_login(c)), None)
        if target:
            out = self.switch_locked(accounts, target)
            gone = a or next((x for x in accounts if x.get("key") == out.get("from")), None)
            if gone:
                self.drop(accounts, gone)
            return {"id": gone["id"] if gone else None, "removed": True, "switchedTo": target["id"], "signedOut": False}
        self.sign_out()
        if a:
            self.drop(accounts, a, keep_backup=True)
        return {"id": a["id"] if a else None, "removed": True, "switchedTo": None, "signedOut": True}

    def holds_login(self, a):
        """The account's folder holds a login of that account (it can be made live)."""
        found = self.pv.identity(read_json(self.dir(a) / "auth.json"))
        return bool(found and found[0] == a["key"])

    def sign_out(self):
        """The CLI's home loses its subscription login (backup first)."""
        with FileLock(self.p.auth_lock):
            live = self.live_doc()
            if not self.pv.identity(live):
                if self.pv.occupied(live):
                    raise Fail(f"{self.pv.label} is signed in with a login Herdr can't store (e.g. an API key); "
                               "sign out of it in the CLI")
                return
            write_json_atomic(self.p.root / ".backup-auth.json", live)
            rest = self.pv.strip(live)
            if rest:
                write_json_atomic(self.p.auth, rest)
            else:
                self.p.auth.unlink(missing_ok=True)

    def drop(self, accounts, a, keep_backup=False):
        """Deletes a parked account's folder, and the store's backup when it holds that login."""
        d = self.dir(a)
        backup = self.p.root / ".backup-auth.json"
        own = read_json(d / "auth.json")
        if not keep_backup and own and \
                fingerprint(self.pv.login_part(read_json(backup))) == fingerprint(self.pv.login_part(own)):
            backup.unlink(missing_ok=True)
        if d.parent == self.p.root:
            shutil.rmtree(d, ignore_errors=True)
        accounts.remove(a)
        self.save(accounts)


# --- Reset credits ---------------------------------------------------------------------------------------------------

class AppServer:
    """A `codex app-server` session over stdio (JSON lines), with CODEX_HOME = `home`."""

    def __init__(self, home, timeout=40):
        env = dict(os.environ, CODEX_HOME=str(home))
        try:
            self.proc = subprocess.Popen(["codex", "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.DEVNULL, env=env)
        except OSError:
            raise Fail("codex is not installed") from None
        self.end, self.next, self.buf = time.time() + timeout, 1, b""
        try:
            self.call("initialize", {"clientInfo": {"name": "t3-limits", "title": "t3-limits", "version": "1.0.0"}})
            self.send({"method": "initialized"})
        except BaseException:
            self.close()  # the caller gets no handle to close it with
            raise

    def send(self, msg):
        try:
            self.proc.stdin.write((json.dumps(msg) + "\n").encode())
            self.proc.stdin.flush()
        except OSError:
            raise Fail("Codex stopped") from None

    def line(self):
        """The next line of the server. Its own buffer: a buffered readline could keep a second line that select()
        then never sees (the server writes notifications and replies in one chunk)."""
        fd = self.proc.stdout.fileno()
        while b"\n" not in self.buf:
            left = self.end - time.time()
            if left <= 0 or not select.select([fd], [], [], left)[0]:
                raise Fail("Codex did not answer in time")
            chunk = os.read(fd, 65536)
            if not chunk:
                raise Fail("Codex stopped")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return line

    def call(self, method, params=None):
        rid, self.next = self.next, self.next + 1
        self.send({"id": rid, "method": method, **({"params": params} if params is not None else {})})
        while True:
            try:
                msg = json.loads(self.line())
            except ValueError:
                continue
            if isinstance(msg, dict) and msg.get("id") == rid and "method" not in msg:
                if msg.get("error"):
                    raise Fail(str((msg["error"] or {}).get("message") or "Codex refused")[:200])
                return msg.get("result") or {}

    def close(self):
        try:
            self.proc.kill()
            self.proc.wait(5)
        except (OSError, subprocess.TimeoutExpired):
            pass


def reset_credits(reply):
    """(available count, id of the available credit that expires first or None) of an account/rateLimits/read
    result."""
    s = (reply or {}).get("rateLimitResetCredits")
    if not isinstance(s, dict):
        return 0, None
    n = s.get("availableCount") if isinstance(s.get("availableCount"), int) else 0
    ok = [c for c in s.get("credits") or [] if isinstance(c, dict) and c.get("status") == "available" and c.get("id")]
    ok.sort(key=lambda c: c["expiresAt"] if isinstance(c.get("expiresAt"), int) else float("inf"))
    return n, (ok[0]["id"] if ok else None)


def reset(acc, target):
    """Uses one free rate limit reset credit of an account (`live`: the live login). Never retried on its own."""
    acc.check()
    with acc.edit():
        accounts = acc.load()
        if target == "live" or target.startswith("live:"):
            live = acc.live()
            if not live:
                raise Fail(f"{acc.pv.label} is not signed in")
            if target != "live" and live[0] != target[5:]:
                raise Fail("another login became live: nothing was used")  # the dialog named the one live before
            home, label = acc.p.cli, "live"
        else:
            a = acc.find(accounts, target)
            live = acc.live()
            if live and live[0] == a.get("key"):
                home, label = acc.p.cli, a["id"]
            elif not acc.holds_login(a):
                raise Fail("that account is not signed in")
            else:
                home, label = acc.dir(a), a["id"]
        srv = AppServer(home)
        try:
            n, credit = reset_credits(srv.call("account/rateLimits/read"))
            if n <= 0:
                return {"account": label, "outcome": "noCredit", "available": 0}
            # One key per credit: a consume sent again for the same credit is the same request, never a second reset.
            ask = {"creditId": credit, "idempotencyKey": f"herdr-{credit}"} if credit else \
                {"idempotencyKey": str(uuid.uuid4())}  # no details: the backend picks the credit
            try:
                out = srv.call("account/rateLimitResetCredit/consume", ask)
            except Fail as e:
                raise Fail(f"{e}; the reset may have been used: check the count before trying again") from None
            try:
                left = reset_credits(srv.call("account/rateLimits/read", {"excludeResetCreditDetails": True}))[0]
            except Fail:
                left = None
            return {"account": label, "outcome": str(out.get("outcome") or "unknown"), "available": left}
        finally:
            srv.close()


# --- Self-test -------------------------------------------------------------------------------------------------------

def fake_jwt(claims):
    enc = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")
    return f"{enc({'alg': 'none'})}.{enc(claims)}.sig"


def codex_login(n):
    claims = {"email": f"user{n}@example.com",
              "https://api.openai.com/auth": {"chatgpt_user_id": f"user-{n}", "chatgpt_plan_type": "pro"}}
    return {"auth_mode": "chatgpt", "OPENAI_API_KEY": None, "last_refresh": "2026-11-01T00:00:00Z",
            "tokens": {"id_token": fake_jwt(claims), "access_token": f"at-{n}", "refresh_token": f"rt-{n}",
                       "account_id": f"acct-{n}"}}


def self_test():
    tmp = Path(tempfile.mkdtemp(prefix="agent-account-test."))
    try:
        for pv, login in ((Codex, codex_login),):
            base = tmp / pv.name
            paths = Paths(pv, home=base, cli_home=base / "cli", root=base / "store")
            paths.cli.mkdir(parents=True)
            busy = [False]
            acc = Accounts(pv, paths, running=lambda: busy[0])
            write_json_atomic(paths.auth, login(1))

            # The live login is unknown until captured; capturing copies nothing.
            out = acc.list()
            assert out["unknownLive"] and out["unknownLive"]["email"] == "user1@example.com", out
            first = acc.capture("One")["id"]
            assert not (paths.account_dir(first) / "auth.json").exists()
            rows = acc.list()["accounts"]
            assert rows[0]["live"] and rows[0]["readDir"] is None and acc.list()["unknownLive"] is None

            # A new account: pending until its folder holds a login.
            second = acc.add("Two")["id"]
            d2 = paths.account_dir(second)
            if pv is Codex:
                assert "file" in (d2 / "config.toml").read_text()
            try:
                acc.register(second)
                raise AssertionError("register without a login")
            except Fail as e:
                assert str(e).startswith("not signed in yet")
            write_json_atomic(d2 / "auth.json", login(2))
            assert acc.register(second) == {"id": second, "live": False}
            rows = {r["id"]: r for r in acc.list()["accounts"]}
            assert rows[second]["readDir"] == str(d2) and not rows[second]["live"] and not rows[second]["pending"]

            # A login of an account already stored is refused and its new folder dropped.
            dup = acc.add("Dup")["id"]
            write_json_atomic(paths.account_dir(dup) / "auth.json", login(2))
            try:
                acc.register(dup)
                raise AssertionError("duplicate registered")
            except Fail as e:
                assert "Already added: Two" in str(e)
            assert not paths.account_dir(dup).exists() and len(acc.load()) == 2

            # Switch: one copy of each login; the home's other entries stay.
            busy[0] = True
            out = acc.switch(second)
            assert out["switched"] and "warning" in out, out
            live = read_json(paths.auth)
            assert pv.identity(live)[0] == acc.find(acc.load(), second)["key"]
            assert not (d2 / "auth.json").exists() or not pv.has_login(read_json(d2 / "auth.json"))
            assert pv.identity(read_json(paths.account_dir(first) / "auth.json"))[0] == acc.find(acc.load(), first)["key"]
            assert pv.identity(read_json(paths.root / ".backup-auth.json"))[0] == acc.find(acc.load(), first)["key"]
            busy[0] = False
            assert acc.switch(second) == {"id": second, "already": True}
            out = acc.switch(first)
            assert out["switched"] and "warning" not in out
            assert pv.identity(read_json(paths.auth))[0] == acc.find(acc.load(), first)["key"]
            assert pv.identity(read_json(d2 / "auth.json"))[0] == acc.find(acc.load(), second)["key"]

            # A new login of the live account replaces the home's.
            fresh = login(1)
            fresh["tokens"]["access_token"] = "at-new"
            write_json_atomic(paths.account_dir(first) / "auth.json", fresh)
            assert acc.register(first)["live"] is True
            assert fingerprint(pv.login_part(read_json(paths.auth))) == fingerprint(pv.login_part(fresh))
            assert not pv.has_login(read_json(paths.account_dir(first) / "auth.json"))

            # A folder signed in to another account can't be switched to.
            write_json_atomic(d2 / "auth.json", login(3))
            try:
                acc.switch(second)
                raise AssertionError("switched to a wrong folder")
            except Fail as e:
                assert "another account" in str(e)
            write_json_atomic(d2 / "auth.json", login(2))

            # An unknown live login is stored before a switch parks it.
            write_json_atomic(paths.auth, login(4))
            acc.switch(second)
            keys = [a["key"] for a in acc.load()]
            assert len(keys) == 3 and pv.identity(login(4))[0] in keys

            # A stale copy in the live account's folder gives way to the newer live login.
            live_now = read_json(paths.auth)
            stale = json.loads(json.dumps(live_now))
            stale["last_refresh"], stale["tokens"]["refresh_token"] = "2026-01-01T00:00:00Z", "rt-stale"
            owner_dir = paths.account_dir(acc.find(acc.load(), second)["id"])
            write_json_atomic(owner_dir / "auth.json", stale)
            fourth = next(a["id"] for a in acc.load() if a["key"] == pv.identity(login(4))[0])
            acc.switch(fourth)
            parked_now = read_json(owner_dir / "auth.json")
            assert fingerprint(pv.login_part(parked_now)) == fingerprint(pv.login_part(live_now)), "the stale copy won"
            acc.switch(second)

            # A live login Herdr can't store is never overwritten.
            saved = read_json(paths.auth)
            odd = {"auth_mode": "apikey", "OPENAI_API_KEY": "sk-fake"}
            write_json_atomic(paths.auth, odd)
            try:
                acc.switch(fourth)
                raise AssertionError("overwrote an unknown login")
            except Fail as e:
                assert "can't store" in str(e)
            write_json_atomic(paths.auth, saved)

            # Rename, move, remove a parked account.
            acc.rename(first, "Renamed")
            acc.move(first, "down")
            assert acc.load()[1]["label"] == "Renamed"
            assert acc.remove(first)["switchedTo"] is None
            assert not paths.account_dir(first).exists() and len(acc.load()) == 2

            # Removing the live account: the next stored account that holds its login becomes live first.
            busy[0] = True
            out = acc.remove(second)
            assert out["switchedTo"] == fourth and not out["signedOut"] and "warning" in out, out
            busy[0] = False
            assert pv.identity(read_json(paths.auth))[0] == pv.identity(login(4))[0]
            assert not d2.exists() and [a["id"] for a in acc.load()] == [fourth]

            # With none that can take over (a pending one, a signed-out one), the CLI is signed out.
            pend = acc.add("Pending")["id"]
            fifth = acc.add("Five")["id"]
            write_json_atomic(paths.account_dir(fifth) / "auth.json", login(5))
            acc.register(fifth)
            (paths.account_dir(fifth) / "auth.json").unlink()
            out = acc.remove(fourth)
            assert out["signedOut"] and out["switchedTo"] is None, out
            assert acc.live() is None and [a["id"] for a in acc.load()] == [pend, fifth]
            assert read_json(paths.auth) is None
            assert pv.identity(read_json(paths.root / ".backup-auth.json"))[0] == pv.identity(login(4))[0]
            try:
                acc.remove_live()
                raise AssertionError("removed a login that isn't there")
            except Fail:
                pass

            # An unstored live login: another account takes over, the login is not kept as an account.
            write_json_atomic(paths.account_dir(fifth) / "auth.json", login(5))
            write_json_atomic(paths.auth, login(6))
            try:
                acc.remove_live("someone-else")
                raise AssertionError("removed a login other than the one named")
            except Fail as e:
                assert "changed meanwhile" in str(e)
            out = acc.remove_live(pv.identity(login(6))[0])
            assert out["switchedTo"] == fifth and out["id"], out
            assert pv.identity(read_json(paths.auth))[0] == pv.identity(login(5))[0]
            assert pv.identity(login(6))[0] not in [a.get("key") for a in acc.load()] and len(acc.load()) == 2
            # ... and the live one when stored, with only a pending account left: signed out.
            assert acc.remove_live()["signedOut"] and [a["id"] for a in acc.load()] == [pend]
            assert acc.live() is None

        # Refusals: a Codex keyring store.
        assert Codex.blocked(_cfg(tmp / "c1", 'cli_auth_credentials_store = "keyring"\n'))
        assert not Codex.blocked(_cfg(tmp / "c2", 'cli_auth_credentials_store = "file"\n'))
        assert Codex.identity({**codex_login(1), "auth_mode": "apikey"}) is None
        # Reset credits: the available one that expires first; none without an available one.
        summary = {"availableCount": 3, "credits": [
            {"id": "c1", "status": "available", "expiresAt": 300, "grantedAt": 1},
            {"id": "c2", "status": "redeemed", "expiresAt": 100, "grantedAt": 1},
            {"id": "c3", "status": "available", "expiresAt": 200, "grantedAt": 1},
            {"id": "c4", "status": "available", "expiresAt": None, "grantedAt": 1}]}
        assert reset_credits({"rateLimitResetCredits": summary}) == (3, "c3")
        assert reset_credits({"rateLimitResetCredits": {"availableCount": 2, "credits": None}}) == (2, None)
        assert reset_credits({"rateLimitResetCredits": None}) == (0, None)
        assert reset_credits({}) == (0, None)
        # The app-server client: a notification and the reply in one chunk are both read (no wait for the timeout).
        fake = tmp / "fakebin"
        fake.mkdir()
        (fake / "codex").write_text("#!/usr/bin/env python3\nimport json, sys\nfor line in sys.stdin:\n"
                                    "    m = json.loads(line)\n    if 'id' not in m: continue\n"
                                    "    sys.stdout.write(json.dumps({'method': 'x/changed'}) + '\\n' + "
                                    "json.dumps({'id': m['id'], 'result': {'n': m['id']}}) + '\\n')\n"
                                    "    sys.stdout.flush()\n")
        (fake / "codex").chmod(0o755)
        old_path, os.environ["PATH"] = os.environ.get("PATH", ""), f"{fake}:{os.environ.get('PATH', '')}"
        try:
            began = time.time()
            srv = AppServer(tmp, timeout=5)
            try:
                assert srv.call("a") == {"n": 2} and srv.call("b") == {"n": 3}
            finally:
                srv.close()
            assert time.time() - began < 3, "a line kept in a buffer waited for the timeout"
        finally:
            os.environ["PATH"] = old_path
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print("self-test ok")


def _cfg(d, text):
    d.mkdir(parents=True)
    (d / "config.toml").write_text(text)
    return d


# --- CLI -------------------------------------------------------------------------------------------------------------

def main(argv):
    if argv[:1] == ["--self-test"]:
        self_test()
        return 0
    if not argv or argv[0] in ("-h", "--help") or argv[0] not in PROVIDERS:
        print(__doc__)
        return 0 if not argv or argv[0] in ("-h", "--help") else 1
    pv = PROVIDERS[argv[0]]
    acc = Accounts(pv, Paths(pv))
    cmd, rest = (argv[1], argv[2:]) if len(argv) > 1 else ("", [])

    def opt(name):
        if name in rest:
            i = rest.index(name)
            return rest[i + 1] if i + 1 < len(rest) else ""
        return None

    try:
        if cmd == "list":
            out = acc.list()
        elif cmd == "add":
            out = acc.add(opt("--label"))
        elif cmd == "register" and rest:
            out = acc.register(rest[0])
        elif cmd == "capture":
            out = acc.capture(opt("--label"))
        elif cmd == "switch" and rest:
            out = acc.switch(rest[0])
        elif cmd == "rename" and len(rest) >= 2:
            out = acc.rename(rest[0], " ".join(rest[1:]))
        elif cmd == "move" and len(rest) == 2 and rest[1] in ("up", "down"):
            out = acc.move(rest[0], rest[1])
        elif cmd == "remove" and rest:
            out = acc.remove(rest[0])
        elif cmd == "reset" and rest and argv[0] == "codex":
            if not F.on("codex", "resetCredits"):  # ACCOUNT FEATURES: off until the user turns it on
                raise Fail("reset credits are off (Settings > Subscriptions)")
            out = reset(acc, rest[0])
        elif cmd == "remove-live":
            out = acc.remove_live(rest[0] if rest else None)
        else:
            raise Fail(f"unknown command: {' '.join(argv)}")
    except Fail as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        return 1
    except Exception as e:
        print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"[:200]}))
        return 1
    print(json.dumps({"ok": True, **out}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
