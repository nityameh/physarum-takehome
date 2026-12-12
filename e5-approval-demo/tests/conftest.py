import sys
import time
from pathlib import Path

import httpx
import pytest
from sqlalchemy import text

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "scripts"))

from agentic_platform.core.db import engine  # noqa: E402
from agentic_platform.demo import sandbox  # noqa: E402

GATEWAY = "http://127.0.0.1:8100"
AGENT_SVC = "http://127.0.0.1:8200"


def H(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


class Api:
    def chat(self, text_: str, token="tok-sam", session_id=None) -> dict:
        r = httpx.post(f"{AGENT_SVC}/chat", json={"text": text_, "session_id": session_id},
                       headers=H(token), timeout=30)
        r.raise_for_status()
        return r.json()

    def inbox(self, token="tok-priya") -> list[dict]:
        return httpx.get(f"{GATEWAY}/proposals", headers=H(token)).json()

    def proposal(self, pid: str, token="tok-priya") -> dict:
        return httpx.get(f"{GATEWAY}/proposals/{pid}", headers=H(token)).json()

    def approve(self, pid: str, sha: str, token="tok-priya") -> httpx.Response:
        return httpx.post(f"{GATEWAY}/proposals/{pid}/approve", json={"payload_sha256": sha},
                          headers=H(token))

    def deny(self, pid: str, sha: str, token="tok-priya", note="not eligible") -> httpx.Response:
        return httpx.post(f"{GATEWAY}/proposals/{pid}/deny", json={"payload_sha256": sha, "note": note},
                          headers=H(token))

    def session(self, sid: str, token="tok-sam") -> dict:
        return httpx.get(f"{AGENT_SVC}/sessions/{sid}", headers=H(token)).json()

    def wait_resumed(self, sid: str, pid: str) -> dict:
        """Block until the agent has handled the outcome of `pid` in session `sid`.

        The resume turn saves the session with a version check. A /chat sent while that
        turn is in flight correctly gets 409 ("conversation changed"), so a test that keeps
        talking in the same session must wait for the resume to land first.
        """
        return wait_for(lambda: (s := self.session(sid))["session_metadata"]
                        .get("resumed_by", {}).get(pid) and s)

    def request_refund(self, amount="1,200", order="ORD123", session_id=None) -> tuple[dict, dict]:
        chat = self.chat(f"refund INR {amount} for order {order}", session_id=session_id)
        pending = [p for p in self.inbox() if p["session_id"] == chat["session_id"]]
        return chat, pending[-1]


def wait_for(fn, timeout=15.0, interval=0.2):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = fn()
        if last:
            return last
        time.sleep(interval)
    raise AssertionError(f"condition not met within {timeout}s (last={last!r})")


@pytest.fixture(scope="session")
def stack():
    from stack import Stack
    s = Stack().up()
    yield s
    s.down()


@pytest.fixture(autouse=True)
def clean_db():
    with engine.begin() as tx:
        tx.execute(text("""TRUNCATE approval_outbox, approval_events, action_proposals,
                           session_context, demo_payments, demo_orders"""))
    sandbox.seed_order("ORD123", 500000)
    yield


@pytest.fixture
def api(stack) -> Api:
    return Api()
