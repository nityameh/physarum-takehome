"""Narrated end-to-end demo of human approval before a risky action (E5).

    python scripts/db.py up      # once
    python scripts/demo.py

Starts the stack (gateway, pod-a, pod-b, proxy) as separate processes, walks through every
scenario, prints what happens, and shuts the stack down.
"""
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# Windows consoles and redirected output default to cp1252, which cannot print the symbols used below.
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "tests"))

from sqlalchemy import text  # noqa: E402

from agentic_platform.core.db import engine  # noqa: E402
from agentic_platform.demo import sandbox  # noqa: E402
from conftest import Api, wait_for  # noqa: E402
from stack import Stack  # noqa: E402


def step(n, title):
    print(f"\n[{n}] {title}")


def say(msg):
    print(f"    {msg}")


def reset():
    with engine.begin() as tx:
        tx.execute(text("""TRUNCATE approval_outbox, approval_events, action_proposals,
                           session_context, demo_payments, demo_orders"""))
    sandbox.seed_order("ORD123", 500000)
    sandbox.seed_order("ORD456", 500000)
    sandbox.seed_order("ORD789", 500000)


def last_reply(api, sid):
    return api.session(sid)["messages"][-1]["text"]


def main():
    reset()
    stack = Stack().up()
    api = Api()
    try:
        step(1, "sam (support) asks the refund agent for a refund")
        chat, p1 = api.request_refund("1,200", "ORD123")
        say(f"served_by={chat['served_by']}  agent: {chat['reply']}")
        say(f"proposal {p1['proposal_id'][:8]} {p1['status']}  sha={p1['payload_sha256'][:12]}…")
        say(f"payments so far: {sandbox.payment_count()}  (nothing moved)")
        stack.kill(chat["served_by"])
        say(f"✝ {chat['served_by']} KILLED. Nothing about this conversation lives in any process now.")

        step(2, "priya (refund_approver) opens her inbox")
        for p in api.inbox():
            say(f"{p['proposal_id'][:8]}  {p['summary']}  sha={p['payload_sha256'][:12]}…")

        step(3, "attacks: all rejected with the same 409 (no hint which check failed)")
        say(f"approve with a wrong hash ............ {api.approve(p1['proposal_id'], '0'*64).status_code}")
        say(f"sam approves his own request ......... {api.approve(p1['proposal_id'], p1['payload_sha256'], 'tok-sam').status_code}")
        say(f"mallory (no approver role) approves .. {api.approve(p1['proposal_id'], p1['payload_sha256'], 'tok-mallory').status_code}")

        step(4, "priya approves exactly what she saw (sends the hash back)")
        r = api.approve(p1["proposal_id"], p1["payload_sha256"])
        say(f"approve -> {r.status_code} {r.json()['status']}")
        final = wait_for(lambda: api.proposal(p1["proposal_id"])["status"] == "EXECUTED" and api.proposal(p1["proposal_id"]))
        say(f"executor: {final['status']}  refund_id={final['result']['refund_id']}  idempotency-key={p1['proposal_id'][:8]}…")

        step(5, "resume: the outbox relay posts to the agent SERVICE; a surviving pod continues")
        s = wait_for(lambda: (x := api.session(chat["session_id"]))["session_metadata"].get("resumed_by") and x)
        say(f"resumed_by={s['session_metadata']['resumed_by'][p1['proposal_id']]}  agent: {s['messages'][-1]['text']}")
        say(f"payments: {sandbox.payment_count()}")
        stack.start(chat["served_by"])

        step(6, "the agent re-asks for INR 100,000 in the same chat: the old approval is useless")
        _, p4 = api.request_refund("100,000", "ORD123", session_id=chat["session_id"])
        say(f"new proposal {p4['proposal_id'][:8]} {p4['status']} (needs its own decision)")
        say(f"approve it with the OLD hash -> {api.approve(p4['proposal_id'], p1['payload_sha256']).status_code}")
        say(f"payments: {sandbox.payment_count()}")

        step(7, "nobody approves: fast-forward the clock past expires_at")
        chat2, p3 = api.request_refund("800", "ORD456")
        with engine.begin() as tx:
            tx.execute(text("UPDATE action_proposals SET expires_at = now() - interval '1 second' "
                            "WHERE proposal_id = CAST(:p AS uuid)"), {"p": p3["proposal_id"]})
        wait_for(lambda: api.proposal(p3["proposal_id"])["status"] == "EXPIRED")
        wait_for(lambda: "not approved in time" in last_reply(api, chat2["session_id"]))
        say(f"status=EXPIRED  agent: {last_reply(api, chat2['session_id'])}")
        say(f"late approve -> {api.approve(p3['proposal_id'], p3['payload_sha256']).status_code}")

        step(8, "the order changes after approval (someone else refunded part of it)")
        chat3, p5 = api.request_refund("900", "ORD789")
        sandbox.change_order("ORD789")
        api.approve(p5["proposal_id"], p5["payload_sha256"])
        f5 = wait_for(lambda: (x := api.proposal(p5["proposal_id"]))["status"] in ("EXEC_FAILED", "EXECUTED") and x)
        say(f"status={f5['status']}  reason={f5['result']['error']}")

        step(9, "summary")
        say(f"total payments: {sandbox.payment_count()} (only the one refund priya approved)")
    finally:
        stack.down()


if __name__ == "__main__":
    main()
