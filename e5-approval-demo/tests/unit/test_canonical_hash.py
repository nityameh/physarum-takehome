import pytest
from pydantic import ValidationError

from agentic_platform.core.approval.policy import summarize_refund
from agentic_platform.core.models.approval_models import RefundPayload, canonical_sha256

P = {"order_id": "ORD123", "amount_minor": 120000, "currency": "INR",
     "payee_account_id": "acct_789", "reason_code": "damaged"}


def test_hash_ignores_key_order():
    assert canonical_sha256(P) == canonical_sha256(dict(reversed(list(P.items()))))


def test_hash_changes_when_any_field_changes():
    assert canonical_sha256(P) != canonical_sha256({**P, "amount_minor": 120001})


def test_hash_is_stable_known_digest():
    # Pinned so a change to canonicalisation (which would orphan stored hashes) fails loudly.
    assert canonical_sha256(P) == "f3c9c9cd991fef622ec29d8d1e5b04bbc375ece3a2277b5fc97df61d511f3507"
    assert canonical_sha256({"a": 1, "b": "₹"}) == canonical_sha256({"b": "₹", "a": 1})


def test_float_amount_rejected():
    with pytest.raises(ValidationError):
        RefundPayload(**{**P, "amount_minor": 1200.5})


def test_non_positive_amount_rejected():
    with pytest.raises(ValidationError):
        RefundPayload(**{**P, "amount_minor": 0})


def test_summary_is_generated_from_payload():
    assert summarize_refund(P) == ("Refund INR 1,200.00 on order ORD123 to account acct_789 "
                                   "(reason: damaged)")
