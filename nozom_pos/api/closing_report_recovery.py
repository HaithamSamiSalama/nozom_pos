"""Read-only reconstruction of historical POS closing reports."""

from decimal import Decimal, ROUND_HALF_UP
import frappe

ZERO = Decimal("0.00")


def money(value):
    if value is None:
        raise ValueError("MISSING_AMOUNT")

    result = Decimal(str(value))

    if not result.is_finite():
        raise ValueError("INVALID_AMOUNT")

    return result.quantize(
        Decimal("0.01"),
        rounding=ROUND_HALF_UP,
    )


def recover_report(doc, report):
    """Recover verified historical data without financial writes."""

    if doc.docstatus != 1 or doc.status != "Submitted":
        return None

    doc.check_permission("read")

    try:
        return _recover(doc, report)

    except (
        frappe.PermissionError,
        frappe.DoesNotExistError,
        ValueError,
        ArithmeticError,
        TypeError,
        KeyError,
    ):
        return None


def _recover(doc, report):
    sales = dict(
        count=0,
        gross=ZERO,
        discount=ZERO,
        net=ZERO,
        taxes=ZERO,
        total=ZERO,
    )

    returns = dict(sales)
    receipts = {}
    refunds = {}
    seen = set()

    for table, doctype, link in (
        ("pos_invoices", "POS Invoice", "pos_invoice"),
        ("sales_invoices", "Sales Invoice", "sales_invoice"),
    ):
        for row in doc.get(table) or []:
            name = row.get(link)

            if not name or (doctype, name) in seen:
                return None

            seen.add((doctype, name))

            inv = frappe.get_doc(doctype, name)
            inv.check_permission("read")

            if inv.docstatus != 1 or inv.company != doc.company:
                return None

            is_return = bool(int(inv.is_return or 0))

            if is_return != bool(int(row.get("is_return") or 0)):
                return None

            if money(inv.grand_total) != money(row.get("grand_total")):
                return None

            values = {
                "gross": money(inv.grand_total),
                "discount": money(inv.discount_amount),
                "net": money(inv.net_total),
                "taxes": money(inv.total_taxes_and_charges),
                "total": money(inv.grand_total),
            }

            if is_return and values["total"] > ZERO:
                return None

            if not is_return and values["total"] < ZERO:
                return None

            detail = returns if is_return else sales
            detail["count"] += 1

            for key, value in values.items():
                detail[key] += value

            for payment in inv.get("payments") or []:
                mode = payment.mode_of_payment
                amount = money(payment.amount)

                if not mode:
                    return None

                if is_return:
                    if amount > ZERO:
                        return None

                    refunds[mode] = refunds.get(mode, ZERO) - amount

                else:
                    if amount < ZERO:
                        return None

                    receipts[mode] = receipts.get(mode, ZERO) + amount

    # Verify against the original saved closing totals.

    if sales["total"] + returns["total"] != money(doc.grand_total):
        return None

    if sales["net"] + returns["net"] != money(doc.net_total):
        return None

    if (
        sales["taxes"] + returns["taxes"]
        != money(doc.total_taxes_and_charges)
    ):
        return None

    # Verified previous-period collections.

    previous = {}
    prior_available = False

    if frappe.db.exists("DocType", "NOZOM POS Collection"):
        from nozom_pos.api.period_collection_reconciliation import (
            inspect_opening_collections,
        )

        try:
            evidence = inspect_opening_collections(
                doc.pos_opening_entry
            )

            if evidence.get("ready_for_closing") is True:
                previous = {
                    mode: money(value)
                    for mode, value in (
                        evidence.get("previous_period_by_mode") or {}
                    ).items()
                }

                prior_available = (
                    sum(previous.values(), ZERO)
                    == money(evidence["previous_period_total"])
                )

        except (
            frappe.PermissionError,
            frappe.DoesNotExistError,
            ValueError,
            ArithmeticError,
        ):
            prior_available = False

    # Match reconstructed payment flows against saved balances.

    native = {}

    for row in doc.payment_reconciliation or []:
        mode = row.mode_of_payment

        if not mode or mode in native:
            return None

        native[mode] = row

    used_modes = set(receipts) | set(refunds) | set(previous)

    split_available = (
        prior_available
        and used_modes.issubset(native)
    )

    if split_available:
        for mode, row in native.items():
            expected = (
                money(row.opening_amount)
                + receipts.get(mode, ZERO)
                - refunds.get(mode, ZERO)
                + previous.get(mode, ZERO)
            )

            if expected != money(row.expected_amount):
                split_available = False
                break

    def detail_dict(values, absolute=False):
        return {
            key: (
                int(value)
                if key == "count"
                else float(abs(value) if absolute else value)
            )
            for key, value in values.items()
        }

    cash = dict(report.get("cash") or {})

    if split_available:
        cash["cash_revenue"] = float(
            money(cash["expected_cash"])
            - money(cash["opening_cash"])
        )

    modes = sorted(native)

    return {
        "version": 1,
        "source": "historical_reconstruction",
        "currency": report.get("currency"),

        "sales": {
            "sales_detail": detail_dict(sales),
            "returns_detail": detail_dict(returns, absolute=True),
            "grand_total": float(money(doc.grand_total)),
        },

        "payment_display_breakdown": {
            "available": split_available,

            "rows": [
                {
                    "mode_of_payment": mode,
                    "sales_receipts": float(receipts.get(mode, ZERO)),
                    "refund_amount": float(refunds.get(mode, ZERO)),
                }
                for mode in modes
            ] if split_available else [],

            "sales_total": (
                float(sum(receipts.values(), ZERO))
                if split_available else None
            ),

            "refund_total": (
                float(sum(refunds.values(), ZERO))
                if split_available else None
            ),
        },

        "prior_period_cashflow": {
            "ready_for_closing_reconciliation": split_available,

            "prior_period_collections": (
                float(sum(previous.values(), ZERO))
                if split_available else None
            ),

            "by_mode": [
                {
                    "mode_of_payment": mode,
                    "prior_period_collections": float(
                        previous.get(mode, ZERO)
                    ),
                }
                for mode in modes
            ] if split_available else [],
        },

        "cash": cash,
    }
