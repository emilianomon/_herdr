#!/usr/bin/env python3
"""API-equivalent cost of Claude Code and Codex use, for the Usage block (herdr-mods/t3-limits).

Usage: agent-costs.py [--days 30] | --self-test
Prints one JSON object:
  {"since": "<iso>", "days": 30, "asOf": "<iso>",
   "windows": {"24h": {"since": "<iso>", "until": "<iso>", "claude": {...}, "codex": {...}},
               "7d": {...}, "30d": {...}},
   "claude": {"total": 12.3, "models": [{"model", "cost", "input", "output", "cache_write", "cache_read"}],
              "unpriced": ["<model>"]},
   "codex": {...}}
A provider without tokens in the window is left out (windows: Claude and Codex always). Costs are USD at API list prices; nothing is sent anywhere.

Claude Code: every *.jsonl under ~/.claude/projects (sub-agent transcripts included). Each assistant line carries
  `message.usage`; streamed replies repeat it, and resumed sessions copy history into new files, so each
  `message.id:requestId` counts once (the line with the most output tokens wins). Cache writes are split by TTL
  (5m 1.25x input, 1h 2x input); reads per model.
Codex: rollout-*.jsonl under ${CODEX_HOME:-~/.codex}/sessions. Model from the last turn_context; each token_count
  event adds its last_token_usage when total_token_usage changed. input_tokens includes cached and written input.
Long context: Claude Haiku 5.5 prompts over 100K tokens and OpenAI prompts over 272K input tokens use the higher rates.

Cache: ~/.config/herdr-app/data/agent-costs/cache.json keeps per file the bytes read and what they held, so a run
reads only what was appended since the last one. Files not changed within the window are dropped.
"""
import json
import os
import re
import sys
import tempfile
import time
from datetime import datetime, timezone

HOME = os.path.expanduser("~")
CACHE = f"{HOME}/.config/herdr-app/data/agent-costs/cache.json"
VERSION = 2
M = 1_000_000

# USD per 1M tokens. Claude: (input, output, cache read); writes are 1.25x (5m) and 2x (1h) of input.
# Source: Anthropic pricing as of 2026-12 (claude-api skill). Matched by longest prefix of the model id.
CLAUDE_PRICES = {
    "claude-fable-5-1": (10.00, 50.00, 0.25),
    "claude-mythos-5-1": (10.00, 50.00, 0.25),
    "claude-fable-5": (10.00, 50.00, 1.00),
    "claude-mythos-5": (10.00, 50.00, 1.00),
    "claude-opus-5-6": (4.00, 20.00, 0.20),
    "claude-opus-5-5": (4.00, 20.00, 0.20),
    "claude-opus-5": (5.00, 25.00, 0.50),
    "claude-opus-4-8": (5.00, 25.00, 0.50),
    "claude-opus-4-7": (5.00, 25.00, 0.50),
    "claude-opus-4-6": (5.00, 25.00, 0.50),
    "claude-opus-4-5": (5.00, 25.00, 0.50),
    "claude-sonnet-5-6": (2.00, 10.00, 0.10),
    "claude-sonnet-5-5": (2.00, 10.00, 0.20),
    "claude-sonnet-5": (2.00, 10.00, 0.20),
    "claude-sonnet-4-6": (3.00, 15.00, 0.30),
    "claude-sonnet-4-5": (3.00, 15.00, 0.30),
    "claude-haiku-5-5": (0.10, 0.50, 0.01),
    "claude-haiku-4-5": (1.00, 5.00, 0.10),
}
# Prompts (input + cache write + cache read) above the limit use these rates instead.
CLAUDE_LONG = {"claude-haiku-5-5": (100_000, (0.50, 2.50, 0.05))}

# OpenAI: (input, cached input, cache write 30m, output); long context above 272K input tokens.
# Source: developers.openai.com/api/docs/pricing, Standard tier, 2026-11.
OPENAI_PRICES = {
    "gpt-6.2-astra": ((8.00, 0.40, 10.00, 40.00), (16.00, 0.80, 20.00, 60.00)),
    "gpt-6.2-sol": ((2.00, 0.10, 2.50, 10.00), (4.00, 0.20, 5.00, 15.00)),
    "gpt-6.1-sol": ((2.00, 0.10, 2.50, 10.00), (4.00, 0.20, 5.00, 15.00)),
    "gpt-6.1-terra": ((1.00, 0.05, 1.25, 5.00), (2.00, 0.10, 2.50, 7.50)),
    "gpt-6-astra": ((10.00, 1.00, 12.50, 50.00), (20.00, 2.00, 25.00, 75.00)),
    "gpt-6-sol": ((2.00, 0.20, 2.50, 10.00), (4.00, 0.40, 5.00, 15.00)),
    "gpt-6-luna": ((0.10, 0.01, 0.125, 0.50), (0.20, 0.02, 0.25, 0.75)),
    "gpt-5.6-sol": ((4.00, 0.40, 5.00, 20.00), (8.00, 0.80, 10.00, 30.00)),
    "gpt-5.6-terra": ((2.00, 0.20, 2.50, 12.00), (4.00, 0.40, 5.00, 18.00)),
    "gpt-5.6-luna": ((0.20, 0.02, 0.25, 1.20), (0.40, 0.04, 0.50, 1.80)),
    "gpt-5.3-codex": ((1.75, 0.175, 1.75 * 1.25, 14.00), None),
}
OPENAI_LONG = 272_000


def price_of(table, model):
    """The table entry of the longest prefix of `model` (date suffixes and [1m] tags ignored), else None."""
    m = re.sub(r"\[.*?\]$", "", model or "").lower()
    best = max((k for k in table if m == k or m.startswith(k + "-") or m.startswith(k + "@")), key=len, default=None)
    return table[best] if best else None


def time_of(ts):
    """'2026-11-05T11:51:47.822Z' -> epoch seconds (UTC), or None."""
    try:
        d = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        return None
    return d.timestamp()


def num(x):
    return x if isinstance(x, (int, float)) and x > 0 else 0


# --- Claude ------------------------------------------------------------------------------------------------

def claude_line(line):
    """One transcript line -> (key, [timestamp, model, input, output, write5m, write1h, read]) or None."""
    try:
        d = json.loads(line)
    except ValueError:
        return None
    m = d.get("message") if isinstance(d, dict) else None
    u = m.get("usage") if isinstance(m, dict) else None
    model = m.get("model") if isinstance(m, dict) else None
    if not isinstance(u, dict) or not isinstance(model, str) or model.startswith("<"):
        return None
    timestamp = time_of(d.get("timestamp"))
    if timestamp is None:
        return None
    cc = u.get("cache_creation") if isinstance(u.get("cache_creation"), dict) else {}
    w5, w1 = num(cc.get("ephemeral_5m_input_tokens")), num(cc.get("ephemeral_1h_input_tokens"))
    if not (w5 or w1):
        w5 = num(u.get("cache_creation_input_tokens"))
    key = f"{m.get('id') or ''}:{d.get('requestId') or ''}"
    if key == ":":
        key = d.get("uuid") or f"{timestamp}:{line[:64]}"
    return key, [timestamp, model, num(u.get("input_tokens")), num(u.get("output_tokens")), w5, w1, num(u.get("cache_read_input_tokens"))]


def claude_read(path, state):
    """Reads `path` from state['offset']; adds its entries to state['entries'] (key -> entry)."""
    entries = state.setdefault("entries", {})
    with open(path, "rb") as f:
        f.seek(state.get("offset", 0))
        data = f.read()
    end = data.rfind(b"\n") + 1  # a half-written last line is read next time
    for raw in data[:end].split(b"\n"):
        if b'"usage"' not in raw:
            continue
        hit = claude_line(raw.decode("utf-8", "replace"))
        if hit and (hit[0] not in entries or hit[1][3] >= entries[hit[0]][3]):
            entries[hit[0]] = hit[1]
    state["offset"] = state.get("offset", 0) + end


def claude_cost(e):
    """USD of one entry, or None when its model has no price."""
    _, model, inp, out, w5, w1, read = e
    p = price_of(CLAUDE_PRICES, model)
    if not p:
        return None
    long = price_of(CLAUDE_LONG, model)
    if long and inp + w5 + w1 + read > long[0]:
        p = long[1]
    i, o, r = p
    return (inp * i + out * o + w5 * i * 1.25 + w1 * i * 2 + read * r) / M


# --- Codex -------------------------------------------------------------------------------------------------

def codex_read(path, state):
    """Reads `path` from state['offset']; adds per (timestamp, model, long) sums [input, cached, written, output]."""
    sums = state.setdefault("sums", {})
    with open(path, "rb") as f:
        f.seek(state.get("offset", 0))
        data = f.read()
    end = data.rfind(b"\n") + 1
    for raw in data[:end].split(b"\n"):
        if b'"turn_context"' not in raw and b'"token_count"' not in raw:
            continue
        try:
            d = json.loads(raw)
        except ValueError:
            continue
        p = d.get("payload") if isinstance(d, dict) else None
        if not isinstance(p, dict):
            continue
        if d.get("type") == "turn_context":
            if isinstance(p.get("model"), str):
                state["model"] = p["model"]
            continue
        info = p.get("info") if p.get("type") == "token_count" else None
        if not isinstance(info, dict) or not isinstance(info.get("last_token_usage"), dict):
            continue
        total = json.dumps(info.get("total_token_usage"), sort_keys=True)
        if total == state.get("total"):
            continue
        state["total"] = total
        timestamp = time_of(d.get("timestamp"))
        if timestamp is None:
            continue
        u = info["last_token_usage"]
        inp, cached, written = num(u.get("input_tokens")), num(u.get("cached_input_tokens")), num(u.get("cache_write_input_tokens"))
        k = f"{timestamp}|{state.get('model') or 'unknown'}|{1 if inp > OPENAI_LONG else 0}"
        s = sums.setdefault(k, [0, 0, 0, 0])
        for n, v in enumerate((inp, cached, written, num(u.get("output_tokens")))):
            s[n] += v
    state["offset"] = state.get("offset", 0) + end


def codex_cost(model, long, inp, cached, written, out):
    p = price_of(OPENAI_PRICES, model)
    if not p:
        return None
    i, c, w, o = (p[1] if long and p[1] else p[0])
    plain = max(0, inp - cached - written)
    return (plain * i + cached * c + written * w + out * o) / M


# --- Files and cache ---------------------------------------------------------------------------------------

def jsonl_files(root, pattern):
    out = []
    def fail(error):
        if not isinstance(error, FileNotFoundError) or error.filename != root:
            raise error
    for d, _, names in os.walk(root, followlinks=False, onerror=fail):
        out += [os.path.join(d, n) for n in names if pattern.fullmatch(n)]
    return out


def load_cache():
    try:
        with open(CACHE) as f:
            c = json.load(f)
        return c if c.get("version") == VERSION else {"version": VERSION, "files": {}}
    except (OSError, ValueError):
        return {"version": VERSION, "files": {}}


def save_cache(c):
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(CACHE), prefix=".cache-")
    with os.fdopen(fd, "w") as f:
        json.dump(c, f, separators=(",", ":"))
    os.replace(tmp, CACHE)


def scan(files, cache, cutoff, reader):
    """Brings cache['files'] up to date for `files` (path -> kind); drops files gone or older than the window."""
    known = cache["files"]
    for path in list(known):
        if path not in files:
            del known[path]
    for path, kind in files.items():
        st = os.stat(path)
        if st.st_mtime < cutoff:
            known.pop(path, None)
            continue
        state = known.get(path)
        # Same file grown (or unchanged): read on from the offset; else read it again from the start.
        if not state or state.get("ino") != st.st_ino or st.st_size < state.get("offset", 0):
            state = {"kind": kind, "ino": st.st_ino}
        if st.st_size > state.get("offset", 0):
            reader[kind](path, state)
        known[path] = state


def report(cache, cutoff, now):
    out = {}
    # Claude: one entry per message across all files.
    seen = {}
    for state in cache["files"].values():
        if state["kind"] != "claude":
            continue
        ents = state.get("entries", {})
        for k, e in ents.items():
            if k not in seen or e[3] > seen[k][3]:
                seen[k] = e
    models = {}
    for e in seen.values():
        if not cutoff <= e[0] <= now:
            continue
        m = models.setdefault(e[1], {"model": e[1], "cost": 0.0, "input": 0, "output": 0, "cache_write": 0, "cache_read": 0, "priced": True})
        c = claude_cost(e)
        if c is None:
            m["priced"] = False
        else:
            m["cost"] += c
        m["input"] += e[2]; m["output"] += e[3]; m["cache_write"] += e[4] + e[5]; m["cache_read"] += e[6]
    out["claude"] = models
    models = {}
    for state in cache["files"].values():
        if state["kind"] != "codex":
            continue
        sums = state.get("sums", {})
        for k, (inp, cached, written, outp) in sums.items():
            stamp, model, long = k.split("|")
            if not cutoff <= float(stamp) <= now:
                continue
            m = models.setdefault(model, {"model": model, "cost": 0.0, "input": 0, "output": 0, "cache_write": 0, "cache_read": 0, "priced": True})
            c = codex_cost(model, long == "1", inp, cached, written, outp)
            if c is None:
                m["priced"] = False
            else:
                m["cost"] += c
            m["input"] += max(0, inp - cached - written); m["output"] += outp; m["cache_write"] += written; m["cache_read"] += cached
    out["codex"] = models
    result = {}
    for provider, models in out.items():
        rows = [m for m in models.values() if m["input"] + m["output"] + m["cache_write"] + m["cache_read"] > 0]
        if not rows:
            continue
        rows.sort(key=lambda m: -m["cost"])
        result[provider] = {
            "total": round(sum(m["cost"] for m in rows), 4),
            "models": [{k: (round(v, 4) if k == "cost" else v) for k, v in m.items() if k != "priced"} for m in rows],
            "unpriced": [m["model"] for m in rows if not m["priced"]],
        }
    return result


def run(days, now=None):
    now = time.time() if now is None else now
    cutoff = now - days * 86400
    files = {}
    for p in jsonl_files(os.path.realpath(f"{HOME}/.claude/projects"), re.compile(r".+\.jsonl")):
        files[p] = "claude"
    codex = os.path.realpath(os.path.join(os.environ.get("CODEX_HOME") or f"{HOME}/.codex", "sessions"))
    for p in jsonl_files(codex, re.compile(r"rollout-.+\.jsonl")):
        files[p] = "codex"
    cache = load_cache()
    retained_since = now - max(days, 30) * 86400
    scan(files, cache, retained_since, {"claude": claude_read, "codex": codex_read})
    for state in cache["files"].values():
        if state["kind"] == "claude":
            state["entries"] = {k: e for k, e in state.get("entries", {}).items() if e[0] >= retained_since}
        else:
            state["sums"] = {k: e for k, e in state.get("sums", {}).items() if float(k.split("|")[0]) >= retained_since}
    result = report(cache, cutoff, now)
    as_of = datetime.fromtimestamp(now, timezone.utc).isoformat().replace("+00:00", "Z")
    windows = {}
    for key, span in (("24h", 1), ("7d", 7), ("30d", 30)):
        start = now - span * 86400
        totals = result if span == days else report(cache, start, now)
        window = {
            "since": datetime.fromtimestamp(start, timezone.utc).isoformat().replace("+00:00", "Z"),
            "until": as_of,
            **{provider: totals.get(provider, {"total": 0, "models": [], "unpriced": []})
               for provider in ("claude", "codex")},
        }
        windows[key] = window
    save_cache(cache)
    since = datetime.fromtimestamp(cutoff, timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    return {"since": since, "days": days, "asOf": as_of, "windows": windows, **result}


# --- Self-test ---------------------------------------------------------------------------------------------

def self_test():
    global HOME, CACHE
    from unittest.mock import patch
    now = datetime(2026, 11, 5, 12, tzinfo=timezone.utc).timestamp()
    iso = lambda days_ago: datetime.fromtimestamp(now - days_ago * 86400, timezone.utc).isoformat().replace("+00:00", "Z")
    with tempfile.TemporaryDirectory() as tmp:
        HOME, CACHE = tmp, f"{tmp}/cache.json"
        os.environ.pop("CODEX_HOME", None)
        proj = f"{tmp}/.claude/projects/p"
        os.makedirs(f"{proj}/s1/subagents")
        msg = lambda mid, model, u, ago=1: json.dumps({"timestamp": iso(ago), "requestId": "r" + mid, "message": {"id": mid, "model": model, "usage": u}})
        opus = {"input_tokens": 1_000_000, "output_tokens": 100_000, "cache_read_input_tokens": 1_000_000,
                "cache_creation": {"ephemeral_5m_input_tokens": 1_000_000, "ephemeral_1h_input_tokens": 1_000_000}}
        partial = dict(opus, output_tokens=10)
        with open(f"{proj}/a.jsonl", "w") as f:
            # Streamed: the same message twice, the fuller line wins; a copy in another file counts once.
            f.write("\n".join([msg("m1", "claude-opus-5-5", partial), msg("m1", "claude-opus-5-5", opus),
                               msg("m2", "<synthetic>", opus), msg("m3", "claude-opus-5-5", opus, ago=40),
                               msg("m4", "claude-new-9", {"input_tokens": 5, "output_tokens": 5})]) + "\n")
        with open(f"{proj}/s1/subagents/b.jsonl", "w") as f:
            f.write(msg("m1", "claude-opus-5-5", opus) + "\n")
            # Haiku 5.5 over 100K prompt tokens: long-context rates.
            f.write(msg("m5", "claude-haiku-5-5", {"input_tokens": 200_000, "output_tokens": 1_000_000}) + "\n")
        sess = f"{tmp}/.codex/sessions/2026/11/04"
        os.makedirs(sess)
        tc = lambda total, last, ago=1: json.dumps({"timestamp": iso(ago), "type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": total, "last_token_usage": last}}})
        u1 = {"input_tokens": 1_000_000, "cached_input_tokens": 500_000, "cache_write_input_tokens": 0, "output_tokens": 100_000}
        with open(f"{sess}/rollout-x.jsonl", "w") as f:
            f.write("\n".join([json.dumps({"timestamp": iso(1), "type": "turn_context", "payload": {"model": "gpt-6.1-sol"}}),
                               tc({"t": 1}, u1), tc({"t": 1}, u1),  # a repeat: counted once
                               json.dumps({"timestamp": iso(1), "type": "turn_context", "payload": {"model": "gpt-9"}}),
                               tc({"t": 2}, {"input_tokens": 10, "output_tokens": 10})]) + "\n")
        r = run(30, now=now)
        c = r["claude"]
        opus_cost = 4 + 2 + 5 + 8 + 0.2  # input, output, 5m write, 1h write, read
        haiku_cost = 0.2 * 0.5 + 1 * 2.5  # long-context rates
        assert abs(c["total"] - (opus_cost + haiku_cost)) < 1e-6, c
        assert [m["model"] for m in c["models"]] == ["claude-opus-5-5", "claude-haiku-5-5", "claude-new-9"], c
        assert c["models"][0]["output"] == 100_000 and c["unpriced"] == ["claude-new-9"], c
        x = r["codex"]
        # 1M input > 272K: long-context rates (4 / 0.20 / 15); uncached = input - cached.
        assert abs(x["total"] - (0.5 * 4 + 0.5 * 0.2 + 0.1 * 15)) < 1e-6, x
        assert x["unpriced"] == ["gpt-9"], x
        # Second run reads only appended lines: an append adds, nothing doubles.
        with open(f"{proj}/a.jsonl", "a") as f:
            f.write(msg("m6", "claude-sonnet-5-5", {"input_tokens": 1_000_000, "output_tokens": 0}) + "\n")
        r2 = run(30, now=now)
        assert abs(r2["claude"]["total"] - (opus_cost + haiku_cost + 2)) < 1e-6, r2["claude"]
        assert abs(r2["codex"]["total"] - x["total"]) < 1e-6, r2["codex"]
        assert price_of(CLAUDE_PRICES, "claude-opus-5") == (5.00, 25.00, 0.50)
        assert price_of(CLAUDE_PRICES, "claude-opus-4-5-20251101") == (5.00, 25.00, 0.50)
        HOME, CACHE = f"{tmp}/periods", f"{tmp}/periods/cache.json"
        proj, sess = f"{HOME}/.claude/projects/p", f"{HOME}/.codex/sessions"
        os.makedirs(proj)
        os.makedirs(sess)
        stamps = [0, 86400, 86400.001, 7 * 86400, 7 * 86400 + 0.001,
                  30 * 86400, 30 * 86400 + 0.001, -1]
        with open(f"{proj}/periods.jsonl", "w") as cf, open(f"{sess}/rollout-periods.jsonl", "w") as xf:
            xf.write(json.dumps({"type": "turn_context", "payload": {"model": "gpt-6.1-sol"}}) + "\n")
            for index, seconds in enumerate(stamps):
                cf.write(msg(f"period-{index}", "claude-sonnet-5-5", {"input_tokens": 1_000_000}, seconds / 86400) + "\n")
                xf.write(tc({"t": index}, {"input_tokens": 1000}, seconds / 86400) + "\n")
        periods = run(30, now=now)
        for key, count in (("24h", 2), ("7d", 4), ("30d", 6)):
            assert periods["windows"][key]["claude"]["total"] == 2 * count, periods
            assert periods["windows"][key]["codex"]["total"] == round(0.002 * count, 4), periods
        assert periods["claude"] == periods["windows"]["30d"]["claude"]
        cached = load_cache()
        before = json.dumps(cached, sort_keys=True)
        report(cached, now - 86400, now)
        assert json.dumps(cached, sort_keys=True) == before
        run(1, now=now)
        assert run(30, now=now) == periods
        with open(CACHE, "w") as f:
            json.dump({"version": 1, "files": {}}, f)
        assert run(30, now=now) == periods
        assert load_cache()["version"] == VERSION
        with open(CACHE, "w") as f:
            json.dump({"version": 1, "files": {}}, f)
        def unreadable(*args):
            raise PermissionError("unreadable transcript")
        with patch.dict(globals(), {"codex_read": unreadable}):
            try:
                run(30, now=now)
            except PermissionError:
                pass
            else:
                raise AssertionError("An unreadable transcript must fail the calculation")
        with open(CACHE) as f:
            assert json.load(f)["version"] == 1
        def blocked_walk(root, **kwargs):
            kwargs["onerror"](PermissionError(13, "unreadable directory", root))
            return []
        with patch("os.walk", blocked_walk):
            try:
                run(30, now=now)
            except PermissionError:
                pass
            else:
                raise AssertionError("An unreadable directory must fail the calculation")
        assert jsonl_files(f"{tmp}/absent", re.compile(r".+\.jsonl")) == []
        later = run(30, now=now + 61 * 86400)
        for window in later["windows"].values():
            assert window["claude"] == {"total": 0, "models": [], "unpriced": []}
            assert window["codex"] == {"total": 0, "models": [], "unpriced": []}
    print("self-test ok")


def main(argv):
    if "--self-test" in argv:
        self_test()
        return
    days, i = 30, 0
    while i < len(argv):
        if argv[i] == "--days" and i + 1 < len(argv):
            days = max(1, int(argv[i + 1])); i += 2
        else:
            i += 1
    print(json.dumps(run(days), separators=(",", ":")))


if __name__ == "__main__":
    main(sys.argv[1:])
