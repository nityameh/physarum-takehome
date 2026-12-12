"""The approved action runs once: concurrent executors, crash-and-retry."""
import json
from concurrent.futures import ThreadPoolExecutor

from conftest import wait_for
from sqlalchemy import text

from agentic_platform.core.db import engine
from agentic_platform.demo import sandbox
from agentic_platform.service.approval_gateway import executor


def test_concurrent_executors_pay_once(api):
    _, p = api.request_refund()
    assert api.approve(p["proposal_id"], p["payload_sha256"]).status_code == 200
    # 8 extra executors race the gateway's own background executor for the same proposal.
    with ThreadPoolExecutor(8) as pool:
        results = list(pool.map(lambda _: executor.execute(p["proposal_id"]), range(8)))
    wait_for(lambda: api.proposal(p["proposal_id"])["status"] == "EXECUTED")
    assert sum(r is not None for r in results) <= 1          # at most one of ours won the claim
    assert sandbox.payment_count() == 1


def test_crash_after_payment_is_recovered_without_paying_twice(api):
    _, p = api.request_refund()
    pid = p["proposal_id"]
    # Simulate: executor claimed it and the payment went through, then the process died
    # before recording EXECUTED. (Done directly in SQL so no outbox 'execute' row exists.)
    with engine.begin() as tx:
        tx.execute(text("""UPDATE action_proposals SET status='EXECUTING', decided_by='priya',
                           updated_at = now() - interval '10 minutes'
                           WHERE proposal_id = CAST(:p AS uuid)"""), {"p": pid})
    payload = json.loads(json.dumps(p["payload"]))
    sandbox.refund(idempotency_key=pid, **payload)
    assert sandbox.payment_count() == 1
    # The gateway's sweeper finds the stuck row and re-runs it with the same idempotency key.
    final = wait_for(lambda: api.proposal(pid)["status"] == "EXECUTED" and api.proposal(pid))
    assert final["result"]["reconciled"] is True
    assert sandbox.payment_count() == 1
