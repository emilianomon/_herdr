#!/usr/bin/env python3
"""Claude Code subscription accounts for Herdr's Usage card (mod t3-limits): store, switch and manage them.

Same design as CC Switch's Claude accounts (github.com/farion1231/cc-switch, src-tauri/src/services/claude_account):
- Every account has its own CLAUDE_CONFIG_DIR under the store. Claude Code keeps that folder's login in the macOS
  keychain item "Claude Code-credentials-<sha256(dir)[:8]>" (account $USER) and its profile in <dir>/.claude.json.
- The LIVE account sits in the default slot: keychain "Claude Code-credentials" + "oauthAccount" in ~/.claude.json.
  Its own slot stays empty while it is live, so one login of an account exists at a time.
- A switch parks the live account's keys in its own slot, writes the target's keys into the default slot (the slot's
  other keys, e.g. mcpOAuth, stay), sets oauthAccount and deletes the target's own copy, all under Claude Code's own
  lock directories. Claude Code refreshes tokens itself (a usage probe in an account's folder): nothing here does OAuth.
- RESET CREDITS: `resets` reads an account's free limit resets the way Claude Code's /limit-reset does
  (GET api.anthropic.com/api/oauth/usage?cedar_ember=1, its `cedar_ember` part) with that account's own access token,
  sent only to Anthropic, never refreshed here (the usage probe just before it keeps it fresh). Using a reset is
  Claude Code's own /limit-reset (the Usage card opens it in a tab).

Secrets never leave the keychain: not printed, not logged; writes go through `security -i` on stdin, only a login
longer than its 4 KB line goes in argv (as CC Switch and Claude Code write it).
Every command prints one JSON object ({"ok": true, ...} or {"ok": false, "error": "..."}, exit 1).

  list                       accounts, the live one, the live login when it is not stored, CC Switch accounts to import
  add [--label L]            makes a pending account folder; the caller runs `claude auth login` there, then `register`
  register <id>              takes the login written in the folder (a new account, or a new login of a stored one)
  capture [--label L]        stores the live login as an account
  switch <id>                makes the account live (approve-moves first)
  approve-moves [--check]    approves in Claude Code every session move between stored accounts of one organization
                             (ACCOUNT MOVES PRE-APPROVED; only while its switch is on); --check: exit 1 while one is
                             missing, nothing written
  resets <id|live> [--raw]  the account's free limit resets: {available, expiresAt (ms of the first to expire), kinds};
                             nothing is read while the Reset credits switch is off ({available: 0, off: true});
                             --raw: the server's `cedar_ember` part as sent (no secrets in it)
  rename <id> <label>        changes the label
  move <id> up|down          changes the order
  remove <id>                deletes an account's folder and keychain item (never revokes the login); the live one:
                             the next stored account becomes live first, or Claude Code is signed out when none can
  remove-live [<key>]        the same for the live login, stored or not (with <key>: only while it is live)
  import-cc-switch           copies CC Switch's Claude accounts (read-only on CC Switch's side; only while its switch
                             is on)
  --self-test                runs the slot logic against an in-memory keychain and temporary folders
"""

import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import features as F  # noqa: E402  (bin/features.py: ACCOUNT FEATURES)

DEFAULT_SERVICE = "Claude Code-credentials"
BACKUP_SERVICE = "Herdr Claude-backup"
# Keys that belong to the signed-in account; the rest of a slot (mcpOAuth, pluginSecrets, ...) belongs to the machine.
# The same list as CC Switch's ACCOUNT_KEYS (keys Claude Code's /login clears).
ACCOUNT_KEYS = ("claudeAiOauth", "organizationUuid", "trustedDeviceToken", "enterpriseGateway", "designOauth",
                "trustedDeviceEnrolledAfterRefusalAtMs", "cloudSessionsOauth")
# ~/.claude.json caches that follow the account: dropped on a switch, Claude Code fetches them again.
ACCOUNT_CACHE_KEYS = ("additionalModelOptionsCache", "additionalModelOptionsAnsweredAt", "additionalModelCostsCache",
                      "modelAccessCache", "orgModelDefaultCache", "cachedArtifactRoster", "artifactRosterDenied",
                      "lastSeenOrgDefaultUpdatedAt", "clientDataCache", "clientDataCacheSlots",
                      "autoCompactWindowsCache", "cachedUsageUtilization", "metricsStatusCache",
                      "metricsStatusCacheByPrincipal", "githubWebConnectionStatusCache",
                      "unusedLimitResetStatusCache", "startupPrefetchedAt", "cachedExtraUsageDisabledReason",
                      "penguinModeOrgEnabled")
# Claude Code's lock directories (proper-lockfile): (stale after, how long we wait), seconds, as CC Switch.
REFRESH_LOCK, STORAGE_LOCK, CONFIG_LOCK = (60, 10), (15, 10), (10, 8)
ID_RE = re.compile(r"^[0-9a-f]{12}$")
# The longest line `security -i` reads (CC Switch's MAX_LINE).
MAX_LINE = 4032


class Fail(Exception):
    pass


# --- Paths -----------------------------------------------------------------------------------------------------

class Paths:
    def __init__(self, home=None, root=None):
        self.home = Path(home or Path.home())
        self.claude_dir = self.home / ".claude"
        self.root = Path(root or self.home / ".config/herdr-app/data/t3-limits/accounts/claude")
        self.cc = self.home / ".cc-switch"

    @property
    def default_profile(self):
        # As Claude Code: a non-empty legacy .config.json in ~/.claude wins.
        legacy = self.claude_dir / ".config.json"
        return legacy if legacy.is_file() and legacy.stat().st_size > 0 else self.home / ".claude.json"

    def account_dir(self, account_id):
        if not ID_RE.match(account_id or ""):
            raise Fail(f"invalid account id: {account_id!r}")
        return self.root / account_id


def service_of(config_dir):
    """Claude Code's keychain service for a CLAUDE_CONFIG_DIR string (sha256 of the string, first 8 hex)."""
    return f"{DEFAULT_SERVICE}-{hashlib.sha256(str(config_dir).encode()).hexdigest()[:8]}"


def keychain_user():
    user = os.environ.get("USER") or Path.home().name
    return user if user and re.fullmatch(r"[A-Za-z0-9._-]+", user) else "claude-code-user"


# --- Keychain --------------------------------------------------------------------------------------------------

class KeychainStore:
    """The macOS keychain through /usr/bin/security, as Claude Code itself uses it."""

    def __init__(self):
        self.user = keychain_user()

    def read(self, service):
        r = subprocess.run(["/usr/bin/security", "find-generic-password", "-a", self.user, "-s", service, "-w"],
                           capture_output=True, text=True, timeout=20)
        if r.returncode == 44:
            return None
        if r.returncode != 0:
            raise Fail(f"keychain read failed for {service} (security exit {r.returncode})")
        text = r.stdout.strip()
        if text and not text.startswith("{") and re.fullmatch(r"[0-9a-fA-F]+", text):
            text = bytes.fromhex(text).decode()
        try:
            data = json.loads(text) if text else None
        except ValueError:
            raise Fail(f"keychain item {service} is not JSON") from None
        return data if isinstance(data, dict) else None

    def write(self, service, data):
        hexed = json.dumps(data, separators=(",", ":")).encode().hex()
        line = f'add-generic-password -U -a "{self.user}" -s "{service}" -X "{hexed}"\n'
        if len(line) <= MAX_LINE:
            r = subprocess.run(["/usr/bin/security", "-i"], input=line, capture_output=True, text=True, timeout=20)
        else:
            # Longer than `security -i` reads in one line: argv, as CC Switch and Claude Code do for big logins.
            r = subprocess.run(["/usr/bin/security", "add-generic-password", "-U", "-a", self.user, "-s", service,
                                "-X", hexed], capture_output=True, text=True, timeout=20)
        if r.returncode != 0 or "error" in (r.stderr or "").lower():
            raise Fail(f"keychain write failed for {service}")

    def delete(self, service):
        r = subprocess.run(["/usr/bin/security", "delete-generic-password", "-a", self.user, "-s", service],
                           capture_output=True, text=True, timeout=20)
        if r.returncode not in (0, 44):
            raise Fail(f"keychain delete failed for {service}")


class MemoryStore:
    def __init__(self):
        self.items = {}

    def read(self, service):
        v = self.items.get(service)
        return json.loads(v) if v is not None else None

    def write(self, service, data):
        self.items[service] = json.dumps(data)

    def delete(self, service):
        self.items.pop(service, None)


# --- Locks (proper-lockfile compatible: a directory; stale when its mtime is older than `stale`) -----------------

class Lock:
    def __init__(self, path, spec):
        self.path, (self.stale, self.wait) = Path(path), spec
        self.mtime = None

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        end = time.time() + self.wait
        while True:
            try:
                self.path.mkdir()
                self.mtime = self.path.stat().st_mtime
                return self
            except FileExistsError:
                try:
                    if time.time() - self.path.stat().st_mtime > self.stale:
                        self.path.rmdir()
                        continue
                except OSError:
                    pass
            if time.time() > end:
                raise Fail(f"{self.path} is busy; try again")
            time.sleep(0.1)

    def __exit__(self, *exc):
        try:
            if self.path.stat().st_mtime == self.mtime:
                self.path.rmdir()
        except OSError:
            pass


class Locks:
    def __init__(self, *locks):
        self.locks = locks

    def __enter__(self):
        held = []
        try:
            for lock in self.locks:
                held.append(lock.__enter__())
        except BaseException:
            for lock in reversed(held):
                lock.__exit__(None, None, None)
            raise
        return self

    def __exit__(self, *exc):
        for lock in reversed(self.locks):
            lock.__exit__(*exc)


def refresh_locks(slot_dir):
    real = Path(os.path.realpath(slot_dir)) if Path(slot_dir).exists() else Path(slot_dir)
    return [Lock(Path(slot_dir) / ".oauth_refresh.lock", REFRESH_LOCK), Lock(f"{real}.lock", REFRESH_LOCK)]


def storage_lock(slot_dir):
    return Lock(Path(slot_dir) / ".storage-write.lock", STORAGE_LOCK)


# --- Secrets and profiles ----------------------------------------------------------------------------------------

def canon(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":"))


def fingerprint(data):
    return None if data is None else hashlib.sha256(canon(data).encode()).hexdigest()


def account_part(data):
    return {k: data[k] for k in ACCOUNT_KEYS if data and k in data}


def has_login(data):
    oauth = (data or {}).get("claudeAiOauth")
    return isinstance(oauth, dict) and bool(oauth.get("refreshToken"))


def merge(base, account):
    """base's machine keys + account's account keys."""
    out = {k: v for k, v in (base or {}).items() if k not in ACCOUNT_KEYS}
    out.update(account_part(account))
    return out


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


def identity(profile):
    """(key, oauthAccount) of a .claude.json, key = accountUuid:organizationUuid; None when it has none."""
    acc = (profile or {}).get("oauthAccount")
    if not isinstance(acc, dict) or not str(acc.get("accountUuid") or "").strip():
        return None
    uuid, org = acc["accountUuid"].strip(), str(acc.get("organizationUuid") or "").strip()
    return (f"{uuid}:{org}" if org else uuid), acc


def owner_of(secret, profile):
    """The key of the account a slot is signed in to; None when it holds no login. Fails when they disagree."""
    if not has_login(secret):
        return None
    found = identity(profile)
    org = (secret or {}).get("organizationUuid")
    if found and (not org or not found[1].get("organizationUuid") or org == found[1].get("organizationUuid")):
        return found[0]
    raise Fail("Can't tell which account Claude Code is signed in to (profile missing or inconsistent); "
               "run claude once, then try again")


def write_profile(path, account):
    """Sets (or drops) oauthAccount in a .claude.json under Claude Code's config lock, drops the account caches."""
    path = Path(path)
    with Lock(f"{path}.lock", CONFIG_LOCK):
        doc = read_json(path) if path.exists() else {}
        if doc is None:
            raise Fail(f"{path} is not a JSON object; nothing changed")
        if account is None:
            doc.pop("oauthAccount", None)
        else:
            doc["oauthAccount"] = account
        for k in ACCOUNT_CACHE_KEYS:
            doc.pop(k, None)
        doc.setdefault("hasCompletedOnboarding", True)
        write_json_atomic(path, doc)


def write_verified(store, service, data, what):
    store.write(service, data)
    if canon(store.read(service)) != canon(data):
        raise Fail(f"{what}: the keychain read back differently")


def strip_account_keys(store, service, data):
    rest = {k: v for k, v in data.items() if k not in ACCOUNT_KEYS}
    if rest:
        store.write(service, rest)
    else:
        store.delete(service)


# --- Reset credits (RESET CREDITS) ----------------------------------------------------------------------------------

USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1"
# Statuses of a reset that can still be used; a reset with no status counts as usable.
RESET_USABLE = {"available", "unused", "active", "granted", "held", "ready"}
RESET_EXPIRY_KEYS = ("expires_at", "expiresAt", "expires", "use_by", "useBy", "deadline", "expiry")
RESET_COUNT_KEYS = ("available_count", "availableCount", "available", "count", "remaining", "held", "left")
RESET_KIND_KEYS = ("display_name", "displayName", "kind", "type", "name")


def epoch_ms(v):
    """An ISO time or epoch seconds / milliseconds as epoch ms; None when it is neither."""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)) and v > 0:
        return int(v if v > 1e12 else v * 1000)
    if isinstance(v, str) and v.strip():
        from datetime import datetime
        try:
            return int(datetime.fromisoformat(v.strip().replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            return None
    return None


def reset_credits(part, now_ms=None):
    """{available, expiresAt, kinds} from the usage endpoint's `cedar_ember` part. null: none. A non-empty list of resets
    (dicts with an expiry or status) wins over a count field, which wins over empty lists (none); a used, redeemed or
    expired reset does not count. Fails on a layout it
    cannot read, so a caller keeps what it showed before."""
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    if part is None:
        return {"available": 0, "expiresAt": None, "kinds": []}
    if not isinstance(part, (dict, list)):
        raise Fail("unknown reset layout")

    def credit_lists(v, depth=0):
        """Every list of reset-like dicts (and every empty list) in the part, two levels deep at most."""
        if isinstance(v, list):
            if not v or (all(isinstance(x, dict) for x in v)
                         and any(any(k in x for k in RESET_EXPIRY_KEYS + ("status",)) for x in v)):
                yield v
        elif isinstance(v, dict) and depth < 2:
            for x in v.values():
                yield from credit_lists(x, depth + 1)

    lists = list(credit_lists(part))
    items = next((x for x in lists if x), None)
    if items is not None:
        usable = []
        for c in items:
            status = str(c.get("status") or "").lower()
            if status and status not in RESET_USABLE:
                continue
            if c.get("used") is True or c.get("redeemed") is True:
                continue
            exp = next((epoch_ms(c[k]) for k in RESET_EXPIRY_KEYS if k in c), None)
            if exp is not None and exp <= now_ms:
                continue
            kind = next((str(c[k]) for k in RESET_KIND_KEYS if isinstance(c.get(k), str) and c[k].strip()), None)
            usable.append((exp, kind))
        exps = [e for e, _ in usable if e is not None]
        return {"available": len(usable), "expiresAt": min(exps) if exps else None,
                "kinds": sorted({k for _, k in usable if k})}
    if isinstance(part, dict):
        for k in RESET_COUNT_KEYS:
            v = part.get(k)
            if isinstance(v, int) and not isinstance(v, bool):
                exp = next((epoch_ms(part[x]) for x in RESET_EXPIRY_KEYS if x in part), None)
                return {"available": max(0, v), "expiresAt": exp, "kinds": []}
    if lists:
        return {"available": 0, "expiresAt": None, "kinds": []}
    raise Fail("unknown reset layout")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise Fail(f"usage endpoint redirected ({code}); not followed")


def fetch_reset_part(secret):
    """The usage endpoint's `cedar_ember` part, asked with this login's access token (sent only to Anthropic)."""
    oauth = (secret or {}).get("claudeAiOauth") if isinstance(secret, dict) else None
    token = oauth.get("accessToken") if isinstance(oauth, dict) else None
    if not isinstance(token, str) or not token:
        raise Fail("not signed in")
    exp = oauth.get("expiresAt")
    if isinstance(exp, (int, float)) and exp < time.time() * 1000:
        raise Fail("sign-in token expired; the next usage read renews it")
    req = urllib.request.Request(USAGE_URL, headers={"anthropic-beta": "oauth-2025-04-20",
                                                     "Content-Type": "application/json"})
    # Never follow a redirect: the token goes to api.anthropic.com only.
    req.add_unredirected_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=20) as r:
            body = json.load(r)
    except urllib.error.HTTPError as e:
        raise Fail(f"usage endpoint answered {e.code}") from None
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise Fail(f"usage endpoint not reached: {type(e).__name__}") from None
    if not isinstance(body, dict):
        raise Fail("usage endpoint answered no object")
    if "cedar_ember" not in body:
        raise Fail("usage endpoint sent no reset part")
    return body["cedar_ember"]


# --- The store ---------------------------------------------------------------------------------------------------

class Accounts:
    def __init__(self, paths, store, feature=None):
        self.p, self.kc = paths, store
        # ACCOUNT FEATURES (bin/features.py): feature(name) -> on; the CLI reads the user's switches (off by default),
        # the self-test turns every one on.
        self.feature = feature or (lambda name: True)
        self.file = paths.root / "accounts.json"

    def load(self):
        data = read_json(self.file) or {}
        out = []
        for a in data.get("accounts", []):
            if isinstance(a, dict) and ID_RE.match(str(a.get("id"))):
                out.append(a)
        return out

    def save(self, accounts):
        write_json_atomic(self.file, {"version": 1, "accounts": accounts}, 0o644)

    def edit(self):
        return Lock(self.p.root / ".store.lock", (30, 10))

    def find(self, accounts, account_id):
        for a in accounts:
            if a["id"] == account_id:
                return a
        raise Fail(f"no account {account_id}")

    def dir(self, a):
        return self.p.account_dir(a["id"])

    def live(self):
        """(key, oauthAccount) of the live login from ~/.claude.json, or None."""
        return identity(read_json(self.p.default_profile))

    def new_folder(self, accounts):
        taken = {a["id"] for a in accounts}
        while True:
            account_id = secrets.token_hex(6)
            if account_id not in taken and not self.p.account_dir(account_id).exists():
                break
        d = self.p.account_dir(account_id)
        d.mkdir(parents=True, mode=0o700)
        projects = self.p.claude_dir / "projects"
        if projects.is_dir():
            (d / "projects").symlink_to(projects)
        return account_id, d

    @staticmethod
    def entry(account_id, label, key, acc):
        return {"id": account_id, "label": label or acc.get("emailAddress") or key, "key": key,
                "email": acc.get("emailAddress"), "org": acc.get("organizationName")}

    def adopt(self, accounts, key, acc, label=None):
        """A stored account for a login known only from its profile (no keychain write)."""
        account_id, d = self.new_folder(accounts)
        write_profile(d / ".claude.json", acc)
        a = self.entry(account_id, label, key, acc)
        accounts.append(a)
        return a

    def approve_moves(self, accounts=None, check=False):
        """ACCOUNT MOVES PRE-APPROVED (AGENTS.md, SUBSCRIPTION ROTATION). Claude Code ties a session to the account that
        started it: after a switch its next message is refused ("This session belongs to another account") until
        "Continue, and don't ask again" is chosen for that move, a choice it keeps in ~/.claude.json as
        approvedAccountMoves["login:<from key>>login:<to key>"] = true (key = accountUuid:organizationUuid, as here).
        Every move between two stored accounts of ONE organization is approved here, both ways; a move to another
        organization shares the history with that organization's admins, so Claude Code keeps asking for it.
        knownAccounts (the names the dialog shows) gets the accounts it lacks. check: nothing is written.
        Returns {"approved": <moves wanted>, "missing": [<moves not approved yet>]} (after a write: none missing)."""
        if not check and not self.feature("approveMoves"):
            return {"approved": 0, "missing": [], "off": True}
        accounts = self.load() if accounts is None else accounts
        ids = {}
        for a in accounts:
            uuid, _, org = str(a.get("key") or "").partition(":")
            if uuid and org:
                ids[a["key"]] = (uuid, org, a)
        want = sorted(f"login:{x}>login:{y}" for x in ids for y in ids if x != y and ids[x][1] == ids[y][1])
        paired = {k for k in ids if any(m.startswith(f"login:{k}>") for m in want)}

        def gaps(doc):
            moves = doc.get("approvedAccountMoves")
            moves = moves if isinstance(moves, dict) else {}
            return [m for m in want if moves.get(m) is not True]

        path = Path(self.p.default_profile)
        doc = read_json(path) if path.exists() else None
        if check or doc is None or not want:
            return {"approved": len(want), "missing": gaps(doc or {})}
        with Lock(f"{path}.lock", CONFIG_LOCK):
            doc = read_json(path)
            if doc is None:
                raise Fail(f"{path} is not a JSON object; nothing changed")
            missing = gaps(doc)
            known = doc.get("knownAccounts") if isinstance(doc.get("knownAccounts"), dict) else {}
            named = False
            for key in sorted(paired):
                uuid, org, a = ids[key]
                entry = known.get(uuid)
                if not isinstance(entry, dict):
                    if not a.get("email"):
                        continue
                    entry = known[uuid] = {"emailAddress": a["email"], "organizations": {}}
                    named = True
                orgs = entry.get("organizations")
                if not isinstance(orgs, dict):
                    orgs = entry["organizations"] = {}
                    named = True
                if org not in orgs:
                    orgs[org] = a.get("org") or ""
                    named = True
            if missing or named:
                moves = doc.get("approvedAccountMoves") if isinstance(doc.get("approvedAccountMoves"), dict) else {}
                moves.update({m: True for m in missing})
                doc["approvedAccountMoves"] = moves
                doc["knownAccounts"] = known
                write_json_atomic(path, doc)
        return {"approved": len(want), "missing": [], "added": len(missing)}

    def approve_soft(self, accounts):
        """approve_moves() for a command whose own work must not fail on it: None, or a warning."""
        try:
            self.approve_moves(accounts)
        except (Fail, OSError) as e:
            return f"account moves not approved: {e}"
        return None

    # Commands ----------------------------------------------------------------------------------------------------

    def list(self):
        accounts, live = self.load(), self.live()
        live_key = live[0] if live else None
        rows = []
        for a in accounts:
            is_live = bool(live_key) and a.get("key") == live_key
            rows.append({**a, "dir": str(self.dir(a)), "live": is_live, "readDir": None if is_live else str(self.dir(a)),
                         "pending": not a.get("key")})
        stored = {a.get("key") for a in accounts}
        unknown = None
        if live and live_key not in stored:
            unknown = {"key": live_key, "email": live[1].get("emailAddress"), "org": live[1].get("organizationName")}
        return {"accounts": rows, "liveKey": live_key, "unknownLive": unknown,
                "ccSwitch": sum(1 for k, i in self.cc_accounts().items() if k not in stored and self.importable(k, i, live))
                if self.feature("ccSwitch") else 0}

    def add(self, label):
        with self.edit():
            accounts = self.load()
            account_id, d = self.new_folder(accounts)
            accounts.append({"id": account_id, "label": (label or "").strip() or "New account", "key": None})
            self.save(accounts)
        return {"id": account_id, "dir": str(d)}

    def register(self, account_id):
        """Takes the login `claude auth login` wrote in the account's folder."""
        with self.edit():
            accounts = self.load()
            a = self.find(accounts, account_id)
            d = self.dir(a)
            found = identity(read_json(d / ".claude.json"))
            secret = self.kc.read(service_of(d))
            if not found or not has_login(secret):
                raise Fail("not signed in yet: finish the login in its tab")
            key, acc = found
            twin = next((o for o in accounts if o["id"] != account_id and o.get("key") == key), None)
            if twin:
                if not a.get("key"):
                    # A new folder signed in to a stored account: drop the folder and its copy of the login.
                    self.kc.delete(service_of(d))
                    shutil.rmtree(d, ignore_errors=True)
                    accounts.remove(a)
                    self.save(accounts)
                raise Fail(f"Already added: {twin['label']}")
            if a.get("key") and a["key"] != key:
                raise Fail(f"this folder is now signed in to {acc.get('emailAddress') or key}, not {a['label']}; "
                           "sign in to the right account")
            a.update(self.entry(account_id, a.get("label"), key, acc))
            self.save(accounts)
            live = self.live()
            replaced = bool(live and live[0] == key) and self.replace_live(key, d, secret)
            warning = self.approve_soft(accounts)
        return {"id": account_id, "live": replaced, **({"warning": warning} if warning else {})}

    def replace_live(self, key, d, secret):
        """A new login of the live account: it replaces the default slot's account keys (CC Switch's replace_live).
        Only while the default slot still belongs to `key`; else the new login stays in its own slot."""
        with Locks(*refresh_locks(self.p.claude_dir), *refresh_locks(d)):
            with storage_lock(self.p.claude_dir):
                live = self.kc.read(DEFAULT_SERVICE)
                try:
                    if owner_of(live, read_json(self.p.default_profile)) != key:
                        return False
                except Fail:
                    return False
                write_verified(self.kc, DEFAULT_SERVICE, merge(live, secret), "replacing the live login")
            with storage_lock(d):
                now = self.kc.read(service_of(d))
                if now and fingerprint(account_part(now)) == fingerprint(account_part(secret)):
                    strip_account_keys(self.kc, service_of(d), now)
        return True

    def capture(self, label):
        with self.edit():
            accounts, live = self.load(), self.live()
            if not live or not has_login(self.kc.read(DEFAULT_SERVICE)):
                raise Fail("Claude Code is not signed in")
            if any(a.get("key") == live[0] for a in accounts):
                raise Fail("the live login is already stored")
            a = self.adopt(accounts, live[0], live[1], label)
            self.save(accounts)
            warning = self.approve_soft(accounts)
        return {"id": a["id"], **({"warning": warning} if warning else {})}

    def switch(self, account_id):
        with self.edit():
            accounts = self.load()
            return self.switch_locked(accounts, self.find(accounts, account_id))

    def switch_locked(self, accounts, a):
        """Makes `a` live; the caller holds the store lock (`edit`, not re-entrant) and owns `accounts`."""
        account_id = a["id"]
        if not a.get("key"):
            raise Fail("this account is not signed in yet")
        d, svc = self.dir(a), service_of(self.dir(a))
        with Locks(*refresh_locks(self.p.claude_dir), *refresh_locks(d)):
            live = self.kc.read(DEFAULT_SERVICE)
            live_profile = read_json(self.p.default_profile)
            owner = owner_of(live, live_profile)
            if owner == a["key"]:
                return {"id": account_id, "already": True}
            target = self.kc.read(svc)
            if not has_login(target):
                raise Fail(f"{a['label']} is signed out or its sign-in expired: Sign in again")
            found = identity(read_json(d / ".claude.json"))
            if not found or found[0] != a["key"] or owner_of(target, read_json(d / ".claude.json")) != a["key"]:
                raise Fail(f"{a['label']}'s folder is signed in to another account; sign in to it again")
            if live:
                write_verified(self.kc, BACKUP_SERVICE, live, "backing up the live login")
            # 1. Park the live login in its owner's slot (stored first when it is not).
            if owner:
                o = next((x for x in accounts if x.get("key") == owner), None)
                if not o:
                    o = self.adopt(accounts, owner, identity(live_profile)[1])
                    self.save(accounts)
                self.park(live, live_profile, owner, self.dir(o))
            # Before the login changes (a live login stored just now included), so no running session stops on the
            # move; a failure never blocks the switch.
            approve_warning = self.approve_soft(accounts)
            # 2. Commit: the default slot gets the target's account keys, only if Claude Code didn't change it.
            with storage_lock(self.p.claude_dir):
                if fingerprint(self.kc.read(DEFAULT_SERVICE)) != fingerprint(live):
                    raise Fail("Claude Code changed its login meanwhile; nothing was switched, try again")
                try:
                    write_verified(self.kc, DEFAULT_SERVICE, merge(live, target), "writing the new login")
                except BaseException:
                    self.restore_default(live)
                    raise
            # 3. The profile; a failure here puts the old login back so login and profile agree.
            acc = dict(found[1], profileFetchedAt=int(time.time() * 1000))
            try:
                write_profile(self.p.default_profile, acc)
            except BaseException:
                with storage_lock(self.p.claude_dir):
                    self.restore_default(live)
                raise
            # 4. The target's own copy goes: from now on Claude Code refreshes the one in the default slot.
            warning = None
            try:
                with storage_lock(d):
                    now = self.kc.read(svc)
                    if now and fingerprint(account_part(now)) == fingerprint(account_part(target)):
                        strip_account_keys(self.kc, svc, now)
            except Fail as e:
                warning = str(e)
        warning = "; ".join(w for w in (warning, approve_warning) if w)
        return {"id": account_id, "switched": True, "from": owner, **({"warning": warning} if warning else {})}

    def restore_default(self, live):
        """Puts the default slot back as it was before a switch wrote it (caller holds its storage lock)."""
        if live:
            write_verified(self.kc, DEFAULT_SERVICE, live, "restoring the previous login")
        else:
            now = self.kc.read(DEFAULT_SERVICE)
            if now:
                strip_account_keys(self.kc, DEFAULT_SERVICE, now)

    def park(self, live, live_profile, owner, d):
        """The live login's account keys into its owner's slot. A live account's own slot is empty unless it was
        signed in again there and not registered yet: that newer login is kept, not overwritten."""
        svc = service_of(d)
        with Locks(*refresh_locks(d)):
            found = identity(read_json(d / ".claude.json"))
            with storage_lock(d):
                existing = self.kc.read(svc)
                if has_login(existing) and found and found[0] == owner:
                    return
                if not found or found[0] != owner:
                    write_profile(d / ".claude.json", identity(live_profile)[1])
                write_verified(self.kc, svc, merge(existing, live), "saving the previous login")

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
        """A parked account: its folder and keychain item go. The live one: retire_live."""
        with self.edit():
            accounts, live = self.load(), self.live()
            a = self.find(accounts, account_id)
            if a.get("key") and live and live[0] == a["key"]:
                return self.retire_live(accounts, a)
            self.drop(accounts, a)
        return {"id": account_id, "removed": True, "switchedTo": None, "signedOut": False}

    def remove_live(self, expected=None):
        """The live login, stored or not: retire_live. With `expected` (its key), only while that login is live."""
        with self.edit():
            accounts, live = self.load(), self.live()
            if expected and live and live[0] != expected:
                raise Fail("the live login changed meanwhile; nothing was removed")
            if not live:
                raise Fail("Claude Code is not signed in")
            return self.retire_live(accounts, next((x for x in accounts if x.get("key") == live[0]), None))

    def retire_live(self, accounts, a):
        """Removes the live login (`a`, or None when it is not stored); the caller holds the store lock. Another
        stored account that holds its login becomes live first (the next one after `a` in the list); with none,
        Claude Code is signed out on this machine (the default slot's account keys and oauthAccount go, the login
        stays in the backup item, nothing is revoked)."""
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
            return {"id": gone["id"] if gone else None, "removed": True, "switchedTo": target["id"],
                    "signedOut": False, **({"warning": out["warning"]} if out.get("warning") else {})}
        self.sign_out()
        if a:
            self.drop(accounts, a, keep_backup=True)
        return {"id": a["id"] if a else None, "removed": True, "switchedTo": None, "signedOut": True,
                "warning": "running Claude Code sessions need /login once their token expires"}

    def resets(self, target, raw=False):
        """RESET CREDITS: the free limit resets of an account (`live`: the live login, `live:<key>`: only while that
        login is live). A stored account that is live is read in the default slot."""
        live = self.live()
        live_key = live[0] if live else None
        if target == "live" or target.startswith("live:"):
            if target.startswith("live:") and target[5:] != live_key:
                raise Fail("another login is live now")
            service, account = DEFAULT_SERVICE, "live"
        else:
            a = self.find(self.load(), target)
            is_live = bool(live_key) and a.get("key") == live_key
            service, account = (DEFAULT_SERVICE if is_live else service_of(self.dir(a))), a["id"]
        if not self.feature("resetCredits"):
            return {"account": account, "available": 0, "expiresAt": None, "kinds": [], "off": True}
        part = fetch_reset_part(self.kc.read(service))
        if raw:
            return {"account": account, "cedar_ember": part}
        return {"account": account, **reset_credits(part)}

    def holds_login(self, a):
        """The account's own slot holds a login of that account (it can be made live)."""
        d = self.dir(a)
        profile = read_json(d / ".claude.json")
        found = identity(profile)
        try:
            return bool(found and found[0] == a["key"] and owner_of(self.kc.read(service_of(d)), profile) == a["key"])
        except Fail:
            return False

    def sign_out(self):
        """Claude Code signed out: the default slot keeps only its machine keys (backup first), the profile loses
        oauthAccount and the account caches."""
        with Locks(*refresh_locks(self.p.claude_dir)):
            with storage_lock(self.p.claude_dir):
                live = self.kc.read(DEFAULT_SERVICE)
                if live and account_part(live):
                    write_verified(self.kc, BACKUP_SERVICE, live, "backing up the live login")
                    strip_account_keys(self.kc, DEFAULT_SERVICE, live)
            write_profile(self.p.default_profile, None)

    def drop(self, accounts, a, keep_backup=False):
        """Deletes a parked account's folder and keychain item, and the backup item when it holds that login."""
        d = self.dir(a)
        own = self.kc.read(service_of(d))
        backup = None if keep_backup else self.kc.read(BACKUP_SERVICE)
        if own and backup and fingerprint(account_part(backup)) == fingerprint(account_part(own)):
            self.kc.delete(BACKUP_SERVICE)
        self.kc.delete(service_of(d))
        if d.parent == self.p.root:
            shutil.rmtree(d, ignore_errors=True)
        accounts.remove(a)
        self.save(accounts)

    # CC Switch ---------------------------------------------------------------------------------------------------

    def cc_accounts(self):
        """CC Switch's Claude accounts: key -> {localId, email, ...}."""
        data = read_json(self.p.cc / "claude_accounts.json") or {}
        accs = data.get("accounts")
        return {k: v for k, v in accs.items() if isinstance(v, dict)} if isinstance(accs, dict) else {}

    def cc_dir(self, info):
        local = str(info.get("localId") or "")
        return self.p.cc / "claude-accounts" / local / "config" if re.fullmatch(r"[0-9a-f]{32}", local) else None

    def cc_labels(self):
        """Provider names bound to each account key in CC Switch's database (read-only)."""
        db = self.p.cc / "cc-switch.db"
        if not db.exists():
            return {}
        try:
            con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=5)
            rows = con.execute("select name, meta from providers where app_type = 'claude'").fetchall()
            con.close()
        except sqlite3.Error:
            return {}
        out = {}
        for name, meta in rows:
            try:
                bind = json.loads(meta or "{}").get("authBinding") or {}
            except ValueError:
                continue
            if bind.get("source") == "managed_account" and bind.get("accountId"):
                out.setdefault(bind["accountId"], name)
        return out

    def import_cc_switch(self):
        if not self.feature("ccSwitch"):
            raise Fail("the CC Switch import is off (Settings > Subscriptions)")
        labels, done, skipped = self.cc_labels(), [], []
        with self.edit():
            accounts, live = self.load(), self.live()
            try:
                self.import_each(accounts, live, labels, done, skipped)
            finally:
                self.save(accounts)
            warning = self.approve_soft(accounts) if done else None
        return {"imported": done, "skipped": skipped, **({"warning": warning} if warning else {})}

    def importable(self, key, info, live):
        """A CC Switch account this store can take: the live one, or one with its own folder and profile."""
        if live and live[0] == key:
            return True
        d = self.cc_dir(info)
        found = identity(read_json(d / ".claude.json")) if d else None
        return bool(found and found[0] == key)

    def import_each(self, accounts, live, labels, done, skipped):
        for key, info in self.cc_accounts().items():
            label = labels.get(key) or info.get("email")
            if any(a.get("key") == key for a in accounts):
                skipped.append({"key": key, "why": "already stored"})
                continue
            if live and live[0] == key:
                a = self.adopt(accounts, key, live[1], label)
                done.append({"id": a["id"], "label": a["label"], "live": True})
                continue
            d = self.cc_dir(info)
            profile = read_json(d / ".claude.json") if d else None
            found = identity(profile)
            secret = self.kc.read(service_of(d)) if d else None
            if not found or found[0] != key or not has_login(secret):
                skipped.append({"key": key, "label": label, "why": "no usable login in CC Switch's folder"})
                continue
            account_id, ours = self.new_folder(accounts)
            try:
                write_profile(ours / ".claude.json", found[1])
                write_verified(self.kc, service_of(ours), merge(None, secret), "copying the login")
            except BaseException:
                self.kc.delete(service_of(ours))
                shutil.rmtree(ours, ignore_errors=True)
                raise
            a = self.entry(account_id, label, key, found[1])
            accounts.append(a)
            done.append({"id": account_id, "label": a["label"], "live": False})


# --- Self-test ---------------------------------------------------------------------------------------------------

def self_test():
    tmp = Path(tempfile.mkdtemp(prefix="claude-account-test."))
    try:
        home = tmp / "home"
        (home / ".claude/projects").mkdir(parents=True)
        kc = MemoryStore()
        acc = Accounts(Paths(home=home, root=tmp / "store"), kc)

        def login(name, org="org-1"):
            return {"claudeAiOauth": {"accessToken": f"at-{name}", "refreshToken": f"rt-{name}"},
                    "organizationUuid": org}

        def profile(name, org="org-1"):
            return {"accountUuid": f"uuid-{name}", "organizationUuid": org, "emailAddress": f"{name}@x"}

        # A is live (default slot with a machine key), nothing stored yet.
        kc.write(DEFAULT_SERVICE, {**login("a"), "mcpOAuth": {"srv": "m"}})
        write_json_atomic(home / ".claude.json", {"oauthAccount": profile("a"), "cachedUsageUtilization": {"x": 1},
                                                  "projects": {"keep": True}})
        lst = acc.list()
        assert lst["unknownLive"]["key"] == "uuid-a:org-1" and not lst["accounts"]
        a_id = acc.capture("A")["id"]
        assert acc.list()["accounts"][0]["live"] and acc.list()["unknownLive"] is None

        # B signs in in its own folder (what `claude auth login` writes there).
        b = acc.add("B")
        b_dir = Path(b["dir"])
        assert (b_dir / "projects").is_symlink()
        try:
            acc.register(b["id"])
            raise AssertionError("register before login")
        except Fail:
            pass
        write_json_atomic(b_dir / ".claude.json", {"oauthAccount": profile("b")})
        kc.write(service_of(b_dir), login("b"))
        assert acc.register(b["id"]) == {"id": b["id"], "live": False}

        # Switch to B: A parked with its account keys only, default keeps mcpOAuth, B's copy gone, caches dropped.
        r = acc.switch(b["id"])
        assert r["switched"] and r["from"] == "uuid-a:org-1"
        default = kc.read(DEFAULT_SERVICE)
        assert default["claudeAiOauth"]["refreshToken"] == "rt-b" and default["mcpOAuth"] == {"srv": "m"}
        a_dir = acc.p.account_dir(a_id)
        assert kc.read(service_of(a_dir))["claudeAiOauth"]["refreshToken"] == "rt-a"
        assert "mcpOAuth" not in kc.read(service_of(a_dir))
        assert kc.read(service_of(b_dir)) is None
        live_doc = read_json(home / ".claude.json")
        assert live_doc["oauthAccount"]["accountUuid"] == "uuid-b" and "cachedUsageUtilization" not in live_doc
        assert live_doc["projects"] == {"keep": True}
        assert kc.read(BACKUP_SERVICE)["claudeAiOauth"]["refreshToken"] == "rt-a"
        assert acc.switch(b["id"]).get("already")

        # Back to A.
        acc.switch(a_id)
        assert kc.read(DEFAULT_SERVICE)["claudeAiOauth"]["refreshToken"] == "rt-a"
        assert kc.read(service_of(b_dir))["claudeAiOauth"]["refreshToken"] == "rt-b"
        assert kc.read(service_of(a_dir)) is None

        # A changed login between read and commit stops the switch before the default slot is written.
        real_read = kc.read
        calls = {"n": 0}

        def racing_read(service):
            if service == DEFAULT_SERVICE:
                calls["n"] += 1
                if calls["n"] == 2:
                    kc.items[DEFAULT_SERVICE] = json.dumps({**login("a2"), "mcpOAuth": {"srv": "m"}})
            return real_read(service)
        kc.read = racing_read
        try:
            acc.switch(b["id"])
            raise AssertionError("switch over a changed login")
        except Fail:
            pass
        kc.read = real_read
        assert kc.read(DEFAULT_SERVICE)["claudeAiOauth"]["refreshToken"] == "rt-a2"

        # A failed write of the new login puts the old one back.
        real_write = kc.write

        def broken_write(service, data):
            real_write(service, data)
            if service == DEFAULT_SERVICE and data.get("claudeAiOauth", {}).get("refreshToken") == "rt-b":
                real_write(service, {**data, "claudeAiOauth": {"refreshToken": "garbled"}})
        kc.write = broken_write
        try:
            acc.switch(b["id"])
            raise AssertionError("switch over a failed write")
        except Fail:
            pass
        kc.write = real_write
        assert kc.read(DEFAULT_SERVICE)["claudeAiOauth"]["refreshToken"] == "rt-a2"
        assert read_json(home / ".claude.json")["oauthAccount"]["accountUuid"] == "uuid-a"

        # A live account signed in again in its own folder, not registered yet: a switch keeps that newer login.
        kc.write(service_of(a_dir), login("a3"))
        acc.switch(b["id"])
        assert kc.read(service_of(a_dir))["claudeAiOauth"]["refreshToken"] == "rt-a3"
        # Registering it now (A is not live) leaves it parked; the default slot stays B's.
        assert acc.register(a_id) == {"id": a_id, "live": False}
        assert kc.read(DEFAULT_SERVICE)["claudeAiOauth"]["refreshToken"] == "rt-b"
        acc.switch(a_id)
        # B signs in again while live: register moves the new login into the default slot.
        acc.switch(b["id"])
        kc.write(service_of(b_dir), login("b3"))
        assert acc.register(b["id"]) == {"id": b["id"], "live": True}
        assert kc.read(DEFAULT_SERVICE)["claudeAiOauth"]["refreshToken"] == "rt-b3"
        assert kc.read(DEFAULT_SERVICE)["mcpOAuth"] == {"srv": "m"} and kc.read(service_of(b_dir)) is None
        acc.switch(a_id)

        # A third account signed in to B again is refused and its folder dropped.
        c = acc.add("C")
        write_json_atomic(Path(c["dir"]) / ".claude.json", {"oauthAccount": profile("b")})
        kc.write(service_of(Path(c["dir"])), login("b2"))
        try:
            acc.register(c["id"])
            raise AssertionError("duplicate account")
        except Fail as e:
            assert "Already added" in str(e)
        assert not Path(c["dir"]).exists() and kc.read(service_of(Path(c["dir"]))) is None
        assert len(acc.load()) == 2

        # Rename, move, remove.
        acc.rename(b["id"], "Bee")
        acc.move(b["id"], "up")
        assert [x["label"] for x in acc.load()] == ["Bee", "A"]
        acc.remove(b["id"])
        assert not b_dir.exists() and kc.read(service_of(b_dir)) is None and len(acc.load()) == 1
        assert kc.read(BACKUP_SERVICE) is None, "the backup copy of a removed account's login goes too"

        # Import from a CC Switch layout: the live account adopted, a parked one copied (machine keys left behind).
        cc = home / ".cc-switch"
        local = "ab" * 16
        cc_dir = cc / "claude-accounts" / local / "config"
        cc_dir.mkdir(parents=True)
        write_json_atomic(cc_dir / ".claude.json", {"oauthAccount": profile("d")})
        kc.write(service_of(cc_dir), {**login("d"), "mcpOAuth": {"other": 1}})
        write_json_atomic(cc / "claude_accounts.json", {"version": 1, "accounts": {
            "uuid-d:org-1": {"localId": local, "email": "d@x"}, "uuid-a:org-1": {"localId": "cd" * 16}}})
        assert acc.list()["ccSwitch"] == 1
        imp = acc.import_cc_switch()
        assert [x["live"] for x in imp["imported"]] == [False] and imp["skipped"][0]["why"] == "already stored"
        d_acc = next(x for x in acc.load() if x["key"] == "uuid-d:org-1")
        ours = kc.read(service_of(acc.p.account_dir(d_acc["id"])))
        assert ours["claudeAiOauth"]["refreshToken"] == "rt-d" and "mcpOAuth" not in ours
        assert kc.read(service_of(cc_dir))["claudeAiOauth"]["refreshToken"] == "rt-d"
        acc.switch(d_acc["id"])
        assert kc.read(DEFAULT_SERVICE)["claudeAiOauth"]["refreshToken"] == "rt-d"

        # Removing the live account: the next stored account that holds its login becomes live first.
        d_dir = acc.p.account_dir(d_acc["id"])
        r = acc.remove(d_acc["id"])
        assert r["switchedTo"] == a_id and not r["signedOut"], r
        assert kc.read(DEFAULT_SERVICE)["claudeAiOauth"]["refreshToken"] == "rt-a3"
        assert not d_dir.exists() and kc.read(service_of(d_dir)) is None and [x["id"] for x in acc.load()] == [a_id]

        # With none that can take over (a pending one, a signed-out one), Claude Code is signed out.
        e = acc.add("E")
        f = acc.add("F")
        f_dir = Path(f["dir"])
        write_json_atomic(f_dir / ".claude.json", {"oauthAccount": profile("f")})
        kc.write(service_of(f_dir), login("f"))
        acc.register(f["id"])
        kc.delete(service_of(f_dir))
        r = acc.remove(a_id)
        assert r["signedOut"] and r["switchedTo"] is None, r
        assert kc.read(DEFAULT_SERVICE) == {"mcpOAuth": {"srv": "m"}}
        assert "oauthAccount" not in read_json(home / ".claude.json") and acc.list()["liveKey"] is None
        assert kc.read(BACKUP_SERVICE)["claudeAiOauth"]["refreshToken"] == "rt-a3", "the signed-out login is kept"
        assert [x["id"] for x in acc.load()] == [e["id"], f["id"]] and not a_dir.exists()
        try:
            acc.remove_live()
            raise AssertionError("removed a login that isn't there")
        except Fail:
            pass

        # An unstored live login: another account takes over, the login is not kept as an account.
        kc.write(service_of(f_dir), login("f"))
        kc.write(DEFAULT_SERVICE, {**login("g"), "mcpOAuth": {"srv": "m"}})
        write_json_atomic(home / ".claude.json", {"oauthAccount": profile("g")})
        try:
            acc.remove_live("uuid-other:org-1")
            raise AssertionError("removed a login other than the one named")
        except Fail as err:
            assert "changed meanwhile" in str(err)
        r = acc.remove_live("uuid-g:org-1")
        assert r["switchedTo"] == f["id"] and r["id"], r
        assert kc.read(DEFAULT_SERVICE)["claudeAiOauth"]["refreshToken"] == "rt-f"
        assert "uuid-g:org-1" not in [x.get("key") for x in acc.load()] and len(acc.load()) == 2
        # ... and the live one when stored, with only a pending account left: signed out.
        assert acc.remove_live()["signedOut"] and [x["id"] for x in acc.load()] == [e["id"]]
        assert not has_login(kc.read(DEFAULT_SERVICE))

        # ACCOUNT MOVES PRE-APPROVED: every move between stored accounts of one organization, both ways.
        home2 = tmp / "home2"
        home2.mkdir()
        mv = Accounts(Paths(home=home2, root=tmp / "store2"), MemoryStore())
        mv.save([{"id": "a" * 12, "key": "u1:o1", "email": "1@x", "org": "O"},
                 {"id": "b" * 12, "key": "u2:o1", "email": "2@x", "org": "O"},
                 {"id": "c" * 12, "key": "u3:o1", "email": "3@x", "org": "O"},
                 {"id": "d" * 12, "key": "u4:o2", "email": "4@x", "org": "P"},
                 {"id": "e" * 12, "key": None, "label": "pending"}])
        assert len(mv.approve_moves()["missing"]) == 6 and not (home2 / ".claude.json").exists()  # no file: no write
        write_json_atomic(home2 / ".claude.json", {"projects": {"keep": 1}, "approvedAccountMoves": {"x>y": True},
                                                   "knownAccounts": {"u1": {"emailAddress": "1@x",
                                                                            "organizations": {"o1": "O"}}}})
        assert len(mv.approve_moves(check=True)["missing"]) == 6
        assert mv.approve_moves()["added"] == 6
        doc = read_json(home2 / ".claude.json")
        moves = doc["approvedAccountMoves"]
        assert moves["login:u1:o1>login:u3:o1"] and moves["login:u3:o1>login:u1:o1"] and moves["x>y"]
        assert not any("u4" in m for m in moves) and doc["projects"] == {"keep": 1}
        assert doc["knownAccounts"]["u2"] == {"emailAddress": "2@x", "organizations": {"o1": "O"}}
        assert "u4" not in doc["knownAccounts"]
        before = (home2 / ".claude.json").stat().st_mtime_ns
        assert mv.approve_moves() == {"approved": 6, "missing": [], "added": 0}
        assert (home2 / ".claude.json").stat().st_mtime_ns == before  # nothing changed: no write
        assert mv.approve_moves(check=True)["missing"] == []

        # ACCOUNT FEATURES off (the default): no move approved, no CC Switch offer or import, no reset read.
        off = Accounts(Paths(home=home2, root=tmp / "store2"), MemoryStore(), feature=lambda name: False)
        assert off.approve_moves() == {"approved": 0, "missing": [], "off": True}
        assert off.list()["ccSwitch"] == 0
        try:
            off.import_cc_switch()
            raise AssertionError("CC Switch import while off")
        except Fail:
            pass

        # Locks: a stale lock directory is taken over, a fresh one makes the caller wait and give up.
        lock_dir = tmp / "x.lock"
        lock_dir.mkdir()
        os.utime(lock_dir, (time.time() - 100, time.time() - 100))
        with Lock(lock_dir, (10, 1)):
            pass
        lock_dir.mkdir()
        try:
            with Lock(lock_dir, (10, 0.3)):
                raise AssertionError("took a fresh lock")
        except Fail:
            pass
        assert service_of("/x") == f"{DEFAULT_SERVICE}-{hashlib.sha256(b'/x').hexdigest()[:8]}"

        # RESET CREDITS: the cedar_ember parser.
        now = 1_790_000_000_000
        assert reset_credits(None, now) == {"available": 0, "expiresAt": None, "kinds": []}
        got = reset_credits({"resets": [
            {"kind": "Fable reset", "status": "available", "expires_at": "2027-03-09T07:59:00Z"},
            {"kind": "Fable reset", "status": "available", "expires_at": "2027-01-01T00:00:00Z"},
            {"kind": "5-hour limit reset", "status": "redeemed", "expires_at": "2027-01-01T00:00:00Z"},
            {"kind": "old", "expires_at": 1_700_000_000}]}, now)
        assert got == {"available": 2, "expiresAt": epoch_ms("2027-01-01T00:00:00Z"), "kinds": ["Fable reset"]}, got
        assert reset_credits({"resets": []}, now)["available"] == 0
        assert reset_credits([], now)["available"] == 0
        assert reset_credits({"used": [], "available": [{"status": "available", "expires_at": 1_900_000_000}]}, now)["available"] == 1
        assert reset_credits({"resets": [], "available_count": 2}, now)["available"] == 2
        assert reset_credits({"available_count": 3, "expires_at": 1_900_000_000}, now) == \
            {"available": 3, "expiresAt": 1_900_000_000_000, "kinds": []}
        try:
            reset_credits({"something": "else"}, now)
            raise AssertionError("an unknown layout was read")
        except Fail:
            pass
        try:
            fetch_reset_part({"claudeAiOauth": {"accessToken": "t", "expiresAt": 1}})
            raise AssertionError("an expired token was sent")
        except Fail as e:
            assert "expired" in str(e)
        try:
            fetch_reset_part(None)
            raise AssertionError("no login was sent")
        except Fail as e:
            assert str(e) == "not signed in"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print("self-test ok")


# --- CLI ---------------------------------------------------------------------------------------------------------

def main(argv):
    if argv[:1] == ["--self-test"]:
        self_test()
        return 0
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    acc = Accounts(Paths(), KeychainStore(), feature=lambda name: F.on("claude", name))
    cmd, rest = argv[0], argv[1:]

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
        elif cmd == "resets" and rest:
            out = acc.resets(rest[0], raw="--raw" in rest)
        elif cmd == "rename" and len(rest) >= 2:
            out = acc.rename(rest[0], " ".join(rest[1:]))
        elif cmd == "move" and len(rest) == 2 and rest[1] in ("up", "down"):
            out = acc.move(rest[0], rest[1])
        elif cmd == "remove" and rest:
            out = acc.remove(rest[0])
        elif cmd == "remove-live":
            out = acc.remove_live(rest[0] if rest else None)
        elif cmd == "import-cc-switch":
            out = acc.import_cc_switch()
        elif cmd == "approve-moves":
            out = acc.approve_moves(check="--check" in rest)
            if "--check" in rest and out["missing"]:
                print(json.dumps({"ok": False, "error": f"{len(out['missing'])} account move(s) not approved",
                                  **out}))
                return 1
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
