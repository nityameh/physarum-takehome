"""DEMO ONLY: sandbox order system and payment provider.

Not part of the proposed real-repo change. Stored in Postgres (not in memory) so that
call counts are shared across processes and threads, which is what lets tests prove
"exactly one refund".

Revision ID: 0002
Revises: 0001
"""
from alembic import op

revision = "0002"
down_revision = "0001"


def upgrade() -> None:
    op.execute('''
    CREATE TABLE demo_orders (
        order_id          TEXT PRIMARY KEY,
        version           INT NOT NULL DEFAULT 1,
        refundable_minor  BIGINT NOT NULL,
        currency          TEXT NOT NULL
    );
    -- Provider-side idempotency: the key is the primary key, like real payment APIs.
    CREATE TABLE demo_payments (
        idempotency_key   TEXT PRIMARY KEY,
        refund_id         TEXT NOT NULL,
        order_id          TEXT NOT NULL,
        amount_minor      BIGINT NOT NULL,
        currency          TEXT NOT NULL,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ''')


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS demo_payments; DROP TABLE IF EXISTS demo_orders;")
