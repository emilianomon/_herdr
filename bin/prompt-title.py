#!/usr/bin/env python3
import fcntl
import json
import os
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import models
import session

DIR = os.path.join(session.APP_HOME, 'data/tab-namer/titles')
GUARD = 'HERDR_PROMPT_TITLE'
PROMPT_CHARS = 3000
SYSTEM = (
    'You name coding tasks for terminal tabs. The input is the first message a developer sent to a coding '
    'agent. Reply with ONLY the task name: 2 or 3 lowercase words, the feature or problem it is about, '
    'no punctuation, no quotes, no explanation. Examples: "python template project", "diff arrow keys", '
    '"tab naming bug", "callback secret header".'
)
FILLER = {'the', 'a', 'an', 'to', 'for', 'of', 'and', 'in', 'on', 'with', 'from', 'into', 'at', 'by',
          'lets', "let's", 'please', 'we', 'i', 'need', 'want', 'can', 'you', 'make', 'sure', 'this', 'here'}
INJECTED = re.compile(
    r'^(?:# AGENTS\.md instructions\b|<INSTRUCTIONS>|<environment_context>|<system-reminder>|'
    r'<task-notification>|<local-command-|<command-name>|<hc\b|\[hc\])', re.I
)
IDENTITY = ('terminal', 'created_ms', 'pid', 'session', 'app')


def clean(prompt):
    text = prompt.strip() if isinstance(prompt, str) else ''
    if re.match(r'^<command-(?:message|name)>', text):
        args = re.search(r'<command-args>([\s\S]*?)</command-args>', text)
        text = args.group(1).strip() if args else ''
    if INJECTED.match(text):
        return ''
    text = re.sub(r'</?pasted_content\b[^>]*>', ' ', text)
    text = re.sub(r'\[(Image|Pasted text) #\d+[^\]]*\]', ' ', text)
    text = re.sub(r'^/[\w:-]+\s*', '', text.strip())
    return re.sub(r'\s+', ' ', text).strip()


def first_words(text):
    words = re.findall(r"[\w'-]+", text.lower())
    kept = [w for w in words if w not in FILLER] or words
    return ' '.join(kept[:3])


def tidy(reply):
    line = next((line.strip() for line in reply.splitlines() if line.strip() and not line.startswith('```')), '')
    return ' '.join(re.findall(r"[\w'-]+", line.lower())[:3])


def read(path):
    try:
        with open(path) as stream:
            value = json.load(stream)
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def write(path, data):
    tmp = f'{path}.{os.getpid()}.tmp'
    with open(tmp, 'w') as stream:
        json.dump(data, stream)
    os.replace(tmp, path)


@contextmanager
def locked(path, wait=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + '.lock', 'a') as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        except BlockingIOError:
            yield False
            return
        try:
            yield True
        finally:
            fcntl.flock(stream, fcntl.LOCK_UN)


def content_text(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list) or any(block.get('type') == 'tool_result' for block in content if isinstance(block, dict)):
        return ''
    return '\n'.join(block.get('text', '') for block in content
                     if isinstance(block, dict) and block.get('type') in ('text', 'input_text'))


def first_prompt(path, app):
    try:
        with open(path) as stream:
            for line in stream:
                try:
                    item = json.loads(line)
                except ValueError:
                    continue
                text = ''
                payload = item.get('payload') or {}
                if app == 'codex':
                    if item.get('type') == 'response_item' and payload.get('role') == 'user':
                        text = content_text(payload.get('content'))
                    elif item.get('type') == 'event_msg' and payload.get('type') == 'user_message':
                        text = payload.get('message')
                elif item.get('type') == 'user' and not item.get('isMeta'):
                    text = content_text((item.get('message') or {}).get('content'))
                text = clean(text)
                if len(text) >= 3 and first_words(text):
                    return text[:PROMPT_CHARS]
    except (OSError, TypeError):
        pass
    return ''


def codex_sid(foreground):
    code, output, _ = session.sh(['lsof', '-nP', '-Fn', '-a', '-p', str(foreground['pid'])], timeout=3)
    ids = re.findall(r'rollout-[^/\n]*?(' + session.UUID + r')\.jsonl', output) if code == 0 else []
    roots = {session.codex_parent(sid) for sid in ids}
    if len(roots) == 1:
        return roots.pop()
    if roots:
        return None
    argv = foreground.get('argv') or []
    if 'resume' in argv and argv.index('resume') + 1 < len(argv):
        sid = argv[argv.index('resume') + 1]
        return sid if re.fullmatch(session.UUID, sid) else None
    return None


def owner(term, hook_session=None):
    if not re.fullmatch(r'[\w-]+', term):
        return None
    terminal = session.hc_get(term) or {}
    foreground = terminal.get('foreground') or {}
    app = (terminal.get('status') or {}).get('app')
    if terminal.get('state') != 'live' or not foreground.get('pid') or not terminal.get('created_ms'):
        return None
    if app == 'codex':
        sid = codex_sid(foreground)
        path = session.codex_transcript(sid)
        try:
            with open(path) as stream:
                meta = json.loads(stream.readline()).get('payload') or {}
            if meta.get('id') != sid or isinstance(meta.get('source'), dict) or meta.get('parent_thread_id'):
                return None
        except (OSError, TypeError, ValueError):
            return None
    elif app == 'claude-code':
        info = session.claude_session(foreground)
        sid = info.get('session') or hook_session
        if hook_session and sid != hook_session:
            return None
        path = info.get('transcript') or session.claude_transcript(sid, foreground.get('cwd'))
    else:
        return None
    if not sid:
        return None
    return {'terminal': term, 'created_ms': terminal['created_ms'], 'pid': foreground['pid'],
            'session': sid, 'app': app, 'path': path}


def same(left, right):
    return bool(left and right) and all(left.get(key) == right.get(key) for key in IDENTITY)


def descendant(pid):
    current = os.getpid()
    for _ in range(20):
        if current == pid:
            return True
        code, output, _ = session.sh(['ps', '-o', 'ppid=', '-p', str(current)], timeout=1)
        if code or not output.strip().isdigit():
            return False
        current = int(output.strip())
        if current <= 1:
            break
    return False


def prepare(identity, prompt=''):
    path = os.path.join(DIR, identity['terminal'] + '.json')
    with locked(path) as acquired:
        if not acquired:
            return None
        record = read(path)
        if same(record, identity):
            if record.get('title'):
                return record
            if time.time() * 1000 - record.get('at', 0) < 15000:
                return None
        text = record.get('prompt', '') if same(record, identity) else ''
        text = text or first_prompt(identity.get('path'), identity['app']) or clean(prompt)
        if len(text) < 3 or not first_words(text):
            return None
        data = {**{key: identity[key] for key in IDENTITY}, 'at': int(time.time() * 1000),
                'prompt': text[:PROMPT_CHARS], 'title': None, 'by': 'pending'}
        write(path, data)
        subprocess.Popen([sys.executable, '-B', os.path.abspath(__file__), '--title', path],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True)
    return None


def hook():
    if os.environ.get(GUARD):
        return
    try:
        event = json.load(sys.stdin)
    except ValueError:
        return
    sid = event.get('session_id')
    if not sid:
        return
    identity = owner(os.environ.get('HC_TERMINAL_ID', ''), sid)
    if identity and identity['app'] == 'claude-code' and descendant(identity['pid']):
        prepare(identity, event.get('prompt', ''))


def generate(path):
    with locked(path, wait=True) as acquired:
        if not acquired:
            return
        data = read(path)
        if data.get('title') or not data.get('prompt') or not same(data, owner(data.get('terminal', ''))):
            return
        env = {**session.CLEAN_ENV, GUARD: '1', 'ENABLE_CLAUDEAI_MCP_SERVERS': 'false',
               'CLAUDE_CODE_AUTO_CONNECT_IDE': '0', 'CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL': '1'}
        env.pop('HC_TERMINAL_ID', None)
        title = ''
        try:
            cmd = ['claude', '-p', *models.cheap_args(), '--no-session-persistence',
                   '--settings', '{"disableAllHooks":true}', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
                   '--tools', '', '--system-prompt', SYSTEM, data['prompt']]
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=10, env=env, cwd=os.path.expanduser('~'))
            if result.returncode == 0:
                title = tidy(result.stdout)
        except (OSError, subprocess.TimeoutExpired, ValueError):
            pass
        if same(data, owner(data['terminal'])):
            write(path, {**data, 'title': title or first_words(data['prompt']), 'by': 'model' if title else 'words'})


def collect_one(term):
    try:
        identity = owner(term)
        record = prepare(identity) if identity else None
        return record if record and same(record, owner(term)) else None
    except (OSError, ValueError, TypeError):
        return None


def collect(terms):
    with ThreadPoolExecutor(max_workers=4) as pool:
        return {term: record for term, record in zip(terms, pool.map(collect_one, terms)) if record}


if __name__ == '__main__':
    try:
        if len(sys.argv) == 3 and sys.argv[1] == '--title':
            generate(sys.argv[2])
        elif len(sys.argv) > 2 and sys.argv[1] == '--collect':
            print(json.dumps(collect(sys.argv[2:])))
        else:
            hook()
    except Exception:
        if len(sys.argv) > 1 and sys.argv[1] == '--collect':
            print('{}')
    sys.exit(0)
