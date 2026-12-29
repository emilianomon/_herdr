#!/usr/bin/env python3
import contextlib
import datetime
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location("limit_resume", Path(__file__).with_name("limit-resume.py"))
L = importlib.util.module_from_spec(spec)
spec.loader.exec_module(L)

TS = "2026-11-27T14:12:20.000Z"
LIMIT_TEXT = "You've hit your 5-hour limit · resets 2:50pm (Europe/Berlin)"


def prompt(text, **kw):
    return {"type": "user", "timestamp": TS, "message": {"role": "user", "content": text}, **kw}


def reply(text, **kw):
    return {"type": "assistant", "timestamp": TS, "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}, **kw}


def limit_reply(**kw):
    return reply(LIMIT_TEXT, apiError="usage_limit_reached", isApiErrorMessage=True, error="rate_limit",
                 quotaLimits={"status": "rejected", "resetsAt": 1795629600, "rateLimitType": "five_hour"}, **kw)


ENOTFOUND = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)"


def api_error_reply(api_error, text):
    return reply(text, apiError=api_error, isApiErrorMessage=True, error="unknown")


def retrying():
    return {"type": "system", "subtype": "api_error", "level": "error", "timestamp": TS, "retryAttempt": 4,
            "error": {"formatted": ENOTFOUND[11:]}}


def notice(text):
    return {"type": "system", "subtype": "informational", "timestamp": TS, "content": text}


def codex_event(kind, **payload):
    return {"timestamp": TS, "type": "event_msg", "payload": {"type": kind, **payload}}


CODEX_LIMIT = codex_event("task_complete", error={
    "message": "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try "
               "again at Nov 18th, 2026 3:34 PM.", "codex_error_info": "usage_limit_exceeded"})


def term(addr="t1", status="idle", exe="claude", name=None):
    return {"address": addr, "name": name, "state": "live", "title": "x",
            "labels": {"where": "[acme5] task / [server] api"},
            "status": {"app": {"claude": "claude-code"}.get(exe, exe), "state": status},
            "foreground": {"argv": [exe], "pid": 1, "cwd": "/w"}}


class Files(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.dir.cleanup()

    def write(self, rows, name="s.jsonl"):
        path = os.path.join(self.dir.name, name)
        with open(path, "w") as f:
            f.write("\n".join(json.dumps(r) for r in rows) + "\n")
        return path


class ClaudeTests(Files):
    def test_limit_reply_last(self):
        s = L.claude_limit(self.write([prompt("do it"), reply("working"), limit_reply()]))
        self.assertEqual(s["reset"], 1795629600)
        self.assertEqual(s["kind"], "5-hour limit")
        self.assertIsNone(s["auto"])

    def test_auto_then_stopped(self):
        rows = [prompt("do it"), notice("Usage limit reached again · set to continue automatically at 2:50pm"),
                limit_reply()]
        self.assertEqual(L.claude_limit(self.write(rows))["auto"], "auto")
        rows.append(notice("Automatic continue stopped · your login changed or ended · send a prompt to continue"))
        self.assertEqual(L.claude_limit(self.write(rows))["auto"], "stopped")

    def test_wrap_up_notice_only(self):
        rows = [prompt("do it"), reply("Your usage limit was reached, but the work is finished"),
                notice("Usage limit reached · set to continue automatically at 2:50pm"),
                {"type": "system", "subtype": "turn_duration", "timestamp": TS}]
        s = L.claude_limit(self.write(rows))
        self.assertEqual(s["auto"], "auto")
        at = L.epoch(TS)
        reset = datetime.datetime.fromtimestamp(s["reset"])
        self.assertGreaterEqual(s["reset"], at)
        self.assertEqual((reset.hour, reset.minute), (14, 50))

    def test_continuing_automatically_wording(self):
        rows = [prompt("do it"), notice("Usage limit reached · continuing automatically at 1:30pm · esc to cancel")]
        s = L.claude_limit(self.write(rows))
        self.assertEqual(s["auto"], "auto")
        self.assertEqual(datetime.datetime.fromtimestamp(s["reset"]).strftime("%H:%M"), "13:30")

    def test_prompt_after_limit_clears(self):
        self.assertIsNone(L.claude_limit(self.write([limit_reply(), prompt("resume")])))

    def test_reply_after_limit_clears(self):
        self.assertIsNone(L.claude_limit(self.write([limit_reply(), reply("back at it")])))

    def test_tool_result_and_meta_do_not_clear(self):
        rows = [limit_reply(), prompt([{"type": "tool_result", "content": "ok"}]), prompt("hook", isMeta=True),
                prompt("<local-command-stdout>usage</local-command-stdout>")]
        self.assertIsNotNone(L.claude_limit(self.write(rows)))

    def test_sidechain_limit_ignored(self):
        self.assertIsNone(L.claude_limit(self.write([prompt("do it"), limit_reply(isSidechain=True)])))

    def test_other_api_error_is_no_limit(self):
        rows = [prompt("do it"), reply("API Error: overloaded", isApiErrorMessage=True, error="overloaded")]
        self.assertIsNone(L.claude_limit(self.write(rows)))

    def test_cut_first_line_dropped(self):
        path = self.write([prompt("x" * 200), limit_reply()])
        with patch("agent_facts.TAIL", 1200):
            self.assertIsNotNone(L.claude_limit(path))


class CutTests(Files):
    def test_connection_failed_last(self):
        rows = [prompt("do it"), retrying(), api_error_reply("connection_failed", ENOTFOUND),
                {"type": "system", "subtype": "turn_duration", "timestamp": TS}]
        s = L.claude_cut(self.write(rows))
        self.assertEqual((s["cause"], s["kind"]), ("connection", "lost connection (ENOTFOUND)"))
        self.assertEqual(L.claude_stop(self.write(rows))["cause"], "connection")

    def test_text_only_cut(self):
        rows = [prompt("do it"), api_error_reply(None, "API Error: Connection lost mid-response. The response above "
                                                       "may be incomplete.")]
        self.assertEqual(L.claude_cut(self.write(rows))["kind"], "lost connection")

    def test_prompt_or_reply_after_cut_clears(self):
        cut = api_error_reply("connection_failed", ENOTFOUND)
        self.assertIsNone(L.claude_cut(self.write([cut, prompt("continue")])))
        self.assertIsNone(L.claude_cut(self.write([cut, reply("back at it")])))
        self.assertIsNone(L.claude_cut(self.write([cut, prompt("continue"), retrying()])))

    def test_other_api_errors_are_no_cut(self):
        for err, text in ((None, "Prompt is too long"), (None, "Please run /login · API Error: 401 OAuth access token "
                                                              "has expired. Re-authenticate to continue."),
                          ("stored_login_refused", "This session belongs to another account, so nothing was sent.")):
            rows = [prompt("do it"), api_error_reply("connection_failed", ENOTFOUND), api_error_reply(err, text)]
            self.assertIsNone(L.claude_cut(self.write(rows)), text)

    def test_limit_keeps_its_cause(self):
        rows = [prompt("do it"), limit_reply()]
        self.assertEqual(L.claude_stop(self.write(rows))["cause"], "limit")
        self.assertIsNone(L.claude_cut(self.write(rows)))
        rows.append(api_error_reply("connection_failed", ENOTFOUND))
        self.assertEqual(L.claude_stop(self.write(rows))["cause"], "limit")
        self.assertEqual(L.claude_cut(self.write(rows))["cause"], "connection")


class CodexTests(Files):
    def test_limit_last(self):
        s = L.codex_limit(self.write([{"type": "turn_context", "payload": {}}, CODEX_LIMIT]))
        self.assertEqual(datetime.datetime.fromtimestamp(s["reset"]), datetime.datetime(2026, 11, 18, 15, 34))

    def test_later_turn_clears(self):
        self.assertIsNone(L.codex_limit(self.write([CODEX_LIMIT, codex_event("task_started")])))
        user = {"type": "response_item", "payload": {"type": "message", "role": "user", "content": []}}
        self.assertIsNone(L.codex_limit(self.write([CODEX_LIMIT, user])))

    def test_other_error_is_no_limit(self):
        other = codex_event("task_complete", error={"message": "boom", "codex_error_info": "other"})
        self.assertIsNone(L.codex_limit(self.write([CODEX_LIMIT, other])))

    def test_unparsed_reset(self):
        self.assertIsNone(L.codex_reset("You've hit your usage limit."))


class ScreenTests(unittest.TestCase):
    def test_limit_near_bottom(self):
        screen = "\n".join(["work"] * 30 + ["Error: you've hit your usage limit", "", "> "])
        self.assertEqual(L.screen_limit(screen)["kind"], "usage limit")

    def test_limit_high_in_scrollback(self):
        screen = "\n".join(["Error: usage limit reached"] + ["later output"] * 30)
        self.assertIsNone(L.screen_limit(screen))

    def test_generic_api_errors_are_no_limit(self):
        for line in ("no cache, no rate limit, private address", "HTTP 429 Too Many Requests",
                     "Error: quota exceeded for this key", "rate limit exceeded, retrying"):
            self.assertIsNone(L.screen_limit(line), line)


class DecideTests(unittest.TestCase):
    def test_status(self):
        self.assertEqual(L.decide("idle")[0], "send")
        self.assertEqual(L.decide("done")[0], "send")
        self.assertEqual(L.decide("error")[0], "send")
        self.assertEqual(L.decide("working"), ("skip", "already working"))
        self.assertEqual(L.decide("blocked"), ("skip", "waiting on the user"))

    def test_screen_rows_are_never_sent(self):
        self.assertEqual(L.decide("idle", "screen"), ("skip", "unconfirmed (screen)"))
        self.assertEqual(L.decide("blocked", "screen"), ("skip", "waiting on the user"))
        self.assertEqual(L.decide("idle", "transcript")[0], "send")

    def test_summary(self):
        self.assertEqual(L.summary([]), "No session is stopped by a usage limit or a lost connection")
        rows = [{"action": "continued", "why": ""}, {"action": "sent", "why": "status idle"},
                {"action": "skip", "why": "waiting on the user"}, {"action": "skip", "why": "unconfirmed (screen)"},
                {"action": "failed", "why": "no"}]
        self.assertEqual(L.summary(rows), "1 resumed · 1 sent, not working yet · 1 waiting on you · 1 unconfirmed · 1 failed")

    def test_harness(self):
        self.assertEqual(L.harness(term(exe="claude")), "claude")
        self.assertEqual(L.harness(term(exe="codex")), "codex")
        self.assertIsNone(L.harness(term(exe="grok")))  # Grok is no longer a Herdr harness
        self.assertIsNone(L.harness(term(exe="zsh")))
        self.assertIsNone(L.harness({"foreground": {}}))
        app = {"status": {"state": "idle", "app": "claude-code"}}
        self.assertIsNone(L.harness({**app, "foreground": {}}))
        self.assertEqual(L.harness({**app, "foreground": {"argv": ["codex"]}}), "claude")


class CacheTests(Files):
    def test_unchanged_file_is_not_read_again(self):
        path, cache, reads = self.write([prompt("do it"), limit_reply()]), {}, []

        def read(p):
            reads.append(p)
            return L.claude_limit(p)
        first = L.cached(path, read, cache)
        self.assertEqual(L.cached(path, read, cache), first)
        self.assertEqual(len(reads), 1)
        self.assertEqual(cache[path][2]["reset"], 1795629600)

    def test_changed_file_is_read_again(self):
        path, cache = self.write([prompt("do it"), limit_reply()]), {}
        self.assertIsNotNone(L.cached(path, L.claude_limit, cache))
        with open(path, "a") as f:
            f.write(json.dumps(prompt("go on")) + "\n")
        self.assertIsNone(L.cached(path, L.claude_limit, cache))

    def test_no_cache_reads(self):
        path = self.write([prompt("do it"), limit_reply()])
        self.assertEqual(L.cached(path, L.claude_limit, None)["kind"], "5-hour limit")


class ScanAndSend(Files):
    def setUp(self):
        super().setUp()
        self.limited = self.write([prompt("do it"), limit_reply()], "limited.jsonl")
        self.clear = self.write([prompt("do it"), reply("done")], "clear.jsonl")
        self.terms = {"t1": term("t1", "idle"), "t2": term("t2", "working"), "t3": term("t3", "blocked"),
                      "t4": term("t4", "idle"), "t9": term("t9", "idle")}
        self.paths = {"t1": self.limited, "t2": self.limited, "t3": self.limited, "t4": self.clear, "t9": self.limited}
        self.sent, self.messages = [], []
        pid_of = {}
        for i, (addr, g) in enumerate(self.terms.items()):
            g["foreground"]["pid"] = i + 10
            pid_of[i + 10] = addr
        self.patches = [
            patch.object(L.S, "hc_live", lambda: [{"address": a, "name": g["name"]} for a, g in self.terms.items()]),
            patch.object(L.S, "hc_get", lambda a: self.terms.get(a)),
            patch.object(L.S, "claude_session", lambda fg, include_mode=True: {
                "session": f"sid-{pid_of[fg['pid']]}", "transcript": self.paths[pid_of[fg["pid"]]]}),
            patch.object(L.S, "send_submitted", self.fake_send),
            patch.dict(os.environ, {"HC_TERMINAL_ID": "t9"}),
            patch.dict(L.S.CLEAN_ENV, {"HC_TERMINAL_ID": "t9"}),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        super().tearDown()

    def test_sendable_only_reads_no_session_file_of_working_or_blocked_terminals(self):
        reads = []
        real = L.claude_limit
        with patch.object(L, "claude_limit", lambda p: reads.append(p) or real(p)), \
                patch.object(L, "read_screen", lambda a: self.fail("no screen read")):
            self.assertIsNone(L.row_of(self.terms["t2"], {}, sendable_only=True))
            self.assertIsNone(L.row_of(self.terms["t3"], {}, sendable_only=True))
            self.assertEqual(reads, [])
            self.assertEqual(L.row_of(self.terms["t1"], {}, sendable_only=True)["action"], "send")
            self.assertEqual(reads, [self.limited])
            self.paths["t1"] = None  # no session file: a screen guess is never sent, so it is not read
            self.assertIsNone(L.row_of(self.terms["t1"], {}, sendable_only=True))
        # Without the flag the scan still reports them.
        self.assertEqual(L.row_of(self.terms["t2"])["why"], "already working")

    def fake_send(self, addr, msg):
        self.sent.append(addr)
        self.messages.append(msg)
        self.terms[addr]["status"]["state"] = "working"
        return 0, ""

    def test_scan_rows(self):
        rows = {r["address"]: r for r in L.scan()}
        self.assertEqual(sorted(rows), ["t1", "t2", "t3"])
        self.assertEqual(rows["t1"]["action"], "send")
        self.assertEqual(rows["t2"]["why"], "already working")
        self.assertEqual(rows["t3"]["why"], "waiting on the user")

    def test_dry_run_sends_nothing(self):
        with patch("builtins.print"):
            self.assertEqual(L.main(["continue", "--dry-run"]), 0)
        self.assertEqual(self.sent, [])

    def test_continue_sends_only_idle_limited(self):
        with patch("builtins.print"):
            self.assertEqual(L.main(["continue"]), 0)
        self.assertEqual(self.sent, ["t1"])

    def test_recheck_before_send(self):
        row = L.scan(only={"t1"})[0]
        self.paths["t1"] = self.clear
        self.assertEqual(L.send(row)["why"], "no longer stopped")
        self.assertEqual(self.sent, [])

    def test_lost_connection_is_continued_by_the_button_only(self):
        cut = self.write([prompt("do it"), api_error_reply("connection_failed", ENOTFOUND)], "cut.jsonl")
        self.terms.update(t5=term("t5", "error"), t6=term("t6", "working"))
        self.terms["t5"]["foreground"]["pid"], self.terms["t6"]["foreground"]["pid"] = 98, 99
        paths = dict(self.paths, t5=cut, t6=cut)
        pid_of = {g["foreground"]["pid"]: a for a, g in self.terms.items()}
        with patch.object(L.S, "claude_session", lambda fg, include_mode=True: {
                "session": "sid", "transcript": paths[pid_of[fg["pid"]]]}):
            # AUTO RESUME (bin/account-rotate.py): limits only.
            self.assertIsNone(L.detect(self.terms["t5"])[2])
            self.assertIsNone(L.row_of(self.terms["t5"], {}, sendable_only=True))
            rows = {r["address"]: r for r in L.scan(cuts=True)}
            self.assertEqual((rows["t5"]["cause"], rows["t5"]["kind"], rows["t5"]["action"]),
                             ("connection", "lost connection (ENOTFOUND)", "send"))
            self.assertEqual(rows["t6"]["why"], "already working")
            self.assertEqual(rows["t1"]["cause"], "limit")
            with patch("builtins.print"):
                self.assertEqual(L.main(["continue"]), 0)
        self.assertEqual(sorted(zip(self.sent, self.messages)), [("t1", L.MESSAGE), ("t5", L.S.CUT_CONTINUE)])

    def test_terminal_filter(self):
        self.assertEqual([r["address"] for r in L.scan(only={"t2"})], ["t2"])

    def test_unreadable_terminal_does_not_stop_scan(self):
        def get(a):
            if a == "t2":
                raise ValueError("bad")
            return None if a == "t3" else self.terms.get(a)
        with patch.object(L.S, "hc_get", get), patch("sys.stderr"):
            self.assertEqual([r["address"] for r in L.scan()], ["t1"])

    def test_failed_send_exit_code(self):
        with patch.object(L.S, "send_submitted", lambda a, m: (1, "no")), patch("builtins.print"):
            self.assertEqual(L.main(["continue"]), 2)

    def test_hc_down(self):
        with patch.object(L.S, "hc_live", lambda: None), patch("builtins.print"):
            self.assertEqual(L.main(["scan"]), 1)

    def test_notify_once_with_summary(self):
        notes = []
        with patch.object(L.S, "mac_notify", lambda title, msg, group: notes.append(msg)), patch("builtins.print"):
            self.assertEqual(L.main(["continue", "--notify"]), 0)
            self.assertEqual(L.main(["continue", "--notify", "--dry-run"]), 0)
            self.assertEqual(L.main(["scan"]), 0)
        self.assertEqual(notes, ["1 resumed · 1 waiting on you · 1 already working"])

    def test_line_is_the_summary(self):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(L.main(["continue", "--line"]), 0)
        self.assertEqual(out.getvalue(), "1 resumed · 1 waiting on you · 1 already working\n")

    def test_unconfirmed_screen_row_not_sent(self):
        self.terms["t5"] = term("t5", "idle")
        self.terms["t5"]["foreground"]["argv"] = ["codex"]
        with patch.object(L, "harness", lambda g: "codex" if g is self.terms["t5"] else "claude"), \
                patch.object(L.S, "codex_session", lambda fg, title=None: "csid"), \
                patch.object(L.S, "codex_transcript", lambda sid: None), \
                patch.object(L, "read_screen", lambda a: "Error: you've hit your usage limit\n> "), \
                patch("builtins.print"):
            self.assertEqual(L.main(["continue", "--terminal", "t5"]), 0)
            row = L.scan(only={"t5"})[0]
        self.assertEqual((row["source"], row["why"]), ("screen", "unconfirmed (screen)"))
        self.assertEqual(self.sent, [])


def job(state="blocked", detail=LIMIT_TEXT, tempo="active", jid="0e110000"):
    return {"id": jid, "state": state, "detail": detail, "tempo": tempo, "session": "sid-job", "transcript": "x"}


class Parked(ScanAndSend):
    """A Claude session parked as a background job: no status in Herdr (hc keeps a stale one), the job's state rules."""

    def setUp(self):
        super().setUp()
        self.jobs = {}
        session = L.S.claude_session  # the ScanAndSend fake

        def with_job(fg, include_mode=True):
            r = dict(session(fg, include_mode))
            addr = next(a for a, g in self.terms.items() if g["foreground"]["pid"] == fg["pid"])
            r["job"] = self.jobs.get(addr)
            return r
        self.extra = [patch.object(L.S, "claude_session", with_job),
                      patch.object(L.S, "claude_job", lambda pid: self.after),
                      patch.object(L, "JOB_CHECKS", 1), patch.object(L.time, "sleep", lambda s: None)]
        for p in self.extra:
            p.start()
        self.after = None

    def tearDown(self):
        for p in reversed(self.extra):
            p.stop()
        super().tearDown()

    def park(self, **jobs):
        self.jobs = jobs
        for addr in jobs:
            self.terms[addr]["status"]["state"] = "working"  # stale: a parked session reports nothing to Herdr

    def test_job_status(self):
        self.assertEqual(L.job_status(job()), "limited")
        self.assertEqual(L.job_status(job(state="failed")), "limited")
        self.assertEqual(L.job_status(job(detail="Which option?")), "blocked")
        self.assertEqual(L.job_status(job(state="working", tempo="blocked", detail="Pick one")), "blocked")
        self.assertEqual(L.job_status(job(state="working", detail="")), "working")
        self.assertEqual(L.job_status(job(state="done", detail="")), "done")
        self.assertEqual(L.job_status(job(state=None, detail="")), "idle")

    def test_job_cut_counts_as_continued_only_once_working(self):
        cut = self.write([prompt("do it"), api_error_reply("connection_failed", ENOTFOUND)], "cut.jsonl")
        self.paths["t1"] = cut
        self.park(t1=job(state="done", detail=""))
        row = L.scan(only={"t1"}, cuts=True)[0]
        self.assertEqual((row["cause"], row["status"], row["action"]), ("connection", "done", "send"))
        self.after = job(state="done", detail="")
        self.assertEqual(L.send(dict(row))["why"], "job not working yet")
        self.after = job(state="working", detail="continue")
        self.assertEqual(L.send(dict(row))["action"], "continued")
        self.assertEqual(self.messages[-1], L.S.CUT_CONTINUE)

    def test_job_blocked_on_limit_is_sent(self):
        self.park(t1=job(), t2=job(detail="Which option?"), t3=job(state="working", detail=""))
        self.after = job(detail='<hc from="t9">continue</hc>')
        rows = {r["address"]: r for r in L.scan()}
        self.assertEqual((rows["t1"]["status"], rows["t1"]["action"], rows["t1"]["job"]), ("limited", "send", "0e110000"))
        self.assertEqual(rows["t2"]["why"], "waiting on the user")
        self.assertEqual(rows["t3"]["why"], "already working")
        self.assertEqual(L.send(rows["t1"])["action"], "continued")
        self.assertEqual(self.sent, ["t1"])

    def test_job_still_on_limit_after_send(self):
        self.park(t1=job())
        self.after = job()
        row = L.send(L.scan(only={"t1"})[0])
        self.assertEqual((row["action"], row["why"]), ("sent", "job still on the limit"))

    def test_job_already_continued_is_not_sent_again(self):
        # The job holds the continue prompt and its transcript has the prompt after the limit.
        self.park(t1=job(detail="<hc from=\"t35d\">continue</hc>"))
        self.paths["t1"] = self.write([prompt("do it"), limit_reply(), prompt("continue")], "again.jsonl")
        self.assertEqual(L.scan(only={"t1"}), [])
        self.paths["t1"] = self.limited
        self.assertEqual(L.scan(only={"t1"})[0]["why"], "waiting on the user")
        with patch("builtins.print"):
            L.main(["continue"])
        self.assertEqual(self.sent, [])


class ParkedSession(Files):
    """session.claude_session follows a parked job's session, not the stale pid record and live file."""

    def setUp(self):
        super().setUp()
        home = self.dir.name
        old, new = "0a1d0000-0000-4000-8000-00000000000a", "0e110000-0000-4000-8000-00000000000b"
        proj = os.path.join(home, ".claude/projects/-w")
        for d in (proj, os.path.join(home, ".claude/sessions"), os.path.join(home, ".claude/jobs/0e110000"),
                  os.path.join(home, "app/data/agent-effort/live")):
            os.makedirs(d)
        self.old, self.new = os.path.join(proj, f"{old}.jsonl"), os.path.join(proj, f"{new}.jsonl")
        Path(self.old).write_text(json.dumps({"type": "continued-in", "continuedInSessionId": new}) + "\n")
        Path(self.new).write_text(json.dumps(limit_reply()) + "\n")
        self.record = {"pid": 5, "sessionId": old, "cwd": "/w", "parkedJobId": "0e110000"}
        Path(home, ".claude/sessions/5.json").write_text(json.dumps(self.record))
        Path(home, "app/data/agent-effort/live/5.json").write_text(json.dumps(
            {"session_id": old, "cwd": "/w", "transcript": self.old, "model": "claude-old", "effort": "low"}))
        self.state = {"state": "blocked", "detail": LIMIT_TEXT, "tempo": "active", "sessionId": new,
                      "linkScanPath": self.new, "cwd": "/w",
                      "respawnFlags": ["--effort", "high", "--model", "claude-opus-5-5", "--permission-mode", "plan"]}
        Path(home, ".claude/jobs/0e110000/state.json").write_text(json.dumps(self.state))
        self.fg = {"pid": 5, "cwd": "/w", "argv": ["claude", "--resume", old]}
        self.patches = [patch.object(L.S, "HOME", home), patch.object(L.S, "APP_HOME", os.path.join(home, "app")),
                        patch.object(L.S, "proc_info", lambda pid: (0, {}))]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        super().tearDown()

    def test_follows_job_session(self):
        s = L.S.claude_session(self.fg, include_mode=False)
        self.assertEqual((s["session"], s["transcript"]), ("0e110000-0000-4000-8000-00000000000b", self.new))
        self.assertEqual((s["model"], s["effort"], s["job"]["id"]), ("claude-opus-5-5", "high", "0e110000"))
        self.assertIsNotNone(L.claude_limit(s["transcript"]))

    def test_not_parked_keeps_pid_record(self):
        del self.record["parkedJobId"]
        Path(self.dir.name, ".claude/sessions/5.json").write_text(json.dumps(self.record))
        s = L.S.claude_session(self.fg, include_mode=False)
        self.assertEqual((s["session"], s["transcript"], s["job"]), ("0a1d0000-0000-4000-8000-00000000000a", self.old, None))

    def test_job_without_transcript_is_ignored(self):
        os.remove(self.new)
        s = L.S.claude_session(self.fg, include_mode=False)
        self.assertEqual((s["session"], s["job"]), ("0a1d0000-0000-4000-8000-00000000000a", None))

    def test_bad_job_id_is_ignored(self):
        self.record["parkedJobId"] = "../x"
        Path(self.dir.name, ".claude/sessions/5.json").write_text(json.dumps(self.record))
        self.assertIsNone(L.S.claude_job(5))


if __name__ == "__main__":
    unittest.main()
