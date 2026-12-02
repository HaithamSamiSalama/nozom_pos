"""Strict floating-point noise normalization for POS closing."""

from decimal import Decimal, InvalidOperation
from math import ulp


PAYMENT_FIELDS = (
    "opening_amount",
    "sales_amount",
    "expected_amount",
    "closing_amount",
    "difference",
)


def normalize_float_noise(raw, *, precision=2):
    if precision not in (2, 3):
        raise ValueError("INVALID_MONETARY_PRECISION")

    if not isinstance(raw, float):
        return raw

    value = Decimal(str(raw))

    if not value.is_finite():
        return raw

    try:
        rounded = value.quantize(
            Decimal("1").scaleb(-precision)
        )
    except InvalidOperation:
        return raw

    tolerance = min(
        Decimal(str(ulp(raw))) * 2,
        Decimal("0.000000001"),
    )

    if abs(value - rounded) <= tolerance:
        return float(rounded)

    return raw


def normalize_payment_rows(rows, *, precision=2):
    """Return new rows without modifying the original accounting data."""

    return [
        {
            **row,
            **{
                key: normalize_float_noise(
                    row[key], precision=precision
                )
                for key in PAYMENT_FIELDS
                if key in row
            },
        }
        for row in rows
    ]


def exact_payment_difference(actual, expected):
    """Calculate differences without binary floating-point subtraction.

    Does not round actual cashier counts or relax financial validation.
    """
    if (
        isinstance(actual, bool)
        or isinstance(expected, bool)
        or actual is None
        or expected is None
    ):
        raise ValueError("INVALID_PAYMENT_AMOUNT")

    actual_decimal = Decimal(str(actual))
    expected_decimal = Decimal(str(expected))

    if (
        not actual_decimal.is_finite()
        or not expected_decimal.is_finite()
    ):
        raise ValueError("NONFINITE_PAYMENT_AMOUNT")

    return float(actual_decimal - expected_decimal)
