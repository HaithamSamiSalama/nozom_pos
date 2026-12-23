app_name = "nozom_pos"
app_title = "NOZOM POS"
app_publisher = "Haitham Salama"
app_description = "Haitham POS for ERPNEXT"
app_email = "admin@milenyum.ae"
app_license = "mit"
app_logo_url = "/assets/nozom_pos/images/nozom-pos.svg"


# POS Assets — brand lock must load on Desk (Desktop Icon) and POS
app_include_js = [
    "/assets/nozom_pos/js/brand.js",
    "/assets/nozom_pos/js/app_information.js?v=stage87",
]

app_include_css = [
    "nozom_pos.bundle.css",
    "/assets/nozom_pos/css/nozom_customer_dialog.css",
]

page_js = {
    "point-of-sale": "public/js/point_of_sale.js"
}

doctype_js = {
    "POS Profile": "public/js/pos_profile.js"
}

override_doctype_class = {
    "Sales Invoice": "nozom_pos.overrides.sales_invoice.SalesInvoice",
    "POS Invoice": "nozom_pos.overrides.sales_invoice.POSInvoice",
    "POS Invoice Merge Log": "nozom_pos.overrides.pos_invoice_merge_log.POSInvoiceMergeLog",
    "POS Closing Entry": "nozom_pos.overrides.pos_closing_entry.POSClosingEntry",
}

# Commerce Stage 02: closing invoice fetch uses profile/opening resolver.
override_whitelisted_methods = {
    "erpnext.selling.page.point_of_sale.point_of_sale.get_pos_profile_data": (
        "nozom_pos.overrides.point_of_sale.get_pos_profile_data"
    ),
    "erpnext.accounts.doctype.pos_closing_entry.pos_closing_entry.get_invoices": (
        "nozom_pos.overrides.pos_closing_entry.get_invoices"
    ),
}


# Apps
# ------------------

required_apps = ["erpnext", "nozom_core"]
# Each item in the list will be shown as an app in the apps page
# add_to_apps_screen = [
# 	{
# 		"name": "nozom_pos",
# 		"logo": "/assets/nozom_pos/logo.png",
# 		"title": "NOZOM POS",
# 		"route": "/nozom_pos",
# 		"has_permission": "nozom_pos.api.permission.has_app_permission"
# 	}
# ]

# Includes in <head>
# ------------------

# include js, css files in header of desk.html
# app_include_css = "/assets/nozom_pos/css/nozom_pos.css"
# app_include_js = "/assets/nozom_pos/js/nozom_pos.js"

# include js, css files in header of web template
# web_include_css = "/assets/nozom_pos/css/nozom_pos.css"
# web_include_js = "/assets/nozom_pos/js/nozom_pos.js"

# include custom scss in every website theme (without file extension ".scss")
# website_theme_scss = "nozom_pos/public/scss/website"

# include js, css files in header of web form
# webform_include_js = {"doctype": "public/js/doctype.js"}
# webform_include_css = {"doctype": "public/css/doctype.css"}

# include js in page
# page_js = {"page" : "public/js/file.js"}

# include js in doctype views
# doctype_js = {"doctype" : "public/js/doctype.js"}
# doctype_list_js = {"doctype" : "public/js/doctype_list.js"}
# doctype_tree_js = {"doctype" : "public/js/doctype_tree.js"}
# doctype_calendar_js = {"doctype" : "public/js/doctype_calendar.js"}

# Svg Icons
# ------------------
# include app icons in desk
# app_include_icons = "nozom_pos/public/icons.svg"

# Home Pages
# ----------

# application home page (will override Website Settings)
# home_page = "login"

# website user home page (by Role)
# role_home_page = {
# 	"Role": "home_page"
# }

# Generators
# ----------

# automatically create page for each record of this doctype
# website_generators = ["Web Page"]

# automatically load and sync documents of this doctype from downstream apps
# importable_doctypes = [doctype_1]

# Jinja
# ----------
jinja = {
	"methods": [
		"nozom_pos.print_utils.get_company_tax_id",
		"nozom_pos.print_utils.get_cashier_name",
		"nozom_pos.print_utils.get_pos_profile_print_logo",
		"nozom_pos.print_utils.get_pos_profile_print_logo_max_height",
		"nozom_pos.print_utils.get_delivery_location_qr_svg",
		"nozom_pos.print_utils.get_delivery_location_qr_img",
		"nozom_pos.print_utils.get_delivery_location_qr_png_bytes",
		"nozom_pos.print_utils.format_delivery_address_line",
		"nozom_pos.print_utils.format_address_plain",
		"nozom_pos.print_utils.payment_status_label",
		"nozom_pos.print_utils.payment_status_key",
		"nozom_pos.print_utils.get_receipt_remaining_formatted",
		"nozom_pos.print_utils.sanitize_location_url",
		"nozom_pos.print_utils.is_safe_location_url",
	]
}

# Installation
# ------------

# before_install = "nozom_pos.install.before_install"
after_install = "nozom_pos.install.after_install"
after_migrate = "nozom_pos.install.after_migrate"

# Uninstallation
# ------------

before_uninstall = "nozom_pos.install.before_uninstall"
# after_uninstall = "nozom_pos.uninstall.after_uninstall"

# Integration Setup
# ------------------
# To set up dependencies/integrations with other apps
# Name of the app being installed is passed as an argument

# before_app_install = "nozom_pos.utils.before_app_install"
# after_app_install = "nozom_pos.utils.after_app_install"

# Integration Cleanup
# -------------------
# To clean up dependencies/integrations with other apps
# Name of the app being uninstalled is passed as an argument

# before_app_uninstall = "nozom_pos.utils.before_app_uninstall"
# after_app_uninstall = "nozom_pos.utils.after_app_uninstall"

# Build
# ------------------
# To hook into the build process

# after_build = "nozom_pos.build.after_build"

# Desk Notifications
# ------------------
# See frappe.core.notifications.get_notification_config

# notification_config = "nozom_pos.notifications.get_notification_config"

# Permissions
# -----------
# Permissions evaluated in scripted ways

# permission_query_conditions = {
# 	"Event": "frappe.desk.doctype.event.event.get_permission_query_conditions",
# }
#
# has_permission = {
# 	"Event": "frappe.desk.doctype.event.event.has_permission",
# }

# Document Events
# ---------------
# Hook on document methods and events

# doc_events = {
# 	"*": {
# 		"on_update": "method",
# 		"on_cancel": "method",
# 		"on_trash": "method"
# 	}
# }

# Scheduled Tasks
# ---------------

# scheduler_events = {
# 	"all": [
# 		"nozom_pos.tasks.all"
# 	],
# 	"daily": [
# 		"nozom_pos.tasks.daily"
# 	],
# 	"hourly": [
# 		"nozom_pos.tasks.hourly"
# 	],
# 	"weekly": [
# 		"nozom_pos.tasks.weekly"
# 	],
# 	"monthly": [
# 		"nozom_pos.tasks.monthly"
# 	],
# }

# Testing
# -------

# before_tests = "nozom_pos.install.before_tests"

# Extend DocType Class
# ------------------------------
#
# Specify custom mixins to extend the standard doctype controller.
# extend_doctype_class = {
# 	"Task": "nozom_pos.custom.task.CustomTaskMixin"
# }

# Overriding Methods
# ------------------------------
#
# override_whitelisted_methods = {
# 	"frappe.desk.doctype.event.event.get_events": "nozom_pos.event.get_events"
# }
#
# each overriding function accepts a `data` argument;
# generated from the base implementation of the doctype dashboard,
# along with any modifications made in other Frappe apps
# override_doctype_dashboards = {
# 	"Task": "nozom_pos.task.get_dashboard_data"
# }

# exempt linked doctypes from being automatically cancelled
#
# auto_cancel_exempted_doctypes = ["Auto Repeat"]

# Ignore links to specified DocTypes when deleting documents
# -----------------------------------------------------------

# ignore_links_on_delete = ["Communication", "ToDo"]

# Request Events
# ----------------
# before_request = ["nozom_pos.utils.before_request"]
# after_request = ["nozom_pos.utils.after_request"]

# Job Events
# ----------
# before_job = ["nozom_pos.utils.before_job"]
# after_job = ["nozom_pos.utils.after_job"]

# User Data Protection
# --------------------

# user_data_fields = [
# 	{
# 		"doctype": "{doctype_1}",
# 		"filter_by": "{filter_by}",
# 		"redact_fields": ["{field_1}", "{field_2}"],
# 		"partial": 1,
# 	},
# 	{
# 		"doctype": "{doctype_2}",
# 		"filter_by": "{filter_by}",
# 		"partial": 1,
# 	},
# 	{
# 		"doctype": "{doctype_3}",
# 		"strict": False,
# 	},
# 	{
# 		"doctype": "{doctype_4}"
# 	}
# ]

# Authentication and authorization
# --------------------------------

# auth_hooks = [
# 	"nozom_pos.auth.validate"
# ]

# Automatically update python controller files with type annotations for this app.
# export_python_type_annotations = True

# default_log_clearing_doctypes = {
# 	"Logging DocType Name": 30  # days to retain logs
# }

# Translation
# ------------
# List of apps whose translatable strings should be excluded from this app's translations.
# ignore_translatable_strings_from = []


# ---------------------------------------------------------
# NOZOM POS Desktop / Apps entry
# ---------------------------------------------------------

# NOZOM POS desktop application
add_to_apps_screen = [
    {
        "name": "nozom_pos",
        "logo": "/assets/nozom_pos/images/nozom-pos.svg",
        "title": "NOZOM POS",
        "route": "/desk/nozom-pos"
    }
]

# ---------------------------------------------------------
# NOZOM POS - Printing
# ---------------------------------------------------------
fixtures = [
    {
        "dt": "Custom Field",
        "filters": [
            [
                "name",
                "in",
                [
                    "Sales Invoice Item-notes",
                    "POS Invoice Item-notes",
                    "Sales Invoice-order_notes",
                    "POS Invoice-order_notes",
                    "POS Invoice-nozom_pos_opening_entry",
                    "Sales Invoice-nozom_pos_opening_entry",
                    "POS Invoice-nozom_idempotency_key",
                    "Sales Invoice-nozom_idempotency_key",
                    "POS Invoice-nozom_order_number",
                    "Sales Invoice-nozom_order_number",
                    "POS Invoice-nozom_address_title_snapshot",
                    "POS Invoice-nozom_recipient_name_snapshot",
                    "Sales Invoice-nozom_address_title_snapshot",
                    "Sales Invoice-nozom_recipient_name_snapshot",
                    "POS Invoice-nozom_customer_phone_snapshot",
                    "Sales Invoice-nozom_customer_phone_snapshot",
                    "POS Invoice-nozom_delivery_location_link_snapshot",
                    "Sales Invoice-nozom_delivery_location_link_snapshot",
                    "POS Invoice-nozom_fulfillment_method",
                    "Sales Invoice-nozom_fulfillment_method",
                    "Address-nozom_delivery_location_link",
                    "Address-nozom_mobile_no",
                    "Address-nozom_recipient_name",
                    "Address-nozom_address_idempotency_key",
                    "Address-nozom_local_address_id",
                    "Customer-nozom_customer_idempotency_key",
                    "Customer-nozom_local_customer_id",
                    "POS Closing Entry-nozom_cash_denomination_json",
                    "POS Opening Entry-nozom_cash_denomination_json",
                    "POS Profile-nozom_setting_tab",
                    "POS Profile-nozom_pos_printing_section",
                    "POS Profile-nozom_printing_method",
                    "POS Profile-nozom_print_logo",
                    "POS Profile-nozom_print_logo_size",
                    "POS Profile-nozom_print_logo_preview",
                    "POS Profile-nozom_pos_security_section",
                    "POS Profile-nozom_offline_admin_password",
                    "POS Opening Entry-nozom_opening_idempotency_key",
                ],
            ]
        ]
    },
    {
        "dt": "Print Format",
        "filters": [
            ["name", "in", ["POS RECEIPT", "POS Kitchen Print"]]
        ]
    }
]


# Printing defaults and offline fields run from nozom_pos.install.after_migrate.



doc_events = {
    "POS Invoice": {
        "before_insert": "nozom_pos.api.period_opening_link.bind_new_pos_invoice",
        "before_validate": "nozom_pos.api.period_opening_link.bind_draft_execution",
    },
    "Sales Invoice": {
        "before_insert": "nozom_pos.api.period_opening_link.bind_new_pos_invoice",
        "before_validate": "nozom_pos.api.period_opening_link.bind_draft_execution",
    },
    "POS Closing Entry": {
        "before_submit": "nozom_pos.api.period_native_closing_guard.before_submit_pos_closing",
    },
    "POS Profile": {
        "before_insert": "nozom_pos.printing_setup.set_pos_profile_print_defaults",
        "validate": [
            "nozom_pos.printing_setup.validate_pos_profile_nozom_settings",
            "nozom_pos.config.keyboard_shortcuts.validate_keyboard_profile",
            "nozom_pos.api.period_cash_configuration_guard.validate_pos_profile_cash_configuration",
        ],
    },
    "Mode of Payment": {
        "validate": "nozom_pos.api.period_cash_configuration_guard.validate_mode_of_payment_cash_configuration",
    },
    "POS Opening Entry": {
        "before_submit": "nozom_pos.api.period_cash_configuration_guard.validate_native_pos_opening",
    },
}
