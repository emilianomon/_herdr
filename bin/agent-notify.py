#!/usr/bin/env python3
import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import features as F  # noqa: E402  (bin/features.py: ACCOUNT FEATURES)
import session as S  # noqa: E402

NOTIFY_DIR = os.path.join(S.APP_HOME, "data/herdr-notify")
HERDR_BUNDLE = "dev.herdr.app"
LOG = os.path.join(NOTIFY_DIR, "auto-approve.log")
LOG_MAX = 300
SHARED = os.path.join(S.APP_HOME, "shared.json")


def alerts(status, before):
    return status in ("blocked", "done") or (status == "idle" and before == "working")


def herdr_front():
    try:
        front = subprocess.run(["lsappinfo", "front"], capture_output=True, text=True, timeout=3).stdout.strip()
        info = subprocess.run(["lsappinfo", "info", "-only", "bundleid", front],
                              capture_output=True, text=True, timeout=3).stdout
    except (subprocess.TimeoutExpired, OSError):
        return False
    return HERDR_BUNDLE in info


def group(addr, approved=False):
    """One notification per terminal; a "Plan approved" one has its own group, so the work that follows the approval
    does not clear it (only the terminal's next notification or its end does)."""
    return f"herdr-{'approved' if approved else 'agent'}-{addr}"


def notifier(orc):
    name = "Herdr Notify Orchestrator.app" if orc else "Herdr Notify.app"
    path = os.path.join(NOTIFY_DIR, name, "Contents/MacOS/terminal-notifier")
    return path if os.access(path, os.X_OK) else None


def send(addr, orc, title, where, overseer=False):
    show = "herdr-tabs.show-overseer" if overseer else f"pane.focus --terminal {shlex.quote(addr)}"
    click = f"{shlex.quote(S.HERDR_APP)} do {show}; open -b {HERDR_BUNDLE}"
    tool = notifier(orc)
    if tool:
        approved = title == "Plan approved"
        run([tool, "-remove", group(addr, not approved)], 10)
        message = "\\" + where if where[:1] in "[({\"'-<" else where
        args = [tool, "-title", title, "-message", message, "-group", group(addr, approved), "-execute", click]
    else:
        script = f"display notification {json.dumps(where, ensure_ascii=False)} with title {json.dumps(title, ensure_ascii=False)}"
        args = ["osascript", "-e", script]
    run(args, 30)


def clear(addr, approved=False):
    """Removes the terminal's notification (approved: its "Plan approved" one too)."""
    for orc in (False, True):
        tool = notifier(orc)
        if tool:
            run([tool, "-remove", group(addr)], 10)
            if approved:
                run([tool, "-remove", group(addr, True)], 10)


def read(addr):
    """The terminal's screen, or None when hc could not read it."""
    code, screen, _ = S.sh([S.HC, "read", addr, "--lines", "0"], timeout=10)
    return screen if code == 0 else None


def plan_pending(addr):
    """herdr-core's status says the terminal waits on a plan approval: Claude's exact `kind: permission, msg: approve
    plan` (its other prompts read `approve <tool>: <target>`). It turns `blocked` before Claude has drawn a long plan
    dialog, so approve() waits for the dialog then."""
    status = (S.hc_get(addr) or {}).get("status")
    return (isinstance(status, dict) and status.get("kind") == "permission"
            and str(status.get("msg") or "").strip().lower() == "approve plan")


def still_on(addr):
    """AUTO-APPROVE PLANS still on for this terminal (shared `herdr-plans.auto` not false, the address not in
    `herdr-plans.off` and no REVIEW THE PLAN FIRST request waiting for tab-namer, session.plans_off_pending), read
    again right before the keys: the user (or a `session.py plans-off` caller) may turn it off meanwhile."""
    if S.plans_off_pending(addr):
        return False
    shared = S.read_json(SHARED)
    shared = shared if isinstance(shared, dict) else {}
    off = shared.get("herdr-plans.off")
    return shared.get("herdr-plans.auto") is not False and not (isinstance(off, list) and addr in off)


def approve(addr, screen, dry_run, wait=None, info=None):
    """AUTO-APPROVE PLANS: press the keys that approve the plan dialog on screen, then wait until it is gone. True when
    the plan was approved. wait (a callable, asked only when the screen shows no dialog): true = a plan approval is
    pending, so the screen is read again every 0.5 s (up to 8 s) until the dialog is drawn; a dialog found that way
    must still be there one read later (its input ready) and the switch still on before the keys. info gets what
    happened, for the log, and the last screen read."""
    info = {} if info is None else info
    info.update(reads=1, hint=None, result="no dialog", screen=screen)
    keys = S.plan_dialog(screen)
    waited = False
    if not keys and wait is not None:
        info["hint"] = bool(wait())
        waited = True
        seen = None
        for _ in range(16 if info["hint"] else 0):
            time.sleep(0.5)
            fresh = read(addr)
            info["reads"] += 1
            if fresh is None:
                continue
            info["screen"] = fresh
            found = S.plan_dialog(fresh)
            if found and seen == found:
                keys = found
                break
            seen = found
    if not keys:
        return False
    # After a wait: the switches again (the user may have turned them off meanwhile). A dialog found at once: tab-namer
    # checked the switches for this call already (shared.json may still hold the state before a turn-on), so only a
    # REVIEW THE PLAN FIRST request tab-namer has not adopted yet can stop it.
    off = not still_on(addr) if waited else S.plans_off_pending(addr)
    if off:
        info["result"] = "turned off"
        return False
    info["result"] = "found"
    if dry_run:
        return True
    code, _, err = S.sh([S.HC, "keys", addr, *keys], timeout=10)
    if code != 0:
        print(f"approve failed: {err.strip()}", file=sys.stderr)
        info["result"] = "keys failed"
        info["error"] = " ".join((err or "").split())[:160] or f"exit {code}"
        return False
    for _ in range(8):
        time.sleep(0.5)
        fresh = read(addr)
        info["reads"] += 1
        if fresh is None:
            continue  # a failed read never counts as gone
        info["screen"] = fresh
        if not S.plan_dialog(fresh):
            info["result"] = "approved"
            return True
    print("approve failed: the plan dialog is still on screen", file=sys.stderr)
    info["result"] = "stayed"
    return False


def stored_orgs():
    """{email: {organizationUuid, ...}} of the stored Claude accounts (bin/claude-account.py list); {} when it fails.
    One email can be stored once per organization."""
    code, out, _ = S.sh([sys.executable, os.path.join(os.path.dirname(os.path.realpath(__file__)), "claude-account.py"),
                         "list"], timeout=20)
    try:
        rows = json.loads(out).get("accounts") or [] if code == 0 else []
    except ValueError:
        rows = []
    orgs = {}
    for a in rows:
        if a.get("email") and ":" in str(a.get("key") or ""):
            orgs.setdefault(str(a["email"]).lower(), set()).add(str(a["key"]).partition(":")[2])
    return orgs


def move_allowed(dialog, orgs):
    """ACCOUNT MOVES PRE-APPROVED: only a move between two stored accounts of one organization is accepted."""
    def org(email):  # the one organization of a stored email; None when unknown or stored in several
        found = orgs.get(email.lower()) or ()
        return next(iter(found)) if len(found) == 1 else None

    frm, to = org(dialog["from"]), org(dialog["to"])
    return bool(frm) and frm == to and dialog["from"].lower() != dialog["to"].lower()


def accept_account_move(addr, screen, dry_run, info, orgs=None):
    """ACCOUNT MOVES PRE-APPROVED fallback (AGENTS.md, SUBSCRIPTION ROTATION): when Claude Code still shows its
    "This session belongs to another account" dialog after a subscription rotation, pick "Continue, and don't ask
    again" and confirm the share dialog that follows, so the session goes on. Each dialog is read again after the
    cursor moved and before enter. True when the session left the dialogs; a move to another organization or an
    account Herdr does not store is left to the user. Independent of AUTO-APPROVE PLANS (it is not a plan). The caller
    runs it only while the approveMoves switch is on (ACCOUNT FEATURES, bin/features.py)."""
    info.update(reads=1, hint="account", result="no dialog", screen=screen)
    dialog = S.claude_account_dialog(screen)
    if not dialog:
        return False
    orgs = stored_orgs() if orgs is None else orgs
    for _ in range(3):
        if not move_allowed(dialog, orgs):
            info["result"] = f"not a stored same-organization move: {dialog['from']} -> {dialog['to']}"
            return False
        if dry_run:
            info["result"] = "found"
            return True
        *moves, enter = dialog["keys"]
        if moves:
            code, _, err = S.sh([S.HC, "keys", addr, *moves], timeout=10)
            time.sleep(0.4)
            fresh = read(addr) if code == 0 else None
            info["reads"] += 1
            check = S.claude_account_dialog(fresh)
            if code != 0 or not check or check["kind"] != dialog["kind"] or check["keys"] != [enter]:
                info.update(result="cursor not on continue", screen=fresh or info["screen"],
                            error=" ".join((err or "").split())[:160] or None)
                return False
        code, _, err = S.sh([S.HC, "keys", addr, enter], timeout=10)
        if code != 0:
            info.update(result="keys failed", error=" ".join((err or "").split())[:160] or f"exit {code}")
            return False
        # Wait for the next screen: the share dialog (a new kind), or no dialog. The answered one may still be drawn
        # for a moment, and an enter on a stale read would land on the next dialog's default ("Go Back").
        done, kind, dialog = False, dialog["kind"], None
        for _ in range(10):
            time.sleep(0.5)
            fresh = read(addr)
            info["reads"] += 1
            if fresh is None:
                continue
            info["screen"] = fresh
            found = S.claude_account_dialog(fresh)
            if found and found["kind"] != kind:
                dialog = found
                break
            if not found and not re.search(r"(?m)^\s*Enter to confirm\b", S.ANSI.sub("", fresh)):
                done = True
                break
        if done:
            info["result"] = "approved"
            return True
        if not dialog:
            break
    info["result"] = "stayed"
    return False


def log(addr, status, info):
    """One line per auto-approve attempt that saw a plan dialog or a pending plan, and per check of a blocked terminal
    that found neither, in LOG (the last LOG_MAX lines kept); a failed attempt adds the last screen lines, so the next
    miss can be diagnosed (never a check that found no plan: another prompt's text stays out of the log)."""
    line = (f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {addr} status={status} hint={info.get('hint')} "
            f"reads={info.get('reads')} result={info.get('result')}"
            + (f" error={info['error']}" if info.get("error") else ""))
    lines = [line]
    no_plan = info.get("result") == "no dialog" and not info.get("hint")
    if info.get("result") != "approved" and not no_plan:
        tail = [x.rstrip()[:160] for x in S.ANSI.sub("", info.get("screen") or "").splitlines() if x.strip()][-12:]
        lines += ["    " + x for x in tail]
    try:
        os.makedirs(os.path.dirname(LOG), exist_ok=True)
        with open(LOG, "a") as f:
            f.write("\n".join(lines) + "\n")
        if os.path.getsize(LOG) > LOG_MAX * 400:
            with open(LOG) as f:
                kept = f.read().splitlines()[-LOG_MAX:]
            with open(LOG + ".tmp", "w") as f:
                f.write("\n".join(kept) + "\n")
            os.replace(LOG + ".tmp", LOG)
    except OSError as e:
        print(f"log failed: {e}", file=sys.stderr)


def run(args, timeout):
    try:
        subprocess.run(args, capture_output=True, timeout=timeout)
    except (subprocess.TimeoutExpired, OSError) as e:
        print(f"notifier failed: {e}", file=sys.stderr)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--terminal", required=True)
    ap.add_argument("--status", required=True)
    ap.add_argument("--from", dest="before", default="")
    ap.add_argument("--where", default="")
    ap.add_argument("--orc", action="store_true")
    ap.add_argument("--overseer", action="store_true", help="the permanent Orchestrator: a click shows the Notes view")
    ap.add_argument("--shown", action="store_true")
    ap.add_argument("--auto-approve", action="store_true")
    ap.add_argument("--approve-only", action="store_true")
    ap.add_argument("--quiet", action="store_true", help="only print the kind, as a skip line: nothing is sent, cleared or answered")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    if not a.approve_only and not alerts(a.status, a.before):
        if not a.dry_run:
            clear(a.terminal, approved=a.status == "gone")  # a closed terminal: its Plan approved note goes too
        print("cleared")
        return
    where = a.where or a.terminal
    if a.quiet:
        print(f"skip {S.reply_kind(read(a.terminal) or '', a.status)}: {where}")
        return
    # ACCOUNT FEATURES: the account-move answer runs only while its switch is on (off by default).
    if a.status == "blocked" and not a.approve_only and F.on("claude", "approveMoves"):
        info = {}
        if accept_account_move(a.terminal, read(a.terminal), a.dry_run, info):
            if not a.dry_run:
                log(a.terminal, a.status, info)
                clear(a.terminal)
            print("account move accepted")
            return
        if info.get("result") != "no dialog" and not a.dry_run:
            log(a.terminal, a.status, info)
    approving = a.auto_approve or a.approve_only
    screen = read(a.terminal) if approving else None
    info = {}
    approved = approving and approve(a.terminal, screen, a.dry_run, wait=lambda: plan_pending(a.terminal), info=info)
    if approving:
        screen = info.get("screen", screen)
        if not a.dry_run and (a.status == "blocked" or info.get("hint") or info.get("result") != "no dialog"):
            log(a.terminal, a.status, info)
    if a.approve_only and not approved:
        print("none")
        return
    title = "Plan approved" if approved else S.reply_kind((read(a.terminal) if screen is None else screen) or "", a.status)
    if a.shown and herdr_front():  # on screen: no notification, the kind is for the Notifications list
        if not a.dry_run:
            clear(a.terminal, True)
        print(f"skip {title}: {where}")
        return
    if not a.dry_run:
        send(a.terminal, a.orc, title, where, a.overseer)
    print(f"{title}: {where}")


if __name__ == "__main__":
    main()
