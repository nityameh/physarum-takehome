"""Q1: pause and resume on another server. Q2: what happens if nobody approves."""
import httpx
from conftest import AGENT_SVC, H, wait_for
from sqlalchemy import text

from agentic_platform.core.db import engine
from agentic_platform.demo import sandbox


def test_resume_lands_on_the_other_pod_after_the_first_dies(api, stack):
    chat, p = api.request_refund()
    first_pod = chat["served_by"]
    other_pod = "pod-b" if first_pod == "pod-a" else "pod-a"
    stack.kill(first_pod)                              # the pod that paused the conversation dies
    try:
        assert api.approve(p["proposal_id"], p["payload_sha256"]).status_code == 200
        session = wait_for(lambda: (s := api.session(chat["session_id"]))
                           ["session_metadata"].get("resumed_by", {}).get(p["proposal_id"]) and s)
        assert session["session_metadata"]["resumed_by"][p["proposal_id"]] == other_pod
        assert "processed" in session["messages"][-1]["text"]
        assert sandbox.payment_count() == 1
    finally:
        stack.start(first_pod)


def test_nobody_approves_then_expired_and_customer_told(api):
    chat, p = api.request_refund()
    with engine.begin() as tx:                         # fast-forward the clock for this proposal
        tx.execute(text("""UPDATE action_proposals SET expires_at = now() - interval '1 second'
                           WHERE proposal_id = CAST(:p AS uuid)"""), {"p": p["proposal_id"]})
    wait_for(lambda: api.proposal(p["proposal_id"])["status"] == "EXPIRED")
    wait_for(lambda: "not approved in time" in (api.session(chat["session_id"])["messages"][-1]["text"] or ""))
    assert api.approve(p["proposal_id"], p["payload_sha256"]).status_code == 409   # too late
    assert sandbox.payment_count() == 0


def test_duplicate_resume_delivery_runs_one_turn(api):
    chat, p = api.request_refund()
    body = {"session_id": chat["session_id"], "proposal_id": p["proposal_id"],
            "outcome": "DENIED", "summary": p["summary"], "result": {}}
    svc = H("tok-svc-approval-gateway")
    first = httpx.post(f"{AGENT_SVC}/resume", json=body, headers=svc).json()
    second = httpx.post(f"{AGENT_SVC}/resume", json=body, headers=svc).json()
    assert first["status"] == "resumed" and second["status"] == "duplicate"
    assert len(api.session(chat["session_id"])["messages"]) == 4    # user, pending, event, reply


def test_users_cannot_forge_a_resume(api):
    chat, p = api.request_refund()
    r = httpx.post(f"{AGENT_SVC}/resume", headers=H("tok-sam"), json={
        "session_id": chat["session_id"], "proposal_id": p["proposal_id"],
        "outcome": "EXECUTED", "summary": "x", "result": {}})
    assert r.status_code == 403
