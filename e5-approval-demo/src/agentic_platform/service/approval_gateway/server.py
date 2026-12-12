"""Approval Gateway. Real-repo target: src/agentic_platform/service/approval_gateway/server.py (new).
In the real repo it would call configuration_server_middleware(app, path_prefix="/api/approval-gateway")
instead of the demo auth stub.
"""
import json
import logging
import os
import threading
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException
from pydantic import ValidationError

from agentic_platform.core.approval.policy import RULES
from agentic_platform.core.models.approval_models import (
    CreateProposalRequest, DecisionRequest, Proposal, canonical_json, canonical_sha256)
from agentic_platform.demo import sandbox
from agentic_platform.demo.auth_stub import DemoAuthMiddleware
from agentic_platform.service.approval_gateway import outbox_relay, proposal_store, sweeper
from agentic_platform.service.approval_gateway.caller_identity import get_caller

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
log = logging.getLogger("approval-gateway")


def _background_loop(stop: threading.Event) -> None:
    while not stop.is_set():
        try:
            outbox_relay.tick()
            sweeper.tick()
        except Exception:                      # keep the loop alive; log and retry next tick
            log.exception("background tick failed")
        stop.wait(float(os.environ.get("GATEWAY_TICK_S", "0.5")))


@asynccontextmanager
async def lifespan(app: FastAPI):
    stop = threading.Event()
    if os.environ.get("GATEWAY_BACKGROUND", "1") == "1":
        threading.Thread(target=_background_loop, args=(stop,), daemon=True).start()
    yield
    stop.set()


app = FastAPI(title="Approval Gateway (demo)", lifespan=lifespan)
app.add_middleware(DemoAuthMiddleware)


@app.get("/health")
async def health() -> dict:
    return {"status": "healthy"}


@app.post("/proposals")
async def create_proposal(req: CreateProposalRequest) -> Proposal:
    caller = get_caller()                                    # the end user the agent acts for
    rule = RULES.get(req.action_type)
    if rule is None:
        raise HTTPException(400, "unknown action_type")
    try:
        payload = rule.payload_model(**req.payload).model_dump()   # validate + normalise
    except ValidationError as e:
        raise HTTPException(400, f"invalid payload: {e.errors()[0]['msg']}")
    order = sandbox.get_order(payload["order_id"])
    if order is None:
        raise HTTPException(400, "unknown order")
    try:
        return proposal_store.create(
            session_id=req.session_id, requester_id=caller.user_id, agent_id=req.agent_id,
            action_type=req.action_type, payload_json=canonical_json(payload),
            sha=canonical_sha256(payload),                   # computed HERE, never trusted from the agent
            precondition={"order_version": order.version},
            summary=rule.summarize(payload),                 # code-generated, not model text
            approver_group=rule.approver_group,
            ttl_seconds=rule.expires_after.total_seconds())
    except proposal_store.OpenProposalExists:
        raise HTTPException(409, "a previous action for this conversation is still in progress")


@app.get("/proposals")
async def inbox(status: str = "PENDING") -> list[Proposal]:
    return proposal_store.list_for_groups(get_caller().groups, status)


@app.get("/proposals/{pid}")
async def get_proposal(pid: str) -> Proposal:
    caller = get_caller()
    p = proposal_store.get(pid)
    if p is None or (p.requester_id != caller.user_id and p.approver_group not in caller.groups):
        raise HTTPException(404, "not found")
    return p


@app.post("/proposals/{pid}/approve")
async def approve(pid: str, req: DecisionRequest) -> Proposal:
    caller = get_caller()
    p = proposal_store.approve(pid, req.payload_sha256, caller.user_id, caller.groups, req.note)
    if p is None:
        log.info("approve rejected pid=%s by=%s reason=%s", pid, caller.user_id,
                 proposal_store.why_rejected(pid, req.payload_sha256, caller.user_id, caller.groups))
        raise HTTPException(409, "cannot approve")           # one answer: no probing oracle
    log.info("approved pid=%s by=%s sha=%s", pid, caller.user_id, p.payload_sha256[:12])
    return p


@app.post("/proposals/{pid}/deny")
async def deny(pid: str, req: DecisionRequest) -> Proposal:
    caller = get_caller()
    p = proposal_store.deny(pid, req.payload_sha256, caller.user_id, caller.groups, req.note)
    if p is None:
        raise HTTPException(409, "cannot deny")
    return p
