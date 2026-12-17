# Gives crossflow agents their own cards in Antigravity's workflow view (`/tasks` in the terminal app).
#
# Each agent gets a small native helper that runs `crossflow solo` once. The answer goes through a file that only
# this script reads. The helper never sees it: the helper has no sandbox, so an answer must not be able to steer it.
# Run with the run_workflow tool:
#   run_workflow(ScriptPath="<absolute path to this file>", Description="...", Args={
#     "target": "/abs/repo",
#     "agents": [{"label", "provider": "claude" | "codex" | "agy", "promptFile": "/abs/brief.md" or "prompt": "...",
#                 "sandbox"?, "model"?, "effort"?, "schemaFile"?, "tools"?, "isolation"?, "timeoutMs"?, "retries"?}],
#     "command"?: "crossflow"   # or "node /abs/run.mjs" when crossflow is not on PATH
#   })
# Antigravity supplies args, agent, parallel, phase and log. It runs the script with any Python from 3.8 up.
import asyncio
import json
import os
import shlex
import shutil
import tempfile
import time

MAX_AGENTS = 30
AT_ONCE = 4  # per provider: every helper is its own crossflow process, so crossflow cannot count them itself
TIMEOUT_MS = 20 * 60000  # the same as a fleet; `solo` alone would give 8 minutes
# Not the temp folder: sandboxed agents may write there, and could then change each other's answers. crossflow keeps
# every agent out of this one (privateFolder in state.mjs).
PRIVATE = os.path.join(os.environ.get("CROSSFLOW_STATE_DIR") or os.path.expanduser("~/.claude/crossflow-state"), "private")
PREFIX = "c-"
HELPER_GRACE_S = 15  # how long a helper may take to end after its command has
FLAGS = {
    "provider": "provider", "sandbox": "sandbox", "model": "model", "effort": "effort", "tools": "tools",
    "isolation": "isolation", "schemaFile": "schema-file", "timeoutMs": "timeout-ms", "retries": "retries",
}


def checked(spec):
    """Every mistake is found here, before anything starts."""
    if not isinstance(spec, dict) or not isinstance(spec.get("target"), str) or not isinstance(spec.get("agents"), list) or not spec["agents"]:
        raise ValueError("crossflow_fleet needs Args {target, agents: [{label, provider, promptFile, ...}]}")
    if not os.path.isabs(spec["target"]) or not os.path.isdir(spec["target"]):
        raise ValueError("crossflow_fleet: target must be the absolute path of a folder, got %s" % spec["target"])
    if len(spec["agents"]) > MAX_AGENTS:
        raise ValueError("crossflow_fleet takes at most %d agents (got %d)" % (MAX_AGENTS, len(spec["agents"])))
    jobs = []
    for i, entry in enumerate(spec["agents"]):
        if not isinstance(entry, dict):
            raise ValueError("crossflow_fleet: agent %d is not an object" % (i + 1))
        label = str(entry.get("label") or "agent %d" % (i + 1))
        unknown = sorted(set(entry) - set(FLAGS) - {"label", "prompt", "promptFile"})
        if unknown:
            raise ValueError('crossflow_fleet: "%s" has an unknown option "%s"' % (label, unknown[0]))
        if not entry.get("provider"):
            raise ValueError('crossflow_fleet: "%s" needs a provider' % label)
        if bool(entry.get("prompt")) == bool(entry.get("promptFile")):
            raise ValueError('crossflow_fleet: "%s" needs either "prompt" or "promptFile"' % label)
        for key in ("promptFile", "schemaFile"):
            if entry.get(key) and not (os.path.isabs(entry[key]) and os.path.isfile(entry[key])):
                raise ValueError('crossflow_fleet: "%s": %s must be the absolute path of a file, got %s' % (label, key, entry[key]))
        jobs.append({"n": i + 1, "label": label, "provider": str(entry["provider"]), "entry": entry})
    return jobs


def command_for(job, spec, folder):
    entry = job["entry"]
    brief = entry.get("promptFile")
    if not brief:
        brief = os.path.join(folder, "%d.md" % job["n"])
        with open(brief, "x", encoding="utf-8") as f:
            f.write(entry["prompt"])
    words = ["--target", spec["target"], "--label", job["label"], "--prompt-file", brief]
    settings = dict({"timeoutMs": TIMEOUT_MS}, **{k: v for k, v in entry.items() if v is not None})
    for key, flag in FLAGS.items():
        if key in settings:
            words += ["--" + flag, str(settings[key])]
    job["answer"] = os.path.join(folder, "%d.json" % job["n"])
    job["errors"] = os.path.join(folder, "%d.err" % job["n"])
    job["ended"] = os.path.join(folder, "%d.end" % job["n"])
    return "%s solo %s > %s 2> %s; echo finished | tee %s" % (
        spec.get("command") or "crossflow", " ".join(shlex.quote(w) for w in words), shlex.quote(job["answer"]), shlex.quote(job["errors"]), shlex.quote(job["ended"]))


def read_file(file):
    """Its text, or nothing. A link is not followed."""
    try:
        with open(os.open(file, os.O_RDONLY | os.O_NOFOLLOW), encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def report_of(job, problem):
    """The report crossflow wrote, or a failed one that says why there is none."""
    try:
        report = json.loads(read_file(job["answer"]))
        if isinstance(report, dict) and report.get("status"):
            return report
    except ValueError:
        pass
    said = read_file(job["errors"]).strip().splitlines()
    return {"status": "failed", "label": job["label"], "provider": job["provider"], "error": (said[-1][:500] if said else None) or problem or "crossflow gave no answer"}


def sweep():
    """Stopping a workflow in Antigravity kills this script outright, so its folder stays behind. Clear old ones."""
    for entry in os.scandir(PRIVATE):
        try:
            if entry.name.startswith(PREFIX) and entry.is_dir(follow_symlinks=False) and time.time() - entry.stat(follow_symlinks=False).st_mtime > 86400:
                shutil.rmtree(entry.path, ignore_errors=True)
        except OSError:
            pass


RELAY = """Relay for one external agent: %s

Run the command below once with run_command, exactly as written, with WaitMsBeforeAsync 10000. If a terminal sandbox is active, set BypassSandbox to true. The command takes minutes and is silent until it ends: when it moves to the background, wait for the notification that it ended. Do not poll it, set a timer, kill it or run it again. Do not do the task yourself, do not read files and do not run anything else. The answer goes to a file that is not for you.

%s

When it has ended, call finish with the word done, whatever happened."""


async def helped(job, name):
    """Runs the helper until its command has ended. The command decides that, not the helper: one that had set itself a
    14-day timer stayed open after finishing, and would have held up the whole run."""
    helper = asyncio.ensure_future(agent(RELAY % (name, job["command"]), schema={"type": "string"}, role=name, model="flash_lite"))
    try:
        while not helper.done() and not os.path.exists(job["ended"]):
            await asyncio.wait([helper], timeout=1)
        await asyncio.wait([helper], timeout=HELPER_GRACE_S)
        if helper.done():
            helper.result()  # raises what the helper raised
    finally:
        helper.cancel()


async def run_one(job):
    async with turns[job["provider"]]:
        name = "%s:%s" % (job["provider"], job["label"])
        problem = None
        try:
            await helped(job, name)
        except Exception as err:  # one lost helper must not cancel the others
            problem = "the helper failed: %s" % err
        report = report_of(job, problem)
        log("%s: %s%s" % (name, report["status"], "" if report["status"] == "done" else " (%s)" % str(report.get("error"))[:200]))
        return report


jobs = checked(args)
turns = {job["provider"]: asyncio.Semaphore(AT_ONCE) for job in jobs}
os.makedirs(PRIVATE, mode=0o700, exist_ok=True)
sweep()
private = tempfile.mkdtemp(prefix=PREFIX, dir=PRIVATE)  # readable by this user only
try:
    for job in jobs:
        job["command"] = command_for(job, args, private)
    phase("Crossflow fleet")
    reports = await parallel(jobs, run_one)
    log("%d/%d agents done" % (sum(r["status"] == "done" for r in reports), len(jobs)))
    print(json.dumps({"reports": reports}, indent=2, ensure_ascii=False))
finally:
    shutil.rmtree(private, ignore_errors=True)
