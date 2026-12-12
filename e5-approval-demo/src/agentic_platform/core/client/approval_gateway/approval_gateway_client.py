"""Agent -> Approval Gateway client. Same shape as the real repo's
core/client/memory_gateway/memory_gateway_client.py: it forwards the CALLER's bearer token,
so the gateway records the real end user (from auth), not whatever the agent claims."""
import os

import httpx

from agentic_platform.core.context.request_context import get_auth_token
from agentic_platform.core.models.approval_models import CreateProposalRequest, Proposal

APPROVAL_GATEWAY_URL = os.environ.get("APPROVAL_GATEWAY_ENDPOINT", "http://127.0.0.1:8100")
DEFAULT_TIMEOUT = 7


class ApprovalGatewayError(Exception):
    def __init__(self, status: int, detail: str):
        super().__init__(f"{status}: {detail}")
        self.status, self.detail = status, detail


class ApprovalGatewayClient:
    @classmethod
    def create_proposal(cls, req: CreateProposalRequest) -> Proposal:
        r = httpx.post(f"{APPROVAL_GATEWAY_URL}/proposals", json=req.model_dump(),
                       headers={"Authorization": f"Bearer {get_auth_token()}"},
                       timeout=DEFAULT_TIMEOUT)
        if r.status_code >= 300:
            # Fail closed: if the request can't be recorded, nothing will ever execute.
            raise ApprovalGatewayError(r.status_code, r.json().get("detail", r.text))
        return Proposal(**r.json())
