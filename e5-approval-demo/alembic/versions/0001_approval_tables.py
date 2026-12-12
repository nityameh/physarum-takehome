"""E5: human-approval tables + optimistic versioning for session_context.

This is the migration proposed for the real repo. There it would have
down_revision = "ceb61c324258" (the existing memory-tables migration).

Revision ID: 0001
Revises: 0000
"""
from alembic import op

revision = "0001"
down_revision = "0000"


def upgrade() -> None:
    op.execute('''
    CREATE TABLE action_proposals (
        proposal_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id      UUID NOT NULL,
        requester_id    TEXT NOT NULL,
        agent_id        TEXT NOT NULL,
        action_type     TEXT NOT NULL,
        payload         JSONB NOT NULL,
        payload_sha256  CHAR(64) NOT NULL,
        precondition    JSONB NOT NULL,
        summary         TEXT NOT NULL,
        approver_group  TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'PENDING',
        expires_at      TIMESTAMPTZ NOT NULL,
        decided_by      TEXT,
        decided_at      TIMESTAMPTZ,
        decision_note   TEXT,
        result          JSONB,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT proposal_status_ck CHECK (status IN ('PENDING','APPROVED','DENIED','EXPIRED',
            'SUPERSEDED','EXECUTING','EXECUTED','EXEC_FAILED'))
    );
    -- At most one open proposal per session, so a reviewer never sees two look-alike requests.
    CREATE UNIQUE INDEX proposals_one_open_per_session
        ON action_proposals (session_id) WHERE status IN ('PENDING','APPROVED','EXECUTING');
    CREATE INDEX proposals_inbox  ON action_proposals (approver_group, status, created_at);
    CREATE INDEX proposals_expiry ON action_proposals (expires_at) WHERE status = 'PENDING';

    -- Append-only audit trail: who did what, when, against which hash.
    CREATE TABLE approval_events (
        event_id       BIGSERIAL PRIMARY KEY,
        proposal_id    UUID NOT NULL REFERENCES action_proposals(proposal_id),
        event_type     TEXT NOT NULL,
        actor          TEXT NOT NULL,
        payload_sha256 CHAR(64) NOT NULL,
        detail         JSONB,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Transactional outbox: written in the SAME transaction as the status change.
    CREATE TABLE approval_outbox (
        outbox_id    BIGSERIAL PRIMARY KEY,
        proposal_id  UUID NOT NULL,
        kind         TEXT NOT NULL CHECK (kind IN ('execute','resume')),
        body         JSONB NOT NULL,
        attempts     INT NOT NULL DEFAULT 0,
        next_try_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        delivered_at TIMESTAMPTZ
    );
    CREATE INDEX outbox_due ON approval_outbox (next_try_at) WHERE delivered_at IS NULL;

    -- Optimistic concurrency for conversation state (fixes last-writer-wins in
    -- service/memory_gateway/client/memory/pg_memory_client.py:134-147).
    ALTER TABLE session_context ADD COLUMN version BIGINT NOT NULL DEFAULT 0;
    ''')


def downgrade() -> None:
    op.execute('''
    ALTER TABLE session_context DROP COLUMN IF EXISTS version;
    DROP TABLE IF EXISTS approval_outbox;
    DROP TABLE IF EXISTS approval_events;
    DROP TABLE IF EXISTS action_proposals;
    ''')
