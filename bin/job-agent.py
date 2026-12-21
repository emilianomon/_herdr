#!/usr/bin/env python3
import datetime as dt
import json
from pathlib import Path
import shutil
import subprocess
import time

import integration
import jobs as J
import models
import session

HC = shutil.which("hc") or str(Path.home() / ".local/bin/hc")  # on PATH first, as session.py
HERDR_APP = Path.home() / ".local/bin/herdr-app"


def core(*args):
    result = J.command([HC, *args, "--json"], timeout=20)
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).strip())
    return json.loads(result.stdout)


def get(address):
    result = J.command([HC, "get", address, "--json"])
    if result.returncode == 3:
        return None
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).strip())
    return json.loads(result.stdout)


def owned(info, identity):
    return info and info.get("labels", {}).get("job.id") == identity


def status(info):
    value = info.get("status") or {}
    return value.get("state") if isinstance(value, dict) else value


def codex_turn_outcome(run, sid):
    if not sid:
        return None
    scan = run.get("codex_scan", {})
    path = scan.get("path") if scan.get("session") == sid else None
    if not path:
        path = session.codex_transcript(sid)
        scan = {"session": sid, "path": path}
    if not path:
        return None
    try:
        with open(path, "rb") as stream:
            if stream.seek(0, 2) < scan.get("offset", 0):
                scan = {"session": sid, "path": path}
            stream.seek(scan.get("offset", 0))
            limit = stream.tell() + 2 * 1024 * 1024
            while stream.tell() < limit:
                line = stream.readline(64 * 1024)
                if not line:
                    break
                lifecycle = b'"event_msg"' in line and (b'"task_' in line or b'"turn_aborted"' in line)
                if scan.get("skip_line") or not lifecycle:
                    if not line.endswith(b"\n") and len(line) < 64 * 1024 and not scan.get("skip_line"):
                        break
                    scan["skip_line"] = not line.endswith(b"\n")
                    scan["offset"] = stream.tell()
                    continue
                if len(line) == 64 * 1024 and not line.endswith(b"\n"):
                    line += stream.readline()
                if not line.endswith(b"\n"):
                    break
                scan["offset"] = stream.tell()
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if event.get("type") != "event_msg":
                    continue
                payload = event["payload"]
                kind, turn = payload.get("type"), payload.get("turn_id")
                if kind == "task_started" and not scan.get("turn"):
                    started = dt.datetime.fromisoformat(event["timestamp"].replace("Z", "+00:00"))
                    if started.timestamp() >= run["started"]:
                        scan["turn"] = turn
                elif turn and turn == scan.get("turn") and kind in ("task_complete", "turn_aborted"):
                    if kind == "turn_aborted":
                        return "stopped"
                    message = payload.get("last_agent_message")
                    if isinstance(message, str) and message:
                        run["output"] = message[-24000:]
                    return "completed"
    except (OSError, KeyError, ValueError):
        return None
    run["codex_scan"] = scan
    return None


def argv(job, profile):
    harness = profile["harness"]
    if harness not in models.HARNESSES:
        raise ValueError(J.RETIRED_HARNESSES.get(harness) or "Unknown harness " + str(harness))
    args = ["/usr/bin/env", "HERDR_JOB_RUN=1", str(J.ROOT / "bin" / ("herdr-" + harness))]
    review = job["permission"] == "review"
    if harness == "claude":
        args += ["--model", profile["model"], "--permission-mode", "plan" if review else "auto"]
        if profile.get("effort"):
            args += ["--effort", profile["effort"]]
    else:
        args += ["--no-daemon", "-m", profile["model"], "-s", "read-only" if review else "workspace-write",
                 "-a", "on-request", "-c", 'approvals_reviewer="auto_review"']
        if profile.get("effort"):
            args += ["-c", "model_reasoning_effort=" + profile["effort"],
                     "-c", "plan_mode_reasoning_effort=" + profile["effort"]]
        # prompt-free MCP servers (models.py PROMPT_FREE_MCP; herdr-codex skips models.py args in job runs)
        args += models.codex_approve_args()
    return args


ORCHESTRATOR_SPACES = tuple(integration.ORC_SPACES)  # INTEGRATION CONTRACT: the Orchestrator space names
PLACEHOLDER_TAB = "_new"


def app(*args, timeout=15):
    result = J.command([HERDR_APP, *args], timeout=timeout)
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).strip() or "herdr-app " + args[0] + " failed")
    return result.stdout


def window():
    return json.loads(app("ls"))


def orchestrator_space():
    """The id of the local Orchestrator space (ORCHESTRATOR_SPACES); made in the background when it is missing."""
    if not integration.ORCHESTRATOR_DIR or not ORCHESTRATOR_SPACES:
        raise RuntimeError("no Orchestrator folder set (Settings > Orchestrator)")
    def find():
        return next((s["id"] for s in window().get("spaces", [])
                     if not s.get("machine") and str(s.get("name", "")).lower() in ORCHESTRATOR_SPACES), None)
    sid = find()
    if sid:
        return sid
    app("do", "space.new", "--name", ORCHESTRATOR_SPACES[0], "--folder", integration.ORCHESTRATOR_DIR, "--tab", PLACEHOLDER_TAB,
        "--focus", "false")
    for _ in range(10):
        sid = find()
        if sid:
            return sid
        time.sleep(0.3)
    raise RuntimeError(f"The Orchestrator space ({ORCHESTRATOR_SPACES[0]}) could not be made")


def tab_title(name):
    """`<the job name>`: lowercase, at most three words, no prefix (AGENTS.md, Naming)."""
    words = name.lower().split()[:3]
    return " ".join(words) or "job run"


def place(address, title):
    """Names the tab Herdr made for the job's Orchestrator and drops the space's placeholder shell tab."""
    for _ in range(20):
        for space in window().get("spaces", []):
            for tab in space.get("tabs", []):
                if any(t.get("terminal") == address for t in tab.get("terminals", [])):
                    app("do", "tab.rename", "--id", tab["id"], "--name", title)
                    tabs = space.get("tabs", [])
                    for other in tabs:
                        if len(tabs) > 1 and other.get("name") == PLACEHOLDER_TAB and all(
                                not t.get("name") and not t.get("app") for t in other.get("terminals", [])):
                            app("do", "tab.close", "--id", other["id"], "--confirmed", "true")
                    return
        time.sleep(0.3)
    raise RuntimeError("its tab did not show in the window")


def start(job, runtime, run):
    """A new Orchestrator in its own tab of the Orchestrator space, with the job prompt as its first prompt."""
    profile = J.model_settings(run.get("profile_settings") or job)
    run["harness"] = profile["harness"]
    sid = orchestrator_space()
    prompt = ("This is a Herdr job run: you are a new Orchestrator started by the job \"" + job["name"] + "\". "
              "Follow your folder's instructions as any Orchestrator. Your tab is already named; keep its title. "
              "Do not commit, stage, push, or add comments unless explicitly requested in the job prompt. "
              "Report the result when the work is done.\n\n" + job["prompt"])
    result = J.command([HC, "run", "--json", "--bg", "--no-parent", "--no-notify", "--cwd", integration.ORCHESTRATOR_DIR,
                        "--label", "herdr.space=" + sid, "--label", "job.id=" + job["id"],
                        "--label", "job.run=" + run["id"], "--label", "agent.harness=" + profile["harness"],
                        "--", *argv(job, profile), prompt], timeout=25)
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).strip())
    response = json.loads(result.stdout)
    address = response.get("address") or response.get("terminal")
    if not isinstance(address, str):
        raise RuntimeError("Core did not return a terminal address")
    runtime["terminal"] = address
    run["terminal"] = address
    run["baseline_turn"] = -1
    run["delivered"] = True
    try:
        place(address, tab_title(job["name"]))
    except (RuntimeError, ValueError, OSError, subprocess.TimeoutExpired) as error:
        run["reason"] = "Orchestrator tab not named: " + str(error)


def end(runtime):
    """The run is over: the runner stops watching its Orchestrator, which stays open."""
    runtime.pop("active", None)
    runtime.pop("terminal", None)


def reconcile(job, runtime):
    run = next((r for r in runtime.get("history", []) if r["id"] == runtime.get("active")), None)
    if not run:
        return
    if not run.get("delivered"):
        run.update(status="needs-review", reason="Prompt delivery was not durably confirmed; inspect or stop this run")
    address = runtime.get("terminal")
    if not address:
        result = core("ls")
        candidates = [t for t in result.get("terminals", [])
                      if owned(t, job["id"]) and t.get("labels", {}).get("job.run") == run["id"]]
        if not candidates:
            # No Orchestrator was made: nothing to inspect, and the job must not stay locked.
            run.update(status="failed", ended=time.time(), reason=run.get("reason") or "The Orchestrator did not start")
            end(runtime)
            return
        address = candidates[0]["address"]
        runtime["terminal"] = address
        run["terminal"] = address
        run.update(status="needs-review", reason="Run was interrupted during launch; inspect its Orchestrator tab or close it")
        return
    info = get(address)
    if info and not owned(info, job["id"]):
        run.update(status="needs-review", reason="Terminal ownership changed")
        return
    if not info or info.get("state") != "live":
        run.update(status="failed", ended=time.time(), reason="The Orchestrator ended before completion")
        end(runtime)
        return
    harness = run.get("harness") or info.get("labels", {}).get("agent.harness")
    sid = run.get("codex_session")
    foreground = info.get("foreground") or {}
    if harness == "codex" and not sid and foreground.get("pid"):
        sid = session.codex_session(foreground, process_only=True)
        if sid:
            run["codex_session"] = sid
    if run["status"] == "needs-review":
        return
    current = status(info)
    outcome = codex_turn_outcome(run, sid) if current == "idle" and harness == "codex" else None
    if current in ("working", "blocked"):
        run["status"] = current
        run["seen_working"] = run.get("seen_working") or current == "working"
    elif current == "error":
        run.update(status="failed", ended=time.time(), reason="Agent reported an error")
        end(runtime)
    elif outcome or (current == "done" and (run.get("seen_working") or info.get("turn", 0) > run.get("baseline_turn", 0))):
        run.update(status=outcome or "completed", ended=time.time())
        end(runtime)
        if "output" not in run:
            try:
                result = J.command([HC, "read", address, "--lines", "150"], timeout=10)
                run["output"] = result.stdout[-24000:] if result.returncode == 0 else "Output unavailable"
            except (OSError, subprocess.TimeoutExpired):
                run["output"] = "Output unavailable"
    elif time.time() - run["started"] > 120 and not run.get("seen_working"):
        run.update(status="blocked", reason="Startup needs inspection in the Orchestrator tab")
    timeout = run["config"].get("timeout", 0)
    if runtime.get("active") and timeout and time.time() - run["started"] >= timeout * 60:
        stop(runtime, job["id"])
        run.update(status="timed-out", ended=time.time())
        end(runtime)


def stop(runtime, identity):
    address = runtime.get("terminal")
    if not address:
        return
    info = get(address)
    if not info:
        return
    if not owned(info, identity):
        raise RuntimeError("Refusing to stop a terminal owned by another task")
    for record in runtime.get("history", []):
        if record.get("terminal") == address and not record.get("output") and not record.get("archived"):
            response = J.command([HC, "read", address, "--lines", "150"], timeout=10)
            if response.returncode == 0:
                record["output"] = response.stdout[-24000:]
    if info.get("state") == "live":
        core("kill", address)
    core("rm", address)
