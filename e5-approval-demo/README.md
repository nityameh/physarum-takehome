# e5-approval-demo

**Human approval before a risky agent action**, built as an extension to
[`sample-agentic-platform@d94cc2fe`](https://github.com/aws-samples/sample-agentic-platform/tree/d94cc2fe58f530e47a1c51e032fa30f269690198).
Running example: a refund agent that must not call the payment API until a person approves.

## What it proves

| E5 question | How the demo shows it | Test |
|---|---|---|
| Pause and resume, **on another server** | The pod that paused the chat is killed; after approval a different pod continues it | `test_resume_lands_on_the_other_pod_after_the_first_dies` |
| What is stored, and **if nobody approves** | Postgres holds the conversation, proposal, audit and outbox. Expired proposals resume the chat with an honest message; late approvals get 409. | `test_nobody_approves_then_expired_and_customer_told` |
| Approval **tied to the exact change** | Approve must send the payload hash. Wrong hash, self-approval, wrong role, reuse for a bigger amount, and a changed order are all rejected. | `tests/integration/test_binding.py` |
| Runs **exactly once** | 9 concurrent executors, and crash-after-payment recovery: 1 payment | `tests/integration/test_exactly_once.py` |

## Architecture

```
 sam ──/chat──► agent-svc :8200 (round-robin) ──► pod-a :8201 | pod-b :8202     (stateless)
                                                       │ issue_refund → POST /proposals
                                                       ▼
 priya ─approve {sha}─► approval-gateway :8100 ── Postgres: action_proposals, approval_events,
                          │ executor (idempotency key =      approval_outbox, session_context(+version)
                          │ proposal_id; in the DESIGN the only holder of the payment credential,
                          │ but NOT enforced in this demo: see Known issues K1)
                          └ outbox relay ──POST /resume──► agent-svc ──► any live pod
```

Key rules:
- Pausing is a row, not a waiting thread.
- Every transition is `UPDATE … WHERE status=<expected> RETURNING`.
- Audit and outbox rows are written in the same transaction as the transition.
- The hash is computed on the server from canonical JSON.
- Silence means "no".

## Run it

Needs Python 3.11+ and PostgreSQL 16 binaries on PATH (or Docker).

```bash
python -m venv .venv && .venv/Scripts/pip install -r requirements.txt   # Windows path; use .venv/bin on macOS/Linux
python scripts/db.py up            # private cluster in ./.pgdata on :5433 (never touches other servers)
python scripts/demo.py             # narrated 9-step scenario
python -m pytest -q                # 22 tests
python integration/fit_check.py    # copied models == real repo @ d94cc2fe
python scripts/db.py down
```

With Docker instead (**not run during development**: the Docker daemon was unavailable):
`docker compose up -d postgres` (the same `pgvector/pgvector:pg16` image as the real repo), then
`python scripts/db.py migrate` with `DATABASE_URL=postgresql+psycopg://demo:demo@localhost:5433/e5demo`.
All results in this README came from a local PostgreSQL 16 cluster started by `scripts/db.py`.

## What is real vs simulated

- **Real:** the gateway, its state machine, executor, sweeper, outbox relay, session compare-and-swap, separate OS processes, and Postgres.
- **Simulated:**
  - **The LLM:** `scripted_model.py`. Safety does not depend on the model.
  - **The payment and order systems:** `demo/sandbox.py`.
  - **JWT verification:** `demo/auth_stub.py` fills the real auth context.
  - **The Kubernetes Service:** `demo/proxy.py`.

See **[FIT.md](FIT.md)** for the file-by-file mapping to the real repo.

## Known issues (found by my own adversarial audit, not fixed)

| # | Issue | Evidence | Fix |
|---|---|---|---|
| K1 | **The credential boundary is not enforced.** All processes share one superuser DB login (`scripts/db.py` runs `initdb -U demo`; `scripts/stack.py` gives pods no separate credentials). An agent pod could set `status='APPROVED'` or insert a payment directly. The API-level checks hold; the "agent cannot bypass the gate" property does not. | Probe: direct SQL with the pods' connection string → `APPROVED` with no human | Separate DB roles (agent: `session_context` only; gateway: proposals and payments) and a per-process `DATABASE_URL`, plus a test that the agent role cannot update `action_proposals` |
| K2 | **One bad outbox row stops all execution.** `outbox_relay.tick()` handles 20 rows in one transaction; one exception rolls back the batch and the same row is picked first on the next tick. | Probe: malformed row → a valid approved proposal stays `APPROVED`; gateway log repeats `KeyError: 'proposal_id'` | Process each row in its own savepoint, back off on failure, park as dead after N attempts |
| K3 | **`/resume` trusts the outcome in its body.** Users get 403, but any holder of the service token can make the agent say "refund processed" for a proposal that is still `PENDING`. | Probe: forged `EXECUTED` → agent reply "approved and processed", proposal `PENDING`, 0 payments | The pod re-reads the proposal status from the gateway before running the turn |

**Tests to read with care:**
- `test_duplicate_resume_delivery_runs_one_turn` posts a made-up `DENIED` outcome, so it relies on K3.
- `test_concurrent_executors_pay_once` asserts `winners <= 1`, which also allows zero winners. A stricter run with no background executor gave exactly 1 winner and 1 payment.
- The crash and expiry tests inject state with SQL. The configured 24h TTL was checked separately: 86400s.
- Unit tests share the `clean_db` fixture, so they need Postgres.
- Outbox retry with backoff is **not verified**.
- `test_approval_cannot_be_reused_for_a_bigger_refund` was **flaky** (about 1 run in 3 failed with a 409 on `/chat`). The test chatted again while the resume turn was still saving the session, and the version check correctly refused it. The test now waits for the resume (`Api.wait_resumed`). After the fix: 5 full runs, 22/22 each time.

## Not production yet
- Real JWT verification, which the real repo already has.
- A real LLM, plus an output check so the agent never claims "refunded" while a proposal is open.
- Approver notifications (Slack or email) linking to a UI that renders the stored payload.
- Payment providers without idempotency keys need a "sent" marker plus reconciliation.
- With `ENVIRONMENT=agentcore` the real middleware skips auth (`core/middleware/configure_middleware.py`). The gateway must refuse to start in that mode without a verified identity source.
