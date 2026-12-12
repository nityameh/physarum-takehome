# How this demo fits `sample-agentic-platform@d94cc2fe`

The demo mirrors the real repo's package layout (`src/agentic_platform/...`), so every file
below has a home in the real repo. Paths are relative to `src/agentic_platform/` unless noted.

**Legend:**
- **copied**: same content as the real file, compared with line endings normalised (git checks the real repo out as CRLF on Windows). Proved by `python integration/fit_check.py`, which fails if one line changes.
- **new**: would be added to the real repo at the same path.
- **change**: an existing real file that needs the change described.
- **demo only**: stands in for something real; it is not part of the proposal.

## Copied from the real repo (unchanged)

| Demo file | Real file | Why it matters |
|---|---|---|
| `core/models/memory_models.py` | same path | Conversations are stored as the real `SessionContext`/`Message`/`ToolCall`/`ToolResult` |
| `core/models/auth_models.py` | same path | Approver identity and groups use the real `AgenticPlatformAuth`/`UserAuth.groups` |
| `core/context/request_context.py` | same path | Identity is read via the real `get_auth_context()`/`get_auth_token()` |

## New files (the proposal)

| Demo file | Real target | Notes |
|---|---|---|
| `alembic/versions/0001_approval_tables.py` | `alembic/versions/<rev>_create_approval_tables.py` | `down_revision = "ceb61c324258"` in the real repo; same raw-SQL style |
| `core/models/approval_models.py` | same path | Canonical hash, statuses, `RefundPayload` |
| `core/approval/policy.py` | same path | Which actions need a human; approver group; expiry |
| `core/approval/gated_tool.py` | same path | The tool proposes and never executes |
| `core/client/approval_gateway/approval_gateway_client.py` | same path | Same shape as `core/client/memory_gateway/memory_gateway_client.py` (forwards caller token) |
| `tool/refund/refund_tool.py` | same path | Add Strands `@tool`; register next to `calculator` |
| `service/approval_gateway/server.py` | same path | Use `configuration_server_middleware(app, path_prefix="/api/approval-gateway")` instead of the demo auth stub |
| `service/approval_gateway/caller_identity.py` | same path | Same fail-closed pattern as `service/memory_gateway/api/caller_identity.py:7-21` |
| `service/approval_gateway/proposal_store.py` | same path | Compare-and-swap transitions + audit + outbox in one transaction |
| `service/approval_gateway/executor.py` | `service/approval_gateway/executor/runner.py` | Claim, integrity check, idempotent run, stuck recovery |
| `service/approval_gateway/handlers/refund_handler.py` | `service/approval_gateway/executor/refund_handler.py` | Only code with payment credentials |
| `service/approval_gateway/sweeper.py` | same path | Expiry + stuck-execution recovery |
| `service/approval_gateway/outbox_relay.py` | same path | Delivers to the agent **Service** URL, not a pod |
| — | `k8s/helm/values/applications/approval-gateway-values.yaml` | Deploy via `k8s/helm/charts/agentic-service`; payment secret mounted **only** here |

## Changes to existing real files

| Real file @ d94cc2fe | Today | Change (demo counterpart) |
|---|---|---|
| `agent/agentic_chat/controller/agentic_chat_controller.py:12-13` | `agent = StrandsAgenticChatAgent()`: one agent per process, history in memory | Build the agent per request from stored history; save with a version check; add `resume()` (`agent/refund_agent/controller.py`) |
| `agent/agentic_chat/agent/agentic_chat_agent.py:43-46` | `Agent(model, tools=[calculator])`; `stream_async(text)` only (`:71`) | `Agent(model, messages=history, tools=[calculator, issue_refund])` (`agent/refund_agent/agent.py`) |
| `agent/agentic_chat/server.py:36` | `/invoke`, `/stream` | Add `POST /resume`, service auth only (`agent/refund_agent/server.py`) |
| `service/memory_gateway/client/memory/pg_memory_client.py:134-147` | Upsert overwrites `messages`: last writer wins | Add `AND version = :expected` and `version = version + 1` (`agent/refund_agent/session_store.py`). Note: the demo reports an ownership mismatch as `VersionConflict`; the real client raises `PermissionError` (`:150-153`), which should be kept. |
| `service/memory_gateway/client/memory/pg_memory_client.py:72` | Reads from `read_db` (may lag) | Read from the writer for resume |
| `core/models/streaming_models.py:14-25` | No approval event | Add `APPROVAL_REQUIRED` (not in demo: the demo uses `/chat`, not SSE) |
| `k8s/helm/values/applications/agentic-chat-values.yaml:9` | `replicaCount: 1` | Can scale once agents are stateless; must **not** receive payment secrets |

## Demo-only stand-ins (not part of the proposal)

| Demo file | Stands in for | Honest limitation |
|---|---|---|
| `demo/auth_stub.py` | `core/middleware/auth/auth_middleware.py` (JWT verification) | Fixed tokens. It fills the same context variables with the same model, so all code after it is real. |
| `agent/refund_agent/scripted_model.py` | LLM via the LiteLLM gateway | Deterministic rules. The gate is in the tool/gateway, so the model cannot affect safety either way. |
| `demo/sandbox.py` + `alembic/versions/0002_demo_sandbox.py` | Order system + payment provider | Postgres-backed so call counts are shared across processes |
| `demo/proxy.py` | Kubernetes Service | Round-robin, skips dead pods |
| `alembic/versions/0000_baseline_session_context.py` | The real `ceb61c324258` migration | `gen_random_uuid()` instead of uuid-ossp; no pgvector table |
| `core/db.py` | `core/db/postgres.py` | Writer engine only |
