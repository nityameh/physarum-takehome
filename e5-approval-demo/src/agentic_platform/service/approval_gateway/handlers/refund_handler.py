"""The ONLY code allowed to move money. In the real repo the payment credential is mounted
into the approval-gateway pod only (k8s/helm/values/applications/approval-gateway-values.yaml),
never into agent pods, so a prompt-injected agent cannot call the payment API at all.
"""
from agentic_platform.demo import sandbox  # stands in for orders_api / payments_api clients


class PreconditionFailed(Exception):
    pass


def run(payload: dict, precondition: dict, idempotency_key: str) -> dict:
    # 1. Reconcile first: if a previous attempt already paid (crash after the call),
    #    return that result instead of re-validating against the now-changed order.
    existing = sandbox.find_payment(idempotency_key)
    if existing:
        return {**existing, "reconciled": True}
    # 2. Re-check the world: approval is necessary, not sufficient.
    order = sandbox.get_order(payload["order_id"])
    if order is None:
        raise PreconditionFailed("order no longer exists")
    if order.version != precondition["order_version"]:
        raise PreconditionFailed("order changed since it was reviewed")
    if payload["amount_minor"] > order.refundable_minor:
        raise PreconditionFailed("amount exceeds what is still refundable")
    # 3. Pay, with the proposal id as the idempotency key.
    return sandbox.refund(idempotency_key=idempotency_key, **payload)
