#!/usr/bin/env python3
import argparse
import contextlib
import datetime as dt
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import uuid
from zoneinfo import ZoneInfo, available_timezones

import integration
import models

ROOT = Path(__file__).resolve().parent.parent  # this code (bin/job-agent.py, the launchers)
STATE_ROOT = Path(integration.HERDR_STATE)  # runtime state: the main _herdr folder, also when run from a clone
REGISTRY = STATE_ROOT / "jobs.local.json"
DATA = STATE_ROOT / ".session/jobs"
STATE = DATA / "state.json"
# The legacy LaunchAgent (removed, NO OS BACKGROUND JOBS): the Jobs mod's controller ticks while Herdr is open.
LABEL = "com.herdr.jobs"
PLIST = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")
UTC = dt.timezone.utc
# Harnesses of stored jobs that Herdr no longer runs (GROK REMOVED): such a job is kept, shown as paused
# with this reason, never run, and can be edited to another harness.
RETIRED_HARNESSES = {"grok": "Grok is no longer a Herdr harness"}


def retired(job):
    """The reason a stored job can no longer run (its harness was removed), else None."""
    return RETIRED_HARNESSES.get(job.get("harness"))


def read(path, default):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return default


def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix="." + path.name, dir=path.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(value, stream, indent=2, ensure_ascii=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


class RunnerBusy(BlockingIOError):
    pass


@contextlib.contextmanager
def locked(wait=0):
    DATA.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + wait
    with (DATA / "lock").open("a") as stream:
        while True:
            try:
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    if wait:
                        raise RunnerBusy("Job runner is busy, try again") from None
                    raise
                time.sleep(0.2)
        yield


def command(args, timeout=15):
    env = {k: v for k, v in os.environ.items()
           if not k.startswith("CLAUDE") and k not in ("HC_TERMINAL_ID", "CODEX_THREAD_ID")}
    return subprocess.run([str(x) for x in args], capture_output=True, text=True,
                          timeout=timeout, env=env)


def local_zone():
    path = os.path.realpath("/etc/localtime")
    return path.split("zoneinfo/")[-1] if "zoneinfo/" in path else "UTC"


def model_catalog(force=False):
    cached = read(DATA / "catalog.json", {})
    if not force and time.time() - cached.get("at", 0) < 300:
        return cached["models"]
    result = {key: [] for key in models.HARNESSES}
    try:
        catalog = read(Path.home() / ".codex/models_cache.json", {})
        for model in catalog.get("models", []):
            result["codex"].append({"id": model["slug"], "name": model.get("display_name", model["slug"]),
                                    "efforts": [""] + [level["effort"] for level in model.get("supported_reasoning_levels", [])]})
    except (OSError, ValueError, KeyError, TypeError):
        pass
    files = sorted((Path.home() / ".claude/cache/model-catalog").glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    for path in files:
        # Claude Code keeps sidecars (e.g. `<id>-cc.badges.json`) next to the catalog, with model ids only.
        if path.name.endswith(".badges.json"):
            continue
        try:
            catalog = read(path, {}).get("catalog", {}).get("config", {}).get("models", [])
            if not catalog or not any(isinstance(model, dict) and ("runtime" in model or "thinking" in model)
                                      for model in catalog):
                continue
            entries = []
            for model in catalog:
                levels = (model.get("runtime") or {}).get("effort_levels")
                if levels is None:
                    levels = [level["id"] for level in (model.get("thinking") or {}).get("effort_options", [])]
                entries.append({"id": model["id"], "name": model.get("name", model["id"]), "efforts": [""] + (levels if isinstance(levels, list) else [])})
            result["claude"] = entries
            break
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
    atomic(DATA / "catalog.json", {"at": time.time(), "models": result})
    return result


def model_settings(data):
    harness, model, effort = data.get("harness"), data.get("model"), data.get("effort", "")
    if harness not in models.HARNESSES:
        labels = [h["label"] for h in models.HARNESSES.values()]
        raise ValueError("Choose " + ", ".join(labels[:-1]) + " or " + labels[-1])
    if not isinstance(model, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}", model):
        raise ValueError("Choose a model or enter its model ID")
    if models.is_alias(model):
        raise ValueError("Enter a specific model version, e.g. claude-opus-5-6, not an alias")
    if not isinstance(effort, str) or not re.fullmatch(r"[a-z0-9_-]{0,30}", effort):
        raise ValueError("Invalid reasoning effort")
    known = next((item for item in model_catalog().get(harness, []) if item["id"] == model), None)
    if known and effort not in known["efforts"]:
        raise ValueError("This model does not list that reasoning effort")
    return {"harness": harness, "model": model, "effort": effort}


def cron_field(text, low, high):
    values = set()
    for part in text.split(","):
        match = re.fullmatch(r"(\*|\d+(?:-\d+)?)(?:/(\d+))?", part)
        if not match:
            raise ValueError("Invalid cron field")
        body, step = match.groups()
        step = int(step or 1)
        if step < 1:
            raise ValueError("Cron steps must be positive")
        start, end = (low, high) if body == "*" else (
            tuple(map(int, body.split("-"))) if "-" in body else (int(body), int(body)))
        if not low <= start <= end <= high:
            raise ValueError("Cron value outside its range")
        values.update(range(start, end + 1, step))
    return values


def calendar_fields(spec):
    kind = spec["kind"]
    if kind == "cron":
        parts = spec.get("cron", "").split()
        if len(parts) != 5:
            raise ValueError("Cron requires five fields: minute hour day month weekday")
        fields = [cron_field(p, *limits) for p, limits in
                  zip(parts, [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)])]
        fields[4] = {v % 7 for v in fields[4]}
        return fields, parts[2].startswith("*"), parts[4].startswith("*")
    match = re.fullmatch(r"(\d{2}):(\d{2})", spec.get("time", ""))
    if not match or int(match[1]) > 23 or int(match[2]) > 59:
        raise ValueError("Time must be HH:MM")
    days = set(range(1, 32))
    weekdays = set(range(7))
    if kind == "monthly":
        day = spec.get("day")
        if type(day) is not int or not 1 <= day <= 31:
            raise ValueError("Month day must be 1–31")
        days = {day}
    if kind == "weekly":
        selected = spec.get("weekdays", [])
        if not selected or any(type(v) is not int or not 1 <= v <= 7 for v in selected):
            raise ValueError("Choose weekdays 1 (Monday) to 7 (Sunday)")
        weekdays = {v % 7 for v in selected}
    return [{int(match[2])}, {int(match[1])}, days, set(range(1, 13)), weekdays], kind != "monthly", kind != "weekly"


def occurrence(spec, timestamp, direction=1):
    zone = ZoneInfo(spec["zone"])
    kind = spec["kind"]
    # MANUAL JOBS: no schedule, so no occurrence; only Run now starts a run.
    if kind == "manual":
        return None
    if kind == "once":
        when = dt.datetime.fromisoformat(spec["at"])
        if when.tzinfo is None:
            when = when.replace(tzinfo=zone)
            if when.astimezone(UTC).astimezone(zone).replace(tzinfo=None) != when.replace(tzinfo=None):
                raise ValueError("The chosen local time does not exist")
        value = when.timestamp()
        return value if (value > timestamp if direction == 1 else value <= timestamp) else None
    if kind == "interval":
        seconds = spec["minutes"] * 60
        anchor = spec["anchor"]
        n = int((timestamp - anchor) // seconds) + (1 if direction == 1 else 0)
        return anchor + max(1, n) * seconds if direction == 1 else (anchor + n * seconds if n >= 1 else None)
    fields, any_day, any_weekday = calendar_fields(spec)
    minutes, hours, days, months, weekdays = fields
    start = dt.datetime.fromtimestamp(timestamp, zone).date()
    for offset in range(366 * 8):
        date = start + dt.timedelta(days=offset * direction)
        if date.month not in months:
            continue
        day_match, week_match = date.day in days, (date.weekday() + 1) % 7 in weekdays
        matches = (day_match and week_match) if any_day or any_weekday else (day_match or week_match)
        if not matches:
            continue
        for hour in sorted(hours, reverse=direction < 0):
            for minute in sorted(minutes, reverse=direction < 0):
                wall = dt.datetime.combine(date, dt.time(hour, minute))
                aware = wall.replace(tzinfo=zone, fold=0)
                if aware.astimezone(UTC).astimezone(zone).replace(tzinfo=None) != wall:
                    continue
                value = aware.timestamp()
                if value > timestamp if direction == 1 else value <= timestamp:
                    return value
    return None


def validate_spec(spec, now):
    spec = dict(spec)
    if spec.get("kind") not in ("once", "interval", "daily", "weekly", "monthly", "cron", "manual"):
        raise ValueError("Choose a frequency")
    ZoneInfo(spec.get("zone", ""))
    if spec["kind"] == "interval":
        if type(spec.get("minutes")) is not int or not 1 <= spec["minutes"] <= 525600:
            raise ValueError("Interval must be 1–525600 minutes")
        spec.setdefault("anchor", now)
        if not isinstance(spec["anchor"], (int, float)):
            raise ValueError("Invalid interval anchor")
    occurrence(spec, now)
    return spec


def preview(spec, now):
    result = []
    for _ in range(3):
        now = occurrence(spec, now)
        if now is None:
            break
        result.append(now)
    return result


def load_agent():
    spec = importlib.util.spec_from_file_location("job_agent", ROOT / "bin/job-agent.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_profile(job):
    """The job's own harness, model and effort: usage never switches it (AGENTS.md, NO AUTO HARNESS SWITCH)."""
    return {"profile_settings": {"harness": job["harness"], "model": job["model"], "effort": job.get("effort", "")}}


def append_run(runtime, run):
    runtime.setdefault("history", []).append(run)
    active = [r for r in runtime["history"] if r["id"] == runtime.get("active")]
    others = [r for r in runtime["history"] if r["id"] != runtime.get("active")]
    runtime["history"] = sorted(active + others[-(100 - len(active)):], key=lambda r: r.get("at", 0))


def process_due(job, runtime, now, online, continuous, start):
    if not job["enabled"] or retired(job):
        runtime["cursor"] = max(runtime.get("cursor", now), now)
        if retired(job):
            runtime.pop("pending", None)  # never offered as a missed window: it cannot run
        return
    cursor = runtime.get("cursor", job["created"])
    due = occurrence(job["timing"], now, -1)
    runtime["cursor"] = max(cursor, now)
    if due is None or due <= cursor:
        return
    if runtime.get("active"):
        append_run(runtime, {"id": str(uuid.uuid4()), "at": due, "status": "skipped", "reason": "Previous run is active"})
    elif runtime.get("pending") or not online or not continuous or now - due > 90:
        runtime["pending"] = due
    else:
        start(job, runtime, due)


class Store:
    def __init__(self):
        self.registry = read(REGISTRY, {"revision": 0, "jobs": []})
        for job in self.registry["jobs"]:
            job.pop("fallback", None)  # removed (NO AUTO HARNESS SWITCH); the next save drops it
        self.state = read(STATE, {"jobs": {}})
        self.saved_state = json.dumps(self.state, sort_keys=True)
        self.agent = load_agent()

    def persist(self):
        current = json.dumps(self.state, sort_keys=True)
        if current == self.saved_state:
            return
        for identity, runtime in self.state["jobs"].items():
            directory = DATA / "runs" / str(uuid.UUID(identity))
            for record in runtime.get("history", []):
                if record["id"] == runtime.get("active"):
                    continue
                record.pop("codex_scan", None)
                if "output" in record or "config" in record:
                    archive_path = directory / (str(uuid.UUID(record["id"])) + ".json")
                    archive = {**read(archive_path, {}), **{key: record[key] for key in ("config", "output") if key in record}}
                    atomic(archive_path, archive)
                    record.pop("config", None)
                    record.pop("output", None)
                    record["archived"] = True
            if directory.exists():
                keep = {record["id"] + ".json" for record in runtime.get("history", [])}
                for file in directory.glob("*.json"):
                    if file.name not in keep:
                        file.unlink()
        atomic(STATE, self.state)
        self.saved_state = json.dumps(self.state, sort_keys=True)

    def detail(self, identity, run_id):
        runtime = self.item(identity)[1]
        record = next((r for r in runtime.get("history", []) if r["id"] == run_id), None)
        if not record:
            raise ValueError("Run not found")
        path = DATA / "runs" / str(uuid.UUID(identity)) / (str(uuid.UUID(run_id)) + ".json")
        return {**read(path, {}), **record}

    def item(self, identity):
        job = next((r for r in self.registry["jobs"] if r["id"] == identity), None)
        if job is None:
            raise ValueError("Job not found")
        return job, self.state["jobs"].setdefault(identity, {})

    def list(self):
        result = []
        for job in self.registry["jobs"]:
            runtime = self.state["jobs"].get(job["id"], {})
            error, enabled = retired(job), job["enabled"]
            if error:  # kept as stored, shown paused with the reason until edited to another harness
                profile, enabled = {key: job.get(key, "Unavailable") for key in ("model", "harness", "effort")}, False
            else:
                try:
                    profile = model_settings(job)
                except (ValueError, KeyError) as failure:
                    profile = {"model": job.get("model", "Unavailable"), "harness": job.get("harness", "Unavailable")}
                    error = str(failure)
            visible = {key: value for key, value in runtime.items() if key != "history"}
            visible["history"] = [{key: value for key, value in record.items() if key not in ("config", "output", "profile_settings", "codex_scan")}
                                  for record in runtime.get("history", [])]
            result.append({**job, "model": profile["model"], "effort": profile.get("effort", ""),
                           "harness": profile["harness"], "enabled": enabled, "runtime": visible,
                           "configuration_error": error,
                           "next": preview(job["timing"], time.time()) if enabled else []})
        return {"revision": self.registry["revision"], "jobs": result,
                "models": model_catalog(), "zone": local_zone(), "checked": self.state.get("checked")}

    def build(self, data, now):
        identity = data.get("id") or str(uuid.uuid4())
        if str(uuid.UUID(identity)) != identity:
            raise ValueError("Invalid job ID")
        old = next((r for r in self.registry["jobs"] if r["id"] == identity), None)
        runtime = self.state["jobs"].get(identity, {})
        if runtime.get("active"):
            raise ValueError("Stop the active run before editing")
        for key in ("name", "prompt"):
            if not isinstance(data.get(key), str) or not data[key].strip():
                raise ValueError(key.capitalize() + " is required")
        if len(data["prompt"]) > 100000 or len(data["name"]) > 100:
            raise ValueError("Name or prompt is too long")
        selection = model_settings(data)
        if data.get("permission") not in ("normal", "review"):
            raise ValueError("Choose normal or review permissions")
        timeout = data.get("timeout", 0)
        if type(timeout) is not int or not 0 <= timeout <= 10080:
            raise ValueError("Timeout must be 0–10080 minutes; 0 disables it")
        timing = validate_spec(data["timing"], now)
        if timing["kind"] == "once" and occurrence(timing, now) is None:
            raise ValueError("Choose a future time")
        job = {"id": identity, "name": data["name"].strip(),
               "prompt": data["prompt"], **selection, "permission": data["permission"],
               "timeout": timeout,
               # A manual job has no schedule to pause (MANUAL JOBS).
               "enabled": timing["kind"] == "manual" or bool(data.get("enabled", True)), "timing": timing,
               "created": old["created"] if old else now}
        return job, old

    def save(self, data):
        if data.get("revision") != self.registry["revision"]:
            raise ValueError("Jobs changed. Reload before saving.")
        now = time.time()
        job, old = self.build(data, now)
        identity = job["id"]
        runtime = self.state["jobs"].setdefault(identity, {})
        self.registry["jobs"] = [r for r in self.registry["jobs"] if r["id"] != identity] + [job]
        self.registry["revision"] += 1
        runtime["cursor"] = now
        runtime.pop("pending", None)
        self.persist()
        atomic(REGISTRY, self.registry)
        return identity

    def start(self, job, runtime, when):
        if retired(job):
            raise ValueError(retired(job) + ": edit the job to another harness")
        if runtime.get("active"):
            raise ValueError("Job already has an active run")
        run = {"id": str(uuid.uuid4()), "at": when, "started": time.time(), "status": "starting",
               "config": dict(job), **run_profile(job)}
        runtime["active"] = run["id"]
        append_run(runtime, run)
        runtime.pop("pending", None)
        self.persist()
        try:
            self.agent.start(job, runtime, run)
            run["status"] = "awaiting-status"
        except Exception as error:
            run["status"] = "needs-review"
            run["reason"] = str(error)
        self.persist()

    def reconcile(self):
        for job in self.registry["jobs"]:
            runtime = self.state["jobs"].get(job["id"], {})
            if runtime.get("active"):
                try:
                    self.agent.reconcile(job, runtime)
                except Exception as error:
                    for record in runtime.get("history", []):
                        if record["id"] == runtime["active"]:
                            record.update(status="needs-review", reason=str(error))

    def tick(self, bootstrap=False):
        now = time.time()
        response = command([Path.home() / ".local/bin/herdr-app", "status"])
        online = response.returncode == 0
        app = os.getppid()
        app_started = bootstrap and self.state.get("app") != app
        if app_started:
            self.state["app"] = app
        continuous = not app_started and bool(self.state.get("online")) and 0 <= now - self.state.get("checked", 0) <= 90
        self.reconcile()
        for job in self.registry["jobs"]:
            runtime = self.state["jobs"].setdefault(job["id"], {})
            process_due(job, runtime, now, online, continuous, self.start)
        self.state.update(checked=now, online=online)
        self.persist()
        return app_started

    def action(self, name, identity):
        job, runtime = self.item(identity)
        self.reconcile()
        if name in ("run", "accept"):
            if name == "accept" and not runtime.get("pending"):
                raise ValueError("No missed occurrence is pending")
            self.start(job, runtime, runtime.get("pending", time.time()) if name == "accept" else time.time())
        elif name == "skip":
            if runtime.get("pending"):
                append_run(runtime, {"id": str(uuid.uuid4()), "at": runtime.pop("pending"), "status": "skipped", "reason": "Skipped by user"})
        elif name == "stop":
            self.agent.stop(runtime, identity)
            for run in runtime.get("history", []):
                if run["id"] == runtime.get("active"):
                    run.update(status="stopped", ended=time.time())
            self.agent.end(runtime)
        elif name == "delete":
            if runtime.get("active"):
                raise ValueError("Stop the active run first")
            self.registry["jobs"].remove(job)
            self.state["jobs"].pop(identity, None)
            directory = DATA / "runs" / str(uuid.UUID(identity))
            if directory.exists():
                for file in directory.glob("*.json"):
                    file.unlink()
                directory.rmdir()
        elif name == "pause":
            if job["timing"]["kind"] == "manual":
                raise ValueError("Manual jobs have no schedule to pause")
            if retired(job) and not job["enabled"]:
                raise ValueError(retired(job) + ": edit the job to another harness")
            job["enabled"] = not job["enabled"]
            runtime["cursor"] = time.time()
            runtime.pop("pending", None)
        if name in ("delete", "pause"):
            self.registry["revision"] += 1
            atomic(REGISTRY, self.registry)
        self.persist()


def uninstall():
    """Removes the legacy LaunchAgent (com.herdr.jobs) of older installs; nothing to do when it is gone."""
    command(["/bin/launchctl", "bootout", "gui/" + str(os.getuid()) + "/" + LABEL])
    if command(["/bin/launchctl", "print", "gui/" + str(os.getuid()) + "/" + LABEL]).returncode == 0:
        raise RuntimeError("Legacy job runner LaunchAgent is still loaded")
    PLIST.unlink(missing_ok=True)
    (DATA / "service.json").unlink(missing_ok=True)
    return {"removed": True}


CHAT_WAIT = 10
TIMING_FLAGS = ("daily", "weekly", "monthly", "every", "once", "cron", "manual")
WEEKDAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
CHAT = ("ls", "show", "output", "add", "edit", "enable", "disable")
JOB_ACTIONS = ("run", "stop", "delete", "accept", "skip")
DEFINITION_FLAGS = ("name", "prompt", "prompt_file", "harness", "model", "effort", "permission",
                    "timeout", "zone", "disabled") + TIMING_FLAGS
FLAG_ACTIONS = {"dry_run": ("add", "edit"), "run": ("output",),
                "job": ("show", "output", "edit", "enable", "disable") + JOB_ACTIONS,
                **{flag: ("add", "edit") for flag in DEFINITION_FLAGS}, "disabled": ("add",)}


def find_job(jobs, query):
    text = (query or "").strip().lower()
    if not text:
        raise ValueError("Name the job with --job <name or id>")
    for match in (lambda j: j["id"] == query.strip(),
                  lambda j: j.get("name", "").lower() == text,
                  lambda j: j.get("name", "").lower().startswith(text) or (len(text) >= 8 and j["id"].startswith(text))):
        found = [j for j in jobs if match(j)]
        if len(found) == 1:
            return found[0]
        if found:
            raise ValueError("More than one job matches '" + query + "': " + ", ".join(
                j.get("name", "?") + " (" + j["id"][:8] + ")" for j in found))
    names = ", ".join(j.get("name", "?") for j in jobs) or "none"
    raise ValueError("No job matches '" + query + "'. Jobs: " + names)


def flag_timing(args, old=None):
    chosen = [key for key in TIMING_FLAGS if getattr(args, key, None) is not None]
    if len(chosen) > 1:
        raise ValueError("Choose one timing flag: --" + ", --".join(chosen))
    zone = args.zone or (old or {}).get("zone") or local_zone()
    if not chosen:
        if old is None:
            raise ValueError("Choose a timing: --daily, --weekly, --monthly, --every, --once, --cron or --manual")
        return {**old, "zone": zone}
    kind, value = chosen[0], getattr(args, chosen[0])
    if kind == "manual":
        return {"kind": "manual", "zone": zone}
    if kind == "daily":
        return {"kind": "daily", "zone": zone, "time": value}
    if kind in ("weekly", "monthly"):
        days, _, clock = value.partition("@")
        try:
            numbers = sorted({int(day) for day in days.split(",")})
        except ValueError:
            numbers = None
        if not clock or not numbers or (kind == "monthly" and len(numbers) != 1):
            raise ValueError("Weekly takes DAYS@HH:MM, e.g. 1,3,5@09:00 (1 = Monday)" if kind == "weekly"
                             else "Monthly takes DAY@HH:MM, e.g. 1@09:00")
        if kind == "weekly":
            return {"kind": "weekly", "zone": zone, "weekdays": numbers, "time": clock}
        return {"kind": "monthly", "zone": zone, "day": numbers[0], "time": clock}
    if kind == "every":
        if old and old.get("kind") == "interval" and old.get("minutes") == value:
            return {**old, "zone": zone}
        return {"kind": "interval", "zone": zone, "minutes": value}
    if kind == "once":
        try:
            dt.datetime.fromisoformat(value)
        except ValueError:
            raise ValueError("Once takes YYYY-MM-DDTHH:MM") from None
        return {"kind": "once", "zone": zone, "at": value}
    return {"kind": "cron", "zone": zone, "cron": value}


def flag_job(store, args, old=None):
    if args.prompt is not None and args.prompt_file:
        raise ValueError("Use --prompt or --prompt-file, not both")
    prompt = Path(args.prompt_file).expanduser().read_text() if args.prompt_file else args.prompt
    if old and args.harness and args.harness != old["harness"] and not args.model:
        raise ValueError("Changing the harness needs --model too")
    data = {key: value for key, value in (old or {"permission": "normal", "timeout": 0,
                                                  "enabled": True, "effort": ""}).items()
            if key not in ("timing", "created", "folder", "fresh")}
    if old and args.model and args.model != old["model"] and args.effort is None:
        data["effort"] = ""
    updates = {"name": args.name, "prompt": prompt, "harness": args.harness,
               "model": args.model, "effort": args.effort, "permission": args.permission,
               "timeout": args.timeout, "enabled": False if args.disabled else None}
    data.update({key: value for key, value in updates.items() if value is not None})
    data["timing"] = flag_timing(args, old and old["timing"])
    if data["timing"]["kind"] == "manual" and args.disabled:
        raise ValueError("Manual jobs have no schedule to pause")
    data["revision"] = store.registry["revision"]
    return data


def stamp_text(stamp, zone):
    return dt.datetime.fromtimestamp(stamp, ZoneInfo(zone)).strftime("%Y-%m-%d %H:%M") if stamp else "-"


def describe_timing(spec):
    kind = spec["kind"]
    if kind == "manual":
        return "manual (Run now only)"
    if kind == "daily":
        text = "daily " + spec["time"]
    elif kind == "weekly":
        text = "weekly " + ",".join(WEEKDAYS[day - 1] for day in spec["weekdays"]) + " " + spec["time"]
    elif kind == "monthly":
        text = "monthly day " + str(spec["day"]) + " " + spec["time"]
    elif kind == "interval":
        text = "every " + str(spec["minutes"]) + " min"
    elif kind == "once":
        text = "once " + spec["at"]
    else:
        text = "cron " + spec["cron"]
    return text + " (" + spec["zone"] + ")"


def job_state(job):
    runtime = job["runtime"]
    active = next((r for r in runtime.get("history", []) if r["id"] == runtime.get("active")), None)
    parts = ["manual" if job["timing"]["kind"] == "manual" else "enabled" if job["enabled"] else "paused"]
    if active:
        parts.append(active["status"])
    if runtime.get("pending"):
        parts.append("missed window pending Run/Skip")
    if job.get("configuration_error"):
        parts.append("config error: " + job["configuration_error"])
    return " · ".join(parts)


def last_run(job):
    history = [r for r in job["runtime"].get("history", []) if r["id"] != job["runtime"].get("active")]
    return history[-1] if history else None


def table(rows):
    widths = [max(len(str(row[i])) for row in rows) for i in range(len(rows[0]))]
    return "\n".join("  ".join(str(cell).ljust(width) for cell, width in zip(row, widths)).rstrip() for row in rows)


def model_text(profile):
    return profile["harness"] + " " + profile["model"] + (" " + profile["effort"] if profile.get("effort") else "")


def list_text(listing):
    rows = [("NAME", "ID", "STATE", "MODEL", "TIMING", "NEXT", "LAST RUN", "TERMINAL")]
    for job in listing["jobs"]:
        zone = job["timing"]["zone"]
        last = last_run(job)
        rows.append((job["name"], job["id"][:8], job_state(job), model_text(job), describe_timing(job["timing"]),
                     stamp_text(job["next"][0], zone) if job["next"] else "-",
                     (last["status"] + " " + stamp_text(last.get("at"), zone)) if last else "-",
                     job["runtime"].get("terminal") or "-"))
    checked = listing.get("checked")
    runner = "last check " + stamp_text(checked, local_zone()) if checked else "no check yet"
    body = table(rows) if listing["jobs"] else "No jobs."
    return body + "\n\nRunner (Herdr app, each minute while open): " + runner


def job_text(job):
    zone = job["timing"]["zone"]
    runtime = job["runtime"]
    lines = ["Job: " + job["name"], "ID: " + job["id"], "State: " + job_state(job), "Model: " + model_text(job),
             "Permission: " + job["permission"],
             "Timeout: " + (str(job["timeout"]) + " min" if job["timeout"] else "none"),
             "Timing: " + describe_timing(job["timing"]),
             "Next: " + (", ".join(stamp_text(stamp, zone) for stamp in job["next"]) or "-")]
    if runtime.get("pending"):
        lines.append("Missed window: " + stamp_text(runtime["pending"], zone) + " (needs the user's Run or Skip)")
    if runtime.get("terminal"):
        lines.append("Orchestrator: " + runtime["terminal"])
    lines += ["Prompt:", "  " + job["prompt"].replace("\n", "\n  "), "Runs (last 10):"]
    history = runtime.get("history", [])[-10:]
    if not history:
        lines.append("  none")
    for record in reversed(history):
        lines.append("  " + "  ".join(filter(None, (
            record["id"][:8], stamp_text(record.get("at"), zone), record.get("status", "?"),
            "Orchestrator " + record["terminal"] if record.get("terminal") else "", record.get("reason", "")))))
    return "\n".join(lines)


def run_output(store, identity, run):
    runtime = store.item(identity)[1]
    history = runtime.get("history", [])
    if run in (None, "last"):
        candidates = [r for r in history if r.get("status") != "skipped"]
    else:
        candidates = [r for r in history if r["id"].startswith(run)]
        if len(candidates) > 1:
            raise ValueError("More than one run starts with " + run)
    if not candidates:
        raise ValueError("No run found")
    record = candidates[-1]
    if record["id"] == runtime.get("active"):
        address = runtime.get("terminal") or record.get("terminal")
        text = "Run " + record["id"][:8] + " is " + record["status"]
        text += (" in terminal " + address + ". Read it with: hc read " + address + " --lines 100"
                 if address else "; its terminal is not known yet.")
        return text, {"run": record, "terminal": address, "active": True}
    detail = store.detail(identity, record["id"])
    head = "Run " + record["id"][:8] + " · " + record.get("status", "?") + (" · " + record["reason"] if record.get("reason") else "")
    return head + "\n\n" + (detail.get("output") or "No output saved for this run."), detail


def preview_text(job, dry_run, action):
    upcoming = preview(job["timing"], time.time()) if job["enabled"] else []
    shown = {**job, "next": upcoming, "runtime": {}, "configuration_error": None}
    title = ("Dry run, nothing saved (" + action + ")" if dry_run else "Saved") + "\n"
    return title + job_text(shown), shown


def chat(store, args):
    if args.action == "ls":
        listing = store.list()
        return list_text(listing), listing
    if args.action == "add":
        data = flag_job(store, args)
        if args.dry_run:
            job, _ = store.build(data, time.time())
        else:
            identity = store.save(data)
            job = next(r for r in store.registry["jobs"] if r["id"] == identity)
        return preview_text(job, args.dry_run, "add")
    job = find_job(store.registry["jobs"], args.job)
    identity = job["id"]
    if args.action in ("edit", "enable", "disable") and not args.dry_run and store.item(identity)[1].get("pending"):
        raise ValueError("Decide the missed window first: accept or skip")
    if args.action == "edit":
        data = flag_job(store, args, job)
        if args.dry_run:
            return preview_text(store.build(data, time.time())[0], True, "edit")
        store.save(data)
    elif args.action == "output":
        return run_output(store, identity, args.run)
    elif args.action in ("enable", "disable"):
        if job["timing"]["kind"] == "manual":
            raise ValueError("Manual jobs have no schedule to pause")
        if args.action == "enable" and retired(job):
            raise ValueError(retired(job) + ": edit the job to another harness")
        if job["enabled"] != (args.action == "enable"):
            store.action("pause", identity)
    elif args.action != "show":
        store.action(args.action, identity)
        if args.action == "delete":
            return "Deleted job " + job["name"] + " (" + identity[:8] + ")", {"deleted": identity}
    current = next(r for r in store.list()["jobs"] if r["id"] == identity)
    return job_text(current), current


def parse(argv=None):
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("action", choices=["list", "models", "zones", "save", "preview", "tick", "bootstrap", "poll", "pause", "uninstall", "status"]
                        + list(CHAT) + list(JOB_ACTIONS))
    parser.add_argument("--id")
    parser.add_argument("--data")
    parser.add_argument("--job", help="job name, unique name prefix or id")
    parser.add_argument("--run", help="output: run id prefix or last")
    parser.add_argument("--json", action="store_true", help="chat commands: print JSON instead of text")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--name")
    parser.add_argument("--prompt")
    parser.add_argument("--prompt-file")
    parser.add_argument("--harness", choices=list(models.HARNESSES))
    parser.add_argument("--model")
    parser.add_argument("--effort")
    parser.add_argument("--permission", choices=["normal", "review"])
    parser.add_argument("--timeout", type=int, help="minutes, 0 = none")
    parser.add_argument("--zone")
    parser.add_argument("--disabled", action="store_true", help="add: create the job paused")
    parser.add_argument("--daily", metavar="HH:MM")
    parser.add_argument("--weekly", metavar="DAYS@HH:MM")
    parser.add_argument("--monthly", metavar="DAY@HH:MM")
    parser.add_argument("--every", type=int, metavar="MINUTES")
    parser.add_argument("--once", metavar="YYYY-MM-DDTHH:MM")
    parser.add_argument("--cron", metavar="'M H DOM MON DOW'")
    parser.add_argument("--manual", action="store_const", const=True, help="no schedule: runs only with run / Run now")
    args = parser.parse_args(argv)
    for flag, actions in FLAG_ACTIONS.items():
        value = getattr(args, flag)
        if value is not None and value is not False and args.action not in actions:
            parser.error("--" + flag.replace("_", "-") + " does not apply to " + args.action)
    return args


def main():
    args = parse()
    chat_mode = args.action in CHAT or (args.action in JOB_ACTIONS and args.job is not None)
    try:
        if chat_mode:
            with locked(CHAT_WAIT):
                text, data = chat(Store(), args)
            print(json.dumps(data) if args.json else text)
            return 0
        if args.action == "uninstall":
            result = uninstall()
        elif args.action == "zones":
            result = sorted(zone for zone in available_timezones() if "/" in zone or zone == "UTC")
        elif args.action == "preview":
            result = preview(validate_spec(json.loads(args.data), time.time()), time.time())
        else:
            with locked():
                store = Store()
                if args.action == "save":
                    result = {"id": store.save(json.loads(args.data or sys.stdin.read()))}
                elif args.action == "models":
                    result = model_catalog(True)
                elif args.action in ("list", "status", "poll", "tick", "bootstrap"):
                    if args.action in ("tick", "bootstrap"):
                        app_started = store.tick(args.action == "bootstrap")
                    elif args.action == "poll":
                        store.reconcile()
                        store.persist()
                    result = store.list()
                    if args.action == "bootstrap":
                        result["app_started"] = app_started
                else:
                    store.action(args.action, args.id)
                    result = store.list()
        print(json.dumps(result))
    except Exception as error:
        message = str(error) or type(error).__name__
        if chat_mode and not args.json:
            print("error: " + message, file=sys.stderr)
        else:
            print(json.dumps({"error": message}))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
