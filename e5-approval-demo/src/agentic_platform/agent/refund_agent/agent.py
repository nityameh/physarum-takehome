"""Refund agent, built PER REQUEST from stored history.

Real-repo counterpart: agent/agentic_chat/agent/agentic_chat_agent.py, where a Strands
Agent(model, tools=[calculator]) would be built with messages=history and the gated tool.
Here the scripted model stands in for the LLM; the message types are the real repo's.
"""
import uuid

from agentic_platform.agent.refund_agent import scripted_model
from agentic_platform.core.models.memory_models import Message, SessionContext, ToolCall, ToolResult
from agentic_platform.tool.refund.refund_tool import make_refund_tool

AGENT_ID = "refund-agent"


class RefundAgent:
    def __init__(self, history: list[Message], session_id: str):
        self.messages = list(history)
        self.tools = {"issue_refund": make_refund_tool(session_id, AGENT_ID)}

    def run_turn(self, text: str) -> str:
        self.messages.append(Message(role="user", text=text))
        decision = scripted_model.decide(text)
        if isinstance(decision, scripted_model.CallTool):
            call_id = f"tooluse_{uuid.uuid4().hex[:12]}"
            result = self.tools[decision.name](**decision.arguments)
            reply = scripted_model.after_tool(result)
            self.messages.append(Message(
                role="assistant", text=reply,
                tool_calls=[ToolCall(name=decision.name, arguments=decision.arguments, id=call_id)],
                tool_results=[ToolResult(id=call_id, content=ToolResult.to_content(result))]))
        else:
            reply = decision.text
            self.messages.append(Message(role="assistant", text=reply))
        return reply

    def to_session(self, session: SessionContext) -> SessionContext:
        return session.model_copy(update={"messages": self.messages})
