"""Silence means no: PENDING past expires_at becomes EXPIRED and the conversation is told.
Real-repo target: src/agentic_platform/service/approval_gateway/sweeper.py (new).
"""
from sqlalchemy import text

from agentic_platform.core.db import engine
from agentic_platform.service.approval_gateway import executor, proposal_store

EXPIRE_SQL = text("""UPDATE action_proposals SET status='EXPIRED', updated_at=now()
                     WHERE status='PENDING' AND expires_at < now()
                     RETURNING *""")


def tick() -> None:
    with engine.begin() as tx:
        # Conditional: a decision that landed a millisecond earlier is no longer PENDING,
        # so expiry can never overwrite an approval (and a late approve fails on expires_at).
        for row in tx.execute(EXPIRE_SQL).mappings().all():
            proposal_store.add_event(tx, row["proposal_id"], "expired", "sweeper", row["payload_sha256"])
            proposal_store.add_outbox(tx, row["proposal_id"], "resume",
                                      proposal_store.resume_body(row, "EXPIRED"))
    executor.recover_stuck()
