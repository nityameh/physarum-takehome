# Coding Agents and Chat Agents on One Platform (U3)

**Repositories:** ABCA at `681770d5` (`main`, 9 Dec 2026); agentic platform at `d94cc2fe` (pinned)
**Assumption (not verified in either repo):** both systems run in one AWS account, so they share Bedrock quotas. If they run in separate accounts, the shared-quota part of risk 1 falls away; the shared-gateway part remains.

ABCA paths are relative to the ABCA repo root. Platform paths are relative to `src/agentic_platform/`. `file:N` means line N.

**Short answer:** share the parts that are about policy and accounting: identity, the model, memory, retrieval and tool gateways, and one cost ledger. Keep each product's way of running work separate. ABCA is already ahead of Figure 2 on per-user cost tracking and on tools, so this is a merge in both directions, not ABCA moving onto Figure 2. The biggest risks are **shared fate** (one gateway and, under the one-account assumption, one Bedrock quota for a batch fleet and a chat product where every second of delay is noticed) and **data leaking between products** (coding agents read untrusted input and could reach users' private chat memory).

## 1. What is shared and what stays separate

**Rule:** share anything about **policy or accounting**: who the caller is, which models they may use, what they have spent, and what they remember. Keep separate anything tied to **how the workload runs**:
- **ABCA tasks** are asynchronous, run for up to 8 hours on untrusted repo code, and push to GitHub.
- **Chat requests** are synchronous, last seconds, and stream to a user who is waiting.

```
 ┌──────────────────────── SHARED PLATFORM (one copy) ───────────────────────┐
 │ Identity          Cognito; user + task identity carried on every hop       │
 │ LLM gateway       LiteLLM: model allow-list, metering, per-workload quotas │
 │ Memory gateway    one service, namespaced  product × user × repo           │
 │ Retrieval gateway one knowledge base: docs, runbooks, ADRs                 │
 │ Tool gateway      MCP servers behind one gateway, authorization per caller │
 │ Cost ledger       one monthly budget per user/team across both products    │
 │ Observability     traces + cost per user / task / agent                    │
 └──────────▲──────────────────────────────────────────▲─────────────────────┘
            │ task-scoped gateway key                    │ user JWT
 ┌──────────┴─────────────────────────┐   ┌──────────────┴─────────────────────┐
 │ ABCA (separate)                    │   │ Chat agents (separate)             │
 │ Task API + admission checks        │   │ Thin server + SSE streaming        │
 │ Durable orchestrator, reconcilers  │   │ Controller: load/save session      │
 │ Sandboxed compute, AgentVpc, Cedar │   │ Agent instance per request         │
 │ GitHub credentials, PR logic       │   │                                    │
 └────────────────────────────────────┘   └────────────────────────────────────┘
  Enforced by IAM: no agent role holds bedrock:* or database credentials
```

**Changes from Figure 2:**
- The MCP servers sit behind a **tool gateway**. In Figure 2 the agent server calls them directly, so every agent would carry its own tool credentials.
- A **cost ledger** is part of the shared layer.

**Why it is a merge.** ABCA already does three of these things better than the platform:

| Concern | ABCA today | Agentic platform today |
|---|---|---|
| Model access and cost attribution | Claude Code calls Bedrock directly. Calls are signed by a per-task role with STS session tags `{user_id, repo, task_id}`, so spend can be traced to each user, repo and task (`agent/src/bedrock_creds_helper.py:18-22`) | Through LiteLLM with one key **per agent**. No per-user attribution |
| Tools | Behind AgentCore Gateway, signed with SigV4 (`agent/src/gateway_tools.py`) | MCP servers connect straight to the agent (Figure 2). `agentic_chat` has only `calculator` |
| Memory | AgentCore Memory, fail-open, namespaced `owner/repo` or `user:{id}` (`agent/src/memory.py:3, 57`) | Memory gateway with JWT scoping, but no agent calls it |

The shared gateways must adopt ABCA's identity model. Otherwise moving ABCA onto them would **lose** per-user cost attribution it already has.

## 2. What the coding agent gains from the Figure 2 gateways

**LLM gateway**
1. **Cost metered by an independent party, in real time.** ABCA's monthly budget is built from the `cost_usd` the agent writes to its own task row. That cost is added only once the task reaches a final status (`cdk/src/handlers/budget-rollup.ts:72-73`). A running task can therefore go over the cap, and the number comes from a sandbox that runs untrusted code. A gateway meters every call and can stop a task partway through.
2. **No model credentials in the sandbox.** The per-task role holds `bedrock:InvokeModel*` (`cdk/src/constructs/agent-session-role.ts:262`), and the compute role keeps it as a fail-open fallback (`bedrock_creds_helper.py`). A per-task gateway key can be revoked and given a budget.
3. **One allow-list, one failover setup and one place to upgrade models** for both products. LiteLLM can serve Claude Code, so the agent does not need rewriting.
4. **One budget per user across both products**, instead of two separate ledgers.

**Memory gateway**

5. **Context across products.** A chat agent could answer "what did my coding task do yesterday?" from the episodes ABCA already writes. A coding task could also start from what the user discussed in chat.

**Retrieval gateway**

6. **Shared company knowledge** (runbooks, ADRs, internal API docs) during context hydration, without ABCA building its own index. It plugs into the orchestrator's hydration step (`cdk/src/handlers/shared/orchestrator.ts:577`, `hydrateAndTransition`), not the sandbox.

## 3. What would be hard

1. **Identity for long-running asynchronous work.** A task runs for up to 8 hours. The CLI's Cognito app client (`cdk/src/constructs/task-api.ts:438`) sets no token lifetimes, so Cognito's defaults apply and access tokens last 1 hour. The orchestrator would have to issue a task-scoped credential, much like ABCA's current STS session tags. The platform already loses the user's token on its AgentCore path (see U2).
2. **Load and availability.** A task can run up to 500 turns with large contexts, multiplied across the fleet. ABCA's cost attribution deliberately fails open today (`bedrock_creds_helper.py`). With a gateway in the path of every model call, a gateway outage kills 8-hour tasks partway through.
3. **API fidelity.** LiteLLM can serve Claude Code, but this deployment routes models as `bedrock/converse` (`service/litellm_gateway/litellm_config.yaml`). Cost-saving features for long runs, especially prompt caching, must be confirmed end to end through the gateway.
4. **Network path.** Sandboxes run in `AgentVpc` behind a DNS allowlist (`cdk/src/stacks/agent.ts`), so they need a private route to the gateways.
5. **Two places enforce the budget.** ABCA checks it at intake (`create-task-core.ts:464`), and the gateway would check it during the run. Both must read one ledger or they will disagree.
6. **Different kinds of memory.** ABCA stores knowledge about a repo, taken from untrusted content (which it sanitises). Chat stores private conversation history. They can share infrastructure, but not a schema or access rules.
7. **The gateways are not ready yet.** At this commit:
   - LiteLLM has no per-user, per-key or per-workload budgets or rate limits. `litellm_config.yaml` lists models only. The only limit is one global budget (`LITELLM_MAX_BUDGET=100` per `1h`), set as env vars on the ECS deployment used by the AgentCore stack (`infrastructure/modules/ecs/ecs-service.tf:112-117`); the EKS deployment sets none.
   - No agent calls the memory gateway (U2).
   - The RAG agent bypasses the retrieval gateway (`agent/agentic_rag/tool/kb_tool.py:16`).

## 4. The two biggest risks of sharing

1. **Shared fate and noisy neighbours.** One gateway (and, if both run in one AWS account as assumed above, one Bedrock quota) would serve a high-volume batch fleet and a chat product where users notice every second of delay. A burst of coding tasks slows chat, and one gateway outage takes down both products.
   *Mitigation:* separate key pools and quotas for each workload with chat given priority, or two deployments of the same gateway code.
2. **Data leaking between products through shared memory and retrieval.** Coding agents read untrusted input: READMEs, issues, PR comments. A prompt-injected agent that can read shared memory as the user could copy that user's private chat history into a public PR. U2 shows that isolation on the platform holds only by convention: the singleton agent leaks history between users, and three agents bypass the gateways.
   *Mitigation:* namespaces per product and per user, repo-scoped reads only for coding agents, and enforcement through IAM and network rules rather than convention.

Runner-up: the gateway would hold every provider credential, which makes it the single most valuable target for an attacker.

## What I verified myself

I opened and confirmed in the code:

- that `budget-rollup.ts:72-73` counts `cost_usd` only when a task reaches a final status
- the `bedrock:InvokeModel*` grant (`agent-session-role.ts:262`)
- the per-task STS session tags and the fail-open fallback (`bedrock_creds_helper.py`)
- the memory namespaces and fail-open writes (`memory.py`)
- the tool gateway bridge (`gateway_tools.py`)
- that the CLI app client sets no token lifetimes (`task-api.ts:438`)
- that `litellm_config.yaml` lists models only and sets no limits

Assumed, not verified: both systems run in one AWS account.

Where AI tools were wrong:

- **Token lifetime.** It first cited the console's app client (`cdk/src/stacks/console.ts:181-182`, 1 hour) as the CLI's token lifetime. The CLI uses a different app client (`task-api.ts:438`), which sets no lifetimes, so Cognito's defaults apply. The conclusion held; the evidence was wrong.
- **Direction of the merge.** Its first outline treated U3 as "ABCA adopts Figure 2". Reading `bedrock_creds_helper.py` showed that ABCA already attributes cost per user and the platform's LiteLLM does not, so the shared gateway has to adopt ABCA's identity model.
