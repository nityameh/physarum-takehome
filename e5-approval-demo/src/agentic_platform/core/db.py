"""Database engine.

Simplified stand-in for sample-agentic-platform's core/db/postgres.py, which builds a
writer and a reader engine. The demo uses the writer for everything: resume must read
its own writes, and a replica reader could lag (see update2_E5.md, A2.1).
"""
import os

from sqlalchemy import create_engine

DATABASE_URL = os.environ.get(
    "DATABASE_URL", "postgresql+psycopg://demo@localhost:5433/e5demo"
)

engine = create_engine(DATABASE_URL, pool_pre_ping=True, pool_size=10, max_overflow=10)
