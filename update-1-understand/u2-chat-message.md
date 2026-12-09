# Agentic Platform: One Chat Message, End to End (U2)

*"Summarise what we discussed yesterday"*, sent to `agentic_chat`. Commit `d94cc2fe`. Paths are relative to `src/agentic_platform/` unless they start with `k8s/` or `infrastructure/`.
Sections 1–4 describe the **current code** (verified by reading it and, where stated, by tests). Section 5 is a **proposed change**.

**Short answer:** the user is authenticated at the edge (Cognito JWT), but that identity is not propagated downstream: the message reaches the model through the LLM gateway under the agent's key, not the user's. **The memory gateway is never called**, so the agent cannot know what was discussed yesterday. Its only "memory" is one in-process Strands history that every user of the pod shares (reproduced with tests, section 7). Wiring memory in would not be enough on its own: the memory API cannot ask for "yesterday" (section 3).

## 1. Every service and file, in order (current)

| # | Hop | File | What happens / data passed |
|---|---|---|---|
| 0 | Client | `core/models/api_models.py:22-33` | `POST /api/agentic-chat/stream` with a Cognito Bearer JWT. The body is an `AgenticRequest {message, session_id, stream}`. `session_id` defaults to a **new random UUID** (`:25`). |
| 1 | Ingress | `k8s/helm/charts/agentic-service/templates/ingress.yaml:29` + `k8s/helm/values/applications/agentic-chat-values.yaml:39` | The ALB routes `/api/agentic-chat` to the pod on port 8080 (Dockerfile `CMD`). |
| 2 | Middleware | `core/middleware/configure_middleware.py:23-41` | Starlette runs middleware last-added-first, so the order is CORS → Path → Auth → RequestContext. |
| 2a | Path | `core/middleware/path_middleware.py:37-55` | `/api/agentic-chat/stream` becomes `/stream`. |
| 2b | **Auth** | `core/middleware/auth/auth_middleware.py:62-73` | JWT → Cognito verify → `AgenticPlatformAuth{type, user{user_id,…}}`, stored on `request.state.auth`. |
| 2c | Context | `core/middleware/request_context_middleware.py:38-49` | Copies the auth object and raw token into `contextvars` (`core/context/request_context.py`). |
| 3 | **Server** | `agent/agentic_chat/server.py:36-68` | Iterates the controller's generator. Each `StreamEvent` becomes `event: <type>\ndata: <json>`. |
| 4 | **Controller** | `agent/agentic_chat/controller/agentic_chat_controller.py:13-26` | `agent = StrandsAgenticChatAgent()` is a **module-level singleton**. Passes the `AgenticRequest` through unchanged. |
| 5 | **Agent** | `agent/agentic_chat/agent/agentic_chat_agent.py:28-46, 65-77` | Strands `Agent(model=OpenAIModel(→ LiteLLM), tools=[calculator])`. Passes **only the new message text (a `str`)** to `stream_async`. |
| 6 | LLM gateway client | `core/client/llm_gateway/llm_gateway_client.py:27`, `litellm_gateway_client.py:17-18, 186-189` | OpenAI-format `POST {LITELLM_API_ENDPOINT}/v1/chat/completions` with the **agent's** `LITELLM_KEY`. |
| 7 | LiteLLM → Bedrock | `service/litellm_gateway/litellm_config.yaml:2-5` | Maps `anthropic.claude-sonnet-4-…` to `bedrock/converse/…`. Only the gateway holds `AWS_BEARER_TOKEN_BEDROCK`. |
| 8 | Stream back | `agent/agentic_chat/streaming/strands_converter.py:89-105` → `server.py` | Strands events → `StartEvent` / `TextDeltaEvent` / `ToolCallEvent` / `DoneEvent` → SSE. |
| – | Memory gateway | `service/memory_gateway/` | **Never called.** `grep -rn MemoryGatewayClient agent/` returns no results. |

## 2. Thin server, business logic, agent (current)

| Layer | File | What it does today |
|---|---|---|
| **Thin server** | `server.py` | Routes (`/invocations`, `/stream`, `/ping`), SSE framing, health. No logic. |
| **Business logic** | `controller/agentic_chat_controller.py` | A **one-line pass-through** around a singleton. |
| **Agent** | `agent/agentic_chat_agent.py` + `streaming/strands_converter.py` | The Strands model and tool loop, plus event translation. |
| Shared platform | `core/` | Middleware, models and gateway clients, copied into every agent image. |

**Why there is no memory (git history).** Commit `75ba436` (22 Jul 2025) added `agentic_chat` and deleted `diy_agent` in the same change. `diy_agent` loaded and saved session context inside its *agent* class (`git show 75ba436^:src/agentic_platform/agent/diy_agent/diy_agent.py:74-107`), and its controller was also a pass-through. So the controller never owned memory. The memory calls were simply not ported when the agent was rewritten with Strands. Nothing caught this because memory was each agent's own job, not part of the shared request path.

## 3. Identity, history, and what is sent to the model (current)

**Identity.** Three separate things, which hold to different degrees:
- **Authentication** (who you are) works: `AuthMiddleware` verifies the JWT, and the result is stored in contextvars.
- **Downstream propagation** (passing that verified user to the services behind the agent) does not happen. This is not an authentication bypass: the caller is verified, but nothing after the edge knows who they are.
- **Authorization** (whose data you may touch) exists only inside the memory gateway, which `agentic_chat` never calls.

Details:
- The user's identity is **not passed downstream**. The LLM call always uses the agent's key; the comment at `litellm_gateway_client.py:35` says "Try to get auth token from context", but the code never does. LiteLLM sees the agent, not the user, so there is no per-user cost tracking or rate limiting.
- When `ENVIRONMENT=agentcore`, `AuthMiddleware` is not added (`configure_middleware.py:29`). `RequestContextMiddleware` stores the token only if `request.state.auth` exists (`request_context_middleware.py:38-49`). So on AgentCore **no token reaches the memory client**, and wired-in memory calls would be rejected with 403.
- When `ENVIRONMENT=local`, the user is replaced by a mock `test-user-123` (`auth_middleware.py:105-121`).

**History: where it would live.** The memory gateway has **two different stores** (`service/memory_gateway/client/memory/pg_memory_client.py`):

| Store | Schema | Holds |
|---|---|---|
| `session_context` | `:46-56` | One row per session: the full `messages` list as JSONB, plus `created_at`/`updated_at` |
| `memory` | `:58-70` | Extracted long-term facts with a 1024-dim embedding, fetched by vector search (`GetMemoriesRequest.limit = 2`) |

"Summarise yesterday" needs the **transcripts** (`session_context`), not the long-term facts.

**History: where it is read and written today.** Nowhere on the platform.
- The gateway is ready and scoped by user. It takes `user_id` from the verified JWT and fails closed with 403 (`api/caller_identity.py:15-21`). It ignores any `user_id` in the body (`api/get_session_controller.py:12`). Upserts are owner-guarded with a 403 (`pg_memory_client.py:145-151`, `api/upsert_session_controller.py`).
- **No agent calls it.** The only memory is Strands' in-process `Agent.messages`. Because the agent is a singleton, that history:
  1. is **shared by every user and session on the pod**;
  2. is **lost on restart or redeploy**, and **differs per replica** (latent at the default `replicaCount: 1`, real once scaled);
  3. is capped by the default 40-message sliding window.
- Overlapping users also hit the Strands per-agent lock, so one of them gets an SSE `ConcurrencyException`.

**Even with memory wired in, "yesterday" is not answerable as the API stands:**
- `GetSessionContextRequest` has only `user_id` and `session_id`, with no date range or limit (`core/models/memory_models.py:191-193`). Asking by user returns **every** session that user has, newest first (`pg_memory_client.py:78-118`).
- `SessionContext` has no `created_at`/`updated_at` fields (`memory_models.py:155-163`), so the session timestamps are dropped from the response. Only the per-message `timestamp` survives (`memory_models.py:109`).
- So the caller would have to fetch everything and filter by message timestamp in process.
- And "yesterday" usually means an *earlier* session than the current one, so loading only the current `session_id` would not be enough.

**What is sent to the model** (an OpenAI-format chat completion via LiteLLM):
- `model = anthropic.claude-sonnet-4-20250514-v1:0` (`core/models/model_config.py:15`)
- `messages` = the pod's shared buffer, plus `"Summarise what we discussed yesterday"`
- `tools` = the calculator spec
- **no system prompt**: `prompt/agentic_chat_prompt.py` is never imported, and it names Haiku while the agent uses Sonnet 4.

**Outcome.** The model either says it has no memory of yesterday, or it summarises whatever is in the shared buffer, which may be someone else's chat.

## 4. Why gateways instead of cloud credentials (current)

**What the agent holds.** The `agentic_chat` pod's IAM role (`infrastructure/modules/irsa/agent.tf:41-44`) allows **only** `secretsmanager:GetSecretValue` on its secret, which holds a LiteLLM virtual key. Only LiteLLM holds the Bedrock credential, and only the memory gateway reaches Postgres.

| Gateway | Responsibility | In `agentic_chat` | Elsewhere in the repo |
|---|---|---|---|
| LLM (LiteLLM) | Model access, keys, budgets, routing | **Used** | Bypassed by `jira_agent/jira_agent.py:29` (`BedrockModel`) and `strands_glue_athena/agent_service.py:57` |
| Memory | User-scoped sessions and long-term memories | **Exists, not used** | Not used by any agent |
| Retrieval | Knowledge Base search | Not used | Bypassed by `agentic_rag/tool/kb_tool.py:16` (boto3) |

**Gains**
1. **Smaller blast radius.** A compromised agent leaks a revocable, budgetable LiteLLM key, not AWS model or database access.
2. **Authorization is implemented once.** The memory gateway forces the caller's `user_id`, so agents cannot get scoping wrong.
3. **One control point** for cost, rate limits, the model allow-list, audit and provider failover.
4. **Swappable backends and portable agents.** Postgres or AgentCore Memory sit behind `memory_client.py`, and the same image runs on EKS, ECS or AgentCore.

**Costs**
1. **Latency and availability.** A turn is memory read → LLM → memory write, each a network hop. The gateways become shared critical dependencies.
2. **Identity must be passed on at every hop.** Here it is not (LLM gateway, AgentCore path).
3. **Gateways are opt-in.** The table above shows three bypasses. Without IAM and egress enforcement, the guarantee is only a convention.
4. **Lowest-common-denominator API.** Provider features such as prompt caching and guardrails must be passed through the gateway.
5. **Operational overhead.** There are more services to run, and `core/` is copied into every image, so a change to it means redeploying every agent.

## 5. Proposed change (not in the repo)

**Request lifecycle, owned by the controller:**
```
JWT → AuthMiddleware → RequestContext (user + token in contextvars)
  → controller:
      1. history = MemoryGatewayClient.get_session_context(...)   # gateway scopes by JWT user
      2. agent   = Agent(model, system_prompt=AgenticChatPrompt.system_prompt,
                         messages=to_strands(history), tools=[calculator])   # per request
      3. stream agent events to the client, accumulating the assistant reply
      4. on DoneEvent: upsert_session_context(history + user msg + reply)
         on error/disconnect: persist the user msg only, mark the turn incomplete
```
`Agent(messages=…, system_prompt=…)` is supported by the locked `strands-agents==1.23.0` (I checked the constructor signature). An alternative is a Strands `SessionManager` backed by the memory gateway.

| P | File | Change |
|---|---|---|
| P0 | `agent/agentic_chat/controller/agentic_chat_controller.py` | Lifecycle above; remove the singleton |
| P0 | `agent/agentic_chat/agent/agentic_chat_agent.py` | Build the agent per request from `history`; keep the model client shared (it is stateless) |
| P0 | `core/converter/` (new function) | Platform `Message` ↔ Strands message conversion. Only a *streaming* converter exists today. |
| P0 | `core/models/memory_models.py` + `pg_memory_client.py` | Add `since`/`until`/`limit` to `GetSessionContextRequest`; return `created_at`/`updated_at` in `SessionContext` (needed for "yesterday") |
| P0 | `core/middleware/request_context_middleware.py` | On AgentCore, store the inbound token even without `AuthMiddleware`, otherwise memory calls get a 403 |
| P1 | `agent/agentic_chat/agent/agentic_chat_agent.py` | Pass `AgenticChatPrompt.system_prompt`; align its model id |
| P1 | `pg_memory_client.py:120-158` | The upsert replaces the whole `messages` array (last write wins). Add a `version` column and a conditional update, or an append-only messages table. |
| P2 | `infrastructure/modules/irsa/*`, IAM | Deny direct `bedrock:*` and KB access to agent roles; add a CI check that agents only import gateway clients |

**Failure cases**

| Case | Behaviour to build |
|---|---|
| Session ID belongs to another user | The gateway returns no rows on read and 403 on upsert (already true). Treat it as a new session, never as a fallback. |
| Memory gateway down or slow (7 s timeout, `memory_gateway_client.py:15`) | Fail the turn with a clear error. Never fall back to in-process history. |
| Two turns on the same session at once | The current upsert loses one; use a version check or append-only storage. |
| Client retries after a timeout | Idempotent write keyed on a client message ID. |
| Stream fails or the client disconnects mid-answer | Don't store a partial reply as complete. |
| History exceeds the context window | Token-aware trimming, or a summary from the `memory` store. |
| Client omits `session_id` | The frontend creates one per conversation and reuses it; the backend should reject a missing ID instead of minting a new one silently. |

**Acceptance tests for the fix.** The existing 9 tests (section 7) become regression tests, with their assertions inverted where they currently prove the bug. Add:
1. Alice discusses ML and Bob discusses cricket; on "summarise yesterday", Bob's LLM input contains only Bob's history.
2. The same user in session 2 can retrieve session 1 when asking for yesterday's range.
3. A restart or a different replica still returns the saved history.
4. Two users streaming at once both complete.
5. Two turns on the same session keep both messages.
6. If the gateway returns 500, the turn fails and no other user's history is used.
7. A failed LLM call stores no assistant reply.
8. The system prompt reaches the model.

## 6. Other observations
- `invoke()` (`agentic_chat_agent.py:48-52`) is synchronous but called from an `async` route, so `/invocations` blocks the event loop.
- CORS allows `*` together with `allow_credentials=True` (`configure_middleware.py:37-38`).
- The error decorator on `/invocations` is commented out (`server.py:28`).
- `tests/unit/agent/` has tests for `diy_agent` and `pydanticai_agent`, which no longer exist.

## 7. Tests run (current behaviour)
I wrote `demos/test_agentic_chat_memory.py` (9 tests) and `demos/run_memory_tests.sh`.
- They drive the repo's **unmodified** `server.py → middleware → controller → StrandsAgenticChatAgent → strands.Agent` in process, using `strands-agents==1.23.0` and `strands-agents-tools==0.2.0` from `uv.lock`.
- Only two things are faked: the Cognito signature check (header parsing stays real) and `OpenAIModel`, which is replaced by a model that records the exact message list sent to the LLM.

| Test | Result |
|---|---|
| Harness sanity; a missing token gets a 401 from the real `AuthMiddleware` | pass |
| Bob's LLM input contains Alice's message | **confirmed** |
| `session_id` does not isolate history | **confirmed** |
| Concurrent users: both get HTTP 200, one gets SSE `error: Agent is already processing a request. Concurrent invocations are not supported.` | **confirmed** |
| A restart (module re-import) loses history | **confirmed** |
| Replica B doesn't see replica A's history | **confirmed** |
| Memory gateway called 0 times; `system_prompt` is `None` | **confirmed** |

**Mutation check.** I changed the controller to build a fresh agent per request, then reverted it with git. Exactly the three shared-history tests fail, and the other six pass.

**Limits.**
- The LLM is faked, so the tests show what is *sent* to the model, not what it answers.
- Restart and replicas are simulated in one process.
- Streaming timing is not exercised.
- The section 3 findings about the memory schema and the AgentCore token come from reading the code; I did not test them.

## What I verified myself
- I opened and confirmed:
  - the thin server and SSE framing
  - the controller singleton (`:13`)
  - that only the message text is sent and there is no system prompt
  - the middleware order and the local and AgentCore bypasses
  - that the LiteLLM client ignores the user token
  - that `MemoryGatewayClient` has no callers (grep)
  - the gateway's JWT scoping
  - the agent IAM role (`agent.tf`)
  - the direct Bedrock calls in `jira_agent` and `strands_glue_athena`
  - commit `75ba436` and the deleted `diy_agent`
- I read the memory schema and query code (`pg_memory_client.py`, `memory_models.py`) for the "yesterday" and upsert findings.
- I read the Strands SDK source for `self.messages`, the sliding window and the concurrency lock, and checked the `Agent.__init__` signature in 1.23.0.
- I ran the 9 tests and the mutation run (`bash demos/run_memory_tests.sh`): 9 passed, then exactly 3 failed.

**Where AI tools were wrong (U2):**
- **The controller's role.** It said "in other agents, the controller is where memory is loaded and saved". Git history disproves this. Commit `75ba436` (22 Jul 2025) added `agentic_chat` and deleted `diy_agent` in the same change. In `diy_agent`, memory was read and written inside the *agent* class (`git show 75ba436^:src/agentic_platform/agent/diy_agent/diy_agent.py`, lines 74-107), and its controller was also a one-line pass-through. The memory calls were not ported to the Strands rewrite, which is *why* `agentic_chat` has no memory. Retrieval was always a model-chosen tool (`retrieve_and_answer`), never controller logic.
- **A routing bug that wasn't there.** It flagged a possible mismatch between the ingress path (`/agentic-chat`) and the server prefix (`/api/agentic-chat`). The ingress template prepends `/api` (`k8s/helm/charts/agentic-service/templates/ingress.yaml:29`), so they match.
- **History size.** It said the shared Strands history was unbounded. The default `SlidingWindowConversationManager` caps it at 40 messages.
- **Agent credentials.** It said agents "mostly" hold no cloud credentials because the pod has an IAM role. `infrastructure/modules/irsa/agent.tf:41-44` shows the role can only read its own secret.
- **A failed source check.** Its first attempt to read the Strands source returned a 404. I didn't accept the history claims until I had cloned the SDK and read `agent.py` myself.
- **Its first tests assumed the bug they were testing.** They read "the model created at boot", which only exists with a singleton, so the mutation run failed six tests instead of three. After I changed them to record every LLM call globally, exactly the three expected tests failed. It also used `pytest.raises(Exception)` for the auth test, which I tightened to a 401.
- **A second AI review of this answer** (pasted from another tool) asked me to restructure U2. I accepted three things: label current versus proposed, add a concrete fix with failure cases and acceptance tests, and separate transcripts from long-term memory. Its "investigate before finalising" questions I answered from the code instead of leaving them open, which produced the strongest new findings: the memory API has no date filter and drops session timestamps, the upsert is last-write-wins, the token is lost on AgentCore, and Strands 1.23.0 supports `Agent(messages=…)`. I rejected three things:
  - its claim that my draft said the controller once owned memory (it already said the opposite);
  - its proposal to change `request_context.py` to "make identity accessible" (it already is, except on AgentCore);
  - a separate session-ownership step in the controller (the gateway already enforces ownership).
  I also kept the answer short instead of using its 10-section layout, because the brief values short, specific answers.
