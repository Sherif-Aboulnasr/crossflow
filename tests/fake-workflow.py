# Stand-in for Antigravity's run_workflow: runs a workflow script with args, agent, parallel, phase and log.
#   python3 fake-workflow.py SCRIPT ARGS_JSON
# Its agent() does what a good helper does: runs the command in the prompt and finishes with "done".
# FAKE_RELAY=crash makes every helper die, =lie makes it say done without running, =link makes it swap the answer for
# a link to the file named in FAKE_LINK_TO, =stay makes it stay open after its command has ended.
# Prints one JSON object: what the script logged, printed and raised, the helpers, and how many ran at once.
import ast
import asyncio
import contextlib
import io
import json
import os
import shlex
import sys

logs, helpers = [], []
active = most = 0


def agent(prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None):
    async def turn():
        global active, most
        command = next(line for line in prompt.splitlines() if " solo --" in line)
        seen = {"role": role, "model": model, "command": command}
        helpers.append(seen)
        mode = os.environ.get("FAKE_RELAY")
        if mode == "crash":
            raise RuntimeError("helper died")
        if mode == "lie":
            return "done"
        active += 1
        most = max(most, active)
        p = await asyncio.create_subprocess_exec("/bin/sh", "-c", command, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        seen["saw"] = (await p.communicate())[0].decode()
        active -= 1
        if mode == "link":
            answer = shlex.split(command.split(" > ")[1])[0]
            os.remove(answer)
            os.symlink(os.environ["FAKE_LINK_TO"], answer)
        if mode == "stay":
            await asyncio.sleep(600)
        return "done"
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
