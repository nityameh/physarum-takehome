"""Agent pod. Real-repo counterpart: agent/agentic_chat/server.py (+ POST /resume)."""
import logging

from fastapi import FastAPI

from agentic_platform.agent.refund_agent import controller
from agentic_platform.core.models.approval_models import ResumeEvent
from agentic_platform.demo.auth_stub import DemoAuthMiddleware

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")

app = FastAPI(title="Refund agent pod (demo)")
app.add_middleware(DemoAuthMiddleware)


@app.get("/health")
async def health() -> dict:
    return {"status": "healthy", "pod": controller.POD_NAME}


@app.post("/chat")
async def chat(req: controller.ChatRequest) -> controller.ChatResponse:
    return controller.chat(req)


@app.post("/resume")
async def resume(ev: ResumeEvent) -> dict:
    return controller.resume(ev)


@app.get("/sessions/{session_id}")
async def get_session(session_id: str) -> dict:
    return controller.get_session(session_id)
