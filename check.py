#!/usr/bin/env python3
"""Check installed Pi resources offline. Never send a prompt to a model."""
import json
import os
from pathlib import Path
import subprocess
import tempfile


def main():
    home = Path.home()
    cfg = Path(os.environ.get("PI_CODING_AGENT_DIR", home / ".pi/agent"))
    settings = json.loads((cfg / "settings.json").read_text())
    expected = json.loads((Path(__file__).parent / "deps/package.json").read_text())["dependencies"]
    for name, version in expected.items():
        path = cfg / "npm/node_modules" / name / "package.json"
        if json.loads(path.read_text())["version"] != version:
            raise SystemExit(f"Unexpected version: {name}")
    timeout = json.loads((cfg / "extensions/process.json").read_text())["interception"]["bashTimeoutSeconds"]
    assert timeout == 0
    with tempfile.TemporaryDirectory() as work:
        cli = home / ".local/bin/backlog"
        subprocess.run([cli, "--version"], check=True, cwd=work)
        requests = [{"type": k, "id": k} for k in ("get_state", "get_commands")]
        rpc = subprocess.run(["pi", "--mode", "rpc", "--offline", "--no-mcp",
                              "--no-session", "--no-approve"], cwd=work,
                             text=True, capture_output=True, timeout=30,
                             input="".join(json.dumps(r) + "\n" for r in requests))
        if rpc.returncode or "Failed to load" in rpc.stderr:
            raise SystemExit(rpc.stderr[:600])
        responses = {}
        for line in rpc.stdout.split("\n"):
            if not line:
                continue
            e = json.loads(line)
            if e.get("type") == "extension_error":
                raise SystemExit(str(e.get("error"))[:240])
            if e.get("type") == "response" and e.get("success"):
                responses[e["id"]] = e["data"]
        state = responses["get_state"]
        commands = {c["name"] for c in responses["get_commands"]["commands"]}
        required = {"init", "plan", "subagents", "usage", "ps", "idle-", "idle-compact",
                    "quiet-tools", "dir-add", "skill:handoff", "skill:mr-thread", "skill:code-review"}
        skills = cfg / "packages/pocock-skills-1.3.2/skills"
        required.update("skill:" + f.parent.name for f in skills.glob("*/SKILL.md"))
        assert len(list(skills.glob("*/SKILL.md"))) == 38
        if required - commands:
            raise SystemExit(f"Missing commands: {sorted(required - commands)}")
        print(f"OK: {len(expected)} plugins, 38 Pocock skills, mr-thread and /init")
        model = state["model"]
        print("Startup:", model["provider"], model["id"], state["thinkingLevel"])
        assert model["id"] == settings["defaultModel"] and model["provider"] == settings["defaultProvider"]
        assert state["thinkingLevel"] == settings["defaultThinkingLevel"] == "high"


if __name__ == "__main__":
    main()
