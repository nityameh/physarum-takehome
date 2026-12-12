"""Postgres access for proposals. Every state change is a compare-and-swap:

    UPDATE ... WHERE status = <expected> ... RETURNING *

plus an audit row and (when needed) an outbox row IN THE SAME TRANSACTION. Two actors racing
(two approvers, approve vs expire, two executors) can never both succeed.
Real-repo target: src/agentic_platform/service/approval_gateway/proposal_store.py (new).
"""
import json
from typing import Optional

from sqlalchemy import text
from sqlalchemy.engine import Connection
from sqlalchemy.exc import IntegrityError

from agentic_platform.core.db import engine
from agentic_platform.core.models.approval_models import Proposal


class OpenProposalExists(Exception):
    """The session already has an APPROVED/EXECUTING proposal in flight."""


def add_event(tx: Connection, pid, event_type: str, actor: str, sha: str,
              detail: Optional[dict] = None) -> None:
    tx.execute(text("""INSERT INTO approval_events (proposal_id, event_type, actor, payload_sha256, detail)
                       VALUES (CAST(:p AS uuid), :t, :a, :s, CAST(:d AS jsonb))"""),
               {"p": str(pid), "t": event_type, "a": actor, "s": sha,
                "d": json.dumps(detail) if detail else None})


def add_outbox(tx: Connection, pid, kind: str, body: dict) -> None:
    tx.execute(text("""INSERT INTO approval_outbox (proposal_id, kind, body)
                       VALUES (CAST(:p AS uuid), :k, CAST(:b AS jsonb))"""),
               {"p": str(pid), "k": kind, "b": json.dumps(body)})


def resume_body(row, outcome: str, result: Optional[dict] = None) -> dict:
    return {"session_id": str(row["session_id"]), "proposal_id": str(row["proposal_id"]),
            "outcome": outcome, "summary": row["summary"], "result": result or {}}


def create(*, session_id: str, requester_id: str, agent_id: str, action_type: str,
           payload_json: str, sha: str, precondition: dict, summary: str,
           approver_group: str, ttl_seconds: float) -> Proposal:
    try:
        with engine.begin() as tx:
            # A newer request replaces an older one that nobody has decided yet.
            superseded = tx.execute(text("""
                UPDATE action_proposals SET status='SUPERSEDED', updated_at=now()
                 WHERE session_id = CAST(:s AS uuid) AND status = 'PENDING'
             RETURNING *"""), {"s": session_id}).mappings().all()
            for old in superseded:
                add_event(tx, old["proposal_id"], "superseded", requester_id, old["payload_sha256"])
                add_outbox(tx, old["proposal_id"], "resume", resume_body(old, "SUPERSEDED"))
            row = tx.execute(text("""
                INSERT INTO action_proposals (session_id, requester_id, agent_id, action_type,
                       payload, payload_sha256, precondition, summary, approver_group, expires_at)
                VALUES (CAST(:s AS uuid), :r, :a, :t, CAST(:p AS jsonb), :sha,
                        CAST(:pre AS jsonb), :sum, :g, now() + make_interval(secs => :ttl))
             RETURNING *"""), {"s": session_id, "r": requester_id, "a": agent_id, "t": action_type,
                               "p": payload_json, "sha": sha, "pre": json.dumps(precondition),
                               "sum": summary, "g": approver_group, "ttl": ttl_seconds}
            ).mappings().first()
            add_event(tx, row["proposal_id"], "created", requester_id, sha)
            return Proposal.from_row(row)
    except IntegrityError as e:   # partial unique index: one open proposal per session
        raise OpenProposalExists() from e


APPROVE_SQL = text("""
UPDATE action_proposals
   SET status='APPROVED', decided_by=:who, decided_at=now(), decision_note=:note, updated_at=now()
 WHERE proposal_id = CAST(:pid AS uuid)
   AND status = 'PENDING'              -- single decision
   AND payload_sha256 = :sha           -- exactly the bytes the approver saw
   AND expires_at > now()              -- not stale
   AND approver_group = ANY(:groups)   -- caller holds the required role (from the JWT)
   AND requester_id <> :who            -- separation of duties
RETURNING *""")

DENY_SQL = text("""
UPDATE action_proposals
   SET status='DENIED', decided_by=:who, decided_at=now(), decision_note=:note, updated_at=now()
 WHERE proposal_id = CAST(:pid AS uuid) AND status = 'PENDING' AND payload_sha256 = :sha
   AND approver_group = ANY(:groups)
RETURNING *""")


def approve(pid: str, sha: str, who: str, groups: list[str], note: Optional[str]) -> Optional[Proposal]:
    with engine.begin() as tx:
        row = tx.execute(APPROVE_SQL, {"pid": pid, "sha": sha, "who": who, "groups": groups,
                                       "note": note}).mappings().first()
        if row is None:
            return None
        add_event(tx, pid, "approved", who, row["payload_sha256"])
        add_outbox(tx, pid, "execute", {"proposal_id": pid})
        return Proposal.from_row(row)


def deny(pid: str, sha: str, who: str, groups: list[str], note: Optional[str]) -> Optional[Proposal]:
    with engine.begin() as tx:
        row = tx.execute(DENY_SQL, {"pid": pid, "sha": sha, "who": who, "groups": groups,
                                    "note": note}).mappings().first()
        if row is None:
            return None
        add_event(tx, pid, "denied", who, row["payload_sha256"], {"note": note})
        add_outbox(tx, pid, "resume", resume_body(row, "DENIED", {"note": note}))
        return Proposal.from_row(row)


def get(pid: str) -> Optional[Proposal]:
    with engine.connect() as c:
        row = c.execute(text("SELECT * FROM action_proposals WHERE proposal_id = CAST(:p AS uuid)"),
                        {"p": pid}).mappings().first()
    return Proposal.from_row(row) if row else None


def list_for_groups(groups: list[str], status: str) -> list[Proposal]:
    with engine.connect() as c:
        rows = c.execute(text("""SELECT * FROM action_proposals
                                  WHERE approver_group = ANY(:g) AND status = :s
                                  ORDER BY created_at"""), {"g": groups, "s": status}).mappings().all()
    return [Proposal.from_row(r) for r in rows]


def why_rejected(pid: str, sha: str, who: str, groups: list[str]) -> str:
    """For operator logs only. The API returns one generic 409 so it is not a probing oracle."""
    p = get(pid)
    if p is None:
        return "no such proposal"
    if p.status != "PENDING":
        return f"status is {p.status.value}"
    if p.payload_sha256 != sha:
        return "payload hash mismatch"
    if p.approver_group not in groups:
        return f"caller lacks group {p.approver_group}"
    if p.requester_id == who:
        return "requester cannot approve own proposal"
    return "expired"
