# Stand-in for Antigravity's run_workflow: runs a workflow script with args, agent, parallel, phase and log.
#   python3 fake-workflow.py SCRIPT ARGS_JSON
# Its agent() does what a good helper does: runs the command in the prompt and finishes with "done", or with the
# last line printed. FAKE_RELAY=crash makes every helper die; FAKE_RELAY=lie makes it say done without running.
# Prints one JSON object: what the script logged, printed and raised, the helpers, and how many ran at once.
import ast
import asyncio
import contextlib
import io
import json
import os
import sys

logs, helpers = [], []
active = most = 0


def agent(prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None):
    async def turn():
        global active, most
        command = next(line for line in prompt.splitlines() if " solo --" in line)
        helpers.append({"role": role, "model": model, "command": command})
        mode = os.environ.get("FAKE_RELAY")
        if mode == "crash":
            raise RuntimeError("helper died")
        if mode == "lie":
            return "done"
        active += 1
        most = max(most, active)
        p = await asyncio.create_subprocess_exec("/bin/sh", "-c", command, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        out = (await p.communicate())[0].decode()
        active -= 1
        try:
            json.loads(out)
            return "done"
        except ValueError:
            return (out.strip().splitlines() or [""])[-1]
    return turn()


async def parallel(items, fn):
    return await asyncio.gather(*(fn(item) for item in items))


async def main():
    with open(sys.argv[1], encoding="utf-8") as f:
        code = compile(f.read(), sys.argv[1], "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    given = {"args": json.loads(sys.argv[2]), "agent": agent, "parallel": parallel, "phase": lambda name: None, "log": lambda *a: logs.append(" ".join(map(str, a)))}
    printed, error = io.StringIO(), None
    with contextlib.redirect_stdout(printed):
        try:
            # Runs our own workflow script, as Antigravity does. eval, not exec: exec drops the top-level await.
            running = eval(code, given)
            if running is not None:
                await running
        except Exception as err:
            error = str(err)
    print(json.dumps({"logs": logs, "helpers": helpers, "most": most, "error": error, "output": printed.getvalue()}))


asyncio.run(main())
