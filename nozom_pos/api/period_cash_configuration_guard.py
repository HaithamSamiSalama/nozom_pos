"""Protect POS cash drawer configuration without accounting mutations."""


MULTIPLE_CASH_MESSAGE = (
    "Configure only one Cash payment mode per POS Profile. "
    "Multiple cash drawer payment modes are not supported."
)

ACTIVE_PERIOD_MESSAGE = (
    "Cash payment configuration cannot be changed while "
    "an affected POS period is open. Close the period first."
)


def cash_modes(modes, get_type):
    return {
        mode for mode in modes
        if mode and get_type(mode) == "Cash"
    }


def validate_cash_modes(modes):
    if len(set(modes)) > 1:
        raise ValueError(MULTIPLE_CASH_MESSAGE)


def validate_active_change(before, after, active):
    if active and set(before) != set(after):
        raise ValueError(ACTIVE_PERIOD_MESSAGE)


def _profile_modes(doc):
    return {
        row.mode_of_payment
        for row in doc.get("payments") or []
        if row.mode_of_payment
    }


def _payment_type(mode):
    import frappe
    return frappe.db.get_value(
        "Mode of Payment", mode, "type"
    )


def _openings(profile=None):
    import frappe

    filters = {
        "docstatus": 1,
        "status": "Open",
    }

    if profile:
        filters["pos_profile"] = profile

    return frappe.get_all(
        "POS Opening Entry",
        filters=filters,
        fields=["name", "pos_profile"],
    )


def _throw(message):
    import frappe
    frappe.throw(
        frappe._(message),
        title=frappe._("Cash Drawer Configuration"),
    )


def validate_pos_profile_cash_configuration(doc, method=None):
    modes = _profile_modes(doc)
    current = cash_modes(modes, _payment_type)

    previous_doc = doc.get_doc_before_save()

    try:
        if previous_doc:
            previous_modes = _profile_modes(previous_doc)

            previous = cash_modes(
                previous_modes, _payment_type
            )

            if previous_modes != modes:
                validate_active_change(
                    previous,
                    current,
                    bool(_openings(doc.name)),
                )

        validate_cash_modes(current)

    except ValueError as exc:
        _throw(str(exc))


def validate_mode_of_payment_cash_configuration(doc, method=None):
    import frappe

    previous = doc.get_doc_before_save()

    if not previous:
        return

    was_cash = previous.type == "Cash"
    will_be_cash = doc.type == "Cash"

    if was_cash == will_be_cash:
        return

    references = frappe.get_all(
        "POS Payment Method",
        filters={
            "mode_of_payment": doc.name,
            "parenttype": "POS Profile",
        },
        pluck="parent",
    )

    profiles = set(references)

    # Check both current profile references and existing
    # opening balance rows, including removed profile modes.
    for opening in _openings():
        if opening.pos_profile in profiles:
            _throw(ACTIVE_PERIOD_MESSAGE)

        opening_doc = frappe.get_doc(
            "POS Opening Entry", opening.name
        )

        if any(
            row.mode_of_payment == doc.name
            for row in opening_doc.balance_details or []
        ):
            _throw(ACTIVE_PERIOD_MESSAGE)

    if will_be_cash:
        for profile_name in profiles:
            profile = frappe.get_doc(
                "POS Profile", profile_name
            )

            modes = _profile_modes(profile)

            proposed = cash_modes(
                modes,
                lambda mode: (
                    doc.type
                    if mode == doc.name
                    else _payment_type(mode)
                ),
            )

            try:
                validate_cash_modes(proposed)
            except ValueError as exc:
                _throw(str(exc))


def validate_native_pos_opening(doc, method=None):
    import frappe

    profile = frappe.get_doc(
        "POS Profile", doc.pos_profile
    )

    modes = _profile_modes(profile)

    modes.update(
        row.mode_of_payment
        for row in doc.balance_details or []
        if row.mode_of_payment
    )

    try:
        validate_cash_modes(
            cash_modes(modes, _payment_type)
        )
    except ValueError as exc:
        _throw(str(exc))
