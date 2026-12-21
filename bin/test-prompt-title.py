import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch, Mock

spec = importlib.util.spec_from_file_location('prompt_title', Path(__file__).with_name('prompt-title.py'))
titles = importlib.util.module_from_spec(spec)
spec.loader.exec_module(titles)


class PromptTitleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.patch = patch.object(titles, 'DIR', str(self.directory))
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.identity = {'terminal': 't1', 'created_ms': 100, 'pid': 42, 'session': 'root', 'app': 'codex', 'path': None}

    def transcript(self, records):
        path = self.directory / 'transcript.jsonl'
        path.write_text('\n'.join(json.dumps(record) for record in records))
        return str(path)

    def test_codex_first_prompt_skips_context_and_commands(self):
        records = [{'type': 'response_item', 'payload': {'role': 'user', 'content': [{'type': 'input_text', 'text': text}]}}
                   for text in ['# AGENTS.md instructions for /workspace', '<environment_context>context</environment_context>',
                                '/usage', '/plan fix tab names', 'change the task']]
        self.assertEqual(titles.first_prompt(self.transcript(records), 'codex'), 'fix tab names')

    def test_claude_wrapped_commands(self):
        for opening in ['<command-message>plan</command-message><command-name>/plan</command-name>',
                        '<command-name>/plan</command-name><command-message>plan</command-message>']:
            with self.subTest(opening=opening):
                self.assertEqual(titles.clean(opening + '<command-args>fix tab names</command-args>'), 'fix tab names')
                self.assertEqual(titles.clean(opening), '')
                self.assertEqual(titles.clean(opening + '<command-args></command-args>'), '')

    def test_codex_event_prompt(self):
        records = [{'type': 'event_msg', 'payload': {'type': 'user_message', 'message': 'repair tab names'}}]
        self.assertEqual(titles.first_prompt(self.transcript(records), 'codex'), 'repair tab names')

    def test_claude_skips_tool_results_and_meta(self):
        records = [
            {'type': 'user', 'message': {'content': [{'type': 'tool_result', 'content': 'ignore'}]}},
            {'type': 'user', 'isMeta': True, 'message': {'content': 'ignore meta'}},
            {'type': 'user', 'message': {'content': '<hc>notification</hc>'}},
            {'type': 'user', 'message': {'content': [{'type': 'text', 'text': '/plan repair naming'}]}},
            {'type': 'user', 'message': {'content': 'later prompt'}},
        ]
        self.assertEqual(titles.first_prompt(self.transcript(records), 'claude-code'), 'repair naming')

    def test_incomplete_transcript_retries(self):
        path = self.directory / 'transcript.jsonl'
        path.write_text('{"type":')
        self.assertEqual(titles.first_prompt(str(path), 'codex'), '')
        self.assertEqual(titles.first_prompt(None, 'codex'), '')

    def test_prepare_publishes_pending_once(self):
        with patch.object(titles.subprocess, 'Popen') as launch:
            self.assertIsNone(titles.prepare(self.identity, 'repair tab naming'))
            self.assertIsNone(titles.prepare(self.identity, 'later prompt'))
        launch.assert_called_once()
        record = titles.read(self.directory / 't1.json')
        self.assertIsNone(record['title'])
        self.assertEqual(record['prompt'], 'repair tab naming')

    def test_pending_retry_keeps_original_prompt_without_transcript(self):
        path = self.pending()
        with patch.object(titles.subprocess, 'Popen'):
            titles.prepare(self.identity, 'later task')
        self.assertEqual(titles.read(path)['prompt'], 'fix the tab naming')

    def test_prepare_prefers_original_transcript(self):
        path = self.transcript([{'type': 'event_msg', 'payload': {'type': 'user_message', 'message': 'original task'}}])
        with patch.object(titles.subprocess, 'Popen'):
            titles.prepare({**self.identity, 'path': path}, 'later prompt')
        self.assertEqual(titles.read(self.directory / 't1.json')['prompt'], 'original task')

    def pending(self):
        path = str(self.directory / 't1.json')
        titles.write(path, {**self.identity, 'at': 100, 'prompt': 'fix the tab naming', 'title': None})
        return path

    def test_model_result_is_final(self):
        path = self.pending()
        result = Mock(returncode=0, stdout='Tab Naming Fix\n')
        with patch.object(titles, 'owner', return_value=self.identity), patch.object(titles.subprocess, 'run', return_value=result) as run:
            titles.generate(path)
            titles.generate(path)
        run.assert_called_once()
        self.assertEqual(run.call_args.kwargs['timeout'], 10)
        cmd = run.call_args.args[0]
        self.assertEqual(cmd[2:2 + len(titles.models.cheap_args())], titles.models.cheap_args())
        self.assertEqual(titles.read(path)['title'], 'tab naming fix')
        self.assertEqual(titles.prepare(self.identity)['title'], 'tab naming fix')

    def test_model_failure_uses_stable_fallback(self):
        for failure in [FileNotFoundError(), subprocess.TimeoutExpired('claude', 10)]:
            with self.subTest(failure=failure):
                path = self.pending()
                with patch.object(titles, 'owner', return_value=self.identity), patch.object(titles.subprocess, 'run', side_effect=failure):
                    titles.generate(path)
                self.assertEqual(titles.read(path)['title'], 'fix tab naming')
                self.assertEqual(titles.read(path)['by'], 'words')

    def test_late_generation_rejects_changed_owner(self):
        path = self.pending()
        with patch.object(titles, 'owner', side_effect=[self.identity, {**self.identity, 'session': 'new'}]), \
                patch.object(titles.subprocess, 'run', return_value=Mock(returncode=0, stdout='old task')):
            titles.generate(path)
        self.assertIsNone(titles.read(path)['title'])

    def test_reused_address_cannot_use_old_record(self):
        path = self.pending()
        record = titles.read(path)
        titles.write(path, {**record, 'title': 'old task'})
        with patch.object(titles.subprocess, 'Popen') as launch:
            self.assertIsNone(titles.prepare({**self.identity, 'created_ms': 200, 'pid': 43}, 'new task'))
        launch.assert_called_once()
        self.assertEqual(titles.read(path)['prompt'], 'new task')

    def test_codex_owner_requires_root_session(self):
        terminal = {'state': 'live', 'created_ms': 100, 'foreground': {'pid': 42}, 'status': {'app': 'codex'}}
        path = self.transcript([{'type': 'session_meta', 'payload': {'id': 'root', 'source': 'cli'}}])
        with patch.object(titles.session, 'hc_get', return_value=terminal), \
                patch.object(titles, 'codex_sid', return_value='root'), \
                patch.object(titles.session, 'codex_transcript', return_value=path):
            self.assertEqual(titles.owner('t1')['session'], 'root')
            self.transcript([{'type': 'session_meta', 'payload': {'id': 'root', 'source': {'subagent': 'guardian'}}}])
            self.assertIsNone(titles.owner('t1'))

    def test_codex_file_lookup_disables_network_resolution(self):
        sid = '01234567-0123-0123-0123-012345678901'
        with patch.object(titles.session, 'sh', return_value=(0, 'n/rollout-date-' + sid + '.jsonl', '')) as run, \
                patch.object(titles.session, 'codex_parent', return_value=sid):
            self.assertEqual(titles.codex_sid({'pid': 42}), sid)
        self.assertIn('-nP', run.call_args.args[0])
        self.assertEqual(run.call_args.kwargs['timeout'], 3)

    def test_ambiguous_codex_roots_are_rejected(self):
        ids = ['01234567-0123-0123-0123-012345678901', '01234567-0123-0123-0123-012345678902']
        output = '\n'.join('n/rollout-date-' + sid + '.jsonl' for sid in ids)
        with patch.object(titles.session, 'sh', return_value=(0, output, '')), \
                patch.object(titles.session, 'codex_parent', side_effect=lambda sid: sid):
            self.assertIsNone(titles.codex_sid({'pid': 42}))

    def test_no_folder_only_session_lookup(self):
        terminal = {'state': 'live', 'created_ms': 100, 'foreground': {'pid': 42}, 'status': {'app': 'codex'}}
        with patch.object(titles.session, 'hc_get', return_value=terminal), \
                patch.object(titles, 'codex_sid', return_value=None) as lookup, \
                patch.object(titles.session, 'codex_transcript', return_value=None):
            self.assertIsNone(titles.owner('t1'))
        lookup.assert_called_once_with(terminal['foreground'])

    def test_hook_rejects_inherited_terminal(self):
        with patch.dict(os.environ, {'HC_TERMINAL_ID': 't1'}, clear=True), \
                patch.object(titles.sys, 'stdin', Mock(read=Mock(return_value=json.dumps({'session_id': 'root', 'prompt': 'task'})))), \
                patch.object(titles, 'owner', return_value={**self.identity, 'app': 'claude-code'}), \
                patch.object(titles, 'descendant', return_value=False), patch.object(titles, 'prepare') as prepare:
            titles.hook()
        prepare.assert_not_called()

    def test_batch_omits_pending_records(self):
        with patch.object(titles, 'collect_one', side_effect=[None, {**self.identity, 'title': 'ready title'}]):
            self.assertEqual(list(titles.collect(['t0', 't1'])), ['t1'])


if __name__ == '__main__':
    unittest.main()
