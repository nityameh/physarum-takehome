"""Approval data shapes. Real-repo target: src/agentic_platform/core/models/approval_models.py (new)."""
import hashlib
import json
from datetime import datetime
from enum import Enum
from typing import Any, Optional

from pydantic import BaseModel, StrictInt, field_validator


def canonical_json(payload: dict) -> str:
    """Same bytes every time: sorted keys, no whitespace, no NaN/Infinity."""
    return json.dumps(payload, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False, allow_nan=False)


def canonical_sha256(payload: dict) -> str:
    return hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()


class ProposalStatus(str, Enum):
    PENDING = "PENDING"
    APPROVED = "APPROVED"
    DENIED = "DENIED"
    EXPIRED = "EXPIRED"
    SUPERSEDED = "SUPERSEDED"
    EXECUTING = "EXECUTING"
    EXECUTED = "EXECUTED"
    EXEC_FAILED = "EXEC_FAILED"


class RefundPayload(BaseModel):
    """The exact refund that is hashed, reviewed and executed. Amounts are integer minor
    units (paise/cents): floats round differently and would make the hash unstable."""
    order_id: str
    amount_minor: StrictInt
    currency: str
    payee_account_id: str
    reason_code: str

    @field_validator("amount_minor")
    @classmethod
    def positive(cls, v: int) -> int:
        if v <= 0:
            raise ValueError("amount_minor must be positive")
        return v


class CreateProposalRequest(BaseModel):
    session_id: str
    agent_id: str
    action_type: str
    payload: dict


class DecisionRequest(BaseModel):
    payload_sha256: str          # must equal the stored hash: you approve exactly what you saw
    note: Optional[str] = None


class Proposal(BaseModel):
    proposal_id: str
    session_id: str
    requester_id: str
    agent_id: str
    action_type: str
    payload: dict
    payload_sha256: str
    precondition: dict
    summary: str
    approver_group: str
    status: ProposalStatus
    expires_at: datetime
    decided_by: Optional[str] = None
    decided_at: Optional[datetime] = None
    result: Optional[dict] = None

    @classmethod
    def from_row(cls, row: Any) -> "Proposal":
        d = dict(row)
        d["proposal_id"] = str(d["proposal_id"])
        d["session_id"] = str(d["session_id"])
        d["payload_sha256"] = d["payload_sha256"].strip()
        return cls(**{k: v for k, v in d.items() if k in cls.model_fields})


class ResumeEvent(BaseModel):
    session_id: str
    proposal_id: str
    outcome: ProposalStatus
    summary: str
    result: dict = {}
