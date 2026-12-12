"""Baseline: the real repo's session_context table.

Mirrors sample-agentic-platform@d94cc2fe alembic/versions/ceb61c324258_create_memory_tables.py
(session_context only). Two local differences: gen_random_uuid() instead of the uuid-ossp
extension, and no pgvector `memory` table (not needed for E5).
In the real repo this revision already exists; only 0001 would be added.

Revision ID: 0000
"""
from alembic import op

revision = "0000"
down_revision = None


def upgrade() -> None:
    op.execute('''
    CREATE TABLE session_context (
        session_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id TEXT,
        agent_id TEXT,
        system_prompt TEXT,
        messages JSONB NOT NULL,
        session_metadata JSONB,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX idx_session_context_user_id ON session_context(user_id);
    CREATE INDEX idx_session_context_created_at ON session_context(created_at);
    ''')


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS session_context;")
