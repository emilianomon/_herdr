import contextlib
import importlib.util
import io
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('agent_notify', Path(__file__).with_name('agent-notify.py'))
notify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notify)
kind = notify.S.reply_kind


class KindTests(unittest.TestCase):
    def test_plan_prompt(self):
        self.assertEqual(kind('Plan ready\nImplement this plan?\n› ', 'done'), 'Plan waiting')

    def test_review_the_plan_in_a_reply_is_not_a_plan_prompt(self):
        screen = '❯ wrap it up\n⏺ Done. Pushed the branch; review the plan in docs/plan.md before the next step.\n❯ \n? for shortcuts'
        self.assertEqual(kind(screen, 'done'), 'Finished')

    def test_blocked(self):
        self.assertEqual(kind('Run this command\n› ', 'blocked'), 'Answer needed')

    def test_question_at_turn_end(self):
        self.assertEqual(kind('Should I restore them?\n\n› \n  ? for shortcuts', 'done'), 'Answer needed')

    def test_waiting_callout_is_not_a_question(self):
        self.assertEqual(kind('▎ 🟡 **Plan waiting** · `acme1-server-heron`\n❯ ', 'done'), 'Finished')

    def test_status_rows_are_not_a_question(self):
        screen = ('❯ status\n⏺ beta applied the removals.\n  │ Migrations │ 🟡 0081 not on staging │ 🟡 run 0081 on staging │\n'
                  '✻ Worked for 5s · done 9:56 AM\n❯ \n  ? for shortcuts')
        self.assertEqual(kind(screen, 'done'), 'Finished')

    def test_relayed_question(self):
        screen = '❯ status\n⏺ ▎ 🟡 Answer needed · `acme1-server-heron`\n  ▎ Should it keep the old route?\n❯ '
        self.assertEqual(kind(screen, 'done'), 'Answer needed')

    def test_recap_after_turn_footer(self):
        screen = ('❯ go\n⏺ Done: 3 files changed.\n✻ Worked for 5s · done 9:56 AM\n'
                  '※ recap: The server is done. Should the portal follow next?\n❯ \n  ? for shortcuts')
        self.assertEqual(kind(screen, 'done'), 'Finished')

    def test_recap_without_turn_footer(self):
        screen = ('❯ go\n⏺ Done: 3 files changed.\n※ recap: The server is done. Should the portal\n'
                  '  follow next?\n❯ \n  ? for shortcuts')
        self.assertEqual(kind(screen, 'done'), 'Finished')

    def test_recap_is_not_a_plan_prompt(self):
        screen = '❯ go\n⏺ Done.\n※ recap: The user may keep planning later.\n❯ \n  ? for shortcuts'
        self.assertEqual(kind(screen, 'done'), 'Finished')

    def test_question_before_turn_footer(self):
        screen = '❯ go\n⏺ 28 files are deleted. Restore them?\n✻ Worked for 5s · done 9:56 AM\n❯ \n  ? for shortcuts'
        self.assertEqual(kind(screen, 'done'), 'Answer needed')

    def test_claude_echoed_user_question(self):
        screen = '❯ why does the build fail?\n  and the tests?\n\n⏺ The lockfile was stale; fixed.\n✻ Worked for 1m\n───\n❯ \n───\n  ? for shortcuts'
        self.assertEqual(kind(screen, 'idle'), 'Finished')

    def test_codex_echoed_user_question(self):
        screen = '› can you check the logs?\n\n• Checked: no errors.\n  Worked for 6s\n› Ask Codex to do anything\n  ? for shortcuts'
        self.assertEqual(kind(screen, 'done'), 'Finished')

    def test_answered_question_then_finish(self):
        screen = '⏺ Restore the files?\n❯ yes\n⏺ Restored 28 files.\n❯ \n  ? for shortcuts'
        self.assertEqual(kind(screen, 'done'), 'Finished')

    def test_reply_question_after_user_prompt(self):
        screen = '❯ check the clone\n⏺ 28 files are deleted.\n  Should I restore them?\n❯ \n  ? for shortcuts'
        self.assertEqual(kind(screen, 'done'), 'Answer needed')

    def test_tool_output_question_mark(self):
        screen = '❯ fix the query\n⏺ Update(src/db.ts)\n  ⎿  Updated src/db.ts\n     12 +  WHERE id = ?\n⏺ Fixed the query; ts passes.\n❯ \n  ? for shortcuts'
        self.assertEqual(kind(screen, 'done'), 'Finished')

    def test_interrupted_turn(self):
        screen = '❯ run it\n⏺ Bash(pnpm test)\n  ⎿  Interrupted · What should Claude do instead?\n❯ \n  ? for shortcuts'
        self.assertEqual(kind(screen, 'idle'), 'Finished')

    def test_question_after_tool_calls(self):
        screen = '› check it\n• Ran git status\n  └ 28 deleted\n• 28 files are deleted. Restore them?\n› Ask Codex to do anything'
        self.assertEqual(kind(screen, 'done'), 'Answer needed')

    def test_codex_question_then_options(self):
        screen = '› check the clone\n• 28 files are deleted. Which set should I restore?\n  • the 6 agent files\n  • all 28 files\n  Worked for 6s\n› Ask Codex to do anything\n  ? for shortcuts'
        self.assertEqual(kind(screen, 'done'), 'Answer needed')

    def test_agent_notice_after_question(self):
        screen = '❯ check it\n⏺ Restore the 28 files?\n⏺ Agent "Bug finder" finished · 29s\n❯ \n  ? for shortcuts'
        self.assertEqual(kind(screen, 'done'), 'Answer needed')

    def test_codex_reply_starting_with_tool_word(self):
        screen = '› add the endpoint\n• Edited src/a.ts (+3 -1)\n  └ src/a.ts\n• Added the GET /x endpoint. Should I also update the portal client?\n  Worked for 1m\n› Ask Codex to do anything'
        self.assertEqual(kind(screen, 'done'), 'Answer needed')

    def test_codex_read_reply_question(self):
        screen = '› check\n• Read the logs: the job failed twice. Should I restart it?\n› Ask Codex to do anything'
        self.assertEqual(kind(screen, 'done'), 'Answer needed')

    def test_indented_prompt_in_reply(self):
        screen = '❯ run the tests\n⏺ Which suite should I run?\n  ❯ pnpm test\n❯ \n  ? for shortcuts'
        self.assertEqual(kind(screen, 'done'), 'Answer needed')

    def test_plain_finish(self):
        self.assertEqual(kind('Done: 3 files changed.\n› \n  ? for shortcuts', 'done'), 'Finished')


CLAUDE_PLAN = ('   3. Verify by reading hello.txt back.\n'
               '  ────────────────────────\n'
               '   Claude has written up a plan and is ready to execute. Would you like to proceed?\n\n'
               '   ❯ 1. Yes, and use auto mode\n'
               '     2. Yes, manually approve edits\n'
               '     3. Tell Claude what to change\n'
               '        shift+tab to approve with this feedback\n\n'
               '   ctrl+g to edit in VS Code · ~/.claude/plans/x.md\n')
# Narrow panes wrap the heading (seen at 84 columns).
CLAUDE_PLAN_WRAPPED = CLAUDE_PLAN.replace(
    'execute. Would you like to proceed?', 'execute. Would you like to\n   proceed?')
CLAUDE_PLAN_WRAPPED_3 = CLAUDE_PLAN.replace(
    'Claude has written up a plan and is ready to execute. Would you like to proceed?',
    'Claude has written up a plan and is ready\n   to execute. Would you like to\n   proceed?')
CODEX_PLAN = '  Implement this plan?\n\n› 1. Yes, implement this plan\n  2. No, stay in Plan mode\nenter select · esc back\n'
QUESTION = ('│ Which do you want?\n\n❯ 1. Local (Recommended)\n     Same UI.\n  2. Verbatim\n  3. Type something.\n'
            '────\n  4. Chat about this\n\nEnter to select · Tab/Arrow keys to navigate · Esc to cancel\n')


class PlanDialogTests(unittest.TestCase):
    dialog = staticmethod(notify.S.plan_dialog)

    def test_claude_auto_mode(self):
        self.assertEqual(self.dialog(CLAUDE_PLAN), ['1'])

    def test_claude_auto_accept_without_auto_mode(self):
        screen = CLAUDE_PLAN.replace('1. Yes, and use auto mode', '1. Yes, clear context and auto-accept edits') \
            .replace('2. Yes, manually approve edits', '2. Yes, auto-accept edits\n     3. Yes, manually approve edits') \
            .replace('3. Tell Claude', '4. Tell Claude')
        self.assertEqual(self.dialog(screen), ['2'])

    def test_claude_label_with_a_hint(self):
        screen = CLAUDE_PLAN.replace('1. Yes, and use auto mode', '1. Yes, clear context and auto-accept edits') \
            .replace('2. Yes, manually approve edits', '2. Yes, auto-accept edits (shift+tab)')
        self.assertEqual(self.dialog(screen), ['2'])

    def test_claude_without_a_yes_choice(self):
        self.assertIsNone(self.dialog(CLAUDE_PLAN.replace('1. Yes, and use auto mode', '1. Yes, manually approve')))

    def test_claude_answered_dialog(self):
        self.assertIsNone(self.dialog(CLAUDE_PLAN + '\n'.join(f'⏺ line {i}' for i in range(40))))

    def test_claude_wrapped_heading(self):
        for screen in (CLAUDE_PLAN_WRAPPED, CLAUDE_PLAN_WRAPPED_3,
                       CLAUDE_PLAN.replace('execute. Would you like to proceed?', 'execute. Would\n   you like to proceed?')):
            self.assertEqual(self.dialog(screen), ['1'], screen)
            self.assertEqual(kind(screen, 'blocked'), 'Plan waiting')

    def test_claude_proceed_without_the_heading(self):
        screen = CLAUDE_PLAN.replace('execute. Would you like to proceed?', 'execute. Shall we\n   proceed?')
        self.assertIsNone(self.dialog(screen))
        far = CLAUDE_PLAN.replace('execute. Would you like to proceed?', 'Would you like to\n   a\n   b\n   proceed?')
        self.assertIsNone(self.dialog(far))

    def test_codex(self):
        self.assertEqual(self.dialog(CODEX_PLAN), ['1', 'enter'])

    def test_question_dialog_is_not_a_plan(self):
        self.assertIsNone(self.dialog(QUESTION))

    def test_recap_is_not_a_plan(self):
        self.assertIsNone(self.dialog('❯ go\n⏺ Done.\n※ recap: The user may keep planning later.\n❯ \n  ? for shortcuts'))


class Hermetic(unittest.TestCase):
    """No real shared.json or REVIEW THE PLAN FIRST request dir: still_on reads both."""
    def setUp(self):
        import tempfile
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.plans_off_dir = Path(tmp.name) / 'plans-off'
        for p in (patch.object(notify, 'SHARED', f'{tmp.name}/shared.json'),
                  patch.object(notify.S, 'PLANS_OFF_DIR', str(self.plans_off_dir)),
                  patch.object(notify.S, 'PLANS_ON_DIR', str(Path(tmp.name) / 'plans-on'))):
            p.start()
            self.addCleanup(p.stop)


class MainTests(Hermetic):
    def run_main(self, *args, front, screen='All done.\n› '):
        out = io.StringIO()
        argv = ['agent-notify.py', '--terminal', 't1', '--status', 'done', '--from', 'working', '--where', 's / t', '--dry-run', *args]
        with patch.object(sys, 'argv', argv), patch.object(notify, 'herdr_front', return_value=front), \
                patch.object(notify.S, 'sh', return_value=(0, screen, '')), contextlib.redirect_stdout(out):
            notify.main()
        return out.getvalue().strip()

    def test_other_tab_while_herdr_front_notifies(self):
        self.assertEqual(self.run_main(front=True), 'Finished: s / t')

    def test_shown_terminal_while_herdr_front_skips(self):
        self.assertEqual(self.run_main('--shown', front=True), 'skip Finished: s / t')
        self.assertEqual(self.run_main('--shown', '--status', 'blocked', front=True), 'skip Answer needed: s / t')

    def test_shown_terminal_while_herdr_behind_notifies(self):
        self.assertEqual(self.run_main('--shown', front=False), 'Finished: s / t')

    def test_auto_approve_plan(self):
        self.assertEqual(self.run_main('--auto-approve', front=False, screen=CLAUDE_PLAN), 'Plan approved: s / t')

    def test_plan_waiting_without_auto_approve(self):
        self.assertEqual(self.run_main(front=False, screen=CLAUDE_PLAN), 'Plan waiting: s / t')

    def test_auto_approve_wrapped_plan(self):
        self.assertEqual(self.run_main('--auto-approve', front=False, screen=CLAUDE_PLAN_WRAPPED), 'Plan approved: s / t')

    def test_auto_approve_on_screen_skips_the_note(self):
        self.assertEqual(self.run_main('--auto-approve', '--shown', front=True, screen=CLAUDE_PLAN), 'skip Plan approved: s / t')

    def test_quiet_only_prints_the_kind(self):
        def never(*_args, **_kwargs):
            raise AssertionError('quiet must only read')
        for screen, title in ((CLAUDE_PLAN, 'Plan waiting'), (QUESTION, 'Answer needed')):
            argv = ['agent-notify.py', '--terminal', 't1', '--quiet', '--status', 'blocked', '--where', 's / t']
            out = io.StringIO()
            with patch.object(sys, 'argv', argv), patch.object(notify, 'read', return_value=screen), \
                    patch.multiple(notify, send=never, clear=never, approve=never, accept_account_move=never, log=never), \
                    patch.object(notify.F, 'on', return_value=True), contextlib.redirect_stdout(out):
                notify.main()
            self.assertEqual(out.getvalue().strip(), f'skip {title}: s / t')

    def test_auto_approve_without_a_plan(self):
        self.assertEqual(self.run_main('--auto-approve', front=False), 'Finished: s / t')

    def test_approve_only(self):
        self.assertEqual(self.run_main('--approve-only', front=False, screen=CODEX_PLAN), 'Plan approved: s / t')
        self.assertEqual(self.run_main('--approve-only', front=False), 'none')

    def test_approve_keys_and_check(self):
        calls = []
        screens = iter([(0, '', ''), (0, CLAUDE_PLAN, ''), (0, '⏺ Writing hello.txt\n', '')])
        with patch.object(notify.S, 'sh', side_effect=lambda args, timeout: (calls.append(args), next(screens))[1]), \
                patch.object(notify.time, 'sleep'):
            self.assertTrue(notify.approve('t1', CLAUDE_PLAN, False))
        self.assertEqual(calls[0][1:], ['keys', 't1', '1'])
        self.assertEqual(len(calls), 3, 'stops reading once the dialog is gone')

    def test_failed_read_is_not_an_approval(self):
        with patch.object(notify.S, 'sh', side_effect=[(0, '', '')] + [(1, '', 'timeout')] * 8), \
                patch.object(notify.time, 'sleep'):
            self.assertFalse(notify.approve('t1', CLAUDE_PLAN, False))


class LateDialogTests(Hermetic):
    """herdr-core turns a Claude terminal `blocked` (approve plan) before a long plan dialog is drawn."""
    DRAWING = '⏺ Updated plan\n  ⎿  /plan to preview\n'
    DONE = '⏺ Writing hello.txt\n'
    PLAN, KEYS = (0, CLAUDE_PLAN, ''), (0, '', '')

    def run_approve(self, screens, hint, on=True, screen=None):
        calls = []
        replies = iter(screens)
        with patch.object(notify.S, 'sh', side_effect=lambda args, timeout: (calls.append(args), next(replies))[1]), \
                patch.object(notify.time, 'sleep'), patch.object(notify, 'still_on', return_value=on):
            info = {}
            ok = notify.approve('t1', screen or self.DRAWING, False, wait=lambda: hint, info=info)
        return ok, info, [c[1:] for c in calls if c[1] == 'keys']

    def test_waits_for_the_dialog_with_a_pending_plan(self):
        ok, info, keys = self.run_approve([(0, self.DRAWING, ''), self.PLAN, self.PLAN, self.KEYS, (0, self.DONE, '')], True)
        self.assertTrue(ok)
        self.assertEqual(keys, [['keys', 't1', '1']])
        self.assertEqual((info['result'], info['reads']), ('approved', 5))

    def test_late_dialog_must_hold_one_read_before_the_keys(self):
        ok, info, keys = self.run_approve([self.PLAN, (0, self.DRAWING, '')] * 8, True)
        self.assertFalse(ok)
        self.assertEqual((keys, info['result']), ([], 'no dialog'))

    def test_turned_off_during_the_wait(self):
        ok, info, keys = self.run_approve([self.PLAN, self.PLAN], True, on=False)
        self.assertFalse(ok)
        self.assertEqual((keys, info['result']), ([], 'turned off'))

    def test_no_wait_without_a_pending_plan(self):
        ok, info, keys = self.run_approve([], False)
        self.assertFalse(ok)
        self.assertEqual((keys, info['reads'], info['result']), ([], 1, 'no dialog'))

    def test_pending_plan_that_never_shows(self):
        ok, info, _ = self.run_approve([(0, self.DRAWING, '')] * 16, True)
        self.assertFalse(ok)
        self.assertEqual((info['reads'], info['result']), (17, 'no dialog'))

    def test_keys_failed_keeps_the_hc_error(self):
        ok, info, keys = self.run_approve([(1, '', 'hc: terminal t1 is gone\n')], True, screen=CLAUDE_PLAN)
        self.assertFalse(ok)
        self.assertEqual((len(keys), info['result'], info['error']), (1, 'keys failed', 'hc: terminal t1 is gone'))

    def test_dialog_that_stays_gets_the_keys_once(self):
        ok, info, keys = self.run_approve([self.PLAN, self.PLAN, self.KEYS] + [self.PLAN] * 8, True)
        self.assertFalse(ok)
        self.assertEqual((len(keys), info['result']), (1, 'stayed'))

    def test_pending_plan_status(self):
        def status(msg):
            return '{"status": {"app": "claude-code", "kind": "permission", "msg": "%s", "state": "blocked"}}' % msg
        with patch.object(notify.S, 'sh', return_value=(0, status('approve plan'), '')):
            self.assertTrue(notify.plan_pending('t1'))
        for other in ('approve Bash: cat docs/plan.md', 'approve Write: ~/.claude/plans/x.md'):
            with patch.object(notify.S, 'sh', return_value=(0, status(other), '')):
                self.assertFalse(notify.plan_pending('t1'), other)
        with patch.object(notify.S, 'sh', return_value=(0, '{"status": {"state": "blocked"}}', '')):
            self.assertFalse(notify.plan_pending('t1'))

    def test_still_on(self):
        for shared, on in (({}, True), ({'herdr-plans.auto': False}, True), ({'herdr-plans.off': ['t1']}, False),
                           ({'herdr-plans.off': ['t2']}, True), ([], True)):
            with patch.object(notify.S, 'read_json', return_value=shared):
                self.assertEqual(notify.still_on('t1'), on, shared)

    def test_review_plan_request_turns_it_off(self):
        notify.S.plans_off_request('t1')
        self.assertTrue((self.plans_off_dir / 't1').exists())
        self.assertFalse(notify.still_on('t1'))
        self.assertTrue(notify.still_on('t2'))
        with self.assertRaises(ValueError):
            notify.S.plans_off_request('../x')

    def test_plans_on_request_drops_a_pending_off_request(self):
        on_dir = self.plans_off_dir.parent / 'plans-on'
        with patch.object(notify.S, 'PLANS_ON_DIR', str(on_dir)), \
                patch.object(notify.S, 'hc_get', side_effect=lambda t: {'tern': {'address': 't1'}}.get(t)):
            notify.S.plans_off_request('t1')
            self.assertEqual(notify.S.plans_on('tern'), 't1')
            self.assertTrue((on_dir / 't1').exists())
            self.assertFalse((self.plans_off_dir / 't1').exists())
            self.assertFalse(notify.S.plans_off_pending('t1'))
            self.assertEqual(notify.S.plans_on('tern'), 't1')  # again: no error, one file
            self.assertEqual([x.name for x in on_dir.iterdir()], ['t1'])
            with self.assertRaises(ValueError):
                notify.S.plans_on('nobody')
            notify.S.plans_off_request('t1')  # a newer review-plan request drops the pending plans-on one
            self.assertFalse((on_dir / 't1').exists())
            self.assertTrue((self.plans_off_dir / 't1').exists())

    def test_first_read_dialog_waits_for_a_review_plan_request(self):
        notify.S.plans_off_request('t1')
        ok, info, keys = self.run_approve([], True, screen=CLAUDE_PLAN)
        self.assertFalse(ok)
        self.assertEqual((keys, info['result']), ([], 'turned off'))

    def test_first_read_dialog_trusts_tab_namer_over_a_stale_shared_json(self):
        """A turn-on: tab-namer checked the off list; shared.json may still list the terminal as off."""
        ok, info, keys = self.run_approve([self.KEYS, (0, self.DONE, '')], True, on=False, screen=CLAUDE_PLAN)
        self.assertTrue(ok)
        self.assertEqual(keys, [['keys', 't1', '1']])


ACCOUNT_DIALOG = """❯ <hc>t3j0 heron hit an error</hc>
▔▔▔▔▔▔▔▔▔▔▔▔
  This session belongs to another account

  Started as    team@example.com (Example Org)
  Logged in as  me@example.com (Example Org)

{0}Exit Claude Code
{1}Change login
{2}Copy to me@example.com (Example Org) and continue
{3}Continue, and don't ask again for team@example.com (Example Org) →
    me@example.com (Example Org)


  Enter to confirm · Esc to exit
"""
SHARE_DIALOG = """▔▔▔▔▔▔▔▔▔▔▔▔
  Continue this session as me@example.com (Example Org)?

  Continuing this conversation in a new account shares its history, including the files that Claude
  read, with that account. Its organization's admins may be able to read it. You won't be asked again
  about sessions started as team@example.com (Example Org) while you're logged
  in as me@example.com (Example Org).

{0}Continue
{1}Go Back


  Enter to confirm · Esc to cancel
"""


def at(template, row, n):
    return template.format(*["  ❯ " if i == row else "    " for i in range(n)])


ORGS = {"team@example.com": {"org-1"}, "me@example.com": {"org-1"}, "other@example.com": {"org-2"}}


class AccountMoveTests(Hermetic):
    """ACCOUNT MOVES PRE-APPROVED fallback: Claude Code's account dialog after a subscription rotation."""

    def test_dialogs_are_read(self):
        d = notify.S.claude_account_dialog(at(ACCOUNT_DIALOG, 0, 4))
        self.assertEqual((d["kind"], d["from"], d["to"], d["keys"]),
                         ("account", "team@example.com", "me@example.com", ["down", "down", "down", "enter"]))
        self.assertEqual(notify.S.claude_account_dialog(at(ACCOUNT_DIALOG, 3, 4))["keys"], ["enter"])
        d = notify.S.claude_account_dialog(at(SHARE_DIALOG, 1, 2))
        self.assertEqual((d["kind"], d["from"], d["to"], d["keys"]), ("share", "team@example.com", "me@example.com", ["up", "enter"]))

    def test_using_label(self):
        d = notify.S.claude_account_dialog(at(ACCOUNT_DIALOG, 0, 4).replace("Logged in as", "Using       "))
        self.assertEqual((d or {}).get("keys"), ["down", "down", "down", "enter"])

    def test_not_a_dialog(self):
        for screen in ("⏺ This session belongs to another account, so nothing was sent.\n❯ ",
                       at(ACCOUNT_DIALOG, 0, 4) + "⏺ later reply\n❯ \n───\n  ? for shortcuts\n",
                       at(ACCOUNT_DIALOG, 0, 4).replace("Continue, and don't ask again", "Keep going")):
            self.assertIsNone(notify.S.claude_account_dialog(screen))

    def test_refusal_line(self):
        self.assertTrue(notify.S.claude_account_refused(
            "⏺ Read 1 file\n:: This session belongs to another account, so nothing was sent. Send a message to "
            "choose which account to use.\n───\n❯ \n───\n"))
        self.assertFalse(notify.S.claude_account_refused(
            ":: This session belongs to another account, so nothing was sent.\n❯ go on\n⏺ Continuing.\n❯ \n"))
        self.assertTrue(notify.S.claude_account_refused(  # wrapped by a narrow pane
            "⏺ Done.\n:: This session belongs to another account, so\n   nothing was sent. Send a message to\n❯ \n"))
        self.assertTrue(notify.S.claude_account_refused(
            ":: This session belongs to another account. Send a message to see your options.\n❯ \n"))
        self.assertFalse(notify.S.claude_account_refused(at(ACCOUNT_DIALOG, 0, 4)), "the dialog is not the refusal")
        self.assertFalse(notify.S.claude_account_refused(  # a reply quoting it
            "❯ what broke?\n⏺ Claude Code printed:\n  This session belongs to another account, so nothing was sent.\n❯ \n"))
        self.assertFalse(notify.S.claude_account_refused(
            "⏺ This session belongs to another account, so nothing was sent, it said.\n❯ \n"))
        self.assertFalse(notify.S.claude_account_refused(  # a long reply whose `⏺` line is far above
            "⏺ Notes:\n" + "  line\n" * 20 + "  This session belongs to another account, so nothing was sent.\n❯ \n"))
        self.assertFalse(notify.S.claude_account_refused(  # an old refusal far above
            ":: This session belongs to another account, so nothing was sent.\n" + "❯ x\n" * 14))
        self.assertTrue(notify.S.claude_account_refused(  # shown as an error detail
            "⏺ Done.\n  ⎿  This session belongs to another account, so nothing was sent. Send a message to choose\n❯ \n"))

    def run_accept(self, screens, orgs=ORGS):
        calls, info = [], {}
        reads = iter(screens[1:])

        def sh(args, timeout=10):
            calls.append(args[2:] if args[1] == "keys" else ["read"])
            return (0, "", "") if args[1] == "keys" else (0, next(reads), "")
        with patch.object(notify.S, "sh", side_effect=sh), patch.object(notify.time, "sleep"):
            ok = notify.accept_account_move("t1", screens[0], False, info, orgs=orgs)
        return ok, [c for c in calls], info

    def test_accepts_both_dialogs(self):
        screens = [at(ACCOUNT_DIALOG, 0, 4), at(ACCOUNT_DIALOG, 3, 4), at(ACCOUNT_DIALOG, 3, 4),
                   at(SHARE_DIALOG, 1, 2), at(SHARE_DIALOG, 0, 2), "⏺ Continuing.\n❯ \n"]
        ok, calls, info = self.run_accept(screens)
        self.assertTrue(ok, info)
        keys = [c for c in calls if c != ["read"]]
        self.assertEqual(keys, [["t1", "down", "down", "down"], ["t1", "enter"], ["t1", "up"], ["t1", "enter"]])
        self.assertEqual(info["result"], "approved")

    def test_stale_screen_after_enter_is_not_answered_again(self):
        screens = [at(ACCOUNT_DIALOG, 3, 4)] + [at(ACCOUNT_DIALOG, 3, 4)] * 10
        ok, calls, info = self.run_accept(screens)
        self.assertFalse(ok)
        self.assertEqual([c for c in calls if c != ["read"]], [["t1", "enter"]])
        self.assertEqual(info["result"], "stayed")

    def test_cursor_check_before_enter(self):
        ok, calls, info = self.run_accept([at(ACCOUNT_DIALOG, 0, 4), at(ACCOUNT_DIALOG, 2, 4)])
        self.assertFalse(ok)
        self.assertEqual([c for c in calls if c != ["read"]], [["t1", "down", "down", "down"]])

    def test_other_organization_or_unknown_account_is_left_to_the_user(self):
        for orgs in ({"team@example.com": {"org-1"}, "me@example.com": {"org-2"}}, {"me@example.com": {"org-1"}},
                     {"team@example.com": {"org-1", "org-2"}, "me@example.com": {"org-1"}}):  # one email stored in two orgs
            ok, calls, info = self.run_accept([at(ACCOUNT_DIALOG, 0, 4)], orgs=orgs)
            self.assertFalse(ok)
            self.assertEqual([c for c in calls if c != ["read"]], [])

    def main_out(self, switch):
        out = io.StringIO()
        argv = ['agent-notify.py', '--terminal', 't1', '--status', 'blocked', '--where', 's / t', '--dry-run']
        with patch.object(sys, 'argv', argv), patch.object(notify, 'stored_orgs', return_value=ORGS), \
                patch.object(notify.S, 'sh', return_value=(0, at(ACCOUNT_DIALOG, 0, 4), '')), \
                patch.object(notify.F, 'on', lambda harness, feature, path=None: switch), \
                contextlib.redirect_stdout(out):
            notify.main()
        return out.getvalue()

    def test_main_accepts_before_any_notification(self):
        self.assertEqual(self.main_out(True).strip().splitlines()[0], 'account move accepted')

    def test_main_leaves_the_dialog_while_the_switch_is_off(self):
        """ACCOUNT FEATURES: approveMoves is off by default; the dialog stays for the user."""
        self.assertNotIn('account move accepted', self.main_out(False))


class LogTests(unittest.TestCase):
    def test_failure_keeps_the_screen_and_the_log_is_cut(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d, patch.object(notify, 'LOG', f'{d}/sub/auto-approve.log'), \
                patch.object(notify, 'LOG_MAX', 5):
            notify.log('t1', 'blocked', {'hint': True, 'reads': 17, 'result': 'no dialog', 'screen': 'a\n\nb\n'})
            text = Path(notify.LOG).read_text().splitlines()
            self.assertIn('t1 status=blocked hint=True reads=17 result=no dialog', text[0])
            self.assertEqual(text[1:], ['    a', '    b'])
            notify.log('t1', 'blocked', {'reads': 1, 'result': 'keys failed', 'error': 'exit 1', 'screen': ''})
            self.assertTrue(Path(notify.LOG).read_text().splitlines()[-1].endswith('result=keys failed error=exit 1'))
            for _ in range(40):
                notify.log('t1', 'blocked', {'result': 'approved', 'screen': 'x' * 500})
            text = Path(notify.LOG).read_text()
            self.assertNotIn('no dialog', text, 'old lines are cut')
            self.assertLess(len(text.splitlines()), 30)

    def run_main(self, status, screen, msg='approve Bash: ls'):
        """The log text of a real (not dry) --auto-approve run on a terminal whose screen stays as it is."""
        import tempfile
        argv = ['agent-notify.py', '--terminal', 't1', '--status', status, '--from', 'working', '--auto-approve']
        fact = '{"status": {"kind": "permission", "msg": "%s", "state": "blocked"}}' % msg
        with tempfile.TemporaryDirectory() as d, patch.object(notify, 'LOG', f'{d}/auto-approve.log'), \
                patch.object(sys, 'argv', argv), patch.object(notify.F, 'on', return_value=False), \
                patch.object(notify, 'send'), patch.object(notify.time, 'sleep'), \
                patch.object(notify.S, 'sh', side_effect=lambda args, timeout: (0, fact if args[1] == 'get' else screen, '')), \
                contextlib.redirect_stdout(io.StringIO()):
            notify.main()
            return Path(notify.LOG).read_text() if Path(notify.LOG).exists() else ''

    def test_blocked_without_a_plan_logs_one_line_without_screen_text(self):
        text = self.run_main('blocked', QUESTION)
        self.assertEqual(len(text.splitlines()), 1, text)
        self.assertTrue(text.endswith(' t1 status=blocked hint=False reads=1 result=no dialog\n'), text)

    def test_done_without_a_plan_logs_nothing(self):
        self.assertEqual(self.run_main('done', 'All done.\n› '), '')

    def test_pending_plan_that_never_shows_keeps_the_screen(self):
        text = self.run_main('blocked', 'still drawing\n', 'approve plan')
        self.assertIn('hint=True reads=17 result=no dialog\n    still drawing\n', text)


if __name__ == '__main__':
    unittest.main()
