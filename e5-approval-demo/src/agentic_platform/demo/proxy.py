"""DEMO ONLY: a tiny round-robin load balancer standing in for a Kubernetes Service.
Callers (customers and the outbox relay) talk to this address, never to a specific pod.
If a pod is down, the request goes to the next one."""
import itertools
import os

import httpx
from fastapi import FastAPI, Request, Response

PODS = os.environ.get("PODS", "http://127.0.0.1:8201,http://127.0.0.1:8202").split(",")
_rr = itertools.count()
app = FastAPI(title="agent service (demo proxy)")


@app.get("/health")
async def health() -> dict:
    return {"status": "healthy", "pods": PODS}


@app.api_route("/{path:path}", methods=["GET", "POST"])
async def forward(path: str, request: Request) -> Response:
    body = await request.body()
    headers = {k: v for k, v in request.headers.items() if k.lower() in ("authorization", "content-type")}
    start = next(_rr)
    last_error = None
    async with httpx.AsyncClient(timeout=30) as client:
        for i in range(len(PODS)):
            pod = PODS[(start + i) % len(PODS)]
            try:
                r = await client.request(request.method, f"{pod}/{path}", content=body, headers=headers)
                return Response(r.content, status_code=r.status_code,
                                media_type=r.headers.get("content-type"))
            except httpx.ConnectError as e:          # pod is down: try the next one
                last_error = e
    return Response(f"no healthy pod: {last_error}", status_code=503)
