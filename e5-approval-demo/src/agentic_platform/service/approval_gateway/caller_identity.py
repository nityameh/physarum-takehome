"""Same fail-closed pattern as sample-agentic-platform's
service/memory_gateway/api/caller_identity.py:7-21: identity comes from the verified auth
context, never from the request body."""
from fastapi import HTTPException, status

from agentic_platform.core.context.request_context import get_auth_context
from agentic_platform.core.models.auth_models import UserAuth


def get_caller() -> UserAuth:
    auth = get_auth_context()
    if auth is None or auth.type != "user" or auth.user is None or not auth.user.user_id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN,
                            detail="An authenticated user is required")
    return auth.user


def require_service() -> None:
    auth = get_auth_context()
    if auth is None or auth.type != "service" or auth.service is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="service caller required")
