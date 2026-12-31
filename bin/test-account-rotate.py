#!/usr/bin/env python3
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location("account_rotate", Path(__file__).with_name("account-rotate.py"))
R = importlib.util.module_from_spec(spec)
spec.loader.exec_module(R)
R.S.HC = R.S.HERDR_APP = "/nonexistent"

NOW = 1_800_000_000_000
M, H, D = R.MINUTE, 60 * R.MINUTE, 24 * 60 * R.MINUTE
FAMS = {"opus", "sonnet", "haiku"}


def windows(five=10, week=10, five_reset=3 * H, week_reset=3 * D, extra=None, model=None):
    out = [R.win("five_hour", "5h", five, NOW + five_reset if five_reset else None, 300),
           R.win("seven_day", "Weekly", week, NOW + week_reset if week_reset else None, 10080)]
    if model:
        out.append(R.win("seven_day_" + model[0], "Weekly · " + model[0], model[1], NOW + week_reset, 10080))
    if extra is not None:
        out.append(R.win("monthly_spend", "Monthly spend", extra, None, None))
    return out


def acct(aid, live=False, pending=False, off=False):
    return {"id": aid, "label": aid.upper(), "live": live, "pending": pending, "readDir": None if live else f"/x/{aid}",
            **({"deactivated": True} if off else {})}


def views(spec, ps=None, now=NOW, off=()):
    """spec: {id: (live, windows or None)}; off: the deactivated ones."""
    ps = ps if ps is not None else {}
    ps.setdefault("readings", {})
    for aid, (live, ws) in spec.items():
        if ws is not None:
            ps["readings"][aid] = {"windows": ws, "checkedAt": now - M}
    return [R.view("claude", acct(aid, live, off=aid in off), ps, now, FAMS) for aid, (live, _) in spec.items()]


class States(unittest.TestCase):
    def test_states_and_exclusions(self):
        vs = views({"a": (True, windows(98.9, 98.9)), "b": (False, windows(99, 10)), "c": (False, windows(10, 99)),
                       "d": (False, windows(10, 100)), "e": (False, None)})
        self.assertEqual([v["state"] for v in vs], ["free", "limit", "limit", "limit", None])
        self.assertEqual([v["hard"] for v in vs], [False, False, False, True, False])
        self.assertEqual(vs[4]["why"], "not read yet")
        self.assertTrue(R.HOT_LONG < R.HOT_SHORT < R.LIMIT < R.HARD)

    def test_stale_reading_and_pending_login_are_excluded(self):
        ps = {"readings": {"a": {"windows": windows(), "checkedAt": NOW - R.STALE - M}}}
        self.assertTrue(R.view("claude", acct("a"), ps, NOW, FAMS)["why"].startswith("reading too old"))
        self.assertEqual(R.view("claude", acct("a", pending=True), ps, NOW, FAMS)["why"], "sign-in pending")

    def test_window_past_its_reset_counts_empty(self):
        vs = views({"a": (True, windows(100, 10, five_reset=-M)), "b": (False, windows(10, 100, week_reset=-M))})
        self.assertEqual([(v["state"], v["raw"]) for v in vs], [("free", 10), ("free", 10)])
        self.assertIsNone(vs[1]["longReset"])

    def test_model_windows_gate_only_for_families_in_use(self):
        ps = {"readings": {"a": {"windows": windows(10, 10, model=("opus", 99)), "checkedAt": NOW}}}
        self.assertEqual(R.view("claude", acct("a"), ps, NOW, {"opus"})["state"], "limit")
        self.assertEqual(R.view("claude", acct("a"), ps, NOW, {"sonnet"})["state"], "free")

    def test_monthly_spend_marks_extra_usage_but_does_not_gate(self):
        vs = views({"a": (True, windows(10, 10, extra=99))})
        self.assertTrue(vs[0]["extra"])
        self.assertEqual(vs[0]["state"], "free")

    def test_a_monthly_limit_gates_but_never_sets_the_order(self):
        def codex(monthly, week_reset=3 * D):
            ws = [R.win("primary", "5h", 5, NOW + H, 300), R.win("secondary", "Weekly", 5, week_reset and NOW + week_reset, 10080),
                  R.win("individual", "Monthly credit limit", monthly, NOW + D, 43200)]
            return R.view("codex", acct("a"), {"readings": {"a": {"windows": ws, "checkedAt": NOW}}}, NOW, FAMS)
        self.assertEqual((codex(20)["state"], codex(20)["longReset"]), ("free", NOW + 3 * D))
        self.assertIsNone(codex(20, week_reset=None)["longReset"])
        self.assertEqual(codex(99)["state"], "limit")
        only = [R.win("primary", "Monthly", 5, NOW + D, 43200)]  # a plan with no weekly window comes last
        v = R.view("codex", acct("a"), {"readings": {"a": {"windows": only, "checkedAt": NOW}}}, NOW, FAMS)
        self.assertEqual((v["state"], v["longReset"]), ("free", None))

    def test_a_window_that_has_not_started_has_no_reset(self):
        def reset(used, at, mins=10080):
            ws = [R.win("secondary", "Weekly", used, at, mins)]
            return R.view("codex", acct("a"), {"readings": {"a": {"windows": ws, "checkedAt": NOW - 9 * M}}}, NOW, FAMS)["longReset"]
        self.assertIsNone(reset(0, NOW - 9 * M + 7 * D))  # unused: the reading's time plus 7 days, moving with it
        self.assertEqual(reset(1, NOW - 9 * M + 7 * D), NOW - 9 * M + 7 * D)
        self.assertEqual(reset(0, NOW + 6 * D), NOW + 6 * D)


class Decide(unittest.TestCase):
    def decide(self, spec, ps=None, off=()):
        return R.decide(views(spec, ps, off=off))

    def test_a_deactivated_account_is_never_picked(self):
        spec = {"a": (True, windows(week_reset=5 * D)), "b": (False, windows(week_reset=D)),
                "c": (False, windows(week_reset=2 * D))}
        self.assertEqual(self.decide(spec)["to"], "b")
        self.assertEqual(self.decide(spec, off="b")["to"], "c")
        self.assertEqual(self.decide(spec, off="bc")["action"], "stay")
        self.assertEqual(self.decide({**spec, "a": (True, windows(99, 5))}, off="bc")["action"], "alert")

    def test_a_live_deactivated_account_is_left_for_any_free_one(self):
        for ws in (windows(week_reset=D), windows(99, 5), None):
            d = self.decide({"a": (True, ws), "b": (False, windows(week_reset=5 * D))}, off="a")
            self.assertEqual((d["action"], d["to"], d["kind"], d["reason"]), ("switch", "b", "deactivated", "A is deactivated"))
        full = (False, windows(100, 5))
        for ws in (windows(), None):
            d = self.decide({"a": (True, ws), "b": full}, off="a")
            self.assertEqual((d["action"], d["reason"]), ("wait", "A is deactivated, no free account"))
        d = self.decide({"a": (True, windows(100, 5, extra=0)), "b": full}, off="a")
        self.assertEqual((d["action"], d["stop"]), ("alert", True))

    def test_soonest_weekly_reset_wins_whatever_the_use(self):
        d = self.decide({"a": (True, windows(90, 98, week_reset=D)), "b": (False, windows(0, 0, week_reset=5 * D))})
        self.assertEqual(d["action"], "stay")
        d = self.decide({"a": (True, windows(0, 0, week_reset=5 * D)), "b": (False, windows(90, 98, week_reset=D)),
                         "c": (False, windows(0, 0, week_reset=2 * D))})
        self.assertEqual((d["action"], d["to"], d["kind"]), ("switch", "b", "preferred"))
        self.assertEqual(d["reason"], "B's weekly window ends first")

    def test_leaves_at_99_of_either_window_for_the_next_soonest_free_one(self):
        others = {"b": (False, windows(10, 60, week_reset=5 * D)), "c": (False, windows(10, 50, week_reset=2 * D)),
                  "d": (False, windows(99, 5, week_reset=30 * H)), "e": (False, windows(5, 99, week_reset=30 * H)),
                  "f": (False, None)}
        for five, week, reason in ((99, 20, "A 5h 99%"), (20, 99, "A weekly 99%")):
            d = self.decide({"a": (True, windows(five, week, week_reset=D)), **others})
            self.assertEqual((d["action"], d["to"], d["kind"], d["reason"]), ("switch", "c", "limit", reason))
        self.assertEqual(self.decide({"a": (True, windows(98.9, 98.9, week_reset=D)), **others})["action"], "stay")

    def test_returns_once_the_5h_window_clears(self):
        live = (True, windows(40, 40, week_reset=5 * D))
        spec = {"a": (False, windows(99, 40, five_reset=M, week_reset=D)), "b": live}
        self.assertEqual(self.decide(spec)["action"], "stay")
        spec["a"] = (False, windows(99, 40, five_reset=-M, week_reset=D))  # the same reading, its reset time passed
        d = self.decide(spec)
        self.assertEqual((d["action"], d["to"], d["kind"]), ("switch", "a", "preferred"))

    def test_equal_resets_keep_the_live_account_else_the_lowest_weekly(self):
        near = 3 * D - R.SAME_RESET
        self.assertEqual(self.decide({"a": (True, windows(50, 50)), "b": (False, windows(0, 0, week_reset=near))})["action"],
                         "stay")
        self.assertEqual(self.decide({"a": (True, windows(50, 50)), "b": (False, windows(0, 0, week_reset=near - M))})["to"],
                         "b")
        d = self.decide({"a": (True, windows(99, 20)), "b": (False, windows(10, 60, week_reset=near)),
                         "c": (False, windows(10, 30))})
        self.assertEqual(d["to"], "c")

    def test_an_account_with_no_weekly_reset_comes_last(self):
        none, some = windows(0, 0, week_reset=None), windows(50, 50, week_reset=6 * D)
        self.assertEqual(self.decide({"a": (True, none), "b": (False, some)})["to"], "b")
        self.assertEqual(self.decide({"a": (True, some), "b": (False, none)})["action"], "stay")
        self.assertEqual(self.decide({"a": (True, windows(99, 5)), "b": (False, none)})["to"], "b")
        self.assertEqual(self.decide({"a": (True, none), "b": (False, none)})["action"], "stay")

    def test_no_free_account_alerts_and_stops_only_at_the_hard_limit_on_extra_usage(self):
        full = (False, windows(100, 20))
        for live, stop in ((windows(100, 20, extra=0), True), (windows(99, 20, extra=0), False), (windows(100, 20), False)):
            d = self.decide({"a": (True, live), "b": full})
            self.assertEqual((d["action"], d["stop"]), ("alert", stop))

    def test_unread_live_account_waits_unless_its_known_reset_is_later(self):
        def d(week_reset, other=2 * D, old=R.STALE + M):
            ps = {"readings": {"a": {"windows": windows(10, 10, week_reset=week_reset), "checkedAt": NOW - old}}}
            return self.decide({"a": (True, None), "b": (False, windows(week_reset=other))}, ps)
        self.assertEqual(self.decide({"a": (True, None), "b": (False, windows())})["action"], "wait")
        self.assertEqual({k: d(5 * D)[k] for k in ("action", "to", "kind")}, {"action": "switch", "to": "b", "kind": "preferred"})
        self.assertEqual(d(D)["action"], "wait")  # it is the soonest
        self.assertEqual(d(2 * D + R.SAME_RESET)["action"], "wait")
        self.assertEqual(d(-D, old=13 * D)["action"], "wait")  # its week is over: the next reset is not known
        self.assertEqual(d(None)["action"], "wait")
        self.assertEqual(d(5 * D, other=None)["action"], "wait")


class Probes(unittest.TestCase):
    def test_probe_cadence(self):
        accts = [acct("a", live=True), acct("b")]
        ps = {"readings": {"a": {"checkedAt": NOW - 2 * M}, "b": {"checkedAt": NOW - 2 * M}}}
        ids = lambda hot: [a["id"] for a in R.probe_targets(accts, ps, NOW, hot)]
        self.assertEqual(ids({}), [])
        self.assertEqual(ids({"a": R.HOT_GAP["short"]}), ["a"])
        self.assertEqual(ids({"a": R.HOT_GAP["long"], "b": R.HOT_GAP["pending"]}), ["b"])
        ps["readings"]["b"] = {"checkedAt": NOW - R.PARKED_GAP - M}
        self.assertEqual(ids({}), ["b"])
        ps["readings"]["b"]["nextAt"] = NOW + M
        self.assertEqual(ids({}), [])

    def snapshot_cfg(self, now, account="u1", owner="u1", age=30_000):
        return {"account": account, "cache": {"fetchedAtMs": now - age, "accountUuid": owner, "utilization": {
            "five_hour": {"utilization": 2, "resets_at": "2026-12-12T00:50:00Z"},
            "seven_day": {"utilization": 87, "resets_at": "2026-12-13T01:00:00Z"},
            "extra_usage": {"is_enabled": False}, "spend": {"enabled": False, "limit": None},
            "limits": [{"kind": "session", "percent": 2},
                       {"kind": "weekly_scoped", "percent": 5, "resets_at": "2026-12-13T01:00:00Z",
                        "scope": {"model": {"display_name": "Fable"}}}]}}}

    def test_claude_snapshot_maps_like_the_mod(self):
        now = R.now_ms()
        got = R.claude_snapshot_windows(self.snapshot_cfg(now), now)
        self.assertEqual([(w["id"], w["used"]) for w in got], [("five_hour", 2), ("seven_day", 87), ("seven_day_fable", 5)])
        self.assertEqual(got.at, now - 30_000)
        self.assertIsNone(R.claude_snapshot_windows(self.snapshot_cfg(now, owner="u2"), now))
        self.assertIsNone(R.claude_snapshot_windows(self.snapshot_cfg(now, age=11 * M), now))
        self.assertIsNone(R.claude_snapshot_windows(self.snapshot_cfg(now, account=None), now))
        self.assertIsNone(R.claude_snapshot_windows({}, now))

    def probe_with(self, usage, cfg):
        line = json.dumps({"type": "control_response", "response": {"subtype": "success", "request_id": "usage",
                                                                     "response": usage}}, separators=(",", ":"))
        with patch.object(R, "run", lambda *a, **k: (0, line, "")), patch.object(R, "claude_config", lambda folder=None: cfg):
            return R.probe_claude()

    def test_claude_probe_reads_claude_codes_snapshot_when_it_answers_without_limits(self):
        now = R.now_ms()
        no_limits = {"rate_limits_available": True, "rate_limits": None}
        got = self.probe_with(no_limits, self.snapshot_cfg(now))
        self.assertEqual([w["used"] for w in got], [2, 87, 5])
        self.assertEqual(got.at, now - 30_000)
        with self.assertRaisesRegex(RuntimeError, "without its limits"):
            self.probe_with(no_limits, self.snapshot_cfg(now, owner="u2"))
        self.assertIsNone(self.probe_with({"rate_limits_available": False}, None))

    def test_probe_all_keeps_the_reading_on_a_no_limits_answer_and_dates_snapshots(self):
        now = R.now_ms()
        ps = {"readings": {"a": {"windows": [{"id": "five_hour", "used": 40}], "checkedAt": now - 5 * M}}}
        boom = lambda folder=None: (_ for _ in ()).throw(RuntimeError("Claude answered without its limits"))
        with patch.dict(R.PROBES, {"claude": boom}):
            R.probe_all("claude", [acct("a", live=True)], ps)
        self.assertEqual(ps["readings"]["a"]["windows"], [{"id": "five_hour", "used": 40}])
        self.assertEqual(ps["readings"]["a"]["failures"], 1)
        ps["readings"]["a"].update(failures=0, nextAt=0)
        nolimits = lambda folder=None: (_ for _ in ()).throw(R.NoLimits("Claude answered without its limits"))
        with patch.dict(R.PROBES, {"claude": nolimits}):
            R.probe_all("claude", [acct("a", live=True)], ps)
        r = ps["readings"]["a"]
        self.assertEqual((r["windows"], r["failures"], r["nextAt"]), ([{"id": "five_hour", "used": 40}], 0, 0))
        self.assertIn("without its limits", r["error"])
        self.assertEqual(R.probe_targets([acct("a", live=True)], ps, now + M, {}), [])  # not every round
        snap = R.claude_snapshot_windows(self.snapshot_cfg(now, age=2 * M), now)
        with patch.dict(R.PROBES, {"claude": lambda folder=None: snap}):
            R.probe_all("claude", [acct("a", live=True)], ps)
        self.assertEqual(ps["readings"]["a"]["checkedAt"], now - 2 * M)
        self.assertEqual([w["used"] for w in ps["readings"]["a"]["windows"]], [2, 87, 5])
        self.assertIs(type(ps["readings"]["a"]["windows"]), list)
        older = R.claude_snapshot_windows(self.snapshot_cfg(now, age=8 * M), now)
        with patch.dict(R.PROBES, {"claude": lambda folder=None: older}):
            R.probe_all("claude", [acct("a", live=True)], ps)
        self.assertEqual(ps["readings"]["a"]["checkedAt"], now - 2 * M)  # an older snapshot keeps the newer reading
        self.assertEqual(ps["readings"]["a"]["failures"], 0)
        # Dated 8 min back but probed now: not probed again before SNAP_FRESH.
        ps["readings"]["a"]["checkedAt"] = now - 8 * M
        self.assertEqual(R.probe_targets([acct("a", live=True)], ps, now + M, {}), [])
        self.assertEqual([a["id"] for a in R.probe_targets([acct("a", live=True)], ps, now + R.SNAP_FRESH + M, {})], ["a"])


class Snapshot(unittest.TestCase):
    def test_readings_count_for_the_account_they_name(self):
        snap = {"readings": {"claude": {"windows": [], "checkedAt": 6, "account": "b"},
                             "claude@a": {"windows": [], "checkedAt": 5, "account": "a"},
                             "codex": {"windows": [], "checkedAt": 7, "account": "a"},
                             "claude@zz": {"windows": [], "checkedAt": 8, "account": "zz"},
                             "claude@c": {"windows": [], "checkedAt": 8, "account": "a"}}}
        got = R.from_snapshot("claude", snap, [acct("a"), acct("b", live=True)])
        self.assertEqual(sorted(got), ["a", "b"])
        # A live read the mod tagged with the account before a switch does not count.
        stale = {"readings": {"claude": {"windows": [], "checkedAt": 9, "account": "a"}}}
        self.assertEqual(R.from_snapshot("claude", stale, [acct("a"), acct("b", live=True)]), {})
        ps = {"readings": {"a": {"windows": [], "checkedAt": 9}}}
        R.merge(ps, got)
        self.assertEqual(ps["readings"]["a"]["checkedAt"], 9)  # newer reading kept
        self.assertEqual(ps["readings"]["b"]["checkedAt"], 6)

    def test_claude_reply_parses_like_the_mod(self):
        ws = R.claude_windows({"rate_limits_available": True, "rate_limits": {
            "five_hour": {"utilization": 12.5, "resets_at": "2026-11-27T20:00:00.123456789Z"},
            "seven_day": {"utilization": 40, "resets_at": "2026-11-30T00:00:00Z"},
            "model_scoped": [{"display_name": "Opus", "utilization": 70, "resets_at": "2026-11-30T00:00:00Z"}],
            "extra_usage": {"is_enabled": True, "used_credits": 5, "monthly_limit": 50}}})
        self.assertEqual([w["id"] for w in ws], ["five_hour", "seven_day", "seven_day_opus", "monthly_spend"])
        self.assertEqual(ws[3]["used"], 10)
        self.assertTrue(ws[0]["resetsAt"])
        self.assertIsNone(R.claude_windows({"rate_limits_available": False}))

    def test_codex_reply(self):
        ws = R.codex_windows({"limitId": "codex", "planType": "pro", "primary": {"usedPercent": 30, "resetsAt": 100},
                              "secondary": {"usedPercent": 5, "windowDurationMins": 10080}})
        self.assertEqual([(w["id"], w["mins"], w["resetsAt"]) for w in ws], [("primary", 300, 100000),
                                                                            ("secondary", 10080, None)])


def term(addr, status, exe="claude"):
    return {"address": addr, "state": "live", "status": {"state": status, "app": "claude-code"},
            "foreground": {"argv": [exe], "pid": 4}}


class Dates(unittest.TestCase):
    def test_iso_forms(self):
        base = R.iso_ms("2026-11-27T20:00:00Z")
        for form in ("2026-11-27T20:00:00.5Z", "2026-11-27T20:00:00.12345+00:00", "2026-11-27T20:00:00+0000",
                     "2026-11-27T20:00:00.123456789Z"):
            self.assertTrue(base <= R.iso_ms(form) < base + 1000, form)
        self.assertIsNone(R.iso_ms("soon"))


class Migrate(unittest.TestCase):
    def setUp(self):
        self.terms = {"t1": term("t1", "idle"), "t2": term("t2", "working"), "t3": term("t3", "blocked"),
                      "t4": term("t4", "idle")}
        self.limited = {"t4"}
        self.refused = set()
        self.calls = []
        self.moves = True  # the "Answer account-move dialogs" switch (ACCOUNT FEATURES)
        self.patches = [
            patch.object(R.F, "on", lambda h, f, path=None: f == "approveMoves" and self.moves),
            patch.object(R, "harness_terminals", lambda p: list(self.terms.items())),
            patch.object(R, "limited", lambda g: g["address"] in self.limited),
            patch.object(R, "refused", lambda a: a in self.refused),
            patch.object(R, "run", lambda args, **kw: self.calls.append(("run", args[-1])) or (0, "{}", "")),
            patch.object(R, "in_transfer", lambda a: False),
            patch.object(R.S, "relaunch", lambda a, **kw: self.calls.append(("relaunch", a, kw)) or (True, "ok", True)),
            patch.object(R.S, "send_submitted", lambda a, m: self.calls.append(("send", a, m)) or (0, "")),
            patch.object(R, "log", lambda e: None),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()

    def pending(self, at=NOW - M, **kw):
        return {"pending": {"from": "a", "to": "b", "at": at, "terminals": list(self.terms), "done": {},
                            **kw}}

    def old(self, state="limit", raw=80, spend=0.0, at=NOW):
        return [{"id": "a", "state": state, "raw": raw, "spend": spend, "checkedAt": at}]

    def test_claude_follows_the_switch_only_limited_agents_continue(self):
        ps = self.pending()
        rows = R.migrate("claude", ps, self.old(), {}, NOW, False)
        self.assertEqual(self.calls, [("send", "t4", R.LIMIT_MESSAGE)])
        self.assertEqual([r["terminal"] for r in rows], ["t3", "t4"])
        self.assertIn("pending", ps)
        R.migrate("claude", ps, self.old(), {}, NOW + R.FOLLOW_DONE, False)
        self.assertNotIn("pending", ps)

    def test_claude_refused_message_approves_the_move_and_continues(self):
        self.refused = {"t1", "t2", "t3"}  # working and blocked terminals are never sent anything
        ps = self.pending()
        rows = R.migrate("claude", ps, self.old(), {}, NOW, False)
        self.assertEqual(self.calls, [("run", "approve-moves"), ("send", "t1", R.ACCOUNT_MESSAGE),
                                      ("send", "t4", R.LIMIT_MESSAGE)])
        self.assertEqual(ps["pending"]["done"], {"t1": "continued", "t4": "continued"})
        self.assertEqual({r["terminal"]: r["why"] for r in rows if r["terminal"] == "t1"}, {"t1": "account"})
        self.calls.clear()
        R.migrate("claude", ps, self.old(), {}, NOW, False)
        self.assertEqual(self.calls, [], "a terminal is told once")
        self.calls.clear()
        R.migrate("codex", self.pending(), self.old("free", 50), {}, NOW, True)
        self.assertFalse([c for c in self.calls if c[0] == "run"], "only Claude sessions are tied to an account")

    def test_claude_refused_message_waits_while_account_moves_are_off(self):
        self.refused = {"t1"}
        self.moves = False
        ps = self.pending()
        rows = R.migrate("claude", ps, self.old(), {}, NOW, False)
        self.assertEqual(self.calls, [("send", "t4", R.LIMIT_MESSAGE)], "no approve-moves, no account message")
        self.assertNotIn("t1", ps["pending"]["done"])
        self.assertEqual([r for r in rows if r["terminal"] == "t1"], [{"terminal": "t1", "action": "wait", "why": "account moves off"}])

    def test_claude_escalates_when_the_old_account_keeps_rising(self):
        # (use, extra usage) in the first settled reading and at FOLLOW_GRACE; a move at 99 can only see 100.
        for base, later, want in (((99, 0), (100, 0), True), ((80, 0), (83, 0), True), ((100, 5), (100, 6), True),
                                  ((80, 0), (82, 0), False), ((99, 0), (99, 0), False), ((100, 5), (100, 5), False)):
            self.calls.clear()
            at = NOW - R.FOLLOW_GRACE
            ps = self.pending(at=at)
            R.migrate("claude", ps, self.old("limit", 50, at=at + M), {}, at + M, False)  # not settled yet
            self.assertNotIn("base", ps["pending"])
            R.migrate("claude", ps, self.old("limit", *base, at=at + 2 * M), {}, at + 2 * M, False)
            self.assertNotIn("escalated", ps["pending"])
            R.migrate("claude", ps, self.old("limit", *later), {}, NOW, False)
            self.assertEqual(ps["pending"].get("escalated", False), want, (base, later))
            # t4, stopped by the limit, was told to continue in the first round.
            self.assertEqual(sorted(c[1] for c in self.calls if c[0] == "relaunch"), ["t1", "t2"] if want else [])

    def test_a_switch_back_keeps_each_agents_own_account(self):
        def at(addr, pid):
            return addr, {**term(addr, "working"), "foreground": {"argv": ["codex"], "pid": pid}}
        # a -> b before: t1 was relaunched, t2 waits or was skipped (the same process), t5 was resumed by hand (on b).
        known = {t: {"on": "a", "pid": n} for t, n in (("t1", 1), ("t2", 2), ("t5", 5), ("t9", 9))}
        now = [at("t1", 11), at("t2", 2), at("t4", 4), at("t5", 15)]
        on = lambda got: {a: o["on"] for a, o in got.items()}
        got = R.origins("codex", known, "b", False, now)
        self.assertEqual(on(got), {"t1": "b", "t2": "a", "t4": "b", "t5": "b"})
        # b -> c: only the turn on a, which is at its limit, is stopped.
        self.terms = dict(now)
        ps = {"origins": got, "pending": {"from": "b", "to": "c", "at": NOW, "terminals": list(got), "done": {}}}
        vs = self.old("limit") + [{"id": "b", "state": "free", "raw": 5, "spend": 0.0, "checkedAt": NOW}]
        R.migrate("codex", ps, vs, {}, NOW, False)
        self.assertEqual([c[1] for c in self.calls if c[0] == "relaunch"], ["t2"])
        # Claude agents follow the login, and an older version kept no accounts: all run on the one being left.
        self.assertEqual(set(on(R.origins("claude", known, "b", False, now)).values()), {"b"})
        self.assertEqual(set(on(R.origins("codex", None, "b", False, now)).values()), {"b"})

    def test_an_unread_old_account_keeps_the_urgency_it_had(self):
        for state, stopped in (("free", []), ("limit", ["t2"])):
            self.calls.clear()
            ps = self.pending()
            ps["pending"]["terminals"] = ["t2"]
            with patch.object(R.S, "relaunch", lambda a, **kw: (False, "a draft is in its input box", False)):
                R.migrate("codex", ps, self.old(state), {}, NOW, False)
            R.migrate("codex", ps, self.old(None), {}, NOW, False)
            self.assertEqual([c[1] for c in self.calls if c[0] == "relaunch"], stopped)

    def test_an_open_move_skips_agents_whose_account_is_live_again(self):
        ps = self.pending()
        ps["pending"]["terminals"] = ["t1", "t2", "t3"]  # idle, working, blocked
        ps["origins"] = {t: {"on": "a", "pid": 4, "urgent": True} for t in ("t1", "t2", "t3")}
        R.migrate("codex", ps, [{**self.old("free")[0], "live": True}], {}, NOW, False)
        self.assertEqual([c for c in self.calls if c[0] == "relaunch"], [])
        self.assertNotIn("pending", ps)

    def test_a_limited_agent_whose_account_is_live_again_continues_in_place(self):
        # t4 stopped on a's limit and never left a; it waits while a is not free, a draft is there or the send fails.
        def move(state, draft="", code=0, dry=False):
            self.calls.clear()
            ps = self.pending()
            ps["pending"]["terminals"] = ["t4"]
            ps["origins"] = {"t4": {"on": "a", "pid": 4, "urgent": True}}
            with patch.object(R.S, "typed_draft", lambda a, h: draft), \
                    patch.object(R.S, "send_submitted", lambda a, m: self.calls.append(("send", a, m)) or (code, "")):
                rows = R.migrate("codex", ps, [{**self.old(state)[0], "live": True}], {}, NOW, dry)
            return self.calls[:], rows[0]["action"], "pending" in ps
        self.assertEqual(move("free"), ([("send", "t4", R.FREE_MESSAGE)], "continued", False))
        self.assertEqual(move("free", dry=True), ([], "would continue", True))
        self.assertEqual(move("free", code=1), ([("send", "t4", R.FREE_MESSAGE)], "wait", True))
        for state, draft in (("limit", ""), (None, ""), ("free", "half a message")):
            self.assertEqual(move(state, draft), ([], "wait", True))
        with patch.object(R, "resume_enabled", lambda p: True):  # left to auto resume: the move ends, nothing is sent
            ps = {**self.pending(), "origins": {"t4": {"on": "a", "pid": 4, "urgent": True}}}
            ps["pending"]["terminals"] = ["t4"]
            self.calls.clear()
            self.assertEqual(R.migrate("codex", ps, [{**self.old(None)[0], "live": True}], {}, NOW, False), [])
            self.assertEqual((self.calls, "pending" in ps), ([], False))

    def test_leaving_an_unread_account_never_stops_a_turn(self):
        for urgent, stopped in ((False, []), (True, ["t2"])):
            self.calls.clear()
            ps = self.pending()
            ps["pending"]["terminals"] = ["t2"]
            ps["origins"] = R.origins("codex", None, "a", urgent, [("t2", self.terms["t2"])])
            R.migrate("codex", ps, self.old(None), {}, NOW, False)
            self.assertEqual([c[1] for c in self.calls if c[0] == "relaunch"], stopped)

    def test_relaunch_mode_waits_for_working_turns_unless_urgent(self):
        ps = self.pending()
        R.migrate("codex", ps, self.old("free", 50), {}, NOW, False)
        self.assertEqual(sorted(c[1] for c in self.calls), ["t1", "t4"])
        self.assertEqual([c[2]["message"] for c in self.calls if c[1] == "t4"], [R.LIMIT_MESSAGE])
        self.calls.clear()
        state = {}
        R.migrate("codex", self.pending(), self.old("limit"), state, NOW, False)
        t2 = [c for c in self.calls if c[1] == "t2"][0][2]
        self.assertEqual((t2["interrupt"], t2["message"]), (True, R.MOVED_MESSAGE))
        self.assertIn("t1", state["relaunched"])

    def test_a_relaunch_that_stopped_the_agent_notifies_and_an_unresumable_one_is_skipped(self):
        notes = []
        results = {"t1": (False, "resume it by hand in t1: herdr-claude --resume x", True),
                   "t4": (False, "no Codex session file found", False)}
        with patch.object(R.S, "relaunch", lambda a, **kw: results.get(a, (False, "turn running", False))), \
                patch.object(R, "notify", lambda t, m: notes.append(m)):
            ps = self.pending()
            rows = R.migrate("codex", ps, self.old("free", 50), {}, NOW, False)
        self.assertEqual(notes, ["resume it by hand in t1: herdr-claude --resume x"])
        self.assertEqual({r["terminal"]: r["action"] for r in rows}, {"t1": "failed", "t2": "wait", "t3": "wait",
                                                                       "t4": "skipped"})
        self.assertEqual(ps["pending"]["done"], {"t1": "failed", "t4": "skipped"})

    def test_an_agent_with_no_shell_is_left_running_its_charging_turn_stopped_and_the_user_told(self):
        notes, sh = [], []
        with patch.object(R.S, "relaunch", lambda a, **kw: (False, R.S.NO_SHELL, False)), \
                patch.object(R.S, "sh", lambda args, timeout=30: sh.append(args) or (0, "", "")), \
                patch.object(R, "notify", lambda t, m, group="herdr-rotation": notes.append((m, group))):
            ps = self.pending()
            rows = R.migrate("codex", ps, self.old("limit"), {}, NOW, False)
        self.assertEqual(sorted(g for _, g in notes), ["herdr-rotation-t1", "herdr-rotation-t2", "herdr-rotation-t4"])
        notes = [m for m, _ in notes]
        self.assertEqual([a[2] for a in sh if a[1] == "interrupt"], ["t2"], "only the working turn is stopped")
        self.assertEqual(len(notes), 3)
        self.assertTrue(all("resume it by hand" in m for m in notes))
        self.assertEqual(ps["pending"]["done"], {"t1": "skipped", "t2": "skipped", "t4": "skipped"})
        self.assertEqual({r["terminal"]: r["action"] for r in rows if r["terminal"] != "t3"},
                         {"t1": "skipped", "t2": "skipped", "t4": "skipped"})

    def test_blocked_and_recent_relaunches_wait_dry_run_does_nothing(self):
        state = {"relaunched": {"t1": [9e18]}}
        rows = R.migrate("codex", self.pending(), self.old(), state, NOW, True)
        self.assertEqual(self.calls, [])
        by = {r["terminal"]: r["action"] for r in rows}
        self.assertEqual((by["t1"], by["t3"]), ("wait", "wait"))
        self.assertTrue(by["t2"].startswith("would"))


class Relaunch(unittest.TestCase):
    def test_input_draft(self):
        self.assertEqual(R.S.input_draft("❯ old prompt\nwork\n❯ half typed\n  ⏵⏵ auto", "claude"), "half typed")
        self.assertEqual(R.S.input_draft("❯ \n", "claude"), "")
        self.assertEqual(R.S.input_draft("› Ask Codex to do anything", "codex"), "")
        self.assertEqual(R.S.input_draft("> anything", "other"), "")

    # First paints of `hc attach --observe` (styled_screen): the input box row, then the cursor.
    PAINT = (b"\x1b[?1004h\x1b[H\x1b[2J\x1b[H\x1b[0mwork\r\n\x1b[0m\x1b[38;2;136;136;136m\xe2\x94\x80\xe2\x94\x80\x1b[0m\r\n"
             b"\xe2\x9d\xaf\xc2\xa0%s\r\n\x1b[0m\x1b[38;2;136;136;136m\xe2\x94\x80\xe2\x94\x80\x1b[0m\r\n"
             b"  \x1b[38;2;255;193;7m\xe2\x8f\xb5\xe2\x8f\xb5 auto mode on\x1b[0m\x1b[3;%dH\x1b]7501;state=idle\x1b\\")

    def test_paint_input_tells_a_grey_suggestion_from_typed_text(self):
        P = self.PAINT
        self.assertEqual(R.S.paint_input(P % (b"", 3), "claude"), ("", False))
        self.assertEqual(R.S.paint_input(P % (b"\x1b[38;2;153;153;153m0\x1b[0m", 3), "claude"), ("0", True))
        self.assertEqual(R.S.paint_input(P % (b"0", 4), "claude"), ("0", False))
        self.assertEqual(R.S.paint_input(P % (b"\x1b[2mrun the tests\x1b[0m", 3), "claude"), ("run the tests", True))
        self.assertEqual(R.S.paint_input(P % (b"half typed", 13), "claude"), ("half typed", False))
        # Typed text keeps its default colour even with the cursor moved to its start.
        self.assertEqual(R.S.paint_input(P % (b"half typed", 3), "claude"), ("half typed", False))
        self.assertEqual(R.S.paint_input(None, "claude"), ("", False))
        # One typed character with the cursor moved onto it stays a draft; so do black / white / ANSI-white text
        # (light and ANSI themes) and a pasted-text chip, whatever its colour.
        self.assertEqual(R.S.paint_input(P % (b"0", 3), "claude"), ("0", False))
        for drawn in (b"\x1b[38;2;0;0;0mrun the tests", b"\x1b[37mrun the tests", b"\x1b[38;2;255;255;255mrun the tests",
                      b"\x1b[38;2;153;153;153m[Pasted text #1 +12 lines]"):
            self.assertFalse(R.S.paint_input(P % (drawn + b"\x1b[0m", 3), "claude")[1], drawn)
        self.assertTrue(R.S.paint_input(P % (b"\x1b[38;5;246m0\x1b[0m", 3), "claude")[1])

    def test_typed_draft_drops_only_a_suggestion(self):
        P = self.PAINT
        for paint, screen, want in ((P % (b"\x1b[38;2;153;153;153m0\x1b[0m", 3), "❯ 0", ""),
                                    (P % (b"0", 4), "❯ 0", "0"),
                                    (None, "❯ 0", "0"),
                                    (P % (b"", 3), "❯ 0", ""),
                                    (P % (b"0", 4), "❯ \n", "")):
            with patch.object(R.S, "styled_screen", lambda *a, **k: paint):
                self.assertEqual(R.S.typed_draft("t1", "claude", screen), want)
        with patch.object(R.S, "styled_screen", side_effect=AssertionError("codex has no suggestions")):
            self.assertEqual(R.S.typed_draft("t1", "codex", "› fix it"), "fix it")

    ORC_ARGV = ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "herdr-claude"]

    def run_relaunch(self, screen="❯ \n", resumable=(True, ""), urgent=False, status="idle", keep=True,
                     argv=ORC_ARGV, **kw):
        g = {"address": "t1", "state": "live", "keep": keep, "argv": argv,
             "foreground": {"argv": ["claude"], "pid": 4321},
             "status": {"state": status, "app": "claude-code"}}
        shell = {"address": "t1", "state": "live", "keep": keep, "foreground": {"argv": ["zsh"], "pid": 99}}
        back = {"address": "t1", "state": "live", "foreground": {"argv": ["claude"], "pid": 100}}
        calls = []
        entry = {"kind": "claude", "session": "abcdef1234", "flags": ["--model", "claude-opus-5-5"], "mode": "plan",
                 "cwd": "/w/my repo"}
        gets = iter([g, g, shell])
        with patch.object(R.S, "hc_get", lambda a: next(gets, back)), \
                patch.object(R.S, "classify", lambda *a: entry), patch.object(R.S, "resumable", lambda t: resumable), \
                patch.object(R.S, "sh", lambda args, timeout=30: calls.append(args) or (0, screen, "")), \
                patch.object(R.S, "shell_send", lambda a, t: calls.append(["send", t]) or (0, "", "")), \
                patch.object(R.S, "settle_agent", lambda *a: None), \
                patch.object(R.S, "is_shell", lambda x: (x.get("foreground") or {}).get("argv") == ["zsh"]), \
                patch.object(R.S, "send_submitted", lambda a, m: calls.append(["msg", m]) or (0, "")), \
                patch.object(R.S.os, "getpgid", lambda pid: pid), \
                patch.object(R.S.os, "killpg", lambda pid, sig: calls.append(["kill", pid, sig])), \
                patch.object(R.S.time, "sleep", lambda s: None), \
                patch.object(R.S, "styled_screen", lambda *a, **k: None), \
                patch.dict(sys.modules, {"transfer": type(sys)("transfer")}):
            sys.modules["transfer"].Fail = RuntimeError
            sys.modules["transfer"].reset_modes = lambda t: calls.append(["reset", t["foreground"]["pid"]])
            return R.S.relaunch("t1", urgent=urgent, **kw), calls

    def test_resumes_the_same_session_in_place_and_sends_the_message(self):
        (ok, note, stopped), calls = self.run_relaunch(message="go on", interrupt=True, status="working")
        self.assertTrue(ok and stopped, note)
        sent = [c[1] for c in calls if c[0] == "send"]
        self.assertEqual(sent, [": ; cd -- '/w/my repo' && herdr-claude --model claude-opus-5-5 --permission-mode plan "
                                "--resume abcdef1234"])
        self.assertIn(["msg", "go on"], calls)
        self.assertIn(["reset", 99], calls)
        self.assertTrue(any(c[:2] == [R.S.HC, "interrupt"] for c in calls))
        self.assertEqual([c[1] for c in calls if c[0] == "kill"], [4321])

    def test_holds_and_refusals_never_stop_the_agent(self):
        for kw, why in (({"screen": "❯ my draft\n"}, "a draft is in its input box"),
                        ({"status": "working"}, "turn running"), ({"status": "blocked"}, "waiting on the user"),
                        ({"resumable": (False, "no transcript")}, "no transcript"),
                        ({"keep": False}, "hc keep is off: the terminal would close with the agent")):
            (ok, note, stopped), calls = self.run_relaunch(**kw)
            self.assertEqual((ok, note, stopped), (False, why, False))
            self.assertFalse([c for c in calls if c[0] in ("kill", "send")])
        self.assertTrue(self.run_relaunch(screen="❯ my draft\n", urgent=True)[0][0])

    def test_a_terminal_with_no_shell_behind_the_agent_is_left_running(self):
        for argv in (["sh", "-c", "herdr-claude --permission-mode plan"], ["herdr-claude", "--resume", "abcdef1234"],
                     ["zsh", "-lic", "herdr-claude"]):
            (ok, note, stopped), calls = self.run_relaunch(argv=argv, interrupt=True, status="working", urgent=True)
            self.assertEqual((ok, note, stopped), (False, R.S.NO_SHELL, False))
            self.assertFalse([c for c in calls if c[0] in ("kill", "send") or c[:2] == [R.S.HC, "interrupt"]])

    def test_shell_returns(self):
        for argv, want in ((self.ORC_ARGV, True), (["zsh", "-lic", "cd /x && pnpm dev; exec zsh -li"], True),
                           (["/bin/zsh", "-l"], True), (["sh", "-c", "herdr-claude"], False),
                           (["herdr-claude"], False), (["zsh", "-lic", "claude; exec echo -li x"], False), ([], False)):
            self.assertEqual(R.S.shell_returns({"argv": argv}), want, argv)


class Tick(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        out = Path(self.dir.name)
        self.accounts = [acct("a", live=True), acct("b")]
        self.reads = {"a": windows(99, 20), "b": windows(5, 5)}
        self.switched = []
        self.notes = []

        def run(args, timeout=30, env=None, stdin=None):
            if args[-2] == "switch":
                self.switched.append(args[-1])
                return 0, json.dumps({"ok": True, "switched": True}), ""
            return 1, "", "unexpected"

        self.patches = [
            patch.object(R, "OUT", out), patch.object(R, "STATE", out / "state.json"),
            patch.object(R, "CONFIG", out / "config.json"), patch.object(R, "LOG", out / "log.jsonl"),
            patch.object(R, "SNAPSHOT", out / "usage.json"), patch.object(R, "DATA", out),
            patch.object(R, "accounts_of", lambda p: (self.accounts, None) if p == "claude" else ([], None)),
            patch.dict(R.PROBES, {"claude": lambda folder=None: self.reads["a" if folder is None else folder[-1]]}),
            patch.object(R, "run", run),
            patch.object(R, "harness_terminals", lambda p: [("t1", term("t1", "working"))]),
            patch.object(R, "notify", lambda t, m: self.notes.append(t)),
            patch.object(R, "limited", lambda g: False),
            patch.object(R.S, "FROZEN", str(out / "frozen")),
            patch.object(R, "resume_round", lambda *a, **k: []),
        ]
        for p in self.patches:
            p.start()
        (out / "accounts/claude").mkdir(parents=True)
        (out / "accounts/claude/accounts.json").write_text(json.dumps({"version": 1, "accounts": self.accounts}))
        R.CONFIG.write_text(json.dumps({"claude": {"enabled": True}}))  # ACCOUNT FEATURES start off

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.dir.cleanup()

    def test_switches_logs_notifies_and_keeps_a_pending_move(self):
        res = R.tick()
        self.assertEqual(self.switched, ["b"])
        self.assertEqual(self.notes, ["Claude: A → B"])
        ps = json.loads(R.STATE.read_text())["providers"]["claude"]
        self.assertEqual((ps["lastSwitch"]["to"], ps["lastLive"], ps["pending"]["terminals"]), ("b", "b", ["t1"]))
        self.assertEqual(res["providers"][0]["decision"]["action"], "switch")
        self.assertIsInstance(R.status()["runner"]["lastTick"], int)  # the Usage block's heartbeat (NO OS BACKGROUND JOBS)

    def test_spaced_tick_runs_once_a_minute_across_copies(self):
        self.assertIn("providers", R.tick(spaced=True))
        self.assertEqual(R.tick(spaced=True), {"skipped": "a round started less than a minute ago"})
        (R.OUT / "started").write_text(str(R.now_ms() - 56000))
        self.assertIn("providers", R.tick(spaced=True))
        (R.OUT / "started").write_text(str(R.now_ms() + 3600000))  # a stamp ahead of the clock never blocks
        self.assertIn("providers", R.tick(spaced=True))
        self.assertIn("providers", R.tick(dry=True, spaced=True))  # dry runs ignore the spacing

    def test_dry_run_and_disabled_provider_do_not_switch(self):
        R.tick(dry=True)
        self.assertEqual(self.switched, [])
        self.assertIsNone(R.status()["runner"]["lastTick"])
        for config in ({"claude": {"enabled": False}}, {}):  # off, and off by default
            R.CONFIG.write_text(json.dumps(config))
            res = R.tick()
            self.assertEqual((self.switched, res["providers"][0]["decision"]["reason"]), ([], "off"))

    def test_a_live_account_near_its_limit_is_read_every_round(self):
        read = []
        for used, reads in ((79, []), (80, ["a"])):
            now = R.now_ms()
            ahead = now - NOW
            ws = {aid: windows(five, 5, ahead + 3 * H, ahead + days * D) for aid, five, days in (("a", used, 2), ("b", 5, 6))}
            R.STATE.write_text(json.dumps({"providers": {"claude": {"lastLive": "a", "readings": {
                aid: {"windows": w, "checkedAt": now - 2 * M} for aid, w in ws.items()}}}}))
            read.clear()
            with patch.dict(R.PROBES, {"claude": lambda folder=None: read.append("a" if folder is None else folder[-1]) or ws["a"]}):
                R.tick()
            self.assertEqual((read, self.switched), (reads, []))

    def soon(self, a_week, b_week):
        """a (live) and b with weekly resets that many days ahead of the real clock."""
        ahead = R.now_ms() - NOW
        self.reads = {"a": windows(10, 3, ahead + 3 * H, ahead + a_week * D),
                      "b": windows(28, 11, ahead + 2 * H, ahead + b_week * D)}

    def test_a_use_click_lasts_until_the_next_round(self):
        self.soon(6, 2)  # the user made a live by hand; an older version held it
        R.STATE.write_text(json.dumps({"providers": {"claude": {"lastLive": "b", "hold": "a"}}}))
        d = R.tick()["providers"][0]["decision"]
        self.assertEqual((self.switched, d["kind"], d["reason"]), (["b"], "preferred", "B's weekly window ends first"))
        self.assertNotIn("hold", json.loads(R.STATE.read_text())["providers"]["claude"])
        self.assertNotIn("hold", R.status()["providers"]["claude"])

    def test_readings_are_kept_while_off_so_the_first_round_on_can_switch(self):
        self.soon(6, 2)
        R.CONFIG.write_text("{}")
        self.accounts = [acct("a"), acct("b", live=True)]
        R.STATE.write_text(json.dumps({"providers": {"claude": {"readings": {"a": {"windows": [], "checkedAt": 1}}}}}))
        R.SNAPSHOT.write_text(json.dumps({"readings": {
            k: {"account": aid, "windows": self.reads[aid], "checkedAt": R.now_ms()} for k, aid in (("claude", "b"), ("claude@a", "a"))}}))
        self.assertEqual(R.tick()["providers"][0]["decision"]["action"], "idle")
        # Use on a, then on: the live login has no limits to read, and the snapshot has no reading of it yet.
        self.accounts = [acct("a", live=True), acct("b")]
        R.SNAPSHOT.write_text(json.dumps({"readings": {}}))
        R.CONFIG.write_text(json.dumps({"claude": {"enabled": True}}))
        def probe(folder=None):
            raise R.NoLimits("Claude answered without its limits")
        with patch.dict(R.PROBES, {"claude": probe}):
            R.tick()
        self.assertEqual(self.switched, ["b"])

    def test_after_a_use_click_agents_that_never_left_are_not_restarted(self):
        self.soon(6, 2)
        relaunched = []
        for on in (True, False):  # the click came with Auto rotate on, or off just before it was turned on
            self.switched.clear()
            self.accounts = [acct("a", live=True), acct("b")]
            R.STATE.write_text(json.dumps({"providers": {"claude": {"lastLive": "b", "lastLiveAt": 2000}}}))
            with patch.object(R, "CLAUDE_MOVES", "relaunch"), patch.object(R.S, "proc_info", lambda pid: (1, {})), \
                    patch.object(R.S, "relaunch", lambda a, **kw: relaunched.append(a) or (True, "ok", True)):
                if not on:
                    R.CONFIG.write_text("{}")
                    R.tick()
                    R.CONFIG.write_text(json.dumps({"claude": {"enabled": True}}))
                R.tick()
            ps = json.loads(R.STATE.read_text())["providers"]["claude"]
            self.assertEqual((self.switched, relaunched, ps["lastLive"]), (["b"], [], "b"))
            self.assertEqual(ps["origins"], {"t1": {"on": "b", "pid": 4, "urgent": False}})

    def test_an_agent_started_after_a_use_click_moves_with_the_switch_back(self):
        self.soon(6, 2)
        at = lambda addr, pid: (addr, {**term(addr, "idle"), "foreground": {"argv": ["codex"], "pid": pid}})
        relaunched = []
        for answers in (True, False):  # hc answers at once, or not before the switch back
            self.switched.clear()
            relaunched.clear()
            replies = [] if answers else [None]
            R.STATE.write_text(json.dumps({"providers": {"claude": {"lastLive": "b", "lastLiveAt": 2000}}}))
            with patch.object(R, "CLAUDE_MOVES", "relaunch"), patch.object(R, "in_transfer", lambda a: False), \
                    patch.object(R, "refused", lambda a: False), \
                    patch.object(R, "harness_terminals", lambda p: replies.pop() if replies else [at("t1", 1), at("t9", 9), at("t0", 0.5)]), \
                    patch.object(R.S, "proc_info", lambda pid: (pid if pid >= 1 else 0, {})), \
                    patch.object(R.S, "relaunch", lambda a, **kw: relaunched.append(a) or (True, "ok", True)):
                R.tick()
            origins = json.loads(R.STATE.read_text())["providers"]["claude"]["origins"]
            self.assertEqual({a: o["on"] for a, o in origins.items()}, {"t1": "b", "t9": "a", "t0": "a"})
            self.assertEqual((self.switched, relaunched), (["b"], ["t9", "t0"]))

    def deactivated(self, others=(), start=1, status="idle", ps=None, relaunch=None):
        """One round after the user deactivated a (live until then) and b took over. -> (report, state, relaunched)"""
        self.soon(2, 2)
        self.accounts = [acct("a", off=True), acct("b", live=True), *others]
        R.STATE.write_text(json.dumps({"providers": {"claude": ps or {"lastLive": "a", "lastLiveAt": 2000}}}))
        relaunched, agent = [], {**term("t1", status), "foreground": {"argv": ["codex"], "pid": 4}}
        with patch.object(R, "CLAUDE_MOVES", "relaunch"), patch.object(R, "in_transfer", lambda a: False), \
                patch.object(R, "refused", lambda a: False), patch.object(R.S, "proc_info", lambda pid: (start, {})), \
                patch.object(R, "harness_terminals", lambda p: [("t1", agent)]), \
                patch.dict(R.PROBES, {"claude": lambda folder=None: self.reads["b" if folder is None else folder[-1]]}), \
                patch.object(R.S, "relaunch", relaunch or (lambda a, **kw: relaunched.append(a) or (True, "ok", True))):
            report = R.tick()["providers"][0]
        return report, json.loads(R.STATE.read_text())["providers"]["claude"], relaunched

    def test_agents_on_a_deactivated_account_are_moved_once(self):
        for start in (1, 3):  # started before or after the round that last saw a live
            report, ps, relaunched = self.deactivated(start=start)
            self.assertEqual((report["decision"]["reason"], relaunched, self.switched), ("fewer than 2 accounts", ["t1"], []))
            self.assertEqual((ps["left"], "pending" in ps), (["a"], False))
            _, ps, relaunched = self.deactivated(ps=ps)
            self.assertEqual((relaunched, "pending" in ps), ([], False))

    def test_a_working_agent_on_a_deactivated_account_is_waited_for(self):
        report, ps, relaunched = self.deactivated(status="working")
        self.assertEqual((relaunched, ps["pending"]["terminals"], report["rows"][0]["why"]), ([], ["t1"], "turn running"))
        report, ps, relaunched = self.deactivated(ps=ps)
        self.assertEqual((relaunched, "pending" in ps, report["decision"]["action"]), (["t1"], False, "idle"))
        stops, ahead = [], R.now_ms() - NOW
        self.deactivated(status="working", relaunch=lambda a, **kw: stops.append(kw["interrupt"]) or (True, "ok", True), ps={
                             "lastLive": "a", "lastLiveAt": 2000,
                             "readings": {"a": {"windows": windows(100, 5, ahead + H, ahead + D), "checkedAt": R.now_ms()}}})
        self.assertEqual(stops, [True])

    def test_agents_on_a_deactivated_account_stay_while_auto_rotate_is_off(self):
        R.CONFIG.write_text("{}")
        _, ps, relaunched = self.deactivated()
        self.assertEqual((relaunched, "pending" in ps, ps["origins"]["t1"]["on"]), ([], False, "a"))
        R.CONFIG.write_text(json.dumps({"claude": {"enabled": True}}))
        self.assertEqual(self.deactivated(ps=ps)[2], ["t1"])

    def test_a_deactivated_account_joins_an_open_move(self):
        origins = {"t1": {"on": "a", "pid": 4, "urgent": False}}
        ps = {"lastLive": "b", "origins": origins, "pending": {
            "from": "c", "to": "a", "at": R.now_ms() - H, "terminals": ["t0", "t1"], "done": {"t0": "gone", "t1": "there"}}}
        _, ps, relaunched = self.deactivated(others=[acct("c")], ps=ps, status="working")
        self.assertEqual((ps["pending"]["terminals"], ps["pending"]["done"], relaunched), (["t0", "t1"], {"t0": "gone"}, []))
        other = {"lastLive": "b", "origins": {"t1": {"on": "a", "pid": 5, "urgent": False}}}
        _, ps, relaunched = self.deactivated(ps=other)  # t1 was started again since
        self.assertEqual((relaunched, "pending" in ps), ([], False))

    def test_deactivated_again_moves_again(self):
        ps = {"lastLive": "b", "left": ["a"], "origins": {"t1": {"on": "a", "pid": 4, "urgent": False}}}
        self.assertEqual(self.deactivated(ps=dict(ps))[2], [])
        self.accounts = [acct("a"), acct("b", live=True)]
        R.STATE.write_text(json.dumps({"providers": {"claude": ps}}))
        R.CONFIG.write_text("{}")
        R.tick()
        self.assertEqual(json.loads(R.STATE.read_text())["providers"]["claude"]["left"], [])
        R.CONFIG.write_text(json.dumps({"claude": {"enabled": True}}))
        self.assertEqual(self.deactivated(ps={**ps, "left": []})[2], ["t1"])

    def test_a_failed_account_list_does_not_move_the_agents_again(self):
        ps = {"lastLive": "b", "left": ["a"], "origins": {"t1": {"on": "a", "pid": 4, "urgent": False}}}
        R.STATE.write_text(json.dumps({"providers": {"claude": ps}}))
        with patch.object(R, "accounts_of", lambda p: ([], "no answer")):
            R.tick()
        ps = json.loads(R.STATE.read_text())["providers"]["claude"]
        self.assertEqual((ps["left"], self.deactivated(ps=ps)[2]), (["a"], []))

    def test_a_deactivated_account_live_again_is_left_again(self):
        ps = {"lastLive": "a", "left": ["a"], "origins": {}}
        self.accounts = [acct("a", live=True, off=True), acct("b")]
        R.STATE.write_text(json.dumps({"providers": {"claude": ps}}))
        R.CONFIG.write_text("{}")
        R.tick()
        ps = json.loads(R.STATE.read_text())["providers"]["claude"]
        self.assertEqual(ps["left"], [])
        R.CONFIG.write_text(json.dumps({"claude": {"enabled": True}}))
        self.assertEqual(self.deactivated(ps=ps)[2], ["t1"])

    def test_a_deactivated_account_does_not_revive_an_expired_move(self):
        ps = {"lastLive": "b", "origins": {"t1": {"on": "a", "pid": 4, "urgent": False}}, "pending": {
            "from": "c", "to": "b", "at": R.now_ms() - R.PENDING_MAX - H, "terminals": ["t9"], "done": {}}}
        _, ps, _ = self.deactivated(others=[acct("c")], ps=ps, status="working")
        self.assertEqual((ps["pending"]["from"], ps["pending"]["terminals"]), ("a", ["t1"]))

    def test_a_deactivated_account_does_not_count(self):
        for accounts, reason in (([acct("a", live=True), acct("b", off=True)], "fewer than 2 accounts"),
                                 ([acct("a", live=True, off=True), acct("b")], "A is deactivated")):
            self.accounts = accounts
            R.STATE.write_text("{}")
            self.assertEqual(R.tick()["providers"][0]["decision"]["reason"], reason)
        self.assertEqual(self.switched, ["b"])
        self.assertEqual(json.loads(R.STATE.read_text())["providers"]["claude"]["left"], ["a"])

    def test_the_only_stored_account_stays_idle_with_a_move_open(self):
        self.accounts = [acct("a", live=True)]
        pending = {"from": "b", "to": "a", "at": R.now_ms(), "terminals": ["t1"], "done": {}}
        R.STATE.write_text(json.dumps({"providers": {"claude": {"lastLive": "a", "pending": pending}}}))
        with patch.object(R, "migrate", lambda *a: self.fail("moved")):
            self.assertEqual(R.tick()["providers"][0]["decision"], {"action": "idle", "reason": "fewer than 2 accounts"})

    def test_a_limited_agent_continues_when_the_switch_back_frees_its_account(self):
        self.soon(6, 2)  # t1 stopped on b's limit, the user moved to a, b is free again
        sent = []
        R.STATE.write_text(json.dumps({"providers": {"claude": {"lastLive": "b", "lastLiveAt": 2000}}}))
        with patch.object(R, "CLAUDE_MOVES", "relaunch"), patch.object(R.S, "proc_info", lambda pid: (1, {})), \
                patch.object(R, "harness_terminals", lambda p: [("t1", term("t1", "idle"))]), \
                patch.object(R, "limited", lambda g: True), patch.object(R, "refused", lambda a: False), \
                patch.object(R, "in_transfer", lambda a: False), patch.object(R.S, "typed_draft", lambda a, h: ""), \
                patch.object(R.S, "relaunch", lambda a, **kw: self.fail("relaunched")), \
                patch.object(R.S, "send_submitted", lambda a, m: sent.append((a, m)) or (0, "")):
            R.tick()
            self.accounts = [acct("a"), acct("b", live=True)]
            with patch.dict(R.PROBES, {"claude": lambda folder=None: self.reads["b" if folder is None else "a"]}):
                R.tick()
        self.assertEqual((self.switched, sent), (["b"], [("t1", R.FREE_MESSAGE)]))

    def test_readings_are_saved_before_the_switch(self):
        saved = []
        def run(args, timeout=30, env=None, stdin=None):
            saved.append(sorted(json.loads(R.STATE.read_text())["providers"]["claude"]["readings"]))
            return 1, "", "cut off"
        with patch.object(R, "run", run):
            R.tick()
        self.assertEqual(saved, [["a", "b"]])

    def test_a_failed_read_after_a_use_click_is_tried_again(self):
        self.soon(2, 6)  # a, made live by hand, is the soonest: no switch
        last = lambda: json.loads(R.STATE.read_text())["providers"]["claude"]["lastLive"]
        R.STATE.write_text(json.dumps({"providers": {"claude": {"lastLive": "b", "lastLiveAt": 2000}}}))
        with patch.object(R, "CLAUDE_MOVES", "relaunch"), patch.object(R.S, "proc_info", lambda pid: (1, {})):
            with patch.object(R, "accounts_of", lambda p: ([], "no answer")):
                R.tick()
            self.assertEqual(last(), "b")
            with patch.object(R, "harness_terminals", lambda p: None):
                R.tick()
            self.assertEqual(last(), "b")
            R.tick()
        self.assertEqual(last(), "a")
        self.assertEqual(json.loads(R.STATE.read_text())["providers"]["claude"]["origins"]["t1"]["on"], "b")

    def test_goes_back_to_the_soonest_reset_once_its_5h_window_clears(self):
        now = R.now_ms()
        self.reads = {"a": windows(99, 20, five_reset=now - NOW + H, week_reset=now - NOW + D),
                      "b": windows(5, 5, five_reset=now - NOW + H, week_reset=now - NOW + 5 * D)}
        self.assertEqual(R.tick()["providers"][0]["decision"]["kind"], "limit")
        self.accounts = [acct("a"), acct("b", live=True)]
        self.assertEqual(R.tick()["providers"][0]["decision"]["action"], "stay")
        with patch.object(R, "now_ms", lambda: now + H + M):  # the agent t1 still works
            for r in (state := json.loads(R.STATE.read_text()))["providers"]["claude"]["readings"].values():
                r["checkedAt"] = now + H - M
            R.STATE.write_text(json.dumps(state))
            self.assertEqual(R.tick()["providers"][0]["decision"]["kind"], "preferred")
        self.assertEqual(self.switched, ["b", "a"])

    def test_a_failing_provider_still_saves_and_the_switch_is_kept(self):
        with patch.object(R, "migrate", lambda *a: 1 / 0):
            res = R.tick()
        self.assertEqual(self.switched, ["b"])
        self.assertEqual(res["providers"][0]["decision"]["action"], "wait")
        self.assertEqual(json.loads(R.STATE.read_text())["providers"]["claude"]["lastSwitch"]["to"], "b")

    def run_main(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            return R.main(["account-rotate.py", *args]), out.getvalue()

    def test_the_feature_command_writes_one_switch(self):
        code, out = self.run_main("feature", "codex", "resume", "on")
        self.assertEqual((code, json.loads(out)), (0, {"ok": True, "provider": "codex", "feature": "resume", "on": True}))
        self.assertEqual(json.loads(R.CONFIG.read_text())["codex"], {"resume": True})
        self.assertEqual(self.run_main("feature", "codex", "resume", "maybe"), (2, R.__doc__ + "\n"))

    def test_a_round_prints_lines_and_with_json_its_data(self):
        code, out = self.run_main("tick", "--dry-run")
        self.assertEqual((code, out.split(" · ")[0]), (0, "🔁 claude: switch → b"))
        code, out = self.run_main("tick", "--dry-run", "--json")
        self.assertEqual((code, json.loads(out)["providers"][0]["decision"]["action"]), (0, "switch"))
        self.assertEqual(self.switched, [])

    def test_a_dry_round_sends_nothing_and_keeps_no_later_note_back(self):
        self.reads = {"a": windows(100, 20), "b": windows(100, 20)}
        R.tick(dry=True)
        self.assertEqual((R.STATE.exists(), self.notes), (False, []))
        R.tick()
        self.assertEqual(self.notes, ["Claude: no account to rotate to"])

    def test_a_switch_back_never_moves_an_agent_already_there(self):
        now = R.now_ms()
        week = lambda days: now - NOW + days * D
        # t1 waits (its move is still open at the switch back) or was skipped (its move is closed).
        for note, done in (("a draft is in its input box", False), (R.S.NO_SHELL, True)):
            R.STATE.write_text("{}")
            self.switched.clear()
            self.accounts = [acct("a", live=True), acct("b")]
            self.reads = {"a": windows(99, 20, five_reset=now - NOW + H, week_reset=week(1)), "b": windows(5, 5, week_reset=week(5))}
            relaunched = []
            with patch.object(R, "CLAUDE_MOVES", "relaunch"), patch.object(R, "in_transfer", lambda a: False), \
                    patch.object(R, "refused", lambda a: False), patch.object(R.S, "sh", lambda *a, **k: (0, "", "")), \
                    patch.object(R, "notify", lambda t, m, group=None: None), \
                    patch.object(R.S, "relaunch", lambda a, **kw: relaunched.append(a) or (False, note, False)):
                R.tick()
                state = json.loads(R.STATE.read_text())
                ps = state["providers"]["claude"]
                self.assertEqual(ps["origins"], {"t1": {"on": "a", "pid": 4, "urgent": True}})
                self.assertEqual("pending" not in ps, done)
                self.accounts = [acct("a"), acct("b", live=True)]
                self.reads["a"] = windows(5, 20, week_reset=week(1))  # a cleared before t1 left it
                ps["readings"] = {}  # read again
                R.STATE.write_text(json.dumps(state))
                with patch.dict(R.PROBES, {"claude": lambda folder=None: self.reads["b" if folder is None else "a"]}):
                    R.tick()
            self.assertEqual((self.switched, relaunched), (["b", "a"], ["t1"]))
            self.assertNotIn("pending", json.loads(R.STATE.read_text())["providers"]["claude"])

    def test_frozen_session_skips(self):
        Path(R.S.FROZEN).write_text("")
        self.assertIn("skipped", R.tick())



def limit_row(addr="t1", harness="claude", at=NOW / 1000 - 600, reset=None, auto=None, session="s1", name=None):
    return {"address": addr, "name": name or addr, "harness": harness, "session": session, "limit_at": at,
            "reset": reset, "auto": auto, "action": "send", "why": "", "status": "idle"}


class Resume(unittest.TestCase):
    """AUTO RESUME: limited sessions continue once their harness is free."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        out = Path(self.dir.name)
        self.rows = {"claude": [limit_row()]}
        self.list = ([acct("a", live=True)], "key-a")
        self.sent, self.notes, self.probes = [], [], []

        def send(row):
            self.sent.append(row["address"])
            return {**row, "action": "continued", "why": ""}
        self.patches = [
            patch.object(R, "OUT", out), patch.object(R, "STATE", out / "state.json"),
            patch.object(R, "CONFIG", out / "config.json"), patch.object(R, "LOG", out / "log.jsonl"),
            patch.object(R, "now_ms", lambda: NOW),
            patch.object(R, "resume_candidates", lambda cache, ps: {p: r for p, r in self.rows.items() if p in ps}),
            patch.object(R, "live_list", lambda p: self.list),
            patch.dict(R.PROBES, {"claude": lambda folder=None: self.probes.append(folder) or windows(100, 20)}),
            patch.object(R, "notify", lambda t, m, group=None: self.notes.append((t, m))),
            patch.object(R, "limit_resume", lambda: type("L", (), {"send": staticmethod(send)})),
        ]
        for p in self.patches:
            p.start()
        R.CONFIG.write_text(json.dumps({"claude": {"resume": True}}))  # ACCOUNT FEATURES start off

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.dir.cleanup()

    def snap(self, five=10, week=10, at=NOW - M, login="key-a"):
        return {"readings": {"claude": {"windows": windows(five, week), "checkedAt": at, "login": login}}}

    def test_free_account_after_the_limit_resumes_once(self):
        state = {}
        rows = R.resume_round(state, self.snap(), False)
        self.assertEqual((self.sent, rows[0]["action"]), (["t1"], "resumed"))
        self.assertEqual(self.notes, [("Auto resume · Claude", "1 resumed: t1")])
        self.assertEqual(state["resume"]["providers"]["claude"]["last"]["names"], ["t1"])
        R.resume_round(state, self.snap(), False)
        self.assertEqual(self.sent, ["t1"], "the same limit is sent once")

    def test_reading_at_the_limit_waits_and_counts(self):
        state = {}
        rows = R.resume_round(state, self.snap(five=100), False)
        self.assertEqual((self.sent, rows[0]["why"]), ([], "no free account"))
        self.assertEqual(state["resume"]["providers"]["claude"]["waiting"], 1)

    def test_reading_older_than_the_limit_does_not_count_and_a_stale_one_is_probed(self):
        state = {}
        R.resume_round(state, self.snap(at=NOW - 20 * M), False)
        self.assertEqual((self.sent, self.probes), ([], [None]))
        self.assertEqual(state["providers"]["claude"]["resumeProbe"]["login"], "key-a")

    def test_snapshot_of_another_login_does_not_count(self):
        self.list = ([], "key-b")  # an unstored live login: only a reading made for it counts
        R.resume_round({}, self.snap(), False)
        self.assertEqual(self.sent, [])
        R.resume_round({}, self.snap(login="key-b"), False)
        self.assertEqual(self.sent, ["t1"])

    def test_a_harness_with_no_login_is_never_read(self):
        self.list = ([], None)
        rows = R.resume_round({}, {}, False)
        self.assertEqual((self.sent, self.probes, rows[0]["action"]), ([], [], "wait"))

    def test_reset_time_frees_it_unless_claude_continues_by_itself(self):
        self.rows = {"claude": [limit_row(reset=NOW / 1000 - 120)]}
        R.resume_round({}, self.snap(five=100), False)
        self.assertEqual(self.sent, ["t1"])
        self.sent.clear()
        self.rows = {"claude": [limit_row(reset=NOW / 1000 - 120, auto="auto", session="s2")]}
        R.resume_round({}, self.snap(five=100), False)
        self.assertEqual(self.sent, [])

    def test_pending_rotation_move_owns_the_terminal(self):
        state = {"providers": {"claude": {"pending": {"terminals": ["t1"], "done": {}}}}}
        rows = R.resume_round(state, self.snap(), False)
        self.assertEqual((self.sent, rows[0]["why"]), ([], "rotation move pending"))

    def test_off_dry_run_and_a_new_limit_waits_a_moment(self):
        for config in ({"claude": {"resume": False}}, {}):  # off, and off by default
            R.CONFIG.write_text(json.dumps(config))
            self.assertEqual(R.resume_round({}, self.snap(), False), [])
        R.CONFIG.write_text(json.dumps({"claude": {"resume": True}}))
        self.assertEqual(R.resume_round({}, self.snap(), True)[0]["action"], "would resume")
        self.assertEqual(self.sent, [])
        state = {}
        R.resume_round(state, self.snap(), False)
        self.rows = {"claude": [limit_row(at=NOW / 1000 - 60)]}  # it hit a limit again right away
        rows = R.resume_round(state, self.snap(at=NOW - 10000), False)
        self.assertEqual((self.sent, rows[0]["why"]), (["t1"], "sent a moment ago"))

    def test_a_rotation_switch_after_the_message_frees_a_session_limited_again(self):
        # Sent while another account was live, limited again at once on its own; its reset is unknown or far ahead.
        s = NOW / 1000
        # On another account than the live one (a: it could not be relaunched), or before the message: no send.
        for mode, on, switched, sent in (("relaunch", "a", s - 60, ["t1"]), ("relaunch", "b", s - 60, []),
                                         ("relaunch", "a", s - 500, []), ("refresh", "a", s - 60, [])):
            for reset in (None, s + 9 * 3600):
                self.sent.clear()
                self.rows = {"claude": [limit_row(at=s - 395, reset=reset)]}
                state = {"providers": {"claude": {"lastSwitch": {"at": switched * 1000}, "origins": {"t1": {"on": on}}}},
                         "resume": {"sent": {"t1": {"at": s - 400, "sentAt": s - 400, "limitAt": s - 900, "session": "s1"}}}}
                with patch.object(R, "CLAUDE_MOVES", mode), patch.object(R.time, "time", lambda: s):
                    R.resume_round(state, self.snap(), False)
                self.assertEqual(self.sent, sent, (mode, on, switched, reset))

    def test_limited_again_after_the_message_waits_for_its_own_reset(self):
        clock = [NOW / 1000]
        with patch.object(R.time, "time", lambda: clock[0]):
            state = {}
            R.resume_round(state, self.snap(), False)
            self.assertEqual(self.sent, ["t1"])
            # It hit a limit again right after (a Codex session keeps the account it started on): a free live
            # account no longer frees it, every 5 minutes or not.
            clock[0] += 600
            self.rows = {"claude": [limit_row(at=NOW / 1000 + 30)]}
            rows = R.resume_round(state, self.snap(at=NOW + 60 * 1000), False)
            self.assertEqual((self.sent, rows[0]["why"]), (["t1"], "no free account"))
            self.rows = {"claude": [limit_row(at=NOW / 1000 + 30, reset=NOW / 1000 - 120)]}
            R.resume_round(state, self.snap(at=NOW + 60 * 1000), False)
            self.assertEqual(self.sent, ["t1", "t1"], "its own reset time still frees it")
            # A reset used after that message (resume --since) frees it at once.
            clock[0] += 600
            self.rows = {"claude": [limit_row(at=clock[0] - 590 + 1)]}
            state["resume"]["sent"]["t1"]["sentAt"] = clock[0] - 590
            R.resume_round(state, self.snap(at=NOW + 1300 * 1000), False, since=(clock[0] - 10) * 1000)
            self.assertEqual(self.sent, ["t1"] * 3)

    def test_a_limit_long_after_the_message_is_a_new_one(self):
        clock = [NOW / 1000]
        with patch.object(R.time, "time", lambda: clock[0]):
            state = {}
            R.resume_round(state, self.snap(), False)
            clock[0] += 4 * 3600  # hours of work, then a new limit on the live account
            self.rows = {"claude": [limit_row(at=clock[0] - 60)]}
            R.resume_round(state, self.snap(at=clock[0] * 1000 - 10000), False)
            self.assertEqual(self.sent, ["t1", "t1"])

    def test_the_mark_is_stamped_before_a_slow_send(self):
        clock = [NOW / 1000]

        def slow(row):
            clock[0] += 11  # send_submitted waits for its agent
            self.sent.append(row["address"])
            return {**row, "action": "sent", "why": ""}
        with patch.object(R.time, "time", lambda: clock[0]), \
                patch.object(R, "limit_resume", lambda: type("L", (), {"send": staticmethod(slow)})):
            state = {}
            R.resume_round(state, self.snap(), False)
            self.rows = {"claude": [limit_row(at=NOW / 1000 + 1)]}  # it failed a second after the message
            clock[0] += 600
            rows = R.resume_round(state, self.snap(at=NOW + 60 * 1000), False)
            self.assertEqual((self.sent, rows[0]["why"]), (["t1"], "no free account"))

    def test_since_drops_readings_from_before_a_reset(self):
        R.resume_round({}, self.snap(), False, since=NOW - 1000)  # the free-looking reading is older than the reset
        self.assertEqual(self.probes, [None], "the live account is read again")
        self.assertEqual(self.sent, [], "the probe still shows the limit")

    def test_a_recent_probe_holds_back_another_unless_it_is_from_before_a_reset(self):
        old = self.snap(at=NOW - 10 * M)  # no fresh reading: a probe is due
        R.resume_round({}, old, False)
        self.assertEqual(self.probes, [None])
        self.probes.clear()
        state = {"providers": {"claude": {"resumeProbedAt": NOW - 2000}}}
        R.resume_round(state, old, False)
        self.assertEqual(self.probes, [], "probed 2 s ago: not again")
        R.resume_round(state, old, False, since=NOW - 1000)
        self.assertEqual(self.probes, [None], "a reset after that probe reads the live account again")

    def test_the_command_passes_the_time_of_a_reset_on(self):
        calls = []
        with patch.object(R, "resume_now", lambda provider, dry, since: calls.append((provider, dry, since)) or {}), \
                contextlib.redirect_stdout(io.StringIO()):
            for args in (["claude", "--since", str(NOW)], ["--since", "12.5", "--dry-run"], ["claude", "--since", "soon"],
                         ["claude", "--since"], ["claude"]):
                self.assertEqual(R.main(["account-rotate.py", "resume", *args]), 0)
        self.assertEqual(calls, [("claude", False, NOW), (None, True, 12.5), *[("claude", False, None)] * 3])

    def test_the_next_reset_is_the_first_one_waited_for(self):
        state, soon = {}, NOW / 1000 + 600
        for resets, wanted in (((soon + 300, soon, None), soon * 1000), ((None,), None)):
            self.rows = {"claude": [{**limit_row(reset=at), "address": f"t{i}"} for i, at in enumerate(resets)]}
            R.resume_round(state, self.snap(five=100), False)
            info = state["resume"]["providers"]["claude"]
            self.assertEqual((info["waiting"], info["nextReset"]), (len(resets), wanted))

    def test_status_shows_the_switch_and_the_last_resume(self):
        R.STATE.write_text(json.dumps({"resume": {"providers": {"claude": {"last": {"at": NOW - M, "count": 1,
                                                                                    "names": ["t1"]}, "waiting": 2}}}}))
        st = R.status()["providers"]
        self.assertEqual((st["claude"]["resume"]["enabled"], st["claude"]["resume"]["waiting"]), (True, 2))
        self.assertEqual(st["codex"]["resume"]["last"], None)
        self.assertNotIn("grok", st)

    def test_kept_cache_keeps_only_this_rounds_paths(self):
        k = R.Kept({"/a": [1, 2, None], "/b": [1, 2, None]})
        self.assertEqual(k.get("/a"), [1, 2, None])
        self.assertEqual(dict(k), {"/a": [1, 2, None]})


if __name__ == "__main__":
    unittest.main()
