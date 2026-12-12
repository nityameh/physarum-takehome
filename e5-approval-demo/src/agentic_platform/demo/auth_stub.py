"""DEMO ONLY: fixed bearer tokens instead of JWT verification.

The real repo verifies JWTs in core/middleware/auth/auth_middleware.py and then stores an
AgenticPlatformAuth in the request context (core/middleware/request_context_middleware.py).
This stub fills the SAME context variables with the SAME model, so everything downstream
(get_auth_context, caller checks) is the code that would run in the real repo.
"""
from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

from agentic_platform.core.context.request_context import set_auth_context, set_auth_token
from agentic_platform.core.models.auth_models import AgenticPlatformAuth, ServiceAuth, UserAuth

# sam: support agent who chats with the refund agent (also holds refund_approver, so the
#      separation-of-duties rule is what stops sam approving sam's own request)
# priya: a refund approver. mallory: support only, no approval rights.
TOKENS: dict[str, AgenticPlatformAuth] = {
    "tok-sam": AgenticPlatformAuth(type="user", user=UserAuth(
        user_id="sam", groups=["support", "refund_approver"])),
    "tok-priya": AgenticPlatformAuth(type="user", user=UserAuth(
        user_id="priya", groups=["refund_approver"])),
    "tok-mallory": AgenticPlatformAuth(type="user", user=UserAuth(
        user_id="mallory", groups=["support"])),
    "tok-svc-approval-gateway": AgenticPlatformAuth(type="service", service=ServiceAuth(
        service_id="approval-gateway", name="approval-gateway")),
}
SERVICE_TOKEN = "tok-svc-approval-gateway"


class DemoAuthMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        if request.url.path in ("/health",):
            return await call_next(request)
        header = request.headers.get("authorization", "")
        token = header.split(" ", 1)[1] if header.lower().startswith("bearer ") else None
        auth = TOKENS.get(token or "")
        if auth is None:
            return JSONResponse({"detail": "unauthenticated"}, status_code=401)
        set_auth_token(token)
        set_auth_context(auth)
        return await call_next(request)
