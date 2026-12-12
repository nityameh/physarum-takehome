"""issue_refund: the risky tool. Real-repo target: src/agentic_platform/tool/refund/refund_tool.py.
In the real repo this function would carry Strands' @tool decorator and be registered next to
`calculator` in agent/agentic_chat/agent/agentic_chat_agent.py:43-46."""
from agentic_platform.core.approval.gated_tool import propose


def make_refund_tool(session_id: str, agent_id: str):
    def issue_refund(order_id: str, amount_minor: int, currency: str,
                     payee_account_id: str, reason_code: str) -> dict:
        """Request a refund. A human must approve it before any money moves."""
        return propose("refund.issue", {
            "order_id": order_id, "amount_minor": amount_minor, "currency": currency,
            "payee_account_id": payee_account_id, "reason_code": reason_code,
        }, session_id, agent_id)
    return issue_refund
