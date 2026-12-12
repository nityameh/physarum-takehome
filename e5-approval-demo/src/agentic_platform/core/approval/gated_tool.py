"""The gate. A gated tool never performs its action: it records a proposal for a human and
returns a status the model can relay. Real-repo target: core/approval/gated_tool.py (new).

This wrapper is the polite path. The enforcement is that agent pods hold no payment
credential: only the approval gateway's executor can move money.
"""
from agentic_platform.core.client.approval_gateway.approval_gateway_client import (
    ApprovalGatewayClient, ApprovalGatewayError)
from agentic_platform.core.models.approval_models import CreateProposalRequest


def propose(action_type: str, payload: dict, session_id: str, agent_id: str) -> dict:
    try:
        p = ApprovalGatewayClient.create_proposal(CreateProposalRequest(
            session_id=session_id, agent_id=agent_id, action_type=action_type, payload=payload))
    except ApprovalGatewayError as e:
        return {"status": "rejected", "reason": e.detail}
    return {
        "status": "pending_approval",
        "proposal_id": p.proposal_id,
        "summary": p.summary,
        "payload_sha256": p.payload_sha256,
        "expires_at": p.expires_at.isoformat(),
        "instruction": "Tell the user this needs approval. Do not claim it is done.",
    }
