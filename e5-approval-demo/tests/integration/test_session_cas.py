"""Conversation state: two writers with the same version cannot both win (no lost updates)."""
import pytest

from agentic_platform.agent.refund_agent import session_store
from agentic_platform.core.models.memory_models import Message, SessionContext


def test_second_writer_with_stale_version_conflicts(stack):
    ctx = SessionContext(user_id="sam", agent_id="refund-agent", session_metadata={})
    session_store.save(ctx, expected_version=0)                       # v1
    loaded, v = session_store.load(ctx.session_id)
    a = loaded.model_copy(update={"messages": [Message(role="user", text="from resume")]})
    b = loaded.model_copy(update={"messages": [Message(role="user", text="from new chat")]})
    session_store.save(a, expected_version=v)                         # wins -> v2
    with pytest.raises(session_store.VersionConflict):
        session_store.save(b, expected_version=v)                     # stale -> rejected
    final, v2 = session_store.load(ctx.session_id)
    assert v2 == 2 and final.messages[0].text == "from resume"


def test_other_user_cannot_overwrite_session(stack):
    ctx = SessionContext(user_id="sam", agent_id="refund-agent", session_metadata={})
    session_store.save(ctx, expected_version=0)
    hijack = ctx.model_copy(update={"user_id": "mallory"})
    with pytest.raises(session_store.VersionConflict):
        session_store.save(hijack, expected_version=1)
