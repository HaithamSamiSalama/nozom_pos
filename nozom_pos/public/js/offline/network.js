frappe.provide("nozom_pos.offline");

/**
 * LOCAL-FIRST backend availability for NOZOM POS.
 *
 * No periodic health-check polling. Connectivity is inferred from:
 * - real POS / sync request success or failure
 * - browser online / offline events
 * - conservative sync retries only when the queue has pending work
 *
 * States:
 * - ONLINE
 * - OFFLINE_BACKEND (browser may still be online)
 * - OFFLINE_DEVICE
 */
nozom_pos.offline.network = (() => {
	const listeners = new Set();
	// Kept for callers that previously passed probe timeouts — not used for pings.
	const CART_PROBE_TIMEOUT_MS = 2500;
	const DEFAULT_PROBE_TIMEOUT_MS = 3000;

	let server_available = typeof navigator !== "undefined" ? navigator.onLine : true;
	let started = false;
	let last_change_at = 0;
	let last_ok_at = 0;
	let last_fail_at = 0;
	// Monotonic connectivity epoch — stale success must not overwrite a newer failure.
	let epoch = 0;

	function device_is_online() {
		return typeof navigator === "undefined" ? true : Boolean(navigator.onLine);
	}

	function get_status() {
		if (!device_is_online()) return "OFFLINE_DEVICE";
		return server_available ? "ONLINE" : "OFFLINE_BACKEND";
	}

	function get_state() {
		const device_online = device_is_online();
		return {
			// Effective online requires both device network and backend reachability.
			online: Boolean(device_online && server_available),
			server_available: Boolean(server_available),
			device_online,
			probed: true,
			checking: false,
			last_change_at,
			last_ok_at,
			last_fail_at,
			epoch,
			status: get_status(),
		};
	}

	/**
	 * True only when the device network is up AND the backend is known reachable.
	 * navigator.onLine alone must never force this to true.
	 */
	function is_online() {
		return Boolean(device_is_online() && server_available);
	}

	function notify() {
		const state = get_state();
		listeners.forEach((fn) => {
			try {
				fn(state);
			} catch (e) {
				console.error(e);
			}
		});
	}

	/**
	 * Only notify listeners when ONLINE ↔ OFFLINE actually flips.
	 * No connectivity toasts — top-bar status is enough.
	 */
	function set_server_available(value, { reason = "", at_epoch = null } = {}) {
		// Ignore stale success that raced behind a newer offline transition.
		if (at_epoch != null && cint(at_epoch) < cint(epoch) && value) {
			return false;
		}

		const next = Boolean(value);
		if (next === server_available) {
			if (next) last_ok_at = Date.now();
			else last_fail_at = Date.now();
			return false;
		}

		const was_online = is_online();
		server_available = next;
		epoch += 1;
		last_change_at = Date.now();
		if (next) last_ok_at = last_change_at;
		else last_fail_at = last_change_at;

		if (!next) {
			nozom_pos.offline?.request?.force_unfreeze?.();
		}

		notify();

		const now_online = is_online();
		if (now_online && !was_online) {
			// Real recovery — sync worker listens and flushes pending work.
			console.info("NOZOM POS backend ONLINE", reason || "");
		} else if (!now_online && was_online) {
			console.info("NOZOM POS backend OFFLINE", reason || "");
		}
		return true;
	}

	/**
	 * Mark backend reachable from a genuine authenticated response.
	 * Local/client validation errors must pass { local_only: true } and will
	 * NOT flip connectivity to ONLINE.
	 */
	function mark_reachable(opts = {}) {
		if (opts.local_only) {
			return false;
		}
		if (!device_is_online()) {
			set_server_available(false, { reason: "device_offline" });
			return false;
		}
		return set_server_available(true, {
			reason: opts.reason || "request_ok",
			at_epoch: opts.at_epoch,
		});
	}

	function mark_unreachable(opts = {}) {
		return set_server_available(false, { reason: opts.reason || "request_failed" });
	}

	/**
	 * Legacy API: do NOT ping the server.
	 * Returns current local-first flag so callers keep working.
	 */
	async function ensure_fresh() {
		if (!device_is_online()) {
			mark_unreachable({ reason: "device_offline" });
			return false;
		}
		return is_online();
	}

	/**
	 * Optional opportunistic check — only used when there is pending sync work
	 * (browser came back online). Still a single short request, never on an interval.
	 */
	async function probe({ timeout_ms = DEFAULT_PROBE_TIMEOUT_MS } = {}) {
		if (!device_is_online()) {
			mark_unreachable({ reason: "device_offline" });
			return false;
		}

		const started_epoch = epoch;
		try {
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), timeout_ms);
			let response;
			try {
				response = await fetch("/api/method/frappe.ping", {
					method: "GET",
					credentials: "same-origin",
					cache: "no-store",
					headers: { "X-Frappe-CSRF-Token": frappe.csrf_token || "" },
					signal: controller.signal,
				});
			} finally {
				clearTimeout(timeout);
			}
			if (response.ok) {
				// Reject stale success that raced behind a newer offline transition.
				mark_reachable({ reason: "probe_ok", at_epoch: started_epoch });
				return is_online();
			}
			mark_unreachable({ reason: "probe_http" });
			return false;
		} catch (e) {
			mark_unreachable({ reason: "probe_error" });
			return false;
		}
	}

	/**
	 * Stage 58 — bounded authenticated reachability when reconnecting with
	 * empty queues. Single short request; never on an interval / per item.
	 */
	async function probe_authenticated({ timeout_ms = DEFAULT_PROBE_TIMEOUT_MS } = {}) {
		if (!device_is_online()) {
			mark_unreachable({ reason: "device_offline" });
			return false;
		}
		const started_epoch = epoch;
		try {
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), timeout_ms);
			let response;
			try {
				response = await fetch("/api/method/frappe.auth.get_logged_user", {
					method: "GET",
					credentials: "same-origin",
					cache: "no-store",
					headers: { "X-Frappe-CSRF-Token": frappe.csrf_token || "" },
					signal: controller.signal,
				});
			} finally {
				clearTimeout(timeout);
			}
			if (response.status === 401 || response.status === 403) {
				mark_reachable({ reason: "auth_probe_denied", local_only: true });
				return false;
			}
			if (response.ok) {
				mark_reachable({ reason: "auth_probe_ok", at_epoch: started_epoch });
				return is_online();
			}
			mark_unreachable({ reason: "auth_probe_http" });
			return false;
		} catch (e) {
			mark_unreachable({ reason: "auth_probe_error" });
			return false;
		}
	}

	function on_change(fn) {
		listeners.add(fn);
		return () => listeners.delete(fn);
	}

	function start() {
		if (started) return;
		started = true;

		window.addEventListener("online", () => {
			// Do not auto-mark ONLINE — wait for a real successful request,
			// or a pending-queue soft probe from sync_worker.
			nozom_pos.offline?.sync_worker?.on_browser_online?.();
		});
		window.addEventListener("offline", () => mark_unreachable({ reason: "browser_offline" }));
	}

	function stop() {
		started = false;
	}

	function get_epoch() {
		return epoch;
	}

	return {
		start,
		stop,
		probe,
		probe_authenticated,
		ensure_fresh,
		mark_reachable,
		mark_unreachable,
		is_online,
		get_state,
		get_status,
		get_epoch,
		device_is_online,
		on_change,
		CART_PROBE_TIMEOUT_MS,
		DEFAULT_PROBE_TIMEOUT_MS,
	};
})();
