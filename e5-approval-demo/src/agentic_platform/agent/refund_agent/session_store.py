"""Conversation persistence with optimistic versioning.

Real-repo counterpart: service/memory_gateway/client/memory/pg_memory_client.py.
- The ownership guard (only the owner may update) is the real repo's (:146; it raises PermissionError at :150-153, this demo raises VersionConflict).
- NEW: `version = :expected` on conflict. Today the real upsert overwrites the whole
  messages array (:134-147), so a resume and a new user message racing lose one update.
- Reads use the writer engine so a resume sees its own writes (the real client reads from
  read_db, which may be a lagging replica).
"""
import json
from typing import Optional

from sqlalchemy import text

from agentic_platform.core.db import engine
from agentic_platform.core.models.memory_models import SessionContext


class VersionConflict(Exception):
    pass


def load(session_id: str) -> Optional[tuple[SessionContext, int]]:
    with engine.connect() as c:
        row = c.execute(text("SELECT * FROM session_context WHERE session_id = CAST(:s AS uuid)"),
                        {"s": session_id}).mappings().first()
    if row is None:
        return None
    ctx = SessionContext(session_id=str(row["session_id"]), user_id=row["user_id"],
                         agent_id=row["agent_id"], messages=row["messages"],
                         system_prompt=row["system_prompt"],
                         session_metadata=row["session_metadata"] or {})
    return ctx, row["version"]


SAVE_SQL = text("""
INSERT INTO session_context (session_id, user_id, agent_id, system_prompt, messages,
                             session_metadata, version)
VALUES (CAST(:sid AS uuid), :uid, :aid, :sp, CAST(:msgs AS jsonb), CAST(:meta AS jsonb), 1)
ON CONFLICT (session_id) DO UPDATE
   SET messages = EXCLUDED.messages, session_metadata = EXCLUDED.session_metadata,
       version = session_context.version + 1, updated_at = now()
 WHERE session_context.user_id = EXCLUDED.user_id      -- real repo's ownership rule
   AND session_context.version = :expected             -- NEW: compare-and-swap
""")


def save(ctx: SessionContext, expected_version: int) -> None:
    data = json.loads(ctx.model_dump_json())
    with engine.begin() as tx:
        result = tx.execute(SAVE_SQL, {
            "sid": ctx.session_id, "uid": ctx.user_id, "aid": ctx.agent_id,
            "sp": ctx.system_prompt, "msgs": json.dumps(data["messages"]),
            "meta": json.dumps(data.get("session_metadata") or {}), "expected": expected_version})
        if result.rowcount == 0:
            raise VersionConflict(f"session {ctx.session_id} changed (expected v{expected_version})")
