"""Delivers outbox rows: 'execute' to the executor, 'resume' to the agent SERVICE address
(not a pod), so any replica can continue the conversation. At-least-once delivery; the agent
de-duplicates. Real-repo target: src/agentic_platform/service/approval_gateway/outbox_relay.py.
"""
import logging
import os

import httpx
from sqlalchemy import text

from agentic_platform.core.db import engine
from agentic_platform.demo.auth_stub import SERVICE_TOKEN
from agentic_platform.service.approval_gateway import executor

log = logging.getLogger("outbox")
AGENT_SERVICE_URL = os.environ.get("AGENT_SERVICE_URL", "http://127.0.0.1:8200")

DUE_SQL = text("""SELECT * FROM approval_outbox
                  WHERE delivered_at IS NULL AND next_try_at <= now()
                  ORDER BY outbox_id LIMIT 20
                  FOR UPDATE SKIP LOCKED""")   # safe with several gateway replicas


def _deliver(row) -> bool:
    if row["kind"] == "execute":
        executor.execute(row["body"]["proposal_id"])     # no-op if already claimed
        return True
    try:
        r = httpx.post(f"{AGENT_SERVICE_URL}/resume", json=row["body"], timeout=15,
                       headers={"Authorization": f"Bearer {SERVICE_TOKEN}"})
        return r.status_code < 300
    except httpx.HTTPError as e:
        log.warning("resume delivery failed: %s", e)
        return False


def tick() -> None:
    with engine.begin() as tx:
        for row in tx.execute(DUE_SQL).mappings().all():
            if _deliver(row):
                tx.execute(text("UPDATE approval_outbox SET delivered_at=now() WHERE outbox_id=:i"),
                           {"i": row["outbox_id"]})
            else:
                tx.execute(text("""UPDATE approval_outbox SET attempts = attempts + 1,
                                   next_try_at = now() + make_interval(secs => LEAST(power(2, attempts + 1), 60))
                                   WHERE outbox_id=:i"""), {"i": row["outbox_id"]})
