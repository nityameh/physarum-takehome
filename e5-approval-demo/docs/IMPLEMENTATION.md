# E5 implementation: what was built, how it works, and why

This document explains the code in `e5-approval-demo/`. It assumes you know Python, HTTP and SQL. It does not assume you know the agentic platform. 

- `README.md` explains how to run the demo.
- `FIT.md` maps each file to the real platform file it extends.
- This file explains **how each part works and why it was designed that way**.

Paths are relative to `e5-approval-demo/`. Code paths start at `src/agentic_platform/`, written below as `…/`.

---

## 1. The problem in one paragraph

A refund agent is a chat agent that can call an `issue_refund` tool. Refunds move money, so a person must approve one before the payment API is called.

The brief asks three things:
1. How does the agent **pause and resume later**, possibly on a different server?
2. **What is stored**, and what happens if nobody approves?
3. How is the approval **tied to the exact refund** that was reviewed, so it cannot be reused for a different one?

The real agentic platform has none of this today. Every tool call runs at once. The agent is one in-memory object per process (`agent/agentic_chat/controller/agentic_chat_controller.py:12-13` in the real repo), so it cannot pause.

## 2. The core idea

> **"Ask a human" is a stored proposal, not a waiting thread.**

| Naive design | This design |
|---|---|
| The tool call blocks and waits for a human, with a thread or process holding the request | The tool call **writes a proposal row** and returns at once |
| The waiting process *is* the state. If it dies, the request is lost | A database row is the state. Any process can pick it up |
| The model calls the payment API after approval | A separate **executor** calls the payment API with the **stored** payload |
| "Approved" is a flag | "Approved" is bound to a **hash of the exact payload**, and checked again before execution |

Everything else in the code follows from these four choices.

## 3. Architecture

```
 customer (sam) ──/chat──► agent-svc :8200 ──► pod-a :8201 | pod-b :8202      (stateless agent pods)
                           (round-robin)            │
                                                    │ issue_refund(...) → POST /proposals
                                                    ▼
 approver (priya) ──approve {payload_sha256}──► approval-gateway :8100
                                                    │  ├─ proposal_store  (state machine in SQL)
                                                    │  ├─ executor        (runs the approved payload once)
                                                    │  ├─ sweeper         (expires undecided proposals)
                                                    │  └─ outbox_relay    (delivers "execute" and "resume")
                                                    ▼
                                               PostgreSQL
                     action_proposals · approval_events · approval_outbox · session_context(+version)
                     demo_orders · demo_payments                     (stand-ins for the order and payment systems)
```

**Processes** (started by `scripts/stack.py`, each a separate OS process):

| Process | Port | Code | Stands in for |
|---|---|---|---|
| Approval gateway | 8100 | `…/service/approval_gateway/server.py` | A new platform service, like the existing memory gateway |
| Agent pod A and pod B | 8201, 8202 | `…/agent/refund_agent/server.py` | Two replicas of an agent Deployment |
| Agent service | 8200 | `…/demo/proxy.py` | The Kubernetes Service in front of the pods |

**Why two pods and a proxy?** To answer "resume on another server" with evidence. The tests kill one pod and show that the other one continues the conversation.

## 4. One refund from start to finish

```
1  sam: "refund INR 1,200 for order ORD123"
2  pod-a builds a RefundAgent from the stored session (empty, since this is a new chat)
3  model → call issue_refund(order_id, amount_minor=120000, currency, payee, reason)
4  issue_refund → gated_tool.propose() → POST /proposals on the gateway
5  gateway: validate payload → compute canonical hash → record order version →
           INSERT proposal (PENDING) + audit event, in ONE transaction
6  tool returns {status: "pending_approval", proposal_id, summary, ...}
7  agent replies "I've requested ..., it needs approval" → session saved (version 1) → HTTP turn ENDS
   ── nothing is waiting in memory anywhere; pod-a could now die ──
8  priya: GET /proposals → sees the summary and payload_sha256
9  priya: POST /proposals/{id}/approve {payload_sha256}
10 gateway: conditional UPDATE PENDING→APPROVED + audit + outbox("execute"), in ONE transaction
11 relay picks up "execute" → executor claims APPROVED→EXECUTING
12 executor re-hashes the payload, handler checks the order again, pays with idempotency key = proposal_id
13 executor: EXECUTING→EXECUTED + audit + outbox("resume"), in ONE transaction
14 relay POSTs /resume to agent-svc :8200 (the Service, not a pod) → pod-b handles it
15 pod-b loads the session (version 1), adds the outcome, runs a turn, saves version 2
16 sam sees: "Good news: your refund has been approved and processed."
```

## 5. The proposal state machine

```
                     ┌──────────── SUPERSEDED   (a newer request in the same chat replaced it)
                     │
   create ──► PENDING ─┼──► DENIED    (approver said no)
                     │
                     ├──► EXPIRED   (nobody decided before expires_at)
                     │
                     └──► APPROVED ──► EXECUTING ──► EXECUTED
                                                  └─► EXEC_FAILED  (hash or precondition check failed)
```

**How it is enforced.** Every arrow is one SQL statement of the form:

```sql
UPDATE action_proposals SET status = '<to>' ... WHERE proposal_id = :id AND status = '<from>' ... RETURNING *
```

If no row comes back, the move did not happen. Either someone else moved the row first, or a condition failed.

**Why this pattern (compare-and-swap in SQL)?** Several actors can race for the same row:
- two approvers
- an approver and the expiry sweeper
- two executors

A "read the status, then decide in Python, then write" approach has a gap between the read and the write. Putting the check inside the `WHERE` makes the database pick exactly one winner, with no locks held in application code.

The allowed statuses are also fixed by a `CHECK` constraint (`alembic/versions/0001_approval_tables.py:36`), so a typo cannot create a new state.

## 6. Components: what, how, why

### 6.1 The gated tool: `…/tool/refund/refund_tool.py`, `…/core/approval/gated_tool.py`

**What:** `issue_refund(order_id, amount_minor, currency, payee_account_id, reason_code)`. Its docstring tells the model "a human must approve it before any money moves".

**How:** it never calls a payment API. It calls `propose()`, which posts a proposal to the gateway and returns one of:
- `{"status": "pending_approval", "proposal_id", "summary", "payload_sha256", "expires_at", "instruction": "Tell the user this needs approval. Do not claim it is done."}`
- `{"status": "rejected", "reason": ...}` if the gateway refused (for example, an unknown order)

The client (`…/core/client/approval_gateway/approval_gateway_client.py`) forwards the caller's token, so the gateway knows which customer asked. It **fails closed**: any error becomes `rejected`, never "go ahead".

**Why:** the model decides *what* to ask for, but it can never *do* the risky action. Even a prompt-injected model can only create proposals, and a person still has to approve each one.

### 6.2 The policy: `…/core/approval/policy.py`

**What:** `RULES["refund.issue"]` gives four things:
- the approver group (`refund_approver`)
- how long a proposal waits (`REFUND_APPROVAL_TTL_S`, default 86400s = 24h)
- the payload model (`RefundPayload`)
- the function that writes the human-readable summary

**Why in code, not in the prompt:** a model can ignore an instruction, but it cannot ignore a rule the server enforces. The summary is built **from the payload by code** (`summarize_refund`), never taken from the model's own words. A manipulated model could describe a ₹100,000 refund as "small goodwill credit". The approver must see text derived from the exact bytes that will run.

### 6.3 Payload and hash: `…/core/models/approval_models.py`

**What:** `RefundPayload` uses `amount_minor: StrictInt`, which must be greater than 0.
- `canonical_json()` serializes with sorted keys, no whitespace, and `allow_nan=False`.
- `canonical_sha256()` hashes that string.

**Why integer minor units (paise or cents):** floats such as `1200.1` can print differently on different systems, so the same refund could get two hashes. `StrictInt` rejects `1200.0` instead of silently converting it.

**Why canonical JSON:** `{"a":1,"b":2}` and `{"b":2,"a":1}` are the same refund. Without sorting, they would get different hashes, and a correct approval could be rejected or, worse, the check would be easy to get wrong. The unit test pins the known digest, so a change to serialization is caught.

### 6.4 The approval gateway: `…/service/approval_gateway/server.py`

| Route | Who | What it does |
|---|---|---|
| `POST /proposals` | The agent, acting for the customer | Validates the payload against the rule's model. Checks the order exists. Computes the hash **on the server** (`:72`). Records `precondition = {order_version}`. Stores the proposal. |
| `GET /proposals` | Approver | Inbox, filtered by the caller's groups |
| `GET /proposals/{id}` | Requester or approver | Anyone else gets **404**, not 403, so the API does not reveal that the id exists |
| `POST /proposals/{id}/approve` | Approver | Body is `{payload_sha256, note?}` |
| `POST /proposals/{id}/deny` | Approver | Same body |

**Why the server computes the hash:** if the agent sent the hash, a buggy or hostile agent could send a hash that doesn't match the payload. The gateway hashes what it stores, so the stored payload and the stored hash always agree.

**Who is calling** comes from `caller_identity.get_caller()`. It reads the verified auth context (the same contextvars the real platform's middleware fills), **never the request body**. This is the same fail-closed pattern as the real memory gateway's `caller_identity.py`.

### 6.5 Approve: one conditional update: `…/service/approval_gateway/proposal_store.py:71-80`

```sql
UPDATE action_proposals
   SET status='APPROVED', decided_by=:who, decided_at=now(), ...
 WHERE proposal_id = :pid
   AND status = 'PENDING'              -- a decision happens once
   AND payload_sha256 = :sha           -- you approve exactly the bytes you saw
   AND expires_at > now()              -- not stale
   AND approver_group = ANY(:groups)   -- caller has the role (from the token)
   AND requester_id <> :who            -- you cannot approve your own request
RETURNING *
```

In the **same transaction** it writes an `approval_events` row (audit) and an `approval_outbox` row of kind `execute`.

**Why every check is in one statement:** each condition closes one attack. Because they are all in one `WHERE`, there is no window between "checked" and "approved".

| Condition | Attack it stops |
|---|---|
| `status='PENDING'` | Approving twice, or approving after a deny or expiry |
| `payload_sha256 = :sha` | The approver's screen showed an older or different payload; reusing an approval for a new payload |
| `expires_at > now()` | An approval arriving after the deadline, racing the sweeper |
| `approver_group = ANY(:groups)` | A user without the role approving |
| `requester_id <> :who` | Separation of duties. In the demo, sam has the approver role but still cannot approve his own refund |

**Why one generic 409 for every failure (`server.py:102`):** if the API said "wrong hash" or "you lack the role", an attacker could probe it to learn which check to work around. Operators still see the real reason in the log, via `why_rejected()`.

### 6.6 The executor: `…/service/approval_gateway/executor.py`

**How:**
1. **Claim** (`:19`): `UPDATE … SET status='EXECUTING' WHERE status='APPROVED' RETURNING *`. If two executors race, only one gets a row. The other does nothing.
2. **Integrity check** (`:35`): re-hash the stored payload and compare it with the stored hash. If someone changed the payload row after approval, the result is `EXEC_FAILED`.
3. **Handler** (`handlers/refund_handler.py:12-27`), in this order:
   1. **Reconcile:** if a payment with this idempotency key already exists, return it. This covers a crash after paying but before recording the result.
   2. **Re-check the world:** the order must still exist, its `version` must equal the one recorded at proposal time, and the amount must not exceed what is still refundable.
   3. **Pay** with `idempotency_key = proposal_id`.
4. **Finish** (`:44`): `EXECUTING → EXECUTED` or `EXEC_FAILED`, plus an audit row and an outbox `resume` row, in one transaction.
5. **Recover** (`:62`): rows stuck in `EXECUTING` for more than 120s (a crashed executor) are run again. This is safe because step 3.1 finds the earlier payment.

**Why a separate executor instead of letting the agent pay after approval:**
- The model would have to call the tool *again*, and the second call might not match what was approved.
- In the design, only the executor holds the payment credential, so a compromised agent pod cannot move money. **This is not enforced in the demo; see K1 in section 10.**

**Why re-check the order:** approval is *necessary, not sufficient*. During a 24h wait, someone else may have refunded part of the order. The reviewer approved a refund against the order *as it was*, so if the order changed, the system fails safe with `EXEC_FAILED` and tells the customer.

**Why `idempotency_key = proposal_id`:** the most dangerous failure is "paid, then crashed before recording it". A retry with the same key cannot pay twice. The demo's payments table enforces this with the key as primary key and `INSERT … ON CONFLICT DO NOTHING` (`…/demo/sandbox.py:52-66`). Real providers such as Stripe offer the same through an `Idempotency-Key` header.

### 6.7 The sweeper: `…/service/approval_gateway/sweeper.py`

**What:** `UPDATE … SET status='EXPIRED' WHERE status='PENDING' AND expires_at < now() RETURNING *`. For each expired row it writes an audit row and an outbox `resume` row, so the customer is told. It also calls `executor.recover_stuck()`.

**Why "silence means no":** an approval system must never approve by default. Expiry is also a conditional update, so if an approval landed a millisecond earlier the row is no longer `PENDING` and expiry does nothing. If expiry wins, the late approval fails on both `status` and `expires_at`. Exactly one of them wins.

**Why a long window is fine:** waiting costs one database row. No thread, container or concurrency slot is held. The real risk of a long wait is a stale world, which the executor's re-check handles.

### 6.8 The transactional outbox: `…/service/approval_gateway/outbox_relay.py`

**What:** every state change that needs a follow-up writes an `approval_outbox` row **in the same transaction**:

| Change | Outbox kind | Follow-up |
|---|---|---|
| approved | `execute` | Run the executor |
| denied, expired, superseded, executed, exec-failed | `resume` | Continue the conversation |

The relay (started from `server.py:27-34`, which ticks every 0.5s):
- selects due rows with `FOR UPDATE SKIP LOCKED`
- delivers each one
- marks it delivered, or on failure retries later with backoff: `min(2^(attempts+1), 60)` seconds

**Why an outbox instead of calling the agent directly after the commit:** consider "commit `APPROVED`, then POST to the agent". If the process crashes between the two, the approval is stored but nobody acts on it. Consider "POST first, then commit": if the commit fails, the agent was told something that never happened. Writing the intent in the same transaction means the follow-up exists **if and only if** the state change happened. The relay then delivers it at least once.

**Why `SKIP LOCKED`:** with several gateway replicas, each relay takes different rows instead of blocking on, or double-sending, the same row.

**Why `resume` goes to `:8200`, the Service, not a pod:** the relay does not know or care which pod started the conversation. Any live pod can continue it.

### 6.9 The stateless agent: `…/agent/refund_agent/controller.py`, `agent.py`

**How:** every request does **load → build agent → run one turn → save**:
- `chat()`: loads the session by id (or creates one for the caller), checks that the caller owns it (404 if not), builds a fresh `RefundAgent(history=…)`, runs the turn, and saves.
- `resume()` (`:57-78`):
  - `require_service()`: only the gateway's service identity may call it, so a user cannot forge "your refund was approved".
  - If `proposal_id` is already in `session_metadata.handled_proposals`, it returns `duplicate`. The outbox delivers *at least once*, so the receiver must make a repeat harmless (an **idempotent consumer**).
  - Otherwise it runs a turn with the outcome as input, records `resumed_by[proposal_id] = POD_NAME` (which is how the tests *see* which pod resumed), and saves.

**Why stateless:** the real platform's singleton agent keeps history in process memory. That memory is lost when the pod dies, and it is shared between users (the U2 finding). Rebuilding the agent from stored history on every request means "pause" is simply "the turn ended", and "resume" is simply "another request arrived", possibly at another pod.

### 6.10 Session storage with a version check: `…/agent/refund_agent/session_store.py`

**What:** the real memory gateway's upsert rule (only the owner may update), plus **one new condition**:

```sql
ON CONFLICT (session_id) DO UPDATE SET messages = …, version = session_context.version + 1
 WHERE session_context.user_id = EXCLUDED.user_id     -- real repo's ownership rule
   AND session_context.version = :expected            -- NEW: compare-and-swap
```

If no row is updated, it raises `VersionConflict`, and the controller returns **409 "conversation changed; please retry"**.

**Why:** the real `pg_memory_client.py` overwrites the whole `messages` array on conflict (`:134`). If a resume turn and a new customer message are saved at the same moment, one silently erases the other. With a version check, the second writer is refused and retries on fresh state, so nothing is lost. This is **optimistic concurrency control**: no locks are held while the model runs, and conflicts are detected when saving.

The demo also reads from the writer database, not a replica, so a resume always sees the latest version. The real client reads from `read_db`, which may lag.

### 6.11 Database schema: `alembic/versions/`

| Migration | What it creates | Why |
|---|---|---|
| `0000_baseline_session_context.py` | A copy of the real `session_context` table | So the demo starts from the real schema |
| `0001_approval_tables.py` | `action_proposals` (`:17-38`) | Payload, hash, precondition, summary, approver group, status, expiry, decision, result |
| | Unique partial index `proposals_one_open_per_session` on `(session_id) WHERE status IN ('PENDING','APPROVED','EXECUTING')` (`:40`) | A conversation can have at most one open request, so a reviewer never sees two look-alike refunds |
| | `proposals_inbox`, `proposals_expiry` (partial, `WHERE status='PENDING'`) | Fast inbox query and fast sweeper query |
| | `approval_events` (append-only) | Audit: who did what, when, against which hash |
| | `approval_outbox` + `outbox_due` index | The transactional outbox |
| | `session_context.version` (`:70`) | The version check |
| `0002_demo_sandbox.py` | `demo_orders`, `demo_payments` (PK `idempotency_key`) | Simulated order and payment systems |

**Superseding:** when a new request arrives and an old one is still `PENDING`, `create()` marks the old one `SUPERSEDED` (and tells the chat). If an old one is already `APPROVED` or `EXECUTING`, the unique index rejects the insert, and the API returns 409 "a previous action for this conversation is still in progress". An approved refund cannot be cancelled by asking for another one mid-flight.

## 7. Answers to the three E5 questions, mapped to code

| Question | Answer | Code | Test |
|---|---|---|---|
| Pause and resume, maybe on another server | The pause is a row, and the turn ends. Resume is an outbox event sent to the Service; any pod loads the session and continues | `gated_tool.py`, `outbox_relay.py`, `controller.py:57-78`, `session_store.py` | `test_resume_lands_on_the_other_pod_after_the_first_dies` |
| What is stored, and if nobody approves | Proposal, hash, precondition, audit, outbox, versioned session, all in Postgres. Silence becomes `EXPIRED`, and the customer is told; a late approve gets 409 | `0001_approval_tables.py`, `sweeper.py` | `test_nobody_approves_then_expired_and_customer_told` |
| Tied to the exact change | Server-side canonical hash; approve must send it; executor re-hashes; precondition re-checked; one execution via claim plus idempotency key | `APPROVE_SQL`, `executor.py`, `refund_handler.py` | `test_binding.py` (8), `test_exactly_once.py` (2) |

## 8. Races and failures the design handles

| Situation | What happens | Why it is safe |
|---|---|---|
| Two approvers click at the same time | One gets 200, the other 409 | `status='PENDING'` in the `WHERE` |
| Approve races expiry | Exactly one wins | Both are conditional on `PENDING`, and approve also checks `expires_at` |
| Nine executors on one proposal | One payment | Claim `APPROVED→EXECUTING` |
| Crash after paying, before recording | Recovery reruns, finds the payment, records it | `recover_stuck` plus reconcile by idempotency key |
| The pod that started the chat dies | Another pod resumes it | Stateless agent; resume goes to the Service |
| The same resume is delivered twice | One turn | `handled_proposals` |
| Customer message and resume saved together | One gets 409 and retries | Session version check |
| Agent asks for a bigger refund after approval | A new proposal with a new hash; the old hash gets 409 | Hash in `APPROVE_SQL` |
| Order changed during the wait | `EXEC_FAILED`, nothing paid, customer told | Precondition check in the handler |
| Customer approves their own refund | 409 | `requester_id <> :who` |
| A user calls `/resume` | 403 | `require_service()` |

## 9. What is real and what is simulated

- **Real:** the gateway, state machine, executor, sweeper, outbox relay, version check, separate OS processes, PostgreSQL 16, and Alembic migrations. Three model files are copied unchanged from the real repo, and `integration/fit_check.py` checks them against `d94cc2fe`.
- **Simulated:**
  - **The LLM:** `…/agent/refund_agent/scripted_model.py`, regex rules. Safety never depends on it; it even "attacks" by asking for a bigger refund.
  - **The payment and order systems:** `…/demo/sandbox.py`.
  - **JWT verification:** `…/demo/auth_stub.py`, with fixed tokens for sam (support and refund_approver), priya (refund_approver), mallory (support) and the gateway's service identity. It fills the real platform's auth contextvars.
  - **The Kubernetes Service:** `…/demo/proxy.py`, round-robin that skips dead pods.

## 10. Known issues (found by auditing my own code; not fixed)

| # | Issue | Fix |
|---|---|---|
| K1 | All processes share one superuser database login. An agent pod could `UPDATE action_proposals SET status='APPROVED'` directly. The API checks hold; the "agent cannot bypass the gate" property does not. | Separate database roles: the agent may touch only `session_context`; the gateway owns proposals and payments |
| K2 | The relay handles up to 20 rows in one transaction. One malformed row makes every tick fail on the same row, so nothing else executes. | A savepoint per row, plus a dead-letter status after N attempts |
| K3 | `/resume` trusts the outcome in its body. A holder of the service token can make the agent say "refund processed" for a `PENDING` proposal. | The pod re-reads the proposal status from the gateway before running the turn |

Weak spots in the tests are listed in `README.md` under "Tests to read with care".

## 11. Design choices and the alternatives I rejected

| Choice | Alternative | Why not the alternative |
|---|---|---|
| Proposal row and end the turn | Block the tool call until a decision | Holds a thread for hours, the state dies with the pod, and resuming on another server is impossible |
| Executor runs the stored payload | The model calls the tool again after approval | The second call may differ from what was approved, and the agent would need the payment credential |
| Hash in the approve `WHERE` | Approve by `proposal_id` only | A stale screen or a swapped payload would still be approved |
| Postgres as the single source of truth | A message queue for decisions | You would need a queue *and* a database to agree. The outbox gives queue-like delivery from the same transaction |
| Version check on the session | Lock the session while the model runs | Locks held across slow LLM calls block users, and they leak when a pod dies |
| One generic 409 | Specific error messages | Specific errors tell an attacker which check to work around |
| 404 for proposals you may not see | 403 | 403 confirms that the id exists |
