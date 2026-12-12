"""Q3: the approval is tied to the exact reviewed change and cannot be reused."""
from conftest import wait_for

from agentic_platform.demo import sandbox


def test_wrong_hash_is_rejected_and_row_stays_pending(api):
    _, p = api.request_refund()
    assert api.approve(p["proposal_id"], "0" * 64).status_code == 409
    assert api.proposal(p["proposal_id"])["status"] == "PENDING"


def test_requester_cannot_approve_own_request(api):
    _, p = api.request_refund()                      # requested by sam (who holds refund_approver)
    assert api.approve(p["proposal_id"], p["payload_sha256"], token="tok-sam").status_code == 409


def test_user_without_approver_group_cannot_approve(api):
    _, p = api.request_refund()
    assert api.approve(p["proposal_id"], p["payload_sha256"], token="tok-mallory").status_code == 409


def test_second_decision_is_rejected(api):
    _, p = api.request_refund()
    assert api.approve(p["proposal_id"], p["payload_sha256"]).status_code == 200
    assert api.approve(p["proposal_id"], p["payload_sha256"]).status_code == 409
    assert api.deny(p["proposal_id"], p["payload_sha256"]).status_code == 409


def test_approval_cannot_be_reused_for_a_bigger_refund(api):
    chat, p1 = api.request_refund("1,200")
    assert api.approve(p1["proposal_id"], p1["payload_sha256"]).status_code == 200
    wait_for(lambda: api.proposal(p1["proposal_id"])["status"] == "EXECUTED")
    api.wait_resumed(chat["session_id"], p1["proposal_id"])   # avoid racing the resume turn's save
    # The agent (or an injected prompt) now asks for INR 100,000 in the same conversation.
    _, p2 = api.request_refund("100,000", session_id=chat["session_id"])
    assert p2["proposal_id"] != p1["proposal_id"]
    assert p2["status"] == "PENDING"                 # needs its own decision
    assert api.approve(p2["proposal_id"], p1["payload_sha256"]).status_code == 409   # old sha useless
    assert sandbox.payment_count() == 1


def test_new_request_supersedes_undecided_one(api):
    chat, p1 = api.request_refund("1,200")
    _, p2 = api.request_refund("1,500", session_id=chat["session_id"])
    assert api.proposal(p1["proposal_id"])["status"] == "SUPERSEDED"
    assert api.approve(p1["proposal_id"], p1["payload_sha256"]).status_code == 409
    assert p2["status"] == "PENDING"


def test_denied_request_resumes_conversation_and_pays_nothing(api):
    chat, p = api.request_refund()
    assert api.deny(p["proposal_id"], p["payload_sha256"]).status_code == 200
    wait_for(lambda: "declined" in (api.session(chat["session_id"])["messages"][-1]["text"] or ""))
    assert sandbox.payment_count() == 0


def test_order_changed_after_approval_fails_without_paying(api):
    chat, p = api.request_refund()
    sandbox.change_order("ORD123")                   # someone else refunded part of it
    assert api.approve(p["proposal_id"], p["payload_sha256"]).status_code == 200
    final = wait_for(lambda: api.proposal(p["proposal_id"])["status"] in ("EXEC_FAILED", "EXECUTED")
                     and api.proposal(p["proposal_id"]))
    assert final["status"] == "EXEC_FAILED"
    assert "changed" in final["result"]["error"]
    assert sandbox.payment_count() == 0
