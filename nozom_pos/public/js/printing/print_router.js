frappe.provide("nozom_pos.printing");

/**
 * Central POS print router.
 *
 * Browser Printing  — existing frappe.utils.print path (default).
 * Windows Printing  — browser print dialog / kiosk path; no silent-print claims.
 * NOZOM Print       — Core entitlement + Ed25519 ticket → local NOZOM Print agent.
 *
 * Device token is kept in memory only (never localStorage / sessionStorage).
 */
nozom_pos.printing = (() => {
	const METHOD_BROWSER = "Browser Printing";
	const METHOD_WINDOWS = "Windows Printing";
	const METHOD_NOZOM_PRINT = "NOZOM Print";

	const DEVICE_KEY = "nozom_print_device_id";
	const DEVICE_TOKEN_HEADER = "X-Nozom-Print-Token";

	/** @type {string|null} In-memory device token — never persisted. */
	let memory_device_token = null;

	function device_id() {
		try {
			let id = localStorage.getItem(DEVICE_KEY);
			if (!id) {
				id =
					"web-" +
					(window.crypto?.randomUUID?.() ||
						`${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
				localStorage.setItem(DEVICE_KEY, id);
			}
			return id;
		} catch (e) {
			return "web-anonymous";
		}
	}

	function normalize_method(value) {
		const raw = cstr(value || "").trim();
		if (!raw) return METHOD_BROWSER;
		if (raw === METHOD_BROWSER || raw === METHOD_WINDOWS || raw === METHOD_NOZOM_PRINT) {
			return raw;
		}
		const lower = raw.toLowerCase();
		if (lower.includes("nozom")) return METHOD_NOZOM_PRINT;
		if (lower.includes("windows") || lower.includes("kiosk")) return METHOD_WINDOWS;
		return METHOD_BROWSER;
	}

	function resolve_method_from_settings(settings, doc) {
		return normalize_method(
			settings?.nozom_printing_method ||
				doc?.nozom_printing_method ||
				cur_pos?.settings?.nozom_printing_method ||
				""
		);
	}

	/**
	 * Stage 43 — Browser/Windows use the canonical local print package pipeline
	 * (same as offline). Templates are never fetched per invoice.
	 * Falls back to frappe.utils.print only if the local package is unavailable.
	 */
	async function local_pipeline_print(opts = {}) {
		const kitchen = Boolean(opts.kitchen);
		let tx = opts.tx || opts.snapshot || null;
		if (!tx && opts.doc) {
			tx = nozom_pos.offline?.print_engine?.doc_to_tx?.(opts.doc) || null;
		}
		if (!tx && opts.doctype && opts.name) {
			try {
				const r = await frappe.call({
					method: "nozom_pos.api.print_prepare.get_invoice_print_snapshot",
					args: { doctype: opts.doctype, name: opts.name },
				});
				tx = r.message?.tx || null;
			} catch (e) {
				tx = null;
			}
		}
		if (!tx) {
			return { ok: false, reason: "missing_invoice_snapshot" };
		}
		return nozom_pos.offline.print_engine.print_snapshot(tx, {
			kitchen,
			scope: nozom_pos.offline.print_engine.current_scope?.(window.cur_pos, tx),
		});
	}

	async function browser_print(opts) {
		// Prefer local canonical package (online or offline).
		if (nozom_pos.offline?.print_engine?.print_snapshot) {
			try {
				const result = await local_pipeline_print(opts);
				if (result?.ok || result?.dialog_opened) return result;
			} catch (e) {
				console.warn("Local print pipeline failed; falling back to printview", e);
			}
		}
		const { doctype, name, print_format, letter_head, language } = opts || {};
		if (!doctype || !name) return { ok: false, reason: "missing_doc" };
		frappe.utils.print(
			doctype,
			name,
			print_format,
			letter_head,
			language || frappe.boot.lang
		);
		return { ok: true, method: METHOD_BROWSER, fallback_printview: true };
	}

	async function windows_print(opts) {
		// Same canonical local pipeline as Browser. Do not claim silent printing.
		try {
			return await browser_print(opts);
		} catch (e) {
			frappe.msgprint({
				title: __("Windows Printing"),
				indicator: "orange",
				message: __(
					"Windows Printing could not start. Falling back to Browser Printing."
				),
			});
			return browser_print(opts);
		}
	}

	function show_renew_dialog(message, billing_url) {
		const url = cstr(
			billing_url ||
				((frappe.boot?.lang || "en").startsWith("ar")
					? "https://www.nozom.cloud/ar/dashboard/payments/new"
					: "https://www.nozom.cloud/en/dashboard/payments/new")
		);
		const safe_url = frappe.utils.escape_html(url);
		const safe_msg = frappe.utils.escape_html(
			cstr(
				message ||
					__(
						"NOZOM Print subscription or entitlement is not active. Renew from the NOZOM Cloud customer dashboard."
					)
			)
		);
		const dialog = new frappe.ui.Dialog({
			title: __("NOZOM Print — Subscription required"),
			fields: [
				{
					fieldtype: "HTML",
					options: `
						<div class="mb-2">${safe_msg}</div>
						<div class="mb-2">
							${__("Renew from NOZOM Cloud:")}
							<a href="${safe_url}" target="_blank" rel="noopener noreferrer">${safe_url}</a>
						</div>
						<div class="text-muted">
							${__("The invoice was not changed. You can still use Browser Printing if configured.")}
						</div>
					`,
				},
			],
			primary_action_label: __("Open NOZOM Cloud"),
			primary_action: () => {
				window.open(url, "_blank", "noopener,noreferrer");
				dialog.hide();
			},
			secondary_action_label: __("Close"),
			secondary_action: () => dialog.hide(),
		});
		dialog.show();
	}

	async function agent_fetch(url, { method = "GET", body = null, token = null } = {}) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 5000);
		const headers = {
			Accept: "application/json",
			"Content-Type": "application/json",
		};
		if (token) {
			headers[DEVICE_TOKEN_HEADER] = token;
		}
		try {
			const res = await fetch(url, {
				method,
				headers,
				body: body ? JSON.stringify(body) : undefined,
				signal: controller.signal,
			});
			clearTimeout(timer);
			let data = null;
			try {
				data = await res.json();
			} catch (e) {
				data = null;
			}
			return { ok: res.ok, status: res.status, data };
		} catch (e) {
			clearTimeout(timer);
			throw e;
		}
	}

	async function deliver_to_agent(agent_endpoint, agent_job) {
        const res = await agent_fetch(agent_endpoint, {
            method: "POST",
            body: agent_job,
        });
        if (!res.ok || !res.data?.ok) {
            const error = new Error(
                res.data?.code || `agent_http_${res.status}`
            );
            error.http_status = res.status;
            throw error;
        }
        return res.data;
    }


    async function test_connection(opts = {}) {
        const arabic = String(
            frappe.boot?.lang || ""
        ).startsWith("ar");

        const tr = (en, ar) => arabic ? ar : en;

        const rows = [];
        let info = null;
        let health = null;
        let discovery = null;
        let pairingNeeded = false;
        let agentVerified = false;
        let testing = false;

        const dialog = new frappe.ui.Dialog({
            title: tr(
                "NOZOM Print Connection Test",
                "اختبار الاتصال مع NOZOM Print"
            ),
            size: "small",
            fields: [{
                fieldtype: "HTML",
                fieldname: "results"
            }]
        });

        const $body = dialog.fields_dict.results.$wrapper;

        function add(en, ar, state, detail = "") {
            rows.push({
                label: tr(en, ar),
                state,
                detail
            });
        }

        function render() {
            $body.empty();

            const palette = {
                pass: "#16a34a",
                fail: "#dc2626",
                warn: "#d97706",
                skip: "#64748b"
            };

            const labels = {
                pass: tr("Ready", "جاهز"),
                fail: tr("Failed", "غير جاهز"),
                warn: tr("Attention", "يحتاج مراجعة"),
                skip: tr("Not verified", "لم يتم التحقق")
            };

            const $list = $("<div>").css({
                padding: "4px",
                maxHeight: "48vh",
                overflowY: "auto",
                direction: arabic ? "rtl" : "ltr"
            });

            for (const row of rows) {
                const $line = $("<div>").css({
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "12px",
                    padding: "6px 2px",
                    borderBottom: "1px solid var(--border-color)"
                });

                const $name = $("<div>").css({
                    flex: "1",
                    fontWeight: "600"
                }).text(row.label);

                if (row.detail) {
                    $name.append(
                        $("<div>").css({
                            fontSize: "12px",
                            fontWeight: "400",
                            marginTop: "4px",
                            color: "var(--text-muted)",
                            overflowWrap: "anywhere"
                        }).text(row.detail)
                    );
                }

                const symbol = {
                    pass: "✓",
                    fail: "✗",
                    warn: "!",
                    skip: "—"
                }[row.state];

                const $status = $("<span>").css({
                    color: palette[row.state],
                    fontWeight: "600",
                    flexShrink: "0"
                }).text(symbol + " " + labels[row.state]);

                $line.append($name, $status);
                $list.append($line);
            }

            $body.append($list);

            const failed = rows.some(row => row.state === "fail");

            const uncertain = rows.some(
                row => row.state === "warn" ||
                       row.state === "skip"
            );

            $body.prepend(
                $("<div>").css({
                    padding: "8px",
                    textAlign: "center",
                    fontWeight: "600",
                    color: failed ? palette.fail :
                        uncertain ? palette.warn : palette.pass
                }).text(
                    failed
                    ? tr(
                        "Connection requires attention.",
                        "الاتصال يحتاج إلى معالجة."
                    )
                    : uncertain
                    ? tr(
                        "Review the unverified checks.",
                        "راجع العناصر التي لم يتم التحقق منها."
                    )
                    : tr(
                        "Connection checks passed.",
                        "نجحت اختبارات الاتصال."
                    )
                )
            );

            if (pairingNeeded && info?.pairing_available) {
                const $pair = $("<button>")
                    .attr("type", "button")
                    .addClass("btn btn-primary")
                    .css({
                        minHeight: "44px",
                        width: "100%",
                        marginBottom: "8px"
                    })
                    .text(tr(
                        "Connect NOZOM Print Device",
                        "ربط جهاز NOZOM Print"
                    ));

                $pair.on("click", async () => {
                    $pair.prop("disabled", true);

                    try {
                        await connect_device(opts);
                    } catch (_) {
                        frappe.msgprint(tr(
                            "Secure pairing could not complete.",
                            "لم يكتمل الربط الآمن."
                        ));
                    } finally {
                        await run();
                    }
                });

                $body.append($pair);
            }
        }

        async function run() {
            if (testing) return;

            testing = true;
            rows.length = 0;
            info = null;
            health = null;
            discovery = null;
            pairingNeeded = false;
            agentVerified = false;

            $body.empty().append(
                $("<div>").css({
                    padding: "28px",
                    textAlign: "center"
                }).text(tr(
                    "Testing connection...",
                    "جاري اختبار الاتصال..."
                ))
            );

            dialog.get_primary_btn().prop("disabled", true);

            try {
                try {
                    const response = await frappe.call({
                        method:
                            "nozom_pos.api.nozom_print." +
                            "get_print_connection_bootstrap",
                        args: {
                            pos_profile: opts.pos_profile
                        }
                    });

                    info = response.message || null;

                    if (!info?.ok) {
                        throw new Error("Invalid bootstrap response");
                    }

                    add("Server connection", "الاتصال بالسيرفر", "pass");

                } catch (_) {
                    add("Server connection", "الاتصال بالسيرفر", "fail");
                    return;
                }

                const methodOk =
                    info.printing_method === METHOD_NOZOM_PRINT;

                add(
                    "Printing method",
                    "طريقة الطباعة",
                    methodOk ? "pass" : "fail"
                );

                const entitlementCode = String(
                    info.entitlement?.code || ""
                );

                const sourceUnavailable = [
                    "CORE_LICENSING_UNAVAILABLE",
                    "SUBSCRIPTION_SNAPSHOT_UNAVAILABLE",
                    "SUBSCRIPTION_SOURCE_UNAVAILABLE",
                    "APPLICATION_ENTITLEMENTS_UNAVAILABLE"
                ].includes(entitlementCode);

                const entitlementDetail = sourceUnavailable
                    ? tr(
                        "Subscription verification is temporarily unavailable.",
                        "تعذر التحقق من الاشتراك حالياً، ولا يعني ذلك انتهاء الاشتراك."
                    )
                    : String(
                        (arabic
                            ? info.entitlement?.message_ar
                            : info.entitlement?.message_en)
                        || entitlementCode
                    );

                add(
                    "Subscription and entitlement",
                    "الاشتراك وصلاحية الطباعة",
                    info.entitlement?.ok === true
                        ? "pass"
                        : sourceUnavailable ? "warn" : "fail",
                    info.entitlement?.ok === true
                        ? ""
                        : entitlementDetail
                );

                add(
                    "Security signing key",
                    "مفتاح التوقيع الأمني",
                    info.entitlement?.ok !== true
                        ? "skip"
                        : info.signing_ready === true
                        ? "pass" : "fail"
                );

                const base = String(
                    info.agent_base ||
                    "http://127.0.0.1:17355"
                ).replace(/\/+$/, "");

                // Never send diagnostics to a remote host.
                if (!/^http:\/\/127\.0\.0\.1:17355$/.test(base)) {
                    add(
                        "Local agent address",
                        "عنوان تطبيق الطباعة المحلي",
                        "fail"
                    );
                    return;
                }

                try {
                    const response = await agent_fetch(
                        base + "/health"
                    );

                    if (
                        !response.ok ||
                        response.data?.ok !== true ||
                        response.data?.service !== "NOZOM Print"
                    ) {
                        throw new Error("Invalid agent response");
                    }

                    health = response.data;
                    agentVerified = true;

                    add(
                        "Local NOZOM Print service",
                        "خدمة NOZOM Print المحلية",
                        "pass"
                    );

                } catch (_) {
                    pairingNeeded = Boolean(info.pairing_available);

                    add(
                        "Local NOZOM Print service",
                        "خدمة NOZOM Print المحلية",
                        "warn",
                        tr(
                            "Check that NOZOM Print is running. If already paired to another address, disconnect it in the desktop app before reconnecting.",
                            "تأكد من تشغيل تطبيق طباعة نُظُم. إذا كان مرتبطاً بعنوان آخر، افصل الربط من التطبيق ثم أعد الاتصال."
                        )
                    );
                }

                if (agentVerified) {
                    const paired = health.paired === true;

                    const siteMatch =
                        paired &&
                        health.siteId === info.site_id;

                    const deviceMatch =
                        paired &&
                        health.deviceId === device_id();

                    const keyMatch =
                        Boolean(info.ticket_public_key_hex) &&
                        health.ticketPublicKeyHex ===
                            info.ticket_public_key_hex;

                    const intake =
                        health.printIntakeEnabled === true;

                    add("Device pairing", "ربط الجهاز",
                        paired ? "pass" : "fail");

                    add("Site identity", "تطابق الموقع",
                        siteMatch ? "pass" : "fail");

                    add("Device identity", "تطابق الجهاز",
                        deviceMatch ? "pass" : "fail");

                    add("Public key match", "تطابق مفاتيح التحقق",
                        keyMatch ? "pass" : "fail");

                    add("Print intake", "استقبال أوامر الطباعة",
                        intake ? "pass" : "fail");

                    pairingNeeded =
                        !paired || !siteMatch ||
                        !deviceMatch || !keyMatch;

                    try {
                        const response = await agent_fetch(
                            base + "/printers"
                        );

                        if (
                            !response.ok ||
                            response.data?.ok !== true ||
                            !Array.isArray(
                                response.data?.discovery?.printers
                            )
                        ) {
                            throw new Error("Invalid discovery");
                        }

                        discovery =
                            response.data.discovery.printers;

                        const available = discovery.filter(
                            printer => printer.available === true
                        );

                        add(
                            "Available printers",
                            "الطابعات المتاحة",
                            available.length ? "pass" : "fail",
                            available.length + " / " + discovery.length
                        );

                        for (const printer of discovery) {
                            add(
                                String(printer.name || "Printer"),
                                String(printer.name || "طابعة"),
                                printer.available === true
                                    ? "pass" : "warn",
                                String(printer.status || "")
                            );
                        }

                    } catch (_) {
                        add(
                            "Printer discovery",
                            "اكتشاف الطابعات",
                            "skip"
                        );
                    }

                } else {
                    add("Device pairing", "ربط الجهاز", "skip");
                    add("Site identity", "تطابق الموقع", "skip");
                    add("Device identity", "تطابق الجهاز", "skip");
                    add("Public key match", "تطابق مفاتيح التحقق", "skip");
                    add("Print intake", "استقبال أوامر الطباعة", "skip");
                    add("Printer discovery", "اكتشاف الطابعات", "skip");
                }

                add(
                    "Receipt printer assignment",
                    "تعيين طابعة الإيصالات",
                    "skip",
                    tr(
                        "Check assignment inside NOZOM Print.",
                        "راجع الطابعة المحددة داخل تطبيق NOZOM Print."
                    )
                );

                if (opts.kitchen) {
                    add(
                        "Kitchen printer assignment",
                        "تعيين طابعة المطبخ",
                        "skip",
                        tr(
                            "Check assignment inside NOZOM Print.",
                            "راجع الطابعة المحددة داخل تطبيق NOZOM Print."
                        )
                    );
                }

            } catch (_) {
                add(
                    "Diagnostic execution",
                    "تنفيذ اختبار الاتصال",
                    "fail"
                );

            } finally {
                testing = false;
                render();
                dialog.get_primary_btn().prop("disabled", false);
            }
        }

        dialog.set_primary_action(
            tr("Retry", "إعادة الاختبار"),
            run
        );

        dialog.show();
        await run();
    }


    async function connect_device(opts = {}) {
        const fallbackBase = "http://127.0.0.1:17355";

        const bootstrap = await frappe.call({
            method: "nozom_pos.api.nozom_print.get_print_connection_bootstrap",
            args: {
                pos_profile: cstr(
                    opts.pos_profile || window.cur_pos?.pos_profile || ""
                ),
            },
        });
        const info = bootstrap.message || {};

        if (!info.pairing_available) {
            const technicalEntitlementError = [
                "CORE_LICENSING_UNAVAILABLE",
                "SUBSCRIPTION_SNAPSHOT_UNAVAILABLE",
                "SUBSCRIPTION_SOURCE_UNAVAILABLE",
                "APPLICATION_ENTITLEMENTS_UNAVAILABLE"
            ].includes(info.entitlement?.code);

            if (
                info.entitlement?.ok === false &&
                technicalEntitlementError
            ) {
                const ar = String(
                    frappe.boot?.lang || ""
                ).toLowerCase().startsWith("ar")
                    || document.documentElement.dir === "rtl";

                frappe.msgprint({
                    title: __("NOZOM Print"),
                    indicator: "orange",
                    message: ar
                        ? "تعذر التحقق من صلاحية الطباعة حالياً. يرجى إعادة المحاولة."
                        : "Print entitlement verification is temporarily unavailable. Please retry."
                });

                return {
                    ok: false,
                    code: info.entitlement.code
                };
            }

            if (info.entitlement?.ok === false &&
                info.entitlement?.renew_required === true) {
                show_renew_dialog(info.entitlement.message, info.billing_url);
            } else {
                frappe.msgprint(
                    info.signing_error ||
                    __("NOZOM Print connection is unavailable.")
                );
            }
            return { ok: false, code: "PAIRING_UNAVAILABLE" };
        }

        const base = cstr(info.agent_base || fallbackBase);
        const siteId = cstr(info.site_id);
        const deviceId = device_id();
        const origin = window.location.origin;

        // CORS exposes health only to an origin approved in NOZOM Print.
        try {
            const health = await agent_fetch(`${base}/health`);
            if (
                health.ok &&
                health.data?.paired === true &&
                health.data?.printIntakeEnabled === true &&
                health.data?.siteId === siteId &&
                health.data?.deviceId === deviceId &&
                health.data?.ticketPublicKeyHex === cstr(info.ticket_public_key_hex)
            ) {
                return { ok: true, connected: true, reused: true };
            }
        } catch (_) {
            // An unapproved browser cannot read the agent's health response.
        }

        let request;
        try {
            request = await agent_fetch(`${base}/pair/request`, {
                method: "POST",
                body: {
                    siteId,
                    deviceId,
                    origin,
                    ticketPublicKeyHex: cstr(info.ticket_public_key_hex),
                },
            });
        } catch (_) {
            frappe.msgprint(
                __("NOZOM Print is not running or cannot be reached.")
            );
            return { ok: false, code: "PRINT_SERVICE_UNAVAILABLE" };
        }

        if (!request.ok || !request.data?.ok) {
            const pairingMessage = String(
                request.data?.message || ""
            );

            if (/already paired/i.test(pairingMessage)) {
                const ar = String(
                    frappe.boot?.lang || ""
                ).toLowerCase().startsWith("ar")
                    || document.documentElement.dir === "rtl";

                frappe.msgprint({
                    title: __("NOZOM Print"),
                    indicator: "orange",
                    message: ar
                        ? "التطبيق مرتبط بالفعل. افتح تطبيق طباعة نُظُم وافصل الربط الحالي، ثم أعد اختبار الاتصال."
                        : "The app is already paired. Disconnect the existing pairing in NOZOM Print, then retry."
                });

                return {
                    ok: false,
                    code: "DEVICE_ALREADY_PAIRED"
                };
            }

            frappe.msgprint(
                request.data?.message ||
                __("NOZOM Print connection request failed.")
            );
            return {
                ok: false,
                code: request.data?.code || "PAIR_REQUEST_FAILED",
            };
        }

        const dialog = new frappe.ui.Dialog({
            title: __("NOZOM Print"),
            fields: [{
                fieldtype: "HTML",
                options: `
                    <div style="padding:16px;text-align:center">
                        <strong>
                            ${__("Allow this connection in NOZOM Print")}
                        </strong>
                        <p class="text-muted" style="margin-top:10px">
                            ${__("One-time approval. No code is required.")}
                        </p>
                    </div>
                `,
            }],
        });

        let cancelled = false;
        dialog.$wrapper.on("hidden.bs.modal", () => {
            cancelled = true;
        });
        dialog.show();

        const deadline = Date.now() + 100000;
        while (!cancelled && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 1200));
            if (cancelled) break;

            try {
                const health = await agent_fetch(`${base}/health`);
                if (
                    health.ok &&
                    health.data?.paired === true &&
                    health.data?.printIntakeEnabled === true &&
                health.data?.siteId === siteId &&
                health.data?.deviceId === deviceId &&
                health.data?.ticketPublicKeyHex === cstr(info.ticket_public_key_hex)
                ) {
                    dialog.hide();
                    return { ok: true, connected: true };
                }
            } catch (_) {
                // Still awaiting desktop approval.
            }
        }

        dialog.hide();
        return { ok: false, code: "PAIRING_NOT_COMPLETED" };
    }

    async function nozom_print(opts) {
		const {
			doctype,
			name,
			print_format,
			letter_head,
			language,
			pos_profile,
			kitchen,
			job_type,
			station,
			printer,
		} = opts || {};

		if (!doctype || !name) return;
        const connection = await connect_device({ pos_profile });
        if (!connection.ok) {
            return {
                ok: false,
                code: connection.code || "DEVICE_NOT_CONNECTED",
            };
        }

        const r = await frappe.call({
			method: "nozom_pos.api.nozom_print.request_print_job",
			args: {
				doctype,
				name,
				device_id: device_id(),
				pos_profile: pos_profile || cur_pos?.pos_profile || "",
				print_format: print_format || "",
				letter_head: letter_head || "",
				language: language || frappe.boot.lang,
				kitchen: kitchen ? 1 : 0,
				job_type: job_type || "",
				station: station || "",
				printer: printer || "",
			},
			freeze: true,
			freeze_message: __("Preparing NOZOM Print..."),
		});

		const msg = r.message || {};
		if (!msg.ok) {
			// Billing/renewal UI only for real subscription/entitlement denials.
			// Technical signing, pairing, printer, and connectivity errors stay technical.
			if (msg.renew_required === true) {
				show_renew_dialog(msg.message, msg.billing_url);
			} else {
				frappe.msgprint({
					title: __("NOZOM Print"),
					indicator: "orange",
					message:
						frappe.utils.escape_html(
							cstr(
								msg.message ||
									msg.code ||
									__(
										"NOZOM Print could not prepare this job. The invoice was not changed."
									)
							)
						) +
						(msg.code
							? "<br><br><b>Error Code:</b> " +
							  frappe.utils.escape_html(cstr(msg.code))
							: ""),
				});
			}
			return { ok: false, ...msg };
		}

		const job = msg.job;
		const agent_job = msg.agent_job || job;
		const endpoint = msg.agent_endpoint || "http://127.0.0.1:17355/print";

		try {
			await deliver_to_agent(endpoint, agent_job);

			// Agent accepted the job. Show ERPNext toast immediately.
			frappe.show_alert({
				message: "تمت الطباعة بنجاح",
				indicator: "green",
			}, 1);

			// A status-sync failure must not be reported as print rejection.
			try {
				await frappe.call({
					method: "nozom_pos.api.nozom_print.mark_print_job_status",
					args: { job_id: job.job_id, status: "SENT" },
					freeze: false,
				});
			} catch (sync_error) {
				console.warn("NOZOM Print accepted; status sync failed:", sync_error);
			}
			return { ok: true, job, status: "SENT" };
		} catch (e) {
			const code = cstr(e?.message || e || "agent_unreachable");
			try {
			await frappe.call({
				method: "nozom_pos.api.nozom_print.mark_print_job_status",
				args: {
					job_id: job.job_id,
					status: "FAILED",
					error: code,
				},
				freeze: false,
			});
			} catch (status_error) {
				console.warn("Print status update failed");
			}
			console.warn("NOZOM Print error:", code, e?.http_status || "");
			frappe.msgprint({
				title: __("NOZOM Print"),
				indicator: "orange",
				message:
					code === "PRINT_INTAKE_DISABLED"
						? __(
								"NOZOM Print received the job but production intake is still disabled until the secure path is fully verified. The invoice was not changed."
						  )
						: __(
								"NOZOM Print app did not accept the job on this computer. The invoice was not changed."
						  ) + "<br><br><b>Error Code:</b> " +
                          frappe.utils.escape_html(code),
			});
			return { ok: false, job, status: "FAILED", code };
		}
	}

	async function print_offline_snapshot(opts = {}) {
		const tx = opts.tx || opts.doc || opts.snapshot;
		if (!tx) return { ok: false, reason: "missing_snapshot" };

		const method = resolve_method_from_settings(opts.settings, tx);
		// Preserve configured method. NOZOM Print cannot forge offline tickets.
		if (method === METHOD_NOZOM_PRINT) {
			const online = nozom_pos.offline?.network?.is_online?.();
			const has_server = Boolean(tx.server_name) && tx.status === "SYNCED";
			if (online && has_server) {
				// Synced identity — use the existing online NOZOM Print path.
				return nozom_print({
					doctype: tx.server_doctype || tx.invoice_doctype || "POS Invoice",
					name: tx.server_name,
					print_format: opts.print_format,
					letter_head: opts.letter_head,
					language: opts.language,
					pos_profile: opts.pos_profile || tx.pos_profile || cur_pos?.pos_profile,
					kitchen: Boolean(opts.kitchen),
					job_type: opts.job_type,
				});
			}
			frappe.msgprint({
				title: __("NOZOM Print"),
				indicator: "orange",
				message: __(
					"Secure offline NOZOM Print is not supported by the current protocol. Entitlement checks and signed tickets require an online connection. The sale was not changed."
				),
			});
			return {
				ok: false,
				method: METHOD_NOZOM_PRINT,
				code: "NOZOM_PRINT_OFFLINE_UNSUPPORTED",
				sale_unaffected: true,
			};
		}

		// Browser / Windows offline path — prepared Print Format rendering.
		try {
			const result = await nozom_pos.offline.print_engine.print_snapshot(tx, {
				kitchen: Boolean(opts.kitchen),
			});
			return {
				ok: Boolean(result?.ok),
				method,
				sale_unaffected: true,
				...result,
			};
		} catch (e) {
			const code = e.nozom_code || "PRINT_FAILED";
			frappe.msgprint({
				title: __("Printing"),
				indicator: "orange",
				message:
					code === "OFFLINE_PRINT_FORMAT_UNSUPPORTED"
						? __(
								"This print format cannot be rendered offline. Connect so the POS can prepare the authorized print package, then reprint. The sale was not changed."
						  )
						: __(
								"Printing failed. The sale remains completed and can be reprinted. {0}",
								[cstr(e.message || e)]
						  ),
			});
			return { ok: false, method, code, sale_unaffected: true };
		}
	}


	async function print_saved_draft(opts) {
		const ctx = opts.draft_context;
		const tx = ctx?.tx;

		if (!ctx?.saved || !tx?._nozom_draft_print ||
			tx.docstatus !== 0) {
			throw new Error("Invalid draft printing request.");
		}

		if (!ctx.payment_valid) {
			throw new Error(__(
				"Draft contains unexpected payment amounts."
			));
		}

		const method = resolve_method_from_settings(
			ctx.settings, tx
		);

		if (method === METHOD_NOZOM_PRINT) {
			frappe.msgprint(__(
				"Draft printing with NOZOM Print is not enabled yet."
			));

			return {
				ok: false,
				notified: true,
				code: "DRAFT_AGENT_NOT_ENABLED",
			};
		}

		const engine = nozom_pos.offline.print_engine;

		const pkg = await nozom_pos.offline.print_cache
			.get_package(ctx.scope);

		if (!pkg) {
			throw new Error(__("Print package is not ready."));
		}

		if (opts.kitchen) {
			if (!ctx.settings.print_format_2) {
				throw new Error(__("Kitchen Print Format is missing."));
			}

			const rendered = engine.render_html(
				tx, pkg, { kitchen: true }
			);

			return engine.open_print_window(rendered);
		}

		return engine.open_print_window(
			engine.render_draft_order(tx, pkg)
		);
	}

	async function print_document(opts = {}) {

		if (opts.draft_print) {
			return print_saved_draft(opts);
		}

		// Offline / local snapshot path — never invent server printview calls.
		if (opts.offline || opts.tx || opts.snapshot) {
			return print_offline_snapshot(opts);
		}

		const method = resolve_method_from_settings(opts.settings, opts.doc);
		const payload = {
			doctype: opts.doctype,
			name: opts.name,
			print_format: opts.print_format,
			letter_head: opts.letter_head,
			language: opts.language,
			pos_profile: opts.pos_profile,
			kitchen: Boolean(opts.kitchen),
			job_type: opts.job_type,
			station: opts.station,
			printer: opts.printer,
			settings: opts.settings,
			doc: opts.doc,
			tx: opts.tx,
			snapshot: opts.snapshot,
		};

		// NOZOM Print stays on the online entitlement + Ed25519 desktop path.
		if (method === METHOD_NOZOM_PRINT) {
			return nozom_print(payload);
		}
		// Browser + Windows: one canonical local package pipeline.
		if (method === METHOD_WINDOWS) {
			const result = await windows_print(payload);
			return { ok: Boolean(result?.ok), method: METHOD_WINDOWS, ...result };
		}
		const result = await browser_print(payload);
		return { ok: Boolean(result?.ok), method: METHOD_BROWSER, ...result };
	}

	return {
		METHOD_BROWSER,
		METHOD_WINDOWS,
		METHOD_NOZOM_PRINT,
		normalize_method,
		resolve_method_from_settings,
		device_id,
		print_document,
		print_offline_snapshot,
		browser_print,
		windows_print,
		local_pipeline_print,
		nozom_print,
		test_connection,
		connect_device,
		has_device_token: () => Boolean(memory_device_token),
		clear_device_token: () => {
			memory_device_token = null;
		},
	};
})();
