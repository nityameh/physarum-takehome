# Same shape as sample-agentic-platform/alembic/env.py: raw-SQL migrations, no ORM metadata.
from alembic import context

from agentic_platform.core.db import engine

with engine.connect() as connection:
    context.configure(connection=connection, target_metadata=None)
    with context.begin_transaction():
        context.run_migrations()
