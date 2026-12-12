"""Executor: claim an APPROVED proposal, re-check it, run it exactly once.
Real-repo target: src/agentic_platform/service/approval_gateway/executor/runner.py (new).
"""
import json
import logging
from typing import Optional

from sqlalchemy import text

from agentic_platform.core.db import engine
from agentic_platform.core.models.approval_models import canonical_sha256
from agentic_platform.service.approval_gateway import proposal_store
from agentic_platform.service.approval_gateway.handlers import refund_handler

log = logging.getLogger("executor")

HANDLERS = {"refund.issue": refund_handler.run}

CLAIM_SQL = text("""UPDATE action_proposals SET status='EXECUTING', updated_at=now()
                    WHERE proposal_id = CAST(:pid AS uuid) AND status = 'APPROVED'
                    RETURNING *""")


def execute(pid: str) -> Optional[str]:
    """Returns the final status, or None if another executor already claimed it."""
    with engine.begin() as tx:
        p = tx.execute(CLAIM_SQL, {"pid": pid}).mappings().first()
    if p is None:
        return None
    return _run(p)


def _run(p) -> str:
    pid = str(p["proposal_id"])
    if canonical_sha256(p["payload"]) != p["payload_sha256"].strip():
        return finish(p, "EXEC_FAILED", {"error": "payload integrity check failed"})
    try:
        result = HANDLERS[p["action_type"]](p["payload"], p["precondition"], idempotency_key=pid)
        return finish(p, "EXECUTED", result)
    except refund_handler.PreconditionFailed as e:
        return finish(p, "EXEC_FAILED", {"error": str(e)})


def finish(p, status: str, result: dict) -> str:
    with engine.begin() as tx:
        row = tx.execute(text("""UPDATE action_proposals SET status=:s, result=CAST(:r AS jsonb),
                                 updated_at=now()
                                 WHERE proposal_id = CAST(:pid AS uuid) AND status='EXECUTING'
                                 RETURNING *"""),
                         {"s": status, "r": json.dumps(result), "pid": str(p["proposal_id"])}
                         ).mappings().first()
        if row is None:
            return status
        proposal_store.add_event(tx, row["proposal_id"], status.lower(), "executor",
                                 row["payload_sha256"], result)
        proposal_store.add_outbox(tx, row["proposal_id"], "resume",
                                  proposal_store.resume_body(row, status, result))
    log.info("proposal %s -> %s", p["proposal_id"], status)
    return status


def recover_stuck(older_than_s: int = 120) -> int:
    """A crash between 'paid' and 'finish' leaves a row EXECUTING. Re-running is safe because
    the handler reconciles by idempotency key before doing anything else."""
    with engine.begin() as tx:
        rows = tx.execute(text("""SELECT * FROM action_proposals
                                  WHERE status='EXECUTING'
                                    AND updated_at < now() - make_interval(secs => :s)
                                  FOR UPDATE SKIP LOCKED"""), {"s": older_than_s}).mappings().all()
    for p in rows:
        _run(p)
    return len(rows)
