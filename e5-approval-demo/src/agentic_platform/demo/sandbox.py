"""DEMO ONLY: a fake order system and a fake payment provider, both in Postgres.

The payment provider behaves like real ones: a repeated Idempotency-Key returns the
original result instead of paying twice. The row count is how tests prove "exactly once".
"""
from dataclasses import dataclass
from typing import Optional

from sqlalchemy import text

from agentic_platform.core.db import engine


@dataclass
class Order:
    order_id: str
    version: int
    refundable_minor: int
    currency: str


def seed_order(order_id: str, refundable_minor: int, currency: str = "INR") -> None:
    with engine.begin() as tx:
        tx.execute(text("""INSERT INTO demo_orders (order_id, refundable_minor, currency)
                           VALUES (:o, :r, :c)
                           ON CONFLICT (order_id) DO UPDATE SET refundable_minor=:r, version=1"""),
                   {"o": order_id, "r": refundable_minor, "c": currency})


def get_order(order_id: str) -> Optional[Order]:
    with engine.connect() as c:
        row = c.execute(text("SELECT * FROM demo_orders WHERE order_id=:o"),
                        {"o": order_id}).mappings().first()
    return Order(**row) if row else None


def change_order(order_id: str) -> None:
    """Simulate the order changing elsewhere (e.g. a partial refund by another team)."""
    with engine.begin() as tx:
        tx.execute(text("""UPDATE demo_orders SET version = version + 1,
                           refundable_minor = refundable_minor / 2 WHERE order_id=:o"""),
                   {"o": order_id})


def find_payment(idempotency_key: str) -> Optional[dict]:
    with engine.connect() as c:
        row = c.execute(text("SELECT * FROM demo_payments WHERE idempotency_key=:k"),
                        {"k": idempotency_key}).mappings().first()
    return _payment(row) if row else None


def refund(*, idempotency_key: str, order_id: str, amount_minor: int, currency: str,
           **_ignored) -> dict:
    with engine.begin() as tx:
        inserted = tx.execute(text("""
            INSERT INTO demo_payments (idempotency_key, refund_id, order_id, amount_minor, currency)
            VALUES (:k, 'rf_' || substr(md5(CAST(:k AS text)), 1, 10), :o, :a, :c)
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING *"""), {"k": idempotency_key, "o": order_id, "a": amount_minor,
                              "c": currency}).mappings().first()
        if inserted is None:                       # same key again: return the original result
            row = tx.execute(text("SELECT * FROM demo_payments WHERE idempotency_key=:k"),
                             {"k": idempotency_key}).mappings().first()
            return _payment(row)
        tx.execute(text("""UPDATE demo_orders SET refundable_minor = refundable_minor - :a,
                           version = version + 1 WHERE order_id=:o"""),
                   {"a": amount_minor, "o": order_id})
        return _payment(inserted)


def payment_count() -> int:
    with engine.connect() as c:
        return c.execute(text("SELECT count(*) FROM demo_payments")).scalar_one()


def _payment(row) -> dict:
    return {"refund_id": row["refund_id"], "order_id": row["order_id"],
            "amount_minor": row["amount_minor"], "currency": row["currency"],
            "status": "succeeded"}
