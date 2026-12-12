"""Start/stop the demo stack as separate OS processes (no shared memory between them):

    approval-gateway  :8100   proposals API + executor + sweeper + outbox relay
    pod-a             :8201   refund agent replica
    pod-b             :8202   refund agent replica
    agent-svc (proxy) :8200   round-robin "Kubernetes Service" in front of pod-a/pod-b

    python scripts/stack.py up | down | kill pod-a | restart pod-a
"""
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent
STATE = ROOT / ".stack.json"
LOGS = ROOT / "logs"

SERVICES = {
    "approval-gateway": ("agentic_platform.service.approval_gateway.server:app", 8100, {}),
    "pod-a": ("agentic_platform.agent.refund_agent.server:app", 8201, {"POD_NAME": "pod-a"}),
    "pod-b": ("agentic_platform.agent.refund_agent.server:app", 8202, {"POD_NAME": "pod-b"}),
    "agent-svc": ("agentic_platform.demo.proxy:app", 8200, {}),
}


class Stack:
    def __init__(self, extra_env: dict | None = None):
        self.procs: dict[str, subprocess.Popen] = {}
        self.extra_env = extra_env or {}

    def start(self, name: str) -> None:
        module, port, env = SERVICES[name]
        LOGS.mkdir(exist_ok=True)
        full_env = {**os.environ, "PYTHONPATH": str(ROOT / "src"), "PYTHONIOENCODING": "utf-8",
                    **env, **self.extra_env}
        log = open(LOGS / f"{name}.log", "a", encoding="utf-8")
        self.procs[name] = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", module, "--host", "127.0.0.1", "--port", str(port),
             "--log-level", "warning"],
            cwd=ROOT, env=full_env, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        self._wait_healthy(port)

    def up(self) -> "Stack":
        for name in SERVICES:
            self.start(name)
        return self

    def kill(self, name: str) -> None:
        p = self.procs.pop(name, None)
        if p:
            p.kill()          # hard kill: like a pod being evicted mid-conversation
            p.wait(10)

    def down(self) -> None:
        for name in list(self.procs):
            self.kill(name)

    @staticmethod
    def _wait_healthy(port: int, timeout: float = 30) -> None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                if httpx.get(f"http://127.0.0.1:{port}/health", timeout=1).status_code == 200:
                    return
            except httpx.HTTPError:
                pass
            time.sleep(0.2)
        raise RuntimeError(f"service on :{port} did not become healthy (see logs/)")


def _cli() -> None:
    cmd = sys.argv[1]
    if cmd == "up":
        s = Stack().up()
        STATE.write_text(json.dumps({n: p.pid for n, p in s.procs.items()}))
        print("stack up:", ", ".join(f"{n}:{SERVICES[n][1]}" for n in SERVICES))
    elif cmd in ("down", "kill"):
        pids = json.loads(STATE.read_text()) if STATE.exists() else {}
        targets = [sys.argv[2]] if cmd == "kill" else list(pids)
        for n in targets:
            if n in pids:
                try:
                    os.kill(pids.pop(n), signal.SIGTERM)
                except OSError:
                    pass
        STATE.write_text(json.dumps(pids))
        print("stopped:", ", ".join(targets))
    elif cmd == "restart":
        s = Stack()
        s.start(sys.argv[2])
        pids = json.loads(STATE.read_text()) if STATE.exists() else {}
        pids[sys.argv[2]] = s.procs[sys.argv[2]].pid
        STATE.write_text(json.dumps(pids))
        print("restarted:", sys.argv[2])


if __name__ == "__main__":
    _cli()
