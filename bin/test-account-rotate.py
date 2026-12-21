#!/usr/bin/env python3
import importlib.util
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


def acct(aid, live=False, pending=False):
    return {"id": aid, "label": aid.upper(), "live": live, "pending": pending, "readDir": None if live else f"/x/{aid}"}


def views(spec, ps=None, now=NOW):
    """spec: {id: (live, windows or None)}."""
    ps = ps if ps is not None else {}
    ps.setdefault("readings", {})
    for aid, (live, ws) in spec.items():
        if ws is not None:
            ps["readings"][aid] = {"windows": ws, "checkedAt": now - M}
    return [R.view("claude", acct(aid, live), ps, now, FAMS) for aid, (live, _) in spec.items()], ps


class Tiers(unittest.TestCase):
    def test_tiers_and_exclusions(self):
        vs, _ = views({"a": (True, windows(10, 10)), "b": (False, windows(96, 10)), "c": (False, windows(10, 85)),
                       "d": (False, windows(10, 100)), "e": (False, None)})
        self.assertEqual([v["tier"] for v in vs], ["A", "B", "C", None, None])
        self.assertEqual(vs[3]["why"], "at its limit")
        self.assertEqual(vs[4]["why"], "not read yet")

    def test_stale_reading_and_pending_login_are_excluded(self):
        ps = {"readings": {"a": {"windows": windows(), "checkedAt": NOW - R.STALE - M}}}
        self.assertTrue(R.view("claude", acct("a"), ps, NOW, FAMS)["why"].startswith("reading too old"))
        self.assertEqual(R.view("claude", acct("a", pending=True), ps, NOW, FAMS)["why"], "sign-in pending")

    def test_window_past_its_reset_counts_empty(self):
        vs, _ = views({"a": (True, windows(95, 10, five_reset=-M))})
        self.assertEqual(vs[0]["tier"], "A")
        self.assertEqual(vs[0]["short"], 0)

    def test_model_windows_gate_only_for_families_in_use(self):
        ws = windows(10, 10, model=("opus", 90))
        self.assertEqual(R.view("claude", acct("a"), {"readings": {"a": {"windows": ws, "checkedAt": NOW}}}, NOW,
                                {"opus"})["tier"], "C")
        self.assertEqual(R.view("claude", acct("a"), {"readings": {"a": {"windows": ws, "checkedAt": NOW}}}, NOW,
                                {"sonnet"})["tier"], "A")

    def test_monthly_spend_marks_extra_usage_but_does_not_gate(self):
        vs, _ = views({"a": (True, windows(10, 10, extra=95))})
        self.assertTrue(vs[0]["extra"])
        self.assertEqual(vs[0]["tier"], "A")

    def test_burn_rate_projects_the_live_account(self):
        ps = {"history": {"a": [[NOW - 10 * M, {"five_hour": 74}], [NOW - M, {"five_hour": 92}]]}}
        vs, _ = views({"a": (True, windows(92, 10))}, ps)
        self.assertEqual(vs[0]["tier"], "B")  # 2 points a minute x HORIZON passes 95
        self.assertGreater(vs[0]["short"], 95)

    def test_5h_rotates_at_95_and_weekly_at_80(self):
        vs, _ = views({"a": (True, windows(94, 79)), "b": (False, windows(95, 10)), "c": (False, windows(10, 80))})
        self.assertEqual([v["tier"] for v in vs], ["A", "B", "C"])
        self.assertTrue(R.SOFT_LONG < R.SOFT_SHORT < R.HARD)
        self.assertTrue(R.HOT_SHORT < R.SOFT_SHORT and R.HOT_LONG < R.SOFT_LONG)

    def test_rate_ignores_points_before_a_reset(self):
        hist = [[NOW - 20 * M, {"w": 90}], [NOW - 10 * M, {"w": 2}], [NOW - M, {"w": 11}]]
        self.assertAlmostEqual(R.rate(hist, "w", NOW), 1.0)
        self.assertEqual(R.rate([[NOW - M, {"w": 5}], [NOW, {"w": 9}]], "w", NOW), 0.0)  # span too short


class Decide(unittest.TestCase):
    def decide(self, spec, ps=None, working=False):
        vs, ps = views(spec, ps)
        return R.decide(vs, ps, NOW, lambda: working)

    def test_live_in_tier_a_stays(self):
        d = self.decide({"a": (True, windows(70, 50)), "b": (False, windows(0, 0))})
        self.assertEqual(d["action"], "stay")
        d = self.decide({"a": (True, windows(90, 20)), "b": (False, windows(0, 0))})
        self.assertEqual(d["action"], "stay")  # a 5h at 90 is still under its 95

    def test_out_of_a_goes_to_the_best_a(self):
        d = self.decide({"a": (True, windows(96, 20)), "b": (False, windows(10, 60, week_reset=5 * D)),
                         "c": (False, windows(10, 50, week_reset=2 * D))})
        self.assertEqual((d["action"], d["to"], d["kind"]), ("switch", "c", "limit"))

    def test_under_prefer_comes_before_soonest_reset(self):
        d = self.decide({"a": (True, windows(96, 20)), "b": (False, windows(10, 75, week_reset=D)),
                         "c": (False, windows(10, 30, week_reset=5 * D))})
        self.assertEqual(d["to"], "c")
        d = self.decide({"a": (True, windows(96, 20)), "b": (False, windows(88, 30, week_reset=D)),
                         "c": (False, windows(84, 30, week_reset=5 * D))})
        self.assertEqual(d["to"], "c")  # a 5h at 85+ is not preferred

    def test_running_5h_window_breaks_a_tie(self):
        d = self.decide({"a": (True, windows(96, 20)), "b": (False, windows(0, 30, five_reset=None)),
                         "c": (False, windows(5, 30))})
        self.assertEqual(d["to"], "c")

    def test_spend_the_5h_before_the_weekly(self):
        d = self.decide({"a": (True, windows(10, 85)), "b": (False, windows(96, 40)), "c": (False, windows(10, 82))})
        self.assertEqual((d["action"], d["to"], d["kind"]), ("switch", "b", "limit"))

    def test_lowest_5h_among_tier_b(self):
        d = self.decide({"a": (True, windows(10, 90)), "b": (False, windows(99, 40)), "c": (False, windows(96, 40))})
        self.assertEqual(d["to"], "c")

    def test_lateral_move_needs_ten_points_and_no_dwell(self):
        spec = {"a": (True, windows(10, 95)), "b": (False, windows(10, 84))}
        self.assertEqual(self.decide(spec)["action"], "switch")
        self.assertEqual(self.decide({"a": (True, windows(10, 90)), "b": (False, windows(10, 84))})["action"], "alert")
        self.assertEqual(self.decide(spec, {"lastSwitch": {"at": NOW - 5 * M}})["action"], "alert")
        self.assertEqual(self.decide({"a": (True, windows(99, 20)), "b": (False, windows(95, 20))})["action"], "switch")
        self.assertEqual(self.decide({"a": (True, windows(97, 20)), "b": (False, windows(95, 20))})["action"], "alert")
        burning = {"history": {"a": [[NOW - 10 * M, {"five_hour": 74}], [NOW - M, {"five_hour": 92}]]}}
        self.assertEqual(self.decide({"a": (True, windows(92, 20)), "b": (False, windows(95, 20))}, burning)["action"],
                         "alert")  # projected 98, but only 92 used: 95 is no gain

    def test_limit_switch_ignores_dwell(self):
        d = self.decide({"a": (True, windows(96, 20)), "b": (False, windows(5, 5))}, {"lastSwitch": {"at": NOW - M}})
        self.assertEqual(d["action"], "switch")

    def test_nothing_better_alerts_and_stops_on_extra_usage(self):
        d = self.decide({"a": (True, windows(100, 20, extra=0)), "b": (False, windows(100, 20))})
        self.assertEqual(d["action"], "alert")
        self.assertTrue(d["stop"])
        d = self.decide({"a": (True, windows(100, 20)), "b": (False, windows(100, 20))})
        self.assertFalse(d["stop"])

    def test_never_switches_to_an_account_at_its_limit(self):
        d = self.decide({"a": (True, windows(90, 85)), "b": (False, windows(100, 10))})
        self.assertEqual(d["action"], "alert")

    def test_proactive_switch_when_idle(self):
        spec = {"a": (True, windows(10, 20, week_reset=5 * D)), "b": (False, windows(0, 40, week_reset=10 * H))}
        d = self.decide(spec)
        self.assertEqual((d["action"], d["to"], d["kind"]), ("switch", "b", "proactive"))
        self.assertEqual(self.decide(spec, working=True)["action"], "stay")
        self.assertEqual(self.decide(spec, {"lastSwitch": {"at": NOW - M}})["action"], "stay")
        self.assertEqual(self.decide({"a": spec["a"], "b": (False, windows(0, 75, week_reset=10 * H))})["action"], "stay")
        self.assertEqual(self.decide({"a": spec["a"], "b": (False, windows(75, 40, week_reset=10 * H))})["action"], "stay")

    def test_manual_choice_holds_while_in_tier_a(self):
        spec = {"a": (True, windows(10, 20, week_reset=5 * D)), "b": (False, windows(0, 40, week_reset=10 * H))}
        self.assertEqual(self.decide(spec, {"hold": "a"})["reason"], "manual choice held")
        d = self.decide({"a": (True, windows(96, 20)), "b": (False, windows(0, 0))}, {"hold": "a"})
        self.assertEqual(d["action"], "switch")

    def test_unread_live_account_waits(self):
        self.assertEqual(self.decide({"a": (True, None), "b": (False, windows())})["action"], "wait")


class Probes(unittest.TestCase):
    def test_probe_cadence(self):
        accts = [acct("a", live=True), acct("b")]
        ps = {"readings": {"a": {"checkedAt": NOW - 2 * M}, "b": {"checkedAt": NOW - 2 * M}}}
        ids = lambda hot: [a["id"] for a in R.probe_targets("claude", accts, ps, NOW, hot)]
        self.assertEqual(ids({}), [])
        self.assertEqual(ids({"a": R.HOT_GAP["short"]}), ["a"])
        self.assertEqual(ids({"a": R.HOT_GAP["long"], "b": R.HOT_GAP["pending"]}), ["b"])
        ps["readings"]["b"] = {"checkedAt": NOW - R.PARKED_GAP - M}
        self.assertEqual(ids({}), ["b"])
        ps["readings"]["b"]["nextAt"] = NOW + M
        self.assertEqual(ids({}), [])
        self.assertEqual(R.probe_targets("other", accts, ps, NOW, {"a": 0}), [])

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
        self.assertEqual(R.probe_targets("claude", [acct("a", live=True)], ps, now + M, {}), [])  # not every round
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
        self.assertEqual(R.probe_targets("claude", [acct("a", live=True)], ps, now + M, {}), [])
        self.assertEqual([a["id"] for a in R.probe_targets("claude", [acct("a", live=True)], ps, now + R.SNAP_FRESH + M, {})], ["a"])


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
        return {"pending": {"from": "a", "to": "b", "at": at, "fromRaw": 80, "terminals": list(self.terms), "done": {},
                            **kw}}

    def old(self, tier="B", raw=80):
        return [{"id": "a", "tier": tier, "raw": raw}]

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
        R.migrate("codex", self.pending(), self.old("A", 50), {}, NOW, True)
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
        ps = self.pending(at=NOW - R.FOLLOW_GRACE)
        R.migrate("claude", ps, self.old("B", 83), {}, NOW, False)
        self.assertTrue(ps["pending"]["escalated"])
        self.assertEqual(sorted(c[1] for c in self.calls if c[0] == "relaunch"), ["t1", "t2", "t4"])

    def test_relaunch_mode_waits_for_working_turns_unless_urgent(self):
        ps = self.pending()
        R.migrate("codex", ps, self.old("A", 50), {}, NOW, False)
        self.assertEqual(sorted(c[1] for c in self.calls), ["t1", "t4"])
        self.assertEqual([c[2]["message"] for c in self.calls if c[1] == "t4"], [R.LIMIT_MESSAGE])
        self.calls.clear()
        state = {}
        R.migrate("codex", self.pending(), self.old("B"), state, NOW, False)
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
            rows = R.migrate("codex", ps, self.old("A", 50), {}, NOW, False)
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
            rows = R.migrate("codex", ps, self.old("B"), {}, NOW, False)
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
        self.reads = {"a": windows(96, 20), "b": windows(5, 5)}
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
        self.assertIsInstance(R.runner()["lastTick"], int)  # the Usage block's heartbeat (NO OS BACKGROUND JOBS)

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
        self.assertIsNone(R.runner()["lastTick"])
        for config in ({"claude": {"enabled": False}}, {}):  # off, and off by default
            R.CONFIG.write_text(json.dumps(config))
            res = R.tick()
            self.assertEqual((self.switched, res["providers"][0]["decision"]["reason"]), ([], "off"))

    def test_manual_switch_sets_a_hold(self):
        R.STATE.write_text(json.dumps({"providers": {"claude": {"lastLive": "b"}}}))
        self.reads["a"] = windows(10, 20, week_reset=5 * D)
        self.reads["b"] = windows(0, 40, week_reset=10 * H)
        self.patches.append(patch.object(R, "harness_terminals", lambda p: []))
        self.patches[-1].start()
        res = R.tick()
        self.assertEqual(res["providers"][0]["decision"]["reason"], "manual choice held")
        self.assertEqual(self.switched, [])

    def test_a_failing_provider_still_saves_and_the_switch_is_kept(self):
        with patch.object(R, "migrate", lambda *a: 1 / 0):
            res = R.tick()
        self.assertEqual(self.switched, ["b"])
        self.assertEqual(res["providers"][0]["decision"]["action"], "wait")
        self.assertEqual(json.loads(R.STATE.read_text())["providers"]["claude"]["lastSwitch"]["to"], "b")

    def test_read_keeps_only_readings_and_sends_nothing_later_suppressed(self):
        self.reads = {"a": windows(100, 20), "b": windows(100, 20)}
        R.tick(dry=True, force_read=True, save=True)
        ps = json.loads(R.STATE.read_text())["providers"]["claude"]
        self.assertEqual(sorted(ps), ["history", "readings"])
        R.tick()
        self.assertEqual(self.notes, ["Claude: no account to rotate to"])

    def test_manual_switch_back_to_the_last_engine_target_is_held(self):
        R.STATE.write_text(json.dumps({"providers": {"claude": {"lastLive": "b",
                                                                "lastSwitch": {"to": "a", "at": NOW - 99 * H}}}}))
        self.reads["a"] = windows(10, 20, week_reset=5 * D)
        self.reads["b"] = windows(0, 40, week_reset=10 * H)
        with patch.object(R, "harness_terminals", lambda p: []):
            res = R.tick()
        self.assertEqual(res["providers"][0]["decision"]["reason"], "manual choice held")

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
