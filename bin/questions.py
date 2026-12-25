#!/usr/bin/env python3
"""QUESTIONS FEED (herdr-dev skill, references/panels.md): every live agent terminal that waits on the user, as one
normalized item per terminal, and the keys that answer it (mod herdr-questions, the Questions dialog, Cmd+Shift+E).

  questions.py scan [--json]                          read-only: the pending items
  questions.py scan --children [--json]               read-only, run by an Orchestrator: the items of the agents it owns
                                                      (every question of every tab of their dialogs, from the session
                                                      file), so it never presses keys in a child's dialog to read it;
                                                      `answer` is for the panel: child items are answered by their
                                                      Orchestrator
  questions.py answer --terminal <t> --id <item id> --answer '<json>' [--dry-run] [--json]
                                                      answer one item; refused when the item changed since the scan
  questions.py ask [--file <json>]                    an Orchestrator publishes a question set (JSON on stdin or in
                                                      the file); `ask --clear` takes its set away

Kinds (meta models, read in this order; the research notes are in references/panels.md, QUESTIONS FEED):
  question    Claude AskUserQuestion (1-4 questions, header, 2-4 options with description and preview, multiSelect,
              a free "Type something else" row) and Codex request_user_input (1-3 questions, id, header, options with
              description, a free "None of the above" row), read from the session file's pending tool call (Claude
              transcript, Codex rollout), else from the screen (the shown question only).
  plan        Claude ExitPlanMode ("Would you like to proceed?") and Codex "Implement this plan?": options from the
              screen, the plan text from the pending tool call.
  permission  a tool approval (Herdr status kind "permission": "approve Bash: ...", Codex exec / patch approvals):
              options from the screen.
  dialog      any other numbered or cursor (❯ / ›) list the program shows (trust this folder, account move, ...).
  text        a finished turn whose last reply asks a question (session.reply_kind "Answer needed"): only in
              `scan --children` (the Orchestrator's relay sweep). The panel feed never shows it: a question asked
              only in reply text is no proposed question (QUESTIONS ONLY IN THE QUESTION TOOL), and the Spaces list `needs you` badge (agent-effort.py) skips it too.
  fallback    blocked with nothing the parsers read: the screen's last lines and a free reply.
  set         QUESTION SETS: the questions an Orchestrator relays that do not fit its
              question tool (more than 4 questions or options, a child dialog with tabs), published with `ask` as
              .session/questions/<its address>.json: {"title", "intro", "questions": [{"id", "agent", "header", "text",
              "multi", "other", "options": [{"label", "description"}]}]} (any number up to SET_MAX_QUESTIONS). It
              is answered as a whole: the answers go to .session/questions/<address>.answers.md / .json and the
              Orchestrator gets ONE line with that path (it sends each agent its adapted answer); the set file
              becomes <address>.answered.json.

Who (the panel feed): question items only of agents nobody owns (QUESTION OWNERS, bin/owners.py): Orchestrators, and an
agent with no live parent and no Orchestrator in its space. An owned agent's question goes through its owner (the feed
shows the owner's relayed question only). Plans, permissions, dialogs and fallbacks of every agent terminal.

Answers (JSON): {"answers": [{"pick": [<option index>, ...]} | {"text": "..."}, ...]}, one entry per question.
Picks are sent as the dialog's own keys: digits, up / down from the cursor, enter (never left / right / tab: they
switch tabs or answer a Claude dialog). Any free text: the dialog is closed with esc (a permission or plan: denied /
kept planning, as "tell it what to do differently") and the whole answer is sent as a message (hc send). Before any
key the item is read again; a changed or answered dialog is refused (exit 3), so a stale widget never answers.
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import owners  # noqa: E402
import session as S  # noqa: E402

TAIL = 2 * 1024 * 1024
def harness_of_agent(agent):
    """claude | codex of an `hc ls` agent field ("claude-code", "codex", the launchers "herdr-claude" / "herdr-codex")."""
    a = str(agent or "").lower()
    return "claude" if "claude" in a else "codex" if "codex" in a else None


QUESTION_TOOLS = {"AskUserQuestion"}
PLAN_TOOLS = {"ExitPlanMode"}
CODEX_QUESTION_TOOLS = {"request_user_input", "request_user_input_async"}
FOOTER = re.compile(r"(?i)(enter to (select|confirm|submit)|esc to (cancel|interrupt|back)|↑/↓ to navigate|"
                    r"enter select\s*·\s*esc|press enter to continue)")
RULE = re.compile(r"^\s*─{8,}\s*$")
DASHES = re.compile(r"^\s*╌{8,}\s*$")
NUMBERED = re.compile(r"^(\s*(?:[│|]\s*)?)([❯›>]\s*)?(\d{1,2})\.\s+(\S.*?)\s*$")
CURSOR_ROW = re.compile(r"^(\s*(?:[│|]\s*)?)([❯›])\s+(\S.*?)\s*$")
CHECKBOX = re.compile(r"^\[([ ✔✓xX])\]\s+")
TABS_LINE = re.compile(r"^\s*(?:←\s*)?(?:☐\s*)?Ask(\b.*\bSubmit\b|\s+·\s+\S)")
OTHER_ROW = re.compile(r"(?i)^(type something|none of the above|chat about this|(no, and )?tell (claude|codex) what)")
TYPE_ROW = re.compile(r"(?i)^type something")  # a Claude question's free-text row while it holds no typed draft
CHAT_ROW = re.compile(r"(?i)^chat about this")
TRANSCRIPT_ROW = re.compile(r"^(•|›|⏺|❯|>_)\s")
QUESTION_COUNT = re.compile(r"^\s*Questions? \d+/\d+")
NEXT_LABELS = ("Next", "Submit")
SUBMIT_ROW = "Submit answers"
PREFIX = re.compile(r"^\s*[│|]\s?")
STATUS_TEXT = 15  # lines of a finished reply shown with a text item
SCREEN_TEXT = 24  # lines of the screen shown with a fallback item
SETS_DIR = os.path.join(S.SESSION_DIR, "questions")
SET_MAX_QUESTIONS, SET_MAX_OPTIONS = 40, 12
LINE_MAX = 300  # DELIVERY KEY HOLD: the one line an Orchestrator gets


# ---------------------------------------------------------------- session files

def tail_entries(path):
    """The JSON lines of a file's last TAIL bytes (a cut first line is dropped)."""
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            f.seek(max(0, size - TAIL))
            data = f.read().decode("utf-8", "replace")
    except (OSError, TypeError):
        return []
    lines = data.splitlines()
    if size > TAIL and lines:
        lines = lines[1:]
    out = []
    for line in lines:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict):
            out.append(d)
    return out


def pending_claude(entries):
    """The open tool call of a Claude transcript's last tool batch (the newest assistant entry with a tool_use) when
    none of its results came back: {"id", "name", "input"}, else None. An older call left open (an interrupted turn)
    never counts."""
    batch, done = [], set()
    for d in entries:
        content = (d.get("message") or {}).get("content")
        if not isinstance(content, list):
            continue
        uses = [c for c in content if isinstance(c, dict) and c.get("type") == "tool_use" and c.get("id")]
        if uses:
            batch = batch + uses if batch and batch[-1].get("_msg") == (d.get("message") or {}).get("id") else uses
            for c in uses:
                c["_msg"] = (d.get("message") or {}).get("id")
        done.update(c.get("tool_use_id") for c in content if isinstance(c, dict) and c.get("type") == "tool_result")
    open_calls = [c for c in batch if c["id"] not in done]
    if not open_calls:
        return None
    pick = next((c for c in open_calls if c.get("name") in QUESTION_TOOLS | PLAN_TOOLS), open_calls[-1])
    return {"id": pick["id"], "name": pick.get("name"), "input": pick.get("input") or {}}


def pending_codex(entries):
    """The newest function call of a Codex rollout when no output came back for it: {"id", "name", "input"}, or None."""
    last, done = None, set()
    for d in entries:
        p = d.get("payload") if d.get("type") == "response_item" else None
        if not isinstance(p, dict):
            continue
        if p.get("type") in ("function_call", "custom_tool_call") and p.get("call_id"):
            args = p.get("arguments") if p.get("type") == "function_call" else p.get("input")
            try:
                parsed = json.loads(args) if isinstance(args, str) else (args or {})
            except ValueError:
                parsed = {"raw": args}
            last = {"id": p["call_id"], "name": p.get("name"), "input": parsed if isinstance(parsed, dict) else {}}
        elif p.get("type") in ("function_call_output", "custom_tool_call_output"):
            done.add(p.get("call_id"))
    return last if last and last["id"] not in done else None


def option_of(o):
    if not isinstance(o, dict):
        return {"label": str(o), "description": "", "preview": ""}
    return {"label": str(o.get("label") or ""), "description": str(o.get("description") or ""),
            "preview": str(o.get("preview") or "")}


def claude_questions(tool_input):
    """AskUserQuestion's questions, normalized; [] when the input is not that shape."""
    out = []
    for i, q in enumerate((tool_input or {}).get("questions") or []):
        if not isinstance(q, dict) or not q.get("question"):
            continue
        out.append({"id": str(i), "header": str(q.get("header") or ""), "text": str(q["question"]),
                    "multi": bool(q.get("multiSelect")), "other": True,
                    "options": [option_of(o) for o in q.get("options") or []]})
    return out


def codex_questions(tool_input):
    """request_user_input's questions, normalized (single select, a free "None of the above" row)."""
    out = []
    for i, q in enumerate((tool_input or {}).get("questions") or []):
        if not isinstance(q, dict) or not q.get("question"):
            continue
        out.append({"id": str(q.get("id") or i), "header": str(q.get("header") or ""), "text": str(q["question"]),
                    "multi": False, "other": True, "options": [option_of(o) for o in q.get("options") or []]})
    return out


# ---------------------------------------------------------------- screens

def clean_lines(screen):
    return [S.ANSI.sub("", line).rstrip() for line in (screen or "").splitlines() if line.strip()]


def screen_dialog(screen):
    """The option list a program shows as the last thing on screen: {"heading", "options": [{"label", "description",
    "number"}], "cursor", "numbered", "multi", "other", "tabs", "block"}, or None."""
    lines = clean_lines(screen)[-80:]
    footer = max((i for i, line in enumerate(lines) if FOOTER.search(line)), default=None)
    if footer is None or footer < len(lines) - 4:
        return None
    start = max((i for i, line in enumerate(lines[:footer]) if RULE.match(line)), default=max(0, footer - 40))
    block = lines[start + 1:footer]
    rows = [(i, NUMBERED.match(line)) for i, line in enumerate(block)]
    rows = [(i, m) for i, m in rows if m]
    # The last run of options numbered 1..n (a list quoted in the text above may also be numbered).
    run = []
    for i, m in rows:
        if int(m.group(3)) == 1:
            run = []
        if int(m.group(3)) == len(run) + 1:
            run.append((i, m))
    numbered = len(run) >= 1
    if not numbered:
        return cursor_dialog(block, lines, start)
    options, cursor, multi, other, row_labels = [], None, False, False, []
    for k, (i, m) in enumerate(run):
        label = m.group(4)
        box = CHECKBOX.match(label)
        if box:
            multi = True
            label = label[box.end():]
        row_labels.append(label)
        end = run[k + 1][0] if k + 1 < len(run) else len(block)
        desc_lines = [PREFIX.sub("", x).strip() for x in block[i + 1:end]]
        desc_lines = [x for x in desc_lines if x and x not in NEXT_LABELS and not DASHES.match(x)]
        if m.group(2):
            cursor = k
        if OTHER_ROW.match(label):
            other = True
            continue
        # Codex puts the description on the option's row, after two or more spaces.
        same_row = re.split(r"\s{2,}", label, maxsplit=1)
        if len(same_row) == 2:
            label, desc_lines = same_row[0], [same_row[1]] + desc_lines
        options.append({"label": label, "description": " ".join(desc_lines), "number": int(m.group(3)),
                        "checked": bool(box and box.group(1).strip()), "row": k})
    head = [PREFIX.sub("", x).strip() for x in block[:run[0][0]]]
    # Codex draws no rule above its dialog: the heading starts after the last transcript row (• reply, › prompt).
    marks = [i for i, x in enumerate(head) if TRANSCRIPT_ROW.match(x) or QUESTION_COUNT.match(x)]
    head = head[marks[-1] + 1:] if marks else head
    head_all = head
    tabs = next((x for x in head if TABS_LINE.match(x)), None)
    head = [x for x in head if x and not TABS_LINE.match(x) and not DASHES.match(x) and not QUESTION_COUNT.match(x)]
    draft, free_row = None, None
    # A Claude question dialog (its first line the Ask tab line; not the Submit tab, not a plan) always ends its
    # options with the free-text row ("Type something."), only "Chat about this" below it. Text typed into it replaces
    # that label (e.g. "❯ 4. 11144"), so the row is found by its place, never by its label: it is no option, and a
    # digit sent while the cursor sits in it (empty or not) is typed into it.
    first = next((x for x in head_all if x), "")
    if TABS_LINE.match(first) and not any(SUBMIT_ROW in x for x in row_labels) and \
            not S.PLAN_PROMPT.search("\n".join(head)):
        rows = [k for k, x in enumerate(row_labels) if not CHAT_ROW.match(x)]
        if len(rows) > 1:
            free_row = rows[-1]
            options = [o for o in options if o["row"] != free_row]
            other = True
            if not TYPE_ROW.match(row_labels[free_row]):
                draft = row_labels[free_row]
    if not options:
        return None
    return {"heading": "\n".join(head[-12:]), "options": options, "cursor": cursor, "numbered": True, "multi": multi,
            "other": other, "tabs": tabs, "block": "\n".join(block), "draft": draft, "free_row": free_row}


def cursor_dialog(block, lines, start):
    """A list with a ❯ / › cursor and no numbers (Claude's trust dialog): the rows that start where the cursor row's
    text starts, around it."""
    at = max((i for i, line in enumerate(block) if CURSOR_ROW.match(line)), default=None)
    if at is None:
        return None
    m = CURSOR_ROW.match(block[at])
    col = m.start(3)

    def row_text(line):
        if len(line) <= col or not line[col:col + 1].strip():
            return None
        lead = line[:col].strip()
        return line[col:].strip() if lead in ("", "❯", "›") else None
    first = at
    while first > 0 and row_text(block[first - 1]):
        first -= 1
    last = at
    while last + 1 < len(block) and row_text(block[last + 1]):
        last += 1
    options = [{"label": row_text(block[i]), "description": "", "number": None, "checked": False}
               for i in range(first, last + 1)]
    if len(options) < 2:
        return None
    head = [x.strip() for x in block[:first] if x.strip() and not DASHES.match(x)]
    return {"heading": "\n".join(head[-12:]), "options": options, "cursor": at - first, "numbered": False,
            "multi": False, "other": False, "tabs": None, "block": "\n".join(block)}


def asks_in_text(screen):
    """The last reply of a finished turn has a line ending in `?` (session.reply_kind's text check)."""
    lines = S.without_recap([line for line in (screen or "").splitlines() if line.strip()])
    return bool(S.ASK.search("\n".join(S.last_reply(lines)[-30:])))


def reply_text(screen):
    """The last reply of a finished turn (its last STATUS_TEXT lines), for a text item."""
    lines = S.without_recap(clean_lines(screen))
    reply = S.last_reply(lines)
    out = [re.sub(r"^[⏺•]\s?", "", x).rstrip() for x in reply]
    return "\n".join(x.strip() for x in out[-STATUS_TEXT:]).strip()


# ---------------------------------------------------------------- items

def flat(text):
    return re.sub(r"\s+", " ", re.sub(r"(?m)^\s*[│|]\s?", " ", S.ANSI.sub("", text or ""))).strip()


def shows_question(d, q, qs=()):
    """The dialog `d` (screen_dialog) asks question `q` (one of `qs`): the same option labels and its whole text in the
    dialog's heading; the text start (60 characters) counts only when no other question of `qs` starts the same way.
    The heading only, never the screen above it: the agent's reply can quote every question."""
    full = flat(q.get("text"))
    if not (d and full and [o["label"] for o in d["options"]] == [o["label"] for o in q.get("options") or []]):
        return False
    heading = flat(d["heading"])
    if full in heading:
        # A question whose text sits inside a longer one the heading also holds is that longer one.
        return not any(o is not q and len(flat(o.get("text"))) > len(full) and flat(o.get("text")) in heading
                       for o in qs)
    start = full[:60]
    return start in heading and not any(o is not q and flat(o.get("text"))[:60] == start for o in qs)


def shown_question(qs, screen):
    """The index of the question the dialog on screen shows, else None."""
    d = screen_dialog(screen)
    hits = [i for i, q in enumerate(qs) if shows_question(d, q, qs)]
    return hits[-1] if hits else None


def fingerprint(*parts):
    return hashlib.sha1(json.dumps(parts, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:12]


def is_orchestrator(cwd):
    """An agent in the Orchestrator folder (INTEGRATION CONTRACT, session.is_orc's homes)."""
    return bool(cwd) and S.integration.in_orchestrator_home(os.path.realpath(cwd))


def session_entries(harness, g):
    fg = g.get("foreground") or {}
    if harness == "claude":
        path = S.claude_session(fg, include_mode=False).get("transcript")
    else:
        path = S.codex_transcript(S.codex_session(fg, g.get("title")))
    return tail_entries(path) if path else []


def screen_question(d):
    """A screen dialog as one question."""
    return {"id": "0", "header": "", "text": d["heading"] or "", "multi": d["multi"], "other": d["other"],
            "options": [{"label": o["label"], "description": o["description"], "preview": ""} for o in d["options"]]}


def first_option_line(d):
    """The index of the dialog block's first option line (its line count when none is found)."""
    lines = d["block"].splitlines()
    return next((i for i, x in enumerate(lines) if NUMBERED.match(x) or CHECKBOX.search(x)), len(lines))


def plan_on_screen(screen):
    """A plan approval dialog on screen: Claude "Would you like to proceed?", Codex "Implement this plan?"."""
    return bool(S.codex_plan_dialog(screen) or S.claude_plan_dialog(screen))


def build_item(row, g, screen, entries=None, allow_child=False):
    """The pending item of one terminal (row: its `hc ls` entry, g: `hc get`, screen: `hc read --lines 0`), or None.
    `entries`: the session file's entries (read when None and needed). `allow_child`: an owned agent's question and text
    items count too (scan --children, read by its Orchestrator)."""
    harness = harness_of_agent(row.get("agent")) or S.harness_of_terminal(g)
    if harness not in ("claude", "codex"):
        return None
    status = g.get("status") if isinstance(g.get("status"), dict) else {"state": row.get("status")}
    state = status.get("state") or row.get("status")
    asker = allow_child or not row.get("owner")
    base = {"terminal": row.get("address"), "name": row.get("name") or "", "where": place(row),
            "harness": harness, "orc": bool(row.get("orc")), "top": not row.get("parent_live"),
            "at": g.get("status_ms") or 0, "title": status.get("msg") or "", "detail": "", "source": "screen",
            "questions": []}
    # Codex shows its plan dialog ("Implement this plan?") after the turn ended: done / idle with a dialog on screen
    # waits on the user too.
    if state == "blocked" or (state in ("done", "idle") and screen_dialog(screen) and plan_on_screen(screen)):
        if entries is None:
            entries = session_entries(harness, g)
        call = (pending_claude if harness == "claude" else pending_codex)(entries) if entries else None
        dialog = screen_dialog(screen)
        if call and call["name"] in (QUESTION_TOOLS | CODEX_QUESTION_TOOLS):
            if not asker:
                return None
            qs = claude_questions(call["input"]) if harness == "claude" else codex_questions(call["input"])
            # The session file can be an older one than the session on screen (a resumed or cleared conversation):
            # its questions count only when the screen shows one of them; the questions before the shown one were
            # answered in the terminal already.
            shown = shown_question(qs, screen)
            if shown is not None:
                item = dict(base, kind="question", source="session", questions=qs[shown:], answered=shown)
                item["id"] = f"{row.get('address')}:{fingerprint('question', call['id'], shown, qs)}"
                return item
        if call and call["name"] in PLAN_TOOLS and dialog:
            item = dict(base, kind="plan", source="session",
                        detail=str((call["input"] or {}).get("plan") or ""), questions=[screen_question(dialog)])
            item["questions"][0]["other"] = True
            item["id"] = f"{row.get('address')}:{fingerprint('plan', call['id'], dialog['block'])}"
            return item
        if call and call["name"] in (QUESTION_TOOLS | CODEX_QUESTION_TOOLS) and not asker:
            return None
        if dialog:
            heading = dialog["heading"]
            counted = harness == "codex" and any(QUESTION_COUNT.match(x) for x in
                                                 dialog["block"].splitlines()[:max(0, first_option_line(dialog))])
            if (status.get("kind") == "question" or dialog["tabs"] or counted) and not S.PLAN_PROMPT.search(heading):
                if not asker:
                    return None
                kind = "question"
            elif S.PLAN_PROMPT.search(heading) or plan_on_screen(screen):
                kind = "plan"
            elif status.get("kind") == "permission" or (call and call["name"] not in (QUESTION_TOOLS | CODEX_QUESTION_TOOLS)):
                kind = "permission"
            else:
                kind = "dialog"
            q = screen_question(dialog)
            # A tool approval and a plan take free text (esc = no / keep planning, then the message); esc in other
            # dialogs can do anything (the trust dialog exits), so they take a pick only.
            msg = str(status.get("msg") or "")
            if kind == "plan" or (kind == "permission" and (msg.startswith("approve") or
                                                            (call and status.get("kind") == "permission"))):
                q["other"] = True
            item = dict(base, kind=kind, questions=[q], tabs=bool(dialog["tabs"]), tab_line=dialog["tabs"] or "")
            if kind == "plan" and not item["title"]:
                item["title"] = "approve plan"
            if kind == "permission" and call:
                item["detail"] = tool_summary(call)
            call_id = call["id"] if call else None
            item["id"] = f"{row.get('address')}:{fingerprint(kind, dialog['block'], call_id)}"
            return item
        if not asker and status.get("kind") == "question":
            return None
        lines = clean_lines(screen)[-SCREEN_TEXT:]
        item = dict(base, kind="fallback", detail="\n".join(lines),
                    questions=[{"id": "0", "header": "", "text": status.get("msg") or "The program waits on you",
                                "multi": False, "other": True, "options": []}])
        letters = [re.sub(r"[^A-Za-z]+", "", x) for x in lines[-6:]]
        item["id"] = f"{row.get('address')}:{fingerprint('fallback', letters)}"
        return item
    # A question in the last reply's text (a line ending in `?`), also with a plan phrase in it ("Would you like to
    # proceed?"): only a real plan dialog on screen is a plan. scan --children keeps it for the relay.
    if state in ("done", "idle") and asker and not plan_on_screen(screen) and asks_in_text(screen):
        text = reply_text(screen)
        if not text:
            return None
        item = dict(base, kind="text", detail=text, draft=S.typed_draft(row.get("address"), harness, screen),
                    questions=[{"id": "0", "header": "", "text": "", "multi": False, "other": True, "options": []}])
        item["id"] = f"{row.get('address')}:{fingerprint('text', text, g.get('turn'))}"
        return item
    return None


def tool_summary(call):
    i = call.get("input") or {}
    for key in ("command", "file_path", "path", "url", "pattern", "description"):
        if isinstance(i.get(key), str) and i[key]:
            return f"{call.get('name')}: {i[key]}"
    return f"{call.get('name')}: {json.dumps(i, ensure_ascii=False)[:400]}"


def read_screen(addr):
    _, out, _ = S.sh([S.HC, "read", addr, "--lines", "0"], timeout=15)
    return out


def item_of(row, allow_child=False):
    """The item of one `hc ls` row (reads hc get, the screen and, for a blocked one, the session file)."""
    addr = row.get("address")
    if row.get("status") not in ("blocked", "done", "idle"):
        return None
    g = S.hc_get(addr)
    if not g or g.get("state") != "live":
        return None
    return build_item(row, g, read_screen(addr), allow_child=allow_child)


def review_chat(row):
    """A Review chat (bin/review-chat.py: its folder <workspace>/.review-chat/<space id>): shown only in the Review
    dialog, where the user answers its prompts; never an item here (its terminal has no pane to show)."""
    cwd = os.path.realpath(row.get("cwd") or "/")
    return os.path.dirname(cwd) == os.path.realpath(os.path.join(S.WORKSPACE, ".review-chat"))


def live_rows():
    live = S.hc_live()
    if live is None:
        return None
    addrs = {t.get("address") for t in live}
    owned = owners.Owners(live, lambda: (S.herdr_ls() or {}).get("spaces"))
    me = os.environ.get("HC_TERMINAL_ID")
    rows = []
    for t in live:
        if t.get("address") == me or harness_of_agent(t.get("agent")) is None or review_chat(t):
            continue
        rows.append(dict(t, parent_live=bool(t.get("parent")) and t.get("parent") in addrs,
                         owner=owned.owner(t["address"]), orc=owned.leads(t["address"])))
    return rows


def scan(children=False):
    """The pending items, or None when hc does not answer. `children`: only the items of the agents the calling
    terminal ($HC_TERMINAL_ID) owns or started, their questions and replies included."""
    rows = live_rows()
    if rows is None:
        return None
    if children:
        me = os.environ.get("HC_TERMINAL_ID")
        if not me:
            raise Refused("scan --children runs from an Orchestrator terminal (no HC_TERMINAL_ID)")
        rows = [r for r in rows if me in (r.get("owner"), r.get("parent"))]
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        groups = list(pool.map(lambda r: safe_items(r, children), rows))
    return [i for items in groups for i in items]


def safe_items(row, children=False):
    """The items of one row: its question set (an Orchestrator's), then its pending item. A text item never goes to
    the panel feed (QUESTIONS ONLY IN THE QUESTION TOOL); `children` (scan --children) keeps it for the relay."""
    try:
        if children:
            item = item_of(row, allow_child=True)
            return [item] if item else []
        try:
            s = set_item_of(row)  # its own try: a screen that fails to parse never hides a published set
        except Exception as e:  # noqa: BLE001
            print(f"questions: {row.get('address')}: set: {e}", file=sys.stderr)
            s = None
        try:
            item = item_of(row)
        except Exception as e:  # noqa: BLE001
            print(f"questions: {row.get('address')}: {e}", file=sys.stderr)
            item = None
        if s and item and item.get("draft"):
            s["draft"] = item["draft"]  # the hidden text item read the screen: its input box draft blocks the set too
        return [i for i in (s, item) if i and i["kind"] != "text"]
    except Exception as e:  # noqa: BLE001 - one unreadable terminal never stops the scan
        print(f"questions: {row.get('address')}: {e}", file=sys.stderr)
        return []


# ---------------------------------------------------------------- question sets

def set_path(addr, suffix=".json"):
    return os.path.join(SETS_DIR, f"{addr}{suffix}")


def normalize_set(d):
    """A question set, validated and normalized: {"id", "title", "intro", "at", "questions"}; raises Refused."""
    if not isinstance(d, dict):
        raise Refused("a question set is a JSON object")
    qs = d.get("questions")
    if not isinstance(qs, list) or not qs:
        raise Refused("a question set needs a non-empty questions list")
    if len(qs) > SET_MAX_QUESTIONS:
        raise Refused(f"at most {SET_MAX_QUESTIONS} questions in one set")
    out, ids = [], set()
    for n, q in enumerate(qs, 1):
        if not isinstance(q, dict):
            raise Refused(f"question {n} is not an object")
        text = str(q.get("text") or q.get("question") or "").strip()
        if not text:
            raise Refused(f"question {n} has no text")
        opts = q.get("options") or []
        if not isinstance(opts, list) or len(opts) > SET_MAX_OPTIONS:
            raise Refused(f"question {n}: options must be a list of at most {SET_MAX_OPTIONS}")
        options = [{"label": o["label"].strip(), "description": o["description"].strip(), "preview": ""}
                   for o in map(option_of, opts)]
        if any(not o["label"] for o in options):
            raise Refused(f"question {n} has an option with no label")
        other = q.get("other", True) is not False
        if not options and not other:
            raise Refused(f"question {n} has no options and takes no free text")
        qid = str(q.get("id") or n)
        if qid in ids:
            raise Refused(f"two questions have the id {qid}")
        ids.add(qid)
        out.append({"id": qid, "agent": str(q.get("agent") or "").strip(), "header": str(q.get("header") or "").strip(),
                    "text": text, "multi": bool(q.get("multi") or q.get("multiSelect")) and bool(options),
                    "other": other, "options": options})
    title = (" ".join(str(d.get("title") or "").split()) or "Questions")[:120]  # one line: it goes into the sent line
    at = d.get("at") if isinstance(d.get("at"), int) else 0
    return {"id": str(d.get("id") or fingerprint("set", title, out, at)), "title": title,
            "intro": str(d.get("intro") or "").strip(), "at": at, "questions": out}


def read_set(addr):
    """The question set an Orchestrator published, or None (no file, or one that does not parse)."""
    try:
        with open(set_path(addr), encoding="utf-8") as f:
            return normalize_set(json.load(f))
    except (OSError, ValueError, Refused):
        return None


def place(row):
    """"<space> / <tab>" of a terminal; the permanent Orchestrator has neither: the app calls it the Overseer."""
    return "overseer / overseer" if row.get("name") == owners.OVERSEER else row.get("where") or ""


def set_item_of(row):
    """The set item of an Orchestrator row with a published set, else None. Read-only."""
    if not is_orchestrator(row.get("cwd")):
        return None
    s = read_set(row.get("address"))
    if not s:
        return None
    item = {"terminal": row.get("address"), "name": row.get("name") or "", "where": place(row),
            "harness": harness_of_agent(row.get("agent")) or "claude", "orc": True, "top": not row.get("parent_live"),
            "at": s["at"], "title": s["title"], "detail": s["intro"], "source": "file", "kind": "set", "set": s["id"],
            "questions": s["questions"]}
    item["id"] = f"{row.get('address')}:{fingerprint('set', s['id'], s['questions'])}"
    return item


def write_atomic(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def caller_orchestrator():
    """The calling terminal's address when it is a live Orchestrator; raises Refused otherwise."""
    me = os.environ.get("HC_TERMINAL_ID")
    if not me:
        raise Refused("run it from an Orchestrator terminal (no HC_TERMINAL_ID)")
    live = S.hc_live()
    if live is None:
        raise Refused("hc does not answer")
    row = next((t for t in live if t.get("address") == me), None)
    if not row or not is_orchestrator(row.get("cwd")):
        raise Refused("only an Orchestrator (a terminal with its folder in the Settings Orchestrator folder) publishes a question set")
    return me


def ask(data):
    """Publish the calling Orchestrator's question set (it replaces an unanswered one). Returns (path, set)."""
    me = caller_orchestrator()
    s = normalize_set(dict(data, at=int(time.time() * 1000)) if isinstance(data, dict) else data)
    s["id"] = fingerprint("set", s["title"], s["questions"], s["at"])
    write_atomic(set_path(me), json.dumps(s, ensure_ascii=False, indent=1))
    return set_path(me), s


def clear():
    """Take the calling Orchestrator's unanswered set away. Returns True when there was one."""
    me = caller_orchestrator()
    try:
        os.remove(set_path(me))
        return True
    except FileNotFoundError:
        return False


def set_answers(item, answers):
    """The answers of a set as (json text, markdown text)."""
    when = time.strftime("%Y-%m-%d %H:%M", time.localtime())
    rows, md = [], [f"# Answers: {item['title']}", "",
                    f"Set {item['set']}, answered by the user in the Questions panel on {when}.", ""]
    for q, a in zip(item["questions"], answers):
        picks = [q["options"][i]["label"] for i in a.get("pick") or []]
        text = (a.get("text") or "").strip()
        rows.append({"id": q["id"], "agent": q["agent"], "header": q["header"], "question": q["text"],
                     "picked": picks, "text": text})
        head = " · ".join(x for x in (q["agent"], q["header"]) if x) or q["id"]
        md += [f"## {head}", "", q["text"], ""]
        if picks:
            md.append("Answer: " + "; ".join(picks))
        if text:
            md.append(f"{'Note' if picks else 'Answer'}: {text}")
        md.append("")
    data = {"set": item["set"], "title": item["title"], "terminal": item["terminal"], "answered": when, "answers": rows}
    return json.dumps(data, ensure_ascii=False, indent=1), "\n".join(md)


def short(text, n=60):
    t = " ".join(str(text).split())
    return f'"{t}"' if len(t) <= n else f'"{t[:n - 1]}…"'


def set_line(title, path):
    """The one line its Orchestrator gets (at most LINE_MAX characters; the title is cut to fit)."""
    room = LINE_MAX - len(f'Answers from the user to question set "": {path}')
    t = title if len(title) <= room else title[:max(0, room - 1)] + "…"
    return f'Answers from the user to question set "{t}": {path}'


def answer_set(addr, item, answers, dry):
    """Answer a whole question set: the answers files, then ONE line to its Orchestrator, then the set file moved."""
    js, md = set_answers(item, answers)
    md_path = set_path(addr, ".answers.md")
    line = set_line(item["title"], md_path)
    if dry is not None:
        dry.append(["write", md_path])
        dry.append(["send", line])
        return "sent to its Orchestrator"
    g = S.hc_get(addr) or {}
    state = (g.get("status") or {}).get("state") if isinstance(g.get("status"), dict) else g.get("status")
    if state == "blocked":
        raise Refused("its Orchestrator shows a dialog: answer that first, then send the set")
    draft = S.typed_draft(addr, item["harness"], read_screen(addr))
    if draft:
        raise Refused(f"its input box holds an unsent draft ({short(draft)}): send or clear it in its terminal first")
    # Claim the set first: a set the Orchestrator publishes again meanwhile is a new file, never retired unanswered.
    claimed = set_path(addr, f".sending.{os.getpid()}.json")
    try:
        os.replace(set_path(addr), claimed)
    except FileNotFoundError:
        raise Refused("changed: the question set was answered or taken away; read the feed again")
    try:
        with open(claimed, encoding="utf-8") as f:
            same = normalize_set(json.load(f))["id"] == item["set"]
    except (OSError, ValueError, Refused):
        same = False
    if not same:
        put_back(addr, claimed)
        raise Refused("changed: the Orchestrator published a new question set; read the feed again")
    try:
        write_atomic(set_path(addr, ".answers.json"), js)
        write_atomic(md_path, md)
        code, out, err = S.shell_send(addr, line)
    except OSError as e:
        put_back(addr, claimed)
        raise Refused(f"the answers could not be written: {e}")
    if code != 0:
        put_back(addr, claimed)
        raise Refused(f"hc send failed: {(err or out).strip()}")
    os.replace(claimed, set_path(addr, ".answered.json"))
    return "sent to its Orchestrator"


def put_back(addr, claimed):
    """A claimed set back in place, unless the Orchestrator published a new one meanwhile (then the old one goes)."""
    try:
        if os.path.exists(set_path(addr)):
            os.remove(claimed)
        else:
            os.replace(claimed, set_path(addr))
    except OSError:
        pass


# ---------------------------------------------------------------- answers

class Refused(Exception):
    pass


def keys(addr, *names, dry=None):
    if dry is not None:
        dry.append(list(names))
        return
    code, out, err = S.sh([S.HC, "keys", addr, *names], timeout=15)
    if code != 0:
        raise Refused(f"hc keys failed: {(err or out).strip()}")


def wait_screen(addr, test, seconds=3.0):
    end = time.time() + seconds
    screen = read_screen(addr)
    while not test(screen) and time.time() < end:
        time.sleep(0.1)
        screen = read_screen(addr)
    return screen if test(screen) else None


def answer_text(item, answers):
    """The message that carries a free-text answer (and the picks beside it)."""
    parts = []
    for q, a in zip(item["questions"], answers):
        labels = [q["options"][i]["label"] for i in a.get("pick") or [] if 0 <= i < len(q["options"])]
        value = ", ".join(labels + ([a["text"].strip()] if (a.get("text") or "").strip() else []))
        parts.append((q.get("header") or q.get("text") or "", value))
    if item["kind"] == "text" or (len(parts) == 1 and not item["questions"][0].get("header")):
        return parts[0][1]
    if len(parts) == 1:
        return f"{parts[0][0]}: {parts[0][1]}"
    return "Answers: " + " · ".join(f"{h}: {v}" if h else v for h, v in parts)


def validate(item, answers):
    if not isinstance(answers, list) or len(answers) != len(item["questions"]):
        raise Refused("one answer per question is needed")
    for q, a in zip(item["questions"], answers):
        picks = a.get("pick") or [] if isinstance(a, dict) else None
        if picks is None or not all(isinstance(i, int) and 0 <= i < len(q["options"]) for i in picks):
            raise Refused("an option that the question does not have")
        text = (a.get("text") or "").strip()
        if not picks and not text:
            raise Refused("a question has no answer")
        if len(picks) > 1 and not q["multi"]:
            raise Refused("several options for a single-select question")
        if text and not q["other"]:
            raise Refused("this dialog takes no free text")


def answer(addr, item_id, answers, dry=None):
    """Answer one item; returns a note. Raises Refused when the item changed or cannot be answered as asked."""
    rows = live_rows() or []
    row = next((r for r in rows if r.get("address") == addr or r.get("name") == addr), None)
    if not row:
        raise Refused("terminal gone")
    addr = row["address"]
    s = set_item_of(row)
    item = s if s and s["id"] == item_id else item_of(row)
    if not item or item["id"] != item_id:
        raise Refused("changed: the question was answered or replaced; read the feed again")
    validate(item, answers)
    if item["kind"] == "set":
        return answer_set(addr, item, answers, dry)
    has_text = any((a.get("text") or "").strip() for a in answers)
    if item["kind"] == "text" or has_text:
        message = answer_text(item, answers)
        if item["kind"] != "text":
            keys(addr, "escape", dry=dry)
            if dry is None and not wait_screen(addr, lambda s: screen_dialog(s) is None, 6):
                raise Refused("esc did not close the dialog: answer it in its terminal")
        if dry is not None:
            dry.append(["send", message])
            return "sent as a message"
        draft = S.typed_draft(addr, item["harness"], read_screen(addr))
        if draft:
            raise Refused(f"its input box holds an unsent draft ({short(draft)}): send or clear it in its terminal first" +
                          (" (esc already closed the dialog)" if item["kind"] != "text" else ""))
        code, out, err = S.shell_send(addr, message)
        if code != 0:
            raise Refused(f"hc send failed: {(err or out).strip()}")
        return "sent as a message"
    if item["kind"] == "question" and item.get("source") == "session":
        return answer_session_question(addr, item, answers, dry)
    return answer_screen(addr, item, answers[0]["pick"], dry)


def submit_option(d):
    return next((o for o in (d or {}).get("options") or [] if SUBMIT_ROW in o["label"] and o.get("number")), None)


def submit_if_shown(addr):
    """Claude's Submit tab, when the dialog shows it after the last question: the digit of its "Submit answers"
    option. Returns the Submit dialog answered, else None (another dialog, or none)."""
    screen = wait_screen(addr, lambda s: submit_option(screen_dialog(s)) is not None or screen_dialog(s) is None, 2)
    d = screen_dialog(screen) if screen else None
    if submit_option(d):
        keys(addr, str(submit_option(d)["number"]))
        return d
    return None


def pick_on_screen(addr, item, d, labels, picks):
    """Answer the question the dialog `d` shows: `labels` are the item's option labels (they must match the screen's),
    `picks` the chosen option indexes. Single select: its digit (Codex: enter too when the digit only moved the
    cursor); a list with no numbers: up / down from the cursor, then enter; multi select: the digits whose box must
    change, then down to its Next row and enter."""
    if [o["label"] for o in d["options"]] != labels:
        raise Refused("changed: the dialog on screen is not the one shown")
    if d.get("draft") is not None and d["multi"]:
        raise Refused("its free-text row holds typed text: clear it or answer in its terminal")
    if d.get("free_row") is not None and d["cursor"] == d["free_row"]:
        # A digit would be typed into the free-text row: move the cursor up onto the options first.
        keys(addr, "up")

        def off_draft(screen):
            now = screen_dialog(screen)
            return bool(now and [o["label"] for o in now["options"]] == labels and now["cursor"] is not None
                        and now["cursor"] != now.get("free_row"))
        screen = wait_screen(addr, off_draft, 3)
        if screen is None:
            raise Refused("the cursor is in its free-text row: answer it in its terminal")
        d = screen_dialog(screen)
    if not d["numbered"]:
        step = picks[0] - (d["cursor"] or 0)
        keys(addr, *(["down" if step > 0 else "up"] * abs(step)), "enter")
        return
    if d["multi"]:
        want = set(picks)
        for i, o in enumerate(d["options"]):
            if o["checked"] != (i in want):
                keys(addr, str(o["number"]))

        def boxes_set(screen):
            now = screen_dialog(screen)
            return bool(now and [o["label"] for o in now["options"]] == labels and
                        all(o["checked"] == (i in want) for i, o in enumerate(now["options"])))
        screen = wait_screen(addr, boxes_set, 3)
        if screen is None:
            raise Refused("the multi-select boxes did not take the picks: finish it in its terminal")
        downs = downs_to_next(screen_dialog(screen))
        if downs is None:
            raise Refused("the multi-select dialog has no Next row: finish it in its terminal")
        keys(addr, *(["down"] * downs), "enter")
        return
    if item["harness"] == "codex" and d["cursor"] == picks[0]:
        keys(addr, "enter")
        return
    keys(addr, str(d["options"][picks[0]]["number"]))
    if item["harness"] == "codex":
        # A Codex digit either answers (the dialog goes or moves on) or only moves the cursor (then enter).
        def same(now):
            return bool(now and now["heading"] == d["heading"] and [o["label"] for o in now["options"]] == labels)
        screen = wait_screen(addr, lambda s: not same(screen_dialog(s)) or screen_dialog(s)["cursor"] == picks[0], 2)
        if screen is None:
            raise Refused("the dialog did not take the pick: finish it in its terminal")
        if same(screen_dialog(screen)):
            keys(addr, "enter")


def answer_session_question(addr, item, answers, dry):
    """Every question of a session item, one after the other, each checked on screen before its keys."""
    qs = item["questions"]
    if dry is not None:
        dry.extend([f"{q.get('header') or n + 1}: pick {a['pick']}"] for n, (q, a) in enumerate(zip(qs, answers)))
        return "answered"
    last = None
    for n, (q, a) in enumerate(zip(qs, answers)):
        screen = wait_screen(addr, lambda s: shows_question(screen_dialog(s), q, qs), 3)
        if screen is None:
            raise Refused(f"the dialog does not show question {q.get('header') or n + 1}: finish it in its terminal")
        last = screen_dialog(screen)
        pick_on_screen(addr, item, last, [o["label"] for o in q["options"]], a["pick"])
        if n + 1 < len(qs) and not wait_screen(addr, lambda s: (screen_dialog(s) or {}).get("block") != last["block"], 3):
            raise Refused(f"the dialog did not move on after {q.get('header') or n + 1}")
    if item["harness"] == "claude":
        last = submit_if_shown(addr) or last
    return settle(addr, last)


def downs_to_next(d):
    """Down presses from the cursor row to the Next / Submit row under a Claude multi-select list, else None."""
    if not d:
        return None
    lines = d["block"].splitlines()
    cursor = max((i for i, line in enumerate(lines) if re.match(r"^\s*(?:[│|]\s*)?[❯›]\s*\d+\.", line)), default=None)
    nxt = next((i for i, line in enumerate(lines) if re.match(r"^\s*(?:[❯›]\s*)?(Next|Submit)\s*$", line)), None)
    if cursor is None or nxt is None or nxt < cursor:
        return None
    return len([i for i in range(cursor + 1, nxt) if NUMBERED.match(lines[i])]) + 1


def answer_screen(addr, item, picks, dry):
    """The one question of a screen item. A tabbed Claude question that was the last one: its Submit tab too."""
    q = item["questions"][0]
    if dry is not None:
        dry.append([f"pick {', '.join(q['options'][i]['label'] for i in picks)}"])
        return "picked"
    d = screen_dialog(read_screen(addr))
    if d is None:
        raise Refused("changed: the dialog is gone")
    pick_on_screen(addr, item, d, [o["label"] for o in q["options"]], picks)
    if item.get("tabs") and item["harness"] == "claude":
        d = submit_if_shown(addr) or d
    return settle(addr, d)


def settle(addr, last):
    """"answered" once the agent works again or the screen no longer shows the dialog `last` (the one the last keys
    went to: same heading and options = still waiting, a moved cursor alone is not an answer); else Refused."""
    end = time.time() + 6
    while time.time() < end:
        g = S.hc_get(addr) or {}
        if (g.get("status") or {}).get("state") == "working":
            return "answered"
        d = screen_dialog(read_screen(addr))
        if not d or d["heading"] != last["heading"] or \
                [o["label"] for o in d["options"]] != [o["label"] for o in last["options"]]:
            return "answered"
        time.sleep(0.15)
    raise Refused("the keys were sent but the dialog is still shown: check its terminal")


# ---------------------------------------------------------------- cli

def main(argv):
    p = argparse.ArgumentParser(prog="questions.py")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("scan")
    s.add_argument("--json", action="store_true")
    s.add_argument("--children", action="store_true")
    k = sub.add_parser("ask")
    k.add_argument("--file")
    k.add_argument("--clear", action="store_true")
    a = sub.add_parser("answer")
    a.add_argument("--terminal", required=True)
    a.add_argument("--id", required=True)
    a.add_argument("--answer", required=True)
    a.add_argument("--dry-run", action="store_true")
    a.add_argument("--json", action="store_true")
    args = p.parse_args(argv)
    if args.cmd == "ask":
        try:
            if args.clear:
                print("cleared" if clear() else "no question set to clear")
                return 0
            raw = open(args.file, encoding="utf-8").read() if args.file else sys.stdin.read()
            path, s = ask(json.loads(raw))
        except Refused as e:
            print(f"refused: {e}")
            return 3
        except (OSError, ValueError) as e:
            print(f"bad question set: {e}")
            return 2
        print(f"question set {s['id']} ({len(s['questions'])} questions): {path}")
        print("The user answers it in the Questions panel (Cmd+Shift+E); the answers arrive as one line with a file path.")
        return 0
    if args.cmd == "scan":
        try:
            items = scan(children=args.children)
        except Refused as e:
            print(json.dumps({"error": str(e)}) if args.json else str(e))
            return 3
        if items is None:
            print(json.dumps({"error": "hc does not answer"}) if args.json else "hc does not answer")
            return 1
        if args.json:
            print(json.dumps({"items": items, "at": int(time.time() * 1000)}, ensure_ascii=False))
        else:
            for i in items:
                print(f"{i['kind']:<10} {i['where'] or i['terminal']:<50} {(i['questions'][0]['text'] or i['title'])[:70]}")
            if not items:
                print("no pending questions")
        return 0
    try:
        parsed = json.loads(args.answer)
        answers = parsed.get("answers") if isinstance(parsed, dict) else None
        dry = [] if args.dry_run else None
        note = answer(args.terminal, args.id, answers, dry)
        out = {"ok": True, "note": note, **({"keys": dry} if dry is not None else {})}
        code = 0
    except Refused as e:
        out, code = {"ok": False, "error": str(e)}, 3
    except ValueError as e:
        out, code = {"ok": False, "error": f"bad answer: {e}"}, 2
    print(json.dumps(out, ensure_ascii=False) if args.json else (out.get("note") or out.get("error")))
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
