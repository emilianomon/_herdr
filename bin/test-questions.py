#!/usr/bin/env python3
"""bin/questions.py: the question meta models (screens and session files of Claude Code 2.1.347 and codex-cli 0.172.0,
captured 2026-12-14), who is shown, and the keys an answer sends."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
import questions as Q  # noqa: E402

ORC = "/w/orchestrator"  # the Settings Orchestrator folder of these checks
Q.S.integration.in_orchestrator_home = lambda p: bool(p) and (p.rstrip("/") == ORC or p.startswith(ORC + "/"))
Q.S.HC = Q.S.HERDR_APP = "/nonexistent"

RULE = "─" * 80

CLAUDE_ASK_Q1 = f"""
❯ Ask me two questions
⏺ Which color do you prefer?
{RULE}
  Ask  Color   Pets   Submit
  Which color do you prefer?
  ❯ 1. Red (warm)
       A warm color
    2. Blue (cool)
       A cool color
    3. Green (natural)
       A natural color
    4. Type something else
  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel
"""

CLAUDE_ASK_Q2 = f"""
❯ Ask me two questions
{RULE}
  Ask  Color ✔   Pets ✔   Submit
  Which pets do you have?
  ❯ 1. [✔] Cat
           A cat
    2. [ ] Dog
           A dog
    3. [✔] Fish
           A fish
    4. [ ] Type something else
       Next
  ↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel
"""

CLAUDE_ASK_Q2_DOG = CLAUDE_ASK_Q2.replace("[✔] Cat", "[ ] Cat").replace("[ ] Dog", "[✔] Dog").replace("[✔] Fish", "[ ] Fish")

CLAUDE_ASK_SUBMIT = f"""
{RULE}
  Ask  Color ✔   Pets ✔   Submit
  Color:  Blue (cool)
  Pets:   Cat, Fish
  ❯ 1. Submit answers
    2. Cancel
  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel
"""

CLAUDE_ASK_PREVIEW = f"""
⏺ Which layout?
{RULE}
  Ask · Layout
  Which layout?
  ❯ 1. Grid
       A | B / C | D
    2. List
       A / B / C
    3. Type something else
  ↑/↓ to navigate · enter to select · esc to cancel
"""

CLAUDE_ASK_DRAFT = f"""
⏺ Who should make this catalog change?
{RULE}
  Ask · Catalog owner

  │ Who should make this catalog change?
    1. caracal does it
       caracal plans the change; you check its Diff.
    2. [acme4] project review
       I send the need to that thread's Orchestrator.
    3. Hold it
  ❯ 4. 11144

  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Vim · esc to cancel
"""

CLAUDE_ASK_DRAFT_UP = CLAUDE_ASK_DRAFT.replace("    3. Hold it", "  ❯ 3. Hold it").replace("  ❯ 4. 11144", "    4. 11144")

CLAUDE_ASK_Q1_ON_FREE_ROW = CLAUDE_ASK_Q1.replace("  ❯ 1. Red (warm)", "    1. Red (warm)").replace("    4. Type something else", "  ❯ 4. Type something else")

CLAUDE_ASK_Q1_UP = CLAUDE_ASK_Q1.replace("  ❯ 1. Red (warm)", "    1. Red (warm)").replace("    3. Green (natural)", "  ❯ 3. Green (natural)")

CLAUDE_ASK_DRAFT_MORE = CLAUDE_ASK_DRAFT.replace("11144", "111441")

DRAFT_INPUT = {"questions": [{"question": "Who should make this catalog change?", "header": "Catalog owner", "options": [
    {"label": "caracal does it"}, {"label": "[acme4] project review"}, {"label": "Hold it"}]}]}

CLAUDE_ASK_Q2_DRAFT = CLAUDE_ASK_Q2.replace("4. [ ] Type something else", "4. [✔] and a parrot")

CLAUDE_PERMISSION = f"""
⏺ Creating zz directory and touching a.txt
  ⎿  $ mkdir -p zz && touch zz/a.txt
{RULE}
 Bash command
 Create zz directory and touch a.txt
{"╌" * 80}
 mkdir -p zz && touch zz/a.txt
{"╌" * 80}
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for mkdir -p zz and touch zz/a.txt commands in /tmp/qtest
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No
 tab to amend · ctrl+x r to report unwanted prompt · esc to cancel
"""

CLAUDE_PLAN = f"""
{RULE}
 Ready to code?
 Here is Claude's plan:
 1. Edit the file
 2. Run the tests
 Would you like to proceed?
 ❯ 1. Yes, and use auto mode
   2. Yes, manually approve edits
   3. Tell Claude what to change
      shift+tab to approve with this feedback
 ctrl-g to edit in VS Code · enter to select · esc to cancel
"""

CLAUDE_TRUST = f"""
{RULE}
 Accessing workspace:
 /tmp/qtest
 Quick safety check: Is this a project you created or one you trust?
 ❯ No, exit
   Yes, I trust this folder
 enter to confirm · esc to cancel
"""

CODEX_ASK = """
  >_ OpenAI Codex (v0.172.0)
› UI test: use the request_user_input tool once with 2 questions
• I'll open the two-question prompt.
  Question 1/2 (2 unanswered)
  Which color?
  › 1. Red (Recommended)  Select red.
    2. Blue               Select blue.
    3. None of the above  Optionally, add details in notes (tab)
  tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt
"""

CLAUDE_REPLY = """
❯ Fix the bug
⏺ I found two places that set the limit. Which one should I change, the API default or the UI default?
✻ Churned for 2s · done 3:26 PM
❯
"""

ASK_INPUT = {"questions": [
    {"question": "Which color do you prefer?", "header": "Color", "multiSelect": False,
     "options": [{"label": "Red (warm)", "description": "A warm color"}, {"label": "Blue (cool)", "description": "A cool color"},
                 {"label": "Green (natural)", "description": "A natural color"}]},
    {"question": "Which pets do you have?", "header": "Pets", "multiSelect": True,
     "options": [{"label": "Cat", "description": "A cat"}, {"label": "Dog", "description": "A dog"},
                 {"label": "Fish", "description": "A fish", "preview": "<>"}]}]}


def use(tid, name, inp, msg="m1"):
    return {"type": "assistant", "message": {"id": msg, "content": [{"type": "tool_use", "id": tid, "name": name, "input": inp}]}}


def result(tid):
    return {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": tid, "content": "ok"}]}}


def row(addr="t1", cwd="/work/repo", parent_live=False, status="blocked"):
    orc = cwd.startswith(ORC)
    return {"address": addr, "agent": "claude-code", "cwd": cwd, "parent_live": parent_live, "status": status,
            "owner": "t9" if parent_live and not orc else None, "orc": orc,
            "where": "[acme1] task / [portal] ui", "name": "otter"}


def g(state="blocked", kind=None, msg=""):
    return {"state": "live", "status": {"app": "claude-code", "kind": kind, "msg": msg, "state": state}, "status_ms": 5,
            "turn": 3, "foreground": {}}


class Screens(unittest.TestCase):
    def test_claude_question_tabs(self):
        d = Q.screen_dialog(CLAUDE_ASK_Q1)
        self.assertEqual(d["heading"], "Which color do you prefer?")
        self.assertEqual([o["label"] for o in d["options"]], ["Red (warm)", "Blue (cool)", "Green (natural)"])
        self.assertEqual(d["options"][1]["description"], "A cool color")
        self.assertTrue(d["other"] and d["tabs"] and d["numbered"])
        self.assertEqual(d["cursor"], 0)

    def test_claude_multi_select(self):
        d = Q.screen_dialog(CLAUDE_ASK_Q2)
        self.assertTrue(d["multi"])
        self.assertEqual([o["checked"] for o in d["options"]], [True, False, True])
        self.assertEqual(Q.downs_to_next(d), 4)

    def test_claude_free_text_row_with_a_draft(self):
        d = Q.screen_dialog(CLAUDE_ASK_DRAFT)
        self.assertEqual([o["label"] for o in d["options"]], ["caracal does it", "[acme4] project review", "Hold it"])
        self.assertEqual((d["draft"], d["free_row"], d["cursor"], d["other"]), ("11144", 3, 3, True))
        empty = Q.screen_dialog(CLAUDE_ASK_Q1_ON_FREE_ROW)
        self.assertEqual((empty["draft"], empty["free_row"], empty["cursor"], len(empty["options"])), (None, 3, 3, 3))
        other = Q.screen_dialog(CLAUDE_ASK_DRAFT.replace("11144", "none of the above, use X"))
        self.assertEqual(([o["label"] for o in other["options"]], other["draft"]),
                         (["caracal does it", "[acme4] project review", "Hold it"], "none of the above, use X"))
        chat = Q.screen_dialog(CLAUDE_ASK_DRAFT.replace("  ❯ 4. 11144", "  ❯ 4. 11144\n    5. Chat about this"))
        self.assertEqual((len(chat["options"]), chat["draft"], chat["free_row"]), (3, "11144", 3))
        plan = Q.screen_dialog(CLAUDE_PLAN.replace(" Here is Claude's plan:", " Ask the reviewer, then Submit the PR\n Here is Claude's plan:"))
        self.assertEqual(([o["label"] for o in plan["options"]], plan["free_row"]), (["Yes, and use auto mode", "Yes, manually approve edits"], None))
        self.assertIsNone(Q.screen_dialog(CLAUDE_ASK_Q1)["draft"])
        self.assertIsNone(Q.screen_dialog(CLAUDE_ASK_PREVIEW)["draft"])
        self.assertIsNone(Q.screen_dialog(CLAUDE_ASK_SUBMIT)["draft"])
        self.assertIsNone(Q.screen_dialog(CLAUDE_PERMISSION)["draft"])
        q2 = Q.screen_dialog(CLAUDE_ASK_Q2_DRAFT)
        self.assertEqual(([o["label"] for o in q2["options"]], q2["draft"]), (["Cat", "Dog", "Fish"], "and a parrot"))

    def test_claude_submit_tab(self):
        d = Q.screen_dialog(CLAUDE_ASK_SUBMIT)
        self.assertEqual([o["label"] for o in d["options"]], ["Submit answers", "Cancel"])
        self.assertIsNone(Q.downs_to_next(d))

    def test_claude_single_question_header(self):
        d = Q.screen_dialog(CLAUDE_ASK_PREVIEW)
        self.assertEqual(d["heading"], "Which layout?")
        self.assertEqual(d["options"][0]["description"], "A | B / C | D")

    def test_permission(self):
        d = Q.screen_dialog(CLAUDE_PERMISSION)
        self.assertTrue(d["heading"].endswith("Do you want to proceed?"))
        self.assertIn("mkdir -p zz", d["heading"])
        self.assertEqual(len(d["options"]), 4)
        self.assertFalse(d["other"])

    def test_plan_feedback_row_is_free_text(self):
        d = Q.screen_dialog(CLAUDE_PLAN)
        self.assertEqual([o["label"] for o in d["options"]], ["Yes, and use auto mode", "Yes, manually approve edits"])
        self.assertTrue(d["other"])
        self.assertIn("Would you like to proceed?", d["heading"])

    def test_unnumbered_cursor_list(self):
        d = Q.screen_dialog(CLAUDE_TRUST)
        self.assertFalse(d["numbered"])
        self.assertEqual([o["label"] for o in d["options"]], ["No, exit", "Yes, I trust this folder"])
        self.assertEqual(d["cursor"], 0)

    def test_codex_question(self):
        d = Q.screen_dialog(CODEX_ASK)
        self.assertEqual(d["heading"], "Which color?")
        self.assertEqual([(o["label"], o["description"]) for o in d["options"]],
                         [("Red (Recommended)", "Select red."), ("Blue", "Select blue.")])
        self.assertTrue(d["other"])

    def test_no_dialog(self):
        self.assertIsNone(Q.screen_dialog(CLAUDE_REPLY))


class Sessions(unittest.TestCase):
    def test_pending_claude_question(self):
        e = [use("b", "AskUserQuestion", ASK_INPUT, "m2"), result("a"), use("a", "Bash", {})]
        self.assertEqual(Q.pending_claude(e)["name"], "AskUserQuestion")

    def test_old_open_call_never_counts(self):
        e = [result("b"), use("b", "Read", {}, "m2"), use("a", "Bash", {})]
        self.assertIsNone(Q.pending_claude(e))

    def test_answered_question(self):
        self.assertIsNone(Q.pending_claude([result("b"), use("b", "AskUserQuestion", ASK_INPUT)]))

    def test_calls_of_one_message_are_one_batch(self):
        calls = [use("d", "Read", {}, "m2"), use("c", "Bash", {}, "m2"), use("b", "Grep", {}, "m2"), use("a", "Bash", {})]
        self.assertEqual(Q.pending_claude(calls)["id"], "d")
        self.assertEqual(Q.pending_claude([result("d"), *calls])["id"], "c")
        self.assertIsNone(Q.pending_claude([result("b"), result("c"), result("d"), *calls]))
        calls[1] = use("c", "AskUserQuestion", ASK_INPUT, "m2")
        self.assertEqual(Q.pending_claude([result("b"), *calls])["id"], "c")

    def test_only_the_messages_of_a_transcript_count(self):
        copy = {**use("a", "Bash", {}), "type": "api-request-blob"}
        self.assertIsNone(Q.pending_claude([copy, result("a"), use("a", "Bash", {})]))
        self.assertEqual(Q.pending_claude([copy, use("b", "Read", {}, "m2"), result("a"), use("a", "Bash", {})])["id"], "b")

    def test_codex_pending(self):
        call = {"type": "response_item", "payload": {"type": "function_call", "name": "request_user_input", "call_id": "c1",
                "arguments": '{"questions":[{"id":"color","header":"Color","question":"Which color?",'
                             '"options":[{"label":"Red","description":"r"},{"label":"Blue","description":"b"}]}]}'}}
        out = {"type": "response_item", "payload": {"type": "function_call_output", "call_id": "c1", "output": "{}"}}
        p = Q.pending_codex([call])
        self.assertEqual(Q.tool_questions("codex", p["input"])[0]["id"], "color")
        self.assertIsNone(Q.pending_codex([out, call]))
        self.assertEqual(Q.pending_codex([call, out, {**call, "payload": {**call["payload"], "call_id": "c0"}}])["id"], "c1")

    def test_claude_questions_normalized(self):
        qs = Q.tool_questions("claude", ASK_INPUT)
        self.assertEqual([q["multi"] for q in qs], [False, True])
        self.assertEqual(qs[1]["options"][2]["preview"], "<>")


class Items(unittest.TestCase):
    def test_session_question_of_a_top_agent(self):
        e = [use("b", "AskUserQuestion", ASK_INPUT)]
        item = Q.build_item(row(), g(kind="question"), CLAUDE_ASK_Q1, e)
        self.assertEqual((item["kind"], item["source"], len(item["questions"]), item["answered"]), ("question", "session", 2, 0))

    def test_partly_answered_in_the_terminal(self):
        e = [use("b", "AskUserQuestion", ASK_INPUT)]
        item = Q.build_item(row(), g(kind="question"), CLAUDE_ASK_Q2, e)
        self.assertEqual((item["answered"], item["questions"][0]["header"]), (1, "Pets"))

    def test_stale_session_falls_back_to_the_screen(self):
        e = [use("b", "AskUserQuestion", {"questions": [{"question": "Another question", "options": []}]})]
        item = Q.build_item(row(), g(kind="question"), CLAUDE_ASK_Q1, e)
        self.assertEqual((item["kind"], item["source"]), ("question", "screen"))
        self.assertEqual(item["questions"][0]["text"], "Which color do you prefer?")

    def test_child_question_hidden_when_its_orchestrator_lives(self):
        e = [use("b", "AskUserQuestion", ASK_INPUT)]
        self.assertIsNone(Q.build_item(row(parent_live=True), g(kind="question"), CLAUDE_ASK_Q1, e))
        self.assertIsNone(Q.build_item(row(parent_live=True), g(kind="question"), CLAUDE_ASK_Q1, []))

    def test_orchestrator_question_shown_even_with_a_parent(self):
        e = [use("b", "AskUserQuestion", ASK_INPUT)]
        item = Q.build_item(row(cwd=ORC, parent_live=True), g(kind="question"), CLAUDE_ASK_Q1, e)
        self.assertTrue(item["orc"])

    def test_tool_approval_takes_free_text(self):
        item = Q.build_item(row(), g(kind="permission", msg="approve Bash: mkdir"), CLAUDE_PERMISSION, [])
        self.assertTrue(item["questions"][0]["other"])

    def test_child_permission_shown(self):
        item = Q.build_item(row(parent_live=True), g(kind="permission", msg="approve Bash: mkdir"), CLAUDE_PERMISSION,
                            [use("a", "Bash", {"command": "mkdir -p zz"})])
        self.assertEqual((item["kind"], item["detail"]), ("permission", "Bash: mkdir -p zz"))

    def test_child_plan_shown(self):
        item = Q.build_item(row(parent_live=True), g(), CLAUDE_PLAN, [use("p", "ExitPlanMode", {"plan": "# Plan"})])
        self.assertEqual((item["kind"], item["detail"], item["questions"][0]["other"]), ("plan", "# Plan", True))

    def test_dialog_and_fallback(self):
        self.assertEqual(Q.build_item(row(), g(kind="permission"), CLAUDE_TRUST, [])["kind"], "permission")
        self.assertEqual(Q.build_item(row(), g(), CLAUDE_TRUST, [])["kind"], "dialog")
        item = Q.build_item(row(), g(), "something odd\nwaiting", [])
        self.assertEqual((item["kind"], item["questions"][0]["other"]), ("fallback", True))

    def test_text_question(self):
        item = Q.build_item(row(status="done"), g(state="done"), CLAUDE_REPLY, [])
        self.assertEqual(item["kind"], "text")
        self.assertIn("Which one should I change", item["detail"])
        self.assertIsNone(Q.build_item(row(status="done", parent_live=True), g(state="done"), CLAUDE_REPLY, []))
        # a plan phrase in reply text is no plan dialog: still a text question for the relay sweep
        words = CLAUDE_REPLY.replace("Which one should I change, the API default or the UI default?",
                                     "All tests pass. Would you like to proceed?")
        item = Q.build_item(row(status="done", parent_live=True), g(state="done"), words, [], allow_child=True)
        self.assertEqual(item["kind"], "text")

    def test_working_agent(self):
        self.assertIsNone(Q.build_item(row(status="working"), g(state="working"), CLAUDE_ASK_Q1, []))

    def test_same_dialog_same_id(self):
        a = Q.build_item(row(), g(kind="permission"), CLAUDE_PERMISSION, [])
        b = Q.build_item(row(), g(kind="permission"), CLAUDE_PERMISSION, [])
        self.assertEqual(a["id"], b["id"])
        self.assertNotEqual(a["id"], Q.build_item(row(), g(kind="permission"), CLAUDE_TRUST, [])["id"])


class Answers(unittest.TestCase):
    def item(self, screen=CLAUDE_ASK_Q1, entries=None, **kw):
        return Q.build_item(row(), g(kind="question"), screen, entries if entries is not None else [use("b", "AskUserQuestion", ASK_INPUT)])

    def run_answer(self, item, answers, screens):
        """`screens`: the screen before any key, then after each `hc keys` call (the last one stays)."""
        sent = []

        def read(_):
            return screens[min(len(sent), len(screens) - 1)]
        with patch.object(Q, "live_rows", return_value=[row()]), patch.object(Q, "item_of", return_value=item), \
                patch.object(Q, "read_screen", side_effect=read), \
                patch.object(Q, "keys", side_effect=lambda addr, *k: sent.append(list(k))), \
                patch.object(Q.S, "hc_get", return_value={"status": {"state": "idle"}}), \
                patch.object(Q.S, "shell_send", side_effect=lambda a, t: (sent.append(["send", t]), (0, "", ""))[1]), \
                patch.object(Q.S, "wait_until", return_value={"status": {"state": "idle"}}), patch.object(Q.time, "sleep"), \
                patch.object(Q.S, "styled_screen", return_value=self.paint):
            note = Q.answer("t1", item["id"], answers)
        return note, sent

    def test_session_question_keys(self):
        item = self.item()
        note, sent = self.run_answer(item, [{"pick": [1]}, {"pick": [0, 2]}], [CLAUDE_ASK_Q1, CLAUDE_ASK_Q2, CLAUDE_ASK_SUBMIT, "done"])
        self.assertEqual(sent, [["2"], ["down"] * 4 + ["enter"], ["1"]])
        self.assertEqual(note, "answered")

    def test_multi_select_toggles_only_the_changes(self):
        item = self.item()
        _, sent = self.run_answer(item, [{"pick": [1]}, {"pick": [1]}], [CLAUDE_ASK_Q1, CLAUDE_ASK_Q2, CLAUDE_ASK_Q2, CLAUDE_ASK_Q2, CLAUDE_ASK_Q2_DOG, CLAUDE_ASK_SUBMIT, "done"])
        self.assertEqual(sent, [["2"], ["1"], ["2"], ["3"], ["down"] * 4 + ["enter"], ["1"]])

    def test_last_tab_question_from_the_screen_submits(self):
        item = Q.build_item(row(), g(kind="question"), CLAUDE_ASK_Q1, [])
        _, sent = self.run_answer(item, [{"pick": [2]}], [CLAUDE_ASK_Q1, CLAUDE_ASK_SUBMIT, "done"])
        self.assertEqual(sent, [["3"], ["1"]])

    def test_free_text_goes_as_a_message(self):
        item = self.item()
        _, sent = self.run_answer(item, [{"pick": [1]}, {"pick": [0], "text": "and a parrot"}], [CLAUDE_ASK_Q1, "done"])
        self.assertEqual(sent[0], ["escape"])
        self.assertEqual(sent[1], ["send", "Answers: Color: Blue (cool) · Pets: Cat, and a parrot"])

    def test_a_reply_quoting_the_next_question_does_not_skip_the_shown_one(self):
        screen = CLAUDE_ASK_Q1.replace("⏺ Which color do you prefer?", "⏺ Two decisions: Which color do you prefer? Which pets do you have?")
        item = self.item(screen)
        self.assertEqual(item.get("answered"), 0)
        self.assertEqual([q["text"] for q in item["questions"]], ["Which color do you prefer?", "Which pets do you have?"])

    def test_a_child_codex_question_without_a_status_kind_stays_hidden(self):
        child = dict(row(parent_live=True), agent="codex")
        self.assertIsNone(Q.build_item(child, g(), CODEX_ASK, []))
        top = Q.build_item(dict(row(), agent="codex"), g(), CODEX_ASK, [])
        self.assertEqual(top["kind"], "question")

    def test_questions_with_the_same_start_are_told_apart(self):
        a = "Do you want me to update the database migration file for the users table?"
        b = "Do you want me to update the database migration file for the orders table?"
        qs = [{"text": t, "options": [{"label": "Yes"}, {"label": "No"}]} for t in (a, b)]
        d = {"heading": a, "options": [{"label": "Yes"}, {"label": "No"}]}
        self.assertTrue(Q.shows_question(d, qs[0], qs))
        self.assertFalse(Q.shows_question(d, qs[1], qs))
        inner = [{"text": t, "options": [{"label": "Yes"}, {"label": "No"}]} for t in ("Keep the cache? Also for the admin API?", "Keep the cache?")]
        d = {"heading": inner[0]["text"], "options": [{"label": "Yes"}, {"label": "No"}]}
        self.assertEqual([Q.shows_question(d, q, inner) for q in inner], [True, False])

    def test_a_question_count_in_a_claude_reply_does_not_hide_a_permission(self):
        screen = CLAUDE_PERMISSION.replace("Bash command", "Question 1/3: ok\n Bash command", 1)
        self.assertEqual(Q.build_item(row(parent_live=True), g(kind="permission"), screen, [])["kind"], "permission")

    def test_submit_text_in_a_reply_presses_nothing(self):
        item = Q.build_item(row(), g(kind="question"), CLAUDE_ASK_Q1, [])
        reply = CLAUDE_ASK_Q2.replace("❯ Ask me two questions", "⏺ Press Submit answers when done")
        note, sent = self.run_answer(item, [{"pick": [0]}], [CLAUDE_ASK_Q1, reply])
        self.assertEqual((note, sent), ("answered", [["1"]]))

    paint = None  # styled_screen in run_answer: None = the styled read failed (the plain text counts)

    def test_free_text_refused_over_an_unsent_draft(self):
        item = self.item()
        with self.assertRaises(Q.Refused):
            self.run_answer(item, [{"pick": [1]}, {"pick": [], "text": "x"}], [CLAUDE_ASK_Q1, "❯ half typed"])

    def test_free_text_goes_over_a_grey_prompt_suggestion(self):
        # A session started before NO PROMPT SUGGESTIONS shows a grey "0" in its empty box: hc read cannot tell it from
        # typed text, the styled paint can.
        item = self.item()
        self.paint = b"\x1b[2J\x1b[H\x1b[0m\xe2\x9d\xaf\xc2\xa0\x1b[38;2;153;153;153m0\x1b[0m\r\n\x1b[1;3H"
        try:
            note, sent = self.run_answer(item, [{"pick": [1]}, {"pick": [], "text": "x"}], [CLAUDE_ASK_Q1, "❯ 0"])
        finally:
            del self.paint
        self.assertEqual(note, "sent as a message")
        self.assertEqual(sent[-1][0], "send")

    def test_session_question_with_a_draft_in_its_free_text_row(self):
        item = Q.build_item(row(), g(kind="question"), CLAUDE_ASK_DRAFT, [use("b", "AskUserQuestion", DRAFT_INPUT)])
        self.assertEqual((item["kind"], item["source"]), ("question", "session"))
        self.assertEqual([o["label"] for o in item["questions"][0]["options"]], ["caracal does it", "[acme4] project review", "Hold it"])
        again = Q.build_item(row(), g(kind="question"), CLAUDE_ASK_DRAFT_MORE, [use("b", "AskUserQuestion", DRAFT_INPUT)])
        self.assertEqual(item["id"], again["id"])

    def test_pick_leaves_the_free_text_row_before_its_digit(self):
        item = Q.build_item(row(), g(kind="question"), CLAUDE_ASK_DRAFT, [use("b", "AskUserQuestion", DRAFT_INPUT)])
        note, sent = self.run_answer(item, [{"pick": [0]}], [CLAUDE_ASK_DRAFT, CLAUDE_ASK_DRAFT_UP, "done"])
        self.assertEqual((note, sent), ("answered", [["up"], ["1"]]))

    def test_pick_leaves_an_empty_free_text_row_too(self):
        item = Q.build_item(row(), g(kind="question"), CLAUDE_ASK_Q1_ON_FREE_ROW, [])
        note, sent = self.run_answer(item, [{"pick": [1]}], [CLAUDE_ASK_Q1_ON_FREE_ROW, CLAUDE_ASK_Q1_UP, "done"])
        self.assertEqual((note, sent), ("answered", [["up"], ["2"]]))

    def test_cursor_stuck_in_the_free_text_row_is_refused(self):
        item = Q.build_item(row(), g(kind="question"), CLAUDE_ASK_DRAFT, [use("b", "AskUserQuestion", DRAFT_INPUT)])
        with patch.object(Q, "wait_screen", side_effect=lambda a, t, s=3.0: (CLAUDE_ASK_DRAFT if t(CLAUDE_ASK_DRAFT) else None)):
            with self.assertRaises(Q.Refused):
                self.run_answer(item, [{"pick": [0]}], [CLAUDE_ASK_DRAFT])

    def test_a_growing_draft_is_no_answer(self):
        with patch.object(Q, "read_screen", return_value=CLAUDE_ASK_DRAFT_MORE), \
                patch.object(Q.S, "hc_get", return_value={"status": {"state": "blocked"}}), patch.object(Q.time, "sleep"), \
                patch.object(Q.time, "time", side_effect=[0, 1, 2, 10]):
            with self.assertRaises(Q.Refused):
                Q.settle("t1", Q.screen_dialog(CLAUDE_ASK_DRAFT))

    def test_multi_select_with_a_draft_is_refused(self):
        with patch.object(Q, "keys") as k:
            with self.assertRaises(Q.Refused):
                Q.pick_on_screen("t1", {"harness": "claude"}, Q.screen_dialog(CLAUDE_ASK_Q2_DRAFT), ["Cat", "Dog", "Fish"], [0])
            k.assert_not_called()

    def test_screen_pick_unnumbered(self):
        item = Q.build_item(row(), g(), CLAUDE_TRUST, [])
        _, sent = self.run_answer(item, [{"pick": [1]}], [CLAUDE_TRUST, "done"])
        self.assertEqual(sent, [["down", "enter"]])

    def test_screen_pick_numbered(self):
        item = Q.build_item(row(), g(kind="permission"), CLAUDE_PERMISSION, [])
        _, sent = self.run_answer(item, [{"pick": [3]}], [CLAUDE_PERMISSION, "done"])
        self.assertEqual(sent, [["4"]])

    def test_changed_dialog_refused(self):
        item = self.item()
        with patch.object(Q, "live_rows", return_value=[row()]), patch.object(Q, "item_of", return_value=dict(item, id="t1:other")):
            with self.assertRaises(Q.Refused):
                Q.answer("t1", item["id"], [{"pick": [0]}, {"pick": [0]}])

    def test_the_answer_command_prints_its_result(self):
        seen = []

        def run(result, *args, answer='{"answers": [{"pick": [0]}]}'):
            out = io.StringIO()
            with patch.object(Q, "answer", side_effect=lambda *a: seen.append(a) or result()), contextlib.redirect_stdout(out):
                return Q.main(["answer", "--terminal", "t1", "--id", "i1", "--answer", answer, *args]), out.getvalue()

        def refuse():
            raise Q.Refused("terminal gone")
        code, out = run(lambda: "answered", "--json")
        self.assertEqual((code, json.loads(out)), (0, {"ok": True, "note": "answered"}))
        self.assertEqual(run(lambda: "answered"), (0, "answered\n"))
        code, out = run(refuse, "--json")
        self.assertEqual((code, json.loads(out)), (3, {"ok": False, "error": "terminal gone"}))
        self.assertEqual(run(refuse), (3, "terminal gone\n"))
        self.assertEqual([a[:3] for a in seen], [("t1", "i1", [{"pick": [0]}])] * 4)
        self.assertEqual(run(refuse, answer="{")[0], 2)

    def test_validation(self):
        item = self.item()
        for bad in ([{"pick": [0]}], [{"pick": [0, 1]}, {"pick": [0]}], [{"pick": [9]}, {"pick": [0]}], [{}, {"pick": [0]}]):
            with self.assertRaises(Q.Refused):
                Q.validate(item, bad)
        perm = Q.build_item(row(), g(kind="permission", msg="trust this folder"), CLAUDE_TRUST, [])
        with self.assertRaises(Q.Refused):
            Q.validate(perm, [{"text": "maybe"}])


SET = {"title": "acme4 review decisions", "intro": "alpha (server) and beta (portal) wait.", "questions": [
    {"agent": "alpha", "header": "Q1", "question": "Block the admin demotion?",
     "options": [{"label": "Block it", "description": "403"}, {"label": "Keep"}]},
    {"agent": "beta", "header": "Batches", "text": "Which optional batches?", "multiSelect": True,
     "options": ["Renames", "Removals", "Dedup"]}]}


class QuestionSets(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = patch.object(Q, "SETS_DIR", self.tmp.name)
        self.dir.start()
        self.orc = dict(row(addr="t9", cwd=ORC, status="done"), name="")

    def tearDown(self):
        self.dir.stop()
        self.tmp.cleanup()

    def publish(self, data=SET, me="t9", cwd=None):
        live = [{"address": me, "cwd": cwd or ORC}]
        with patch.dict(Q.os.environ, {"HC_TERMINAL_ID": me}), patch.object(Q.S, "hc_live", return_value=live):
            return Q.ask(data)

    def test_normalized(self):
        s = Q.normalize_set(SET)
        self.assertEqual([q["id"] for q in s["questions"]], ["1", "2"])
        self.assertEqual(s["questions"][0]["text"], "Block the admin demotion?")
        self.assertTrue(s["questions"][1]["multi"] and all(q["other"] for q in s["questions"]))
        self.assertEqual([o["label"] for o in s["questions"][1]["options"]], ["Renames", "Removals", "Dedup"])

    def test_bad_sets_refused(self):
        for bad in ([], {"questions": []}, {"questions": [{"text": ""}]}, {"questions": [{"text": "x", "other": False}]},
                    {"questions": [{"text": "x", "options": [{"label": ""}]}]},
                    {"questions": [{"text": "x", "id": "a"}, {"text": "y", "id": "a"}]},
                    {"questions": [{"text": f"q{n}"} for n in range(Q.SET_MAX_QUESTIONS + 1)]}):
            with self.assertRaises(Q.Refused):
                Q.normalize_set(bad)

    def test_only_an_orchestrator_publishes(self):
        with self.assertRaises(Q.Refused):
            self.publish(cwd="/work/repo")
        with patch.dict(Q.os.environ, {}, clear=True), self.assertRaises(Q.Refused):
            Q.ask(SET)

    def test_the_permanent_orchestrator_is_called_overseer(self):
        own = dict(row(cwd=ORC), name=Q.owners.OVERSEER, where=None)
        self.assertEqual([Q.owners.place(own), Q.owners.place(row())], ["overseer / overseer", "[acme1] task / [portal] ui"])

    def test_scan_shows_the_set_and_hides_the_text_item(self):
        self.publish()
        text = {"id": "t9:x", "kind": "text", "terminal": "t9", "questions": []}
        with patch.object(Q, "item_of", return_value=text):
            items = Q.safe_items(self.orc)
        self.assertEqual([i["kind"] for i in items], ["set"])
        self.assertEqual(items[0]["questions"][1]["agent"], "beta")
        perm = dict(text, kind="permission")
        perm_row = dict(self.orc, cwd="/work/repo")
        with patch.object(Q, "item_of", return_value=perm):
            self.assertEqual([i["kind"] for i in Q.safe_items(self.orc)], ["set", "permission"])
            # no set for a worker's row, even with a file of its address
            self.assertEqual([i["kind"] for i in Q.safe_items(perm_row)], ["permission"])

    def test_feed_never_shows_a_text_item(self):
        # QUESTIONS ONLY IN THE QUESTION TOOL: a question asked only in reply text is no
        # proposed question; the relay sweep (scan --children) still reads it.
        text = {"id": "t9:x", "kind": "text", "terminal": "t9", "questions": []}
        with patch.object(Q, "item_of", return_value=text):
            self.assertEqual(Q.safe_items(dict(self.orc, cwd="/work/repo")), [])
            self.assertEqual(Q.safe_items(self.orc), [])
        with patch.object(Q, "item_of", side_effect=lambda r, allow_child=False: text if allow_child else None):
            self.assertEqual([i["kind"] for i in Q.safe_items(dict(self.orc, cwd="/work/repo"), children=True)], ["text"])

    def test_children_scan_reads_only_own_children(self):
        rows = [dict(row(addr="c1", parent_live=True), parent="t9"), dict(row(addr="c2"), parent="t8", owner="t8"),
                dict(row(addr="c3"), parent="gone", owner="t9"), dict(row(addr="c4", cwd=ORC), parent="t9")]
        seen = []
        with patch.dict(Q.os.environ, {"HC_TERMINAL_ID": "t9"}), patch.dict(Q.S.CLEAN_ENV, {"HC_TERMINAL_ID": "t9"}), \
                patch.object(Q, "live_rows", return_value=rows), \
                patch.object(Q, "item_of", side_effect=lambda r, allow_child=False: seen.append((r["address"], allow_child)) or None):
            Q.scan(children=True)
        self.assertEqual(sorted(seen), [("c1", True), ("c3", True), ("c4", True)])
        # a child's question shows with allow_child
        child = row(parent_live=True)
        self.assertIsNone(Q.build_item(child, g(kind="question"), CLAUDE_ASK_Q1, [use("b", "AskUserQuestion", ASK_INPUT)]))
        item = Q.build_item(child, g(kind="question"), CLAUDE_ASK_Q1, [use("b", "AskUserQuestion", ASK_INPUT)], allow_child=True)
        self.assertEqual(item["kind"], "question")

    def test_answer_writes_the_files_sends_one_line_and_retires_the_set(self):
        self.publish()
        item = Q.set_item_of(self.orc)
        sent = []
        with patch.object(Q, "live_rows", return_value=[self.orc]), patch.object(Q, "item_of", return_value=None), \
                patch.object(Q.S, "hc_get", return_value={"status": {"state": "done"}}), \
                patch.object(Q, "read_screen", return_value=""), patch.object(Q.S, "typed_draft", return_value=None), \
                patch.object(Q.S, "shell_send", side_effect=lambda a, t: (sent.append((a, t)), (0, "", ""))[1]):
            note = Q.answer("t9", item["id"], [{"pick": [0]}, {"pick": [0, 2], "text": "and the font"}])
        self.assertEqual(note, "sent to its Orchestrator")
        self.assertEqual(len(sent), 1)
        addr, line = sent[0]
        self.assertEqual(addr, "t9")
        self.assertLessEqual(len(line), Q.LINE_MAX)
        self.assertNotIn("\n", line)
        self.assertTrue(line.endswith(Q.set_path("t9", ".answers.md")))
        md = Path(Q.set_path("t9", ".answers.md")).read_text()
        self.assertIn("## alpha · Q1", md)
        self.assertIn("Answer: Renames; Dedup", md)
        self.assertIn("Note: and the font", md)
        data = json.loads(Path(Q.set_path("t9", ".answers.json")).read_text())
        self.assertEqual(data["answers"][1]["picked"], ["Renames", "Dedup"])
        self.assertFalse(Q.os.path.exists(Q.set_path("t9")))
        self.assertTrue(Q.os.path.exists(Q.set_path("t9", ".answered.json")))
        self.assertIsNone(Q.set_item_of(self.orc))

    def test_answer_refused_while_its_orchestrator_is_blocked(self):
        self.publish()
        item = Q.set_item_of(self.orc)
        with patch.object(Q, "live_rows", return_value=[self.orc]), patch.object(Q, "item_of", return_value=None), \
                patch.object(Q.S, "hc_get", return_value={"status": {"state": "blocked"}}), \
                patch.object(Q.S, "shell_send") as send:
            with self.assertRaises(Q.Refused):
                Q.answer("t9", item["id"], [{"pick": [1]}, {"pick": [0]}])
        send.assert_not_called()
        self.assertTrue(Q.os.path.exists(Q.set_path("t9")))

    def test_a_replaced_set_refuses_the_old_answer(self):
        self.publish()
        old = Q.set_item_of(self.orc)
        self.publish(dict(SET, title="other"))
        with patch.object(Q, "live_rows", return_value=[self.orc]), patch.object(Q, "item_of", return_value=None):
            with self.assertRaises(Q.Refused):
                Q.answer("t9", old["id"], [{"pick": [0]}, {"pick": [0]}])

    def test_set_replaced_after_the_scan_is_never_retired(self):
        self.publish()
        item = Q.set_item_of(self.orc)
        self.publish(dict(SET, title="newer"))  # published again after the panel read it
        with patch.object(Q.S, "hc_get", return_value={"status": {"state": "done"}}), \
                patch.object(Q, "read_screen", return_value=""), patch.object(Q.S, "typed_draft", return_value=""), \
                patch.object(Q.S, "shell_send") as send:
            with self.assertRaises(Q.Refused):
                Q.answer_set("t9", item, [{"pick": [0]}, {"pick": [0]}])
        send.assert_not_called()
        self.assertEqual(Q.read_set("t9")["title"], "newer")
        self.assertEqual([f for f in Q.os.listdir(self.tmp.name)], ["t9.json"])

    def test_failed_send_puts_the_set_back(self):
        self.publish()
        item = Q.set_item_of(self.orc)
        with patch.object(Q.S, "hc_get", return_value={"status": {"state": "done"}}), \
                patch.object(Q, "read_screen", return_value=""), patch.object(Q.S, "typed_draft", return_value=""), \
                patch.object(Q.S, "shell_send", return_value=(1, "", "gone")):
            with self.assertRaises(Q.Refused):
                Q.answer_set("t9", item, [{"pick": [0]}, {"pick": [0]}])
        self.assertEqual(Q.set_item_of(self.orc)["id"], item["id"])

    def test_title_is_one_line(self):
        self.assertEqual(Q.normalize_set(dict(SET, title="acme4\n review  decisions"))["title"], "acme4 review decisions")

    def test_children_scan_needs_the_callers_address(self):
        with patch.dict(Q.os.environ, {}, clear=True), patch.object(Q, "live_rows", return_value=[]):
            with self.assertRaises(Q.Refused):
                Q.scan(children=True)

    def test_a_failing_screen_never_hides_the_set(self):
        self.publish()
        with patch.object(Q, "item_of", side_effect=RuntimeError("bad screen")):
            self.assertEqual([i["kind"] for i in Q.safe_items(self.orc)], ["set"])

    def test_long_title_fits_the_line(self):
        line = Q.set_line("x" * 400, Q.set_path("t9", ".answers.md"))
        self.assertLessEqual(len(line), Q.LINE_MAX)



class ReviewChatRows(unittest.TestCase):
    def test_the_review_chat_is_never_an_item(self):
        import os
        chat = {"address": "tC", "agent": "claude-code", "cwd": os.path.join(Q.S.WORKSPACE, ".review-chat", "spT"), "state": "live"}
        work = {"address": "tW", "agent": "claude-code", "cwd": "/w/repo-1", "state": "live"}
        with patch.object(Q.S, "hc_live", return_value=[chat, work]), patch.object(Q.S, "herdr_ls", return_value=None), \
                patch.dict(Q.os.environ, {}, clear=True):
            self.assertEqual([r["address"] for r in Q.live_rows()], ["tW"])


class Owned(unittest.TestCase):
    """QUESTION OWNERS: whose question items the panel feed shows."""

    def feed(self, rows, home=ORC):
        def hc(addr, parent=None, cwd="/w/repo"):
            return {"address": addr, "parent": parent, "cwd": cwd, "agent": "claude-code", "status": "blocked", "state": "live",
                    "name": addr, "where": "[acme1] task / tab"}
        rows = [hc(*r) for r in rows]
        with patch.object(Q.S, "hc_live", return_value=rows), patch.object(Q.S.integration, "ORCHESTRATOR_DIR", home), \
                patch.object(Q.S.integration, "ORC_SPACES", ("orchestrator",)), \
                patch.object(Q.S.integration, "in_orchestrator_home", lambda p: bool(home) and (p or "").startswith(home)), \
                patch.object(Q.S, "herdr_ls", return_value=None), patch.object(Q.S, "hc_get", return_value=g(kind="question")), \
                patch.object(Q.S, "hc_ask", return_value=({}, {})), patch.object(Q, "read_screen", return_value=CLAUDE_ASK_Q1), \
                patch.object(Q, "session_entries", return_value=[use("b", "AskUserQuestion", ASK_INPUT)]), \
                patch.dict(Q.os.environ, {"HC_TERMINAL_ID": ""}):
            return {i["terminal"]: i["orc"] for i in Q.scan()}

    def test_a_dead_parent_with_an_orchestrator_in_the_space(self):
        self.assertEqual(self.feed([("w", "gone"), ("o", None, ORC)]), {"o": True})

    def test_a_dead_parent_with_none_in_the_space(self):
        self.assertEqual(self.feed([("w", "gone")]), {"w": False})

    def test_an_orchestrator_by_children(self):
        self.assertEqual(self.feed([("old", None, "/w/other"), ("w", "old"), ("lost", "gone")]), {"old": True})

    def test_no_orchestrator_folder_set(self):
        self.assertEqual(self.feed([("w", "gone"), ("o", None, ORC), ("k", "o")], home=""), {"w": False, "o": True})


if __name__ == "__main__":
    unittest.main()
