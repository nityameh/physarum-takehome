"""Stateless controller: load -> run one turn -> save, on every request.

Real-repo counterpart: agent/agentic_chat/controller/agentic_chat_controller.py, which today
creates ONE module-level agent (`agent = StrandsAgenticChatAgent()`, :12-13) that keeps
history in process memory. That makes pause/resume impossible and shares history across users.
"""
import logging
import os
from typing import Optional

from fastapi import HTTPException
from pydantic import BaseModel

from agentic_platform.agent.refund_agent import session_store
from agentic_platform.agent.refund_agent.agent import AGENT_ID, RefundAgent
from agentic_platform.core.models.approval_models import ResumeEvent
from agentic_platform.core.models.memory_models import SessionContext
from agentic_platform.service.approval_gateway.caller_identity import get_caller, require_service

POD_NAME = os.environ.get("POD_NAME", "pod-?")
log = logging.getLogger("controller")


class ChatRequest(BaseModel):
    text: str
    session_id: Optional[str] = None


class ChatResponse(BaseModel):
    session_id: str
    reply: str
    served_by: str


def chat(req: ChatRequest) -> ChatResponse:
    caller = get_caller()
    loaded = session_store.load(req.session_id) if req.session_id else None
    if loaded is None:
        session = SessionContext(user_id=caller.user_id, agent_id=AGENT_ID,
                                 session_metadata={})
        if req.session_id:
            session.session_id = req.session_id
        version = 0
    else:
        session, version = loaded
        if session.user_id != caller.user_id:
            raise HTTPException(404, "session not found")
    agent = RefundAgent(history=session.messages, session_id=session.session_id)
    reply = agent.run_turn(req.text)
    try:
        session_store.save(agent.to_session(session), expected_version=version)
    except session_store.VersionConflict:
        raise HTTPException(409, "conversation changed; please retry")
    return ChatResponse(session_id=session.session_id, reply=reply, served_by=POD_NAME)


def resume(ev: ResumeEvent) -> dict:
    require_service()                          # users cannot forge "your refund was approved"
    loaded = session_store.load(ev.session_id)
    if loaded is None:
        raise HTTPException(404, "session not found")
    session, version = loaded
    meta = session.session_metadata or {}
    handled = meta.setdefault("handled_proposals", [])
    if ev.proposal_id in handled:
        return {"status": "duplicate", "pod": POD_NAME}   # at-least-once delivery -> idempotent
    agent = RefundAgent(history=session.messages, session_id=session.session_id)
    reply = agent.run_turn(f"[approval system] proposal {ev.proposal_id} outcome={ev.outcome.value} "
                           f"summary={ev.summary!r} result={ev.result}")
    handled.append(ev.proposal_id)
    meta.setdefault("resumed_by", {})[ev.proposal_id] = POD_NAME
    session.session_metadata = meta
    try:
        session_store.save(agent.to_session(session), expected_version=version)
    except session_store.VersionConflict:
        raise HTTPException(409, "conversation changed; retry")   # relay retries with backoff
    log.info("resumed session=%s proposal=%s outcome=%s on %s",
             ev.session_id, ev.proposal_id, ev.outcome.value, POD_NAME)
    return {"status": "resumed", "pod": POD_NAME, "reply": reply}


def get_session(session_id: str) -> dict:
    caller = get_caller()
    loaded = session_store.load(session_id)
    if loaded is None or loaded[0].user_id != caller.user_id:
        raise HTTPException(404, "session not found")
    session, version = loaded
    return {"session_id": session_id, "version": version,
            "messages": [{"role": m.role, "text": m.text} for m in session.messages],
            "session_metadata": session.session_metadata, "served_by": POD_NAME}
