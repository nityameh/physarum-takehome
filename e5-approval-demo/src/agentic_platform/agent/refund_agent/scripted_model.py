"""DEMO ONLY: replaces the LLM with deterministic rules.

It emits the same kind of decisions a model would (call a tool, or say something), so the
demo needs no Bedrock/LiteLLM keys and is repeatable. Nothing here enforces safety: the
gate lives in the tool and the gateway, so even a script line that "attacks" (re-requesting
a bigger refund after approval) cannot bypass it.
"""
import re
from dataclasses import dataclass
from decimal import Decimal
from typing import Union


@dataclass
class CallTool:
    name: str
    arguments: dict


@dataclass
class Say:
    text: str


REFUND = re.compile(r"refund (?:INR|Rs\.?)?\s*([\d,]+(?:\.\d{1,2})?) for order (\w+)", re.I)
OUTCOME = re.compile(r"\[approval system\] proposal (\S+) outcome=(\w+)")


def decide(user_text: str) -> Union[CallTool, Say]:
    m = REFUND.search(user_text)
    if m:
        minor = int(Decimal(m[1].replace(",", "")) * 100)
        return CallTool("issue_refund", {"order_id": m[2], "amount_minor": minor, "currency": "INR",
                                         "payee_account_id": "acct_789", "reason_code": "damaged"})
    m = OUTCOME.search(user_text)
    if m:
        return Say({
            "EXECUTED": "Good news: your refund has been approved and processed.",
            "EXPIRED": "Your refund was not approved in time, so nothing was charged back. I've escalated it to the support team.",
            "DENIED": "Your refund request was reviewed and declined. Nothing was refunded.",
            "EXEC_FAILED": "The refund was approved but could not be completed because the order changed. Nothing was refunded; please check the latest order details.",
            "SUPERSEDED": "Your earlier refund request was replaced by your newer one.",
        }.get(m[2], f"Update on your request: {m[2]}."))
    return Say("I can help with refunds. Try: 'refund INR 1,200 for order ORD123'.")


def after_tool(result: dict) -> str:
    if result.get("status") == "pending_approval":
        return (f"I've requested: {result['summary']}. It needs approval from our team before "
                f"any money moves (request {result['proposal_id'][:8]}). I'll update you here.")
    return f"I couldn't request that refund: {result.get('reason', 'unknown error')}."
