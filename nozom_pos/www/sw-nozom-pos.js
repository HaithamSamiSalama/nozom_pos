/* NOZOM POS Service Worker — Stage 19
 *
 * Goals:
 * - Versioned application shell + static asset caches for cold offline reopen
 * - Never cache API mutations or invent successful offline API responses
 * - Never cache another user's session credentials
 * - Failed update preserves previous eligible working shell
 * - Never purge IndexedDB (SW cache ops only)
 */

const SW_VERSION = "nozom-pos-sw-v2";
const ASSET_CACHE = `nozom-pos-assets-${SW_VERSION}`;
const SHELL_CACHE = `nozom-pos-shell-${SW_VERSION}`;
const PREV_ASSET_PREFIX = "nozom-pos-assets-";
const PREV_SHELL_PREFIX = "nozom-pos-shell-";

const PRECACHE_URLS = [
	"/assets/nozom_pos/images/nozom-pos.svg",
	"/assets/nozom_pos/images/nozom-logo.png",
	"/nozom-pos.webmanifest",
];

function is_api_request(url) {
	return url.pathname.startsWith("/api/");
}

function is_nozom_or_pos_asset(url) {
	const p = url.pathname;
	return (
		p.includes("/assets/nozom_pos/") ||
		p.includes("nozom_pos.bundle") ||
		p.includes("point-of-sale.bundle") ||
		p.includes("/assets/frappe/") ||
		p.includes("/assets/erpnext/") ||
		p.endsWith("/nozom-pos.webmanifest") ||
		p.endsWith("/sw-nozom-pos.js")
	);
}

function is_pos_navigation(url, request) {
	if (request.mode !== "navigate") return false;
	return p_includes_pos(url.pathname);
}

function p_includes_pos(pathname) {
	return (
		pathname === "/app/point-of-sale" ||
		pathname.startsWith("/app/point-of-sale/") ||
		pathname === "/desk/point-of-sale" ||
		pathname.startsWith("/desk/point-of-sale") ||
		pathname.includes("/point-of-sale")
	);
}

async function cache_first(request) {
	const cache = await caches.open(ASSET_CACHE);
	const cached = await cache.match(request, { ignoreSearch: false });
	if (cached) {
		fetch(request)
			.then((response) => {
				if (response && response.ok) cache.put(request, response.clone());
			})
			.catch(() => {});
		return cached;
	}
	// Fall back to previous asset cache generations before network.
	const keys = await caches.keys();
	for (const key of keys) {
		if (!key.startsWith(PREV_ASSET_PREFIX) || key === ASSET_CACHE) continue;
		const prev = await caches.open(key);
		const hit = await prev.match(request, { ignoreSearch: false });
		if (hit) return hit;
	}
	const response = await fetch(request);
	if (response && response.ok) {
		cache.put(request, response.clone());
	}
	return response;
}

async function network_first_shell(request) {
	const cache = await caches.open(SHELL_CACHE);
	try {
		const response = await fetch(request);
		if (response && response.ok) {
			cache.put(request, response.clone());
		}
		return response;
	} catch (e) {
		const cached = await cache.match(request);
		if (cached) return cached;
		const keys = await caches.keys();
		for (const key of keys) {
			if (!key.startsWith(PREV_SHELL_PREFIX) || key === SHELL_CACHE) continue;
			const prev = await caches.open(key);
			const hit = await prev.match(request);
			if (hit) return hit;
		}
		return new Response(
			"<h1>NOZOM POS offline</h1><p>Connection unavailable. Open POS online once to prepare the application shell.</p>",
			{ status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
		);
	}
}

self.addEventListener("install", (event) => {
	event.waitUntil(
		(async () => {
			try {
				const cache = await caches.open(ASSET_CACHE);
				await cache.addAll(PRECACHE_URLS.map((u) => new Request(u, { cache: "reload" })));
				// Activate only after required precache succeeds.
				await self.skipWaiting();
			} catch (e) {
				// Failed update must preserve previous eligible shell — do not claim yet.
				console.warn("NOZOM POS SW install precache failed; keeping previous shell", e);
			}
		})()
	);
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		(async () => {
			const keys = await caches.keys();
			const current = new Set([ASSET_CACHE, SHELL_CACHE]);
			// Keep one previous generation for rollback; delete older orphans only.
			const asset_gens = keys.filter((k) => k.startsWith(PREV_ASSET_PREFIX)).sort();
			const shell_gens = keys.filter((k) => k.startsWith(PREV_SHELL_PREFIX)).sort();
			const keep = new Set(current);
			if (asset_gens.length) keep.add(asset_gens[asset_gens.length - 1]);
			if (shell_gens.length > 1) keep.add(shell_gens[shell_gens.length - 2]);
			await Promise.all(
				keys
					.filter((key) => key.startsWith("nozom-pos-") && !keep.has(key) && !current.has(key))
					.filter((key) => {
						// Never delete the immediate previous generation.
						if (asset_gens.length >= 2 && key === asset_gens[asset_gens.length - 2]) return false;
						if (shell_gens.length >= 2 && key === shell_gens[shell_gens.length - 2]) return false;
						return !current.has(key);
					})
					.map((key) => caches.delete(key))
			);
			await self.clients.claim();
		})()
	);
});

self.addEventListener("message", (event) => {
	const data = event.data || {};
	if (data.type === "NOZOM_POS_SKIP_WAITING") {
		self.skipWaiting();
		return;
	}
	if (data.type === "NOZOM_POS_CACHE_URLS" && Array.isArray(data.urls)) {
		event.waitUntil(
			(async () => {
				const cache = await caches.open(ASSET_CACHE);
				let ok = 0;
				let fail = 0;
				for (const url of data.urls) {
					try {
						// Same-origin static assets only — never cache /api/
						const abs = new URL(url, self.location.origin);
						if (abs.origin !== self.location.origin) continue;
						if (is_api_request(abs)) continue;
						const response = await fetch(abs.href, {
							cache: "reload",
							credentials: "same-origin",
						});
						if (response && response.ok) {
							await cache.put(abs.href, response.clone());
							ok += 1;
						} else {
							fail += 1;
						}
					} catch (e) {
						fail += 1;
					}
				}
				if (event.source) {
					event.source.postMessage({
						type: "NOZOM_POS_CACHE_RESULT",
						ok,
						fail,
						shell_version: SW_VERSION,
					});
				}
			})()
		);
	}
});

self.addEventListener("fetch", (event) => {
	const request = event.request;
	if (request.method !== "GET") {
		return;
	}

	const url = new URL(request.url);
	if (url.origin !== self.location.origin) {
		return;
	}

	// Never touch API — desk auth/mutations must stay network-only
	if (is_api_request(url)) {
		return;
	}

	if (is_nozom_or_pos_asset(url)) {
		event.respondWith(cache_first(request));
		return;
	}

	if (is_pos_navigation(url, request)) {
		event.respondWith(network_first_shell(request));
	}
});
