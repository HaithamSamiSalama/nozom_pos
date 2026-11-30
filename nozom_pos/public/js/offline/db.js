frappe.provide("nozom_pos.offline");

/**
 * Minimal IndexedDB helper for NOZOM POS local-first.
 * No external deps — reusable later inside a desktop shell.
 */
nozom_pos.offline.db = (() => {
	const DB_NAME = "nozom_pos_offline";
	// Stage 07: additive immutable catalog generation stores + keep Stage 05 staging.
	// Stage 13: additive immutable customer/address master generation stores.
	// Stage 17: additive volatile stock + customer financial stores.
	// Stage 34: additive print_packages store for offline print format cache.
	// Stage 55: additive checkout_attempts store for durable sale identity / recovery.
	const DB_VERSION = 13;
	const STORES = [
		"config",
		"items",
		"meta",
		"tx_queue",
		"active_cart",
		"recent_orders",
		"customers",
		"item_groups",
		"customer_queue",
		"local_drafts",
		"addresses",
		"address_queue",
		"catalog_staging_items",
		"catalog_staging_groups",
		"catalog_items",
		"catalog_groups",
		"master_customers",
		"master_addresses",
		"volatile_stock",
		"volatile_finance",
		"print_packages",
		"checkout_attempts",
	];

	let db_promise = null;

	function open() {
		if (db_promise) return db_promise;

		db_promise = new Promise((resolve, reject) => {
			if (typeof indexedDB === "undefined" && typeof window !== "undefined" && !window.indexedDB) {
				reject(new Error("IndexedDB is not available"));
				return;
			}
			const idb = (typeof indexedDB !== "undefined" && indexedDB) || window.indexedDB;
			if (!idb) {
				reject(new Error("IndexedDB is not available"));
				return;
			}

			const request = idb.open(DB_NAME, DB_VERSION);

			request.onblocked = () => {
				console.warn(
					"NOZOM POS IndexedDB open blocked — close other POS tabs so the schema can upgrade."
				);
			};

			request.onupgradeneeded = (event) => {
				const db = event.target.result;
				STORES.forEach((name) => {
					if (!db.objectStoreNames.contains(name)) {
						db.createObjectStore(name, { keyPath: "id" });
					}
				});
			};

			request.onsuccess = () => {
				const database = request.result;
				database.onversionchange = () => {
					try {
						database.close();
					} catch (e) {
						/* ignore */
					}
					db_promise = null;
					console.warn(
						"NOZOM POS IndexedDB versionchange — connection closed for upgrade."
					);
				};
				resolve(database);
			};
			request.onerror = () => {
				db_promise = null;
				reject(request.error || new Error("IndexedDB open failed"));
			};
		});

		return db_promise;
	}

	function with_store(store_name, mode, fn) {
		return with_stores([store_name], mode, (stores) => fn(stores[store_name]));
	}

	/**
	 * Run work against one or more stores in a single IndexedDB transaction.
	 * `fn` must schedule all IDB requests synchronously (no await between requests).
	 */
	function with_stores(store_names, mode, fn) {
		return open().then(
			(db) =>
				new Promise((resolve, reject) => {
					const tx = db.transaction(store_names, mode);
					const stores = {};
					store_names.forEach((name) => {
						stores[name] = tx.objectStore(name);
					});
					let result;
					try {
						result = fn(stores, tx);
					} catch (e) {
						try {
							tx.abort();
						} catch (abortErr) {
							/* ignore */
						}
						reject(e);
						return;
					}
					tx.oncomplete = () => resolve(result);
					tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed"));
					tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
				})
		);
	}

	function request_to_promise(request) {
		return new Promise((resolve, reject) => {
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
	}

	async function get(store_name, id) {
		const db = await open();
		return request_to_promise(db.transaction(store_name, "readonly").objectStore(store_name).get(id));
	}

	async function put(store_name, record) {
		await with_store(store_name, "readwrite", (store) => store.put(record));
		return record;
	}

	async function remove(store_name, id) {
		await with_store(store_name, "readwrite", (store) => store.delete(id));
	}

	async function get_all(store_name) {
		const db = await open();
		return request_to_promise(db.transaction(store_name, "readonly").objectStore(store_name).getAll());
	}

	async function put_many(store_name, records) {
		if (!records?.length) return;
		await with_store(store_name, "readwrite", (store) => {
			records.forEach((record) => store.put(record));
		});
	}

	async function clear(store_name) {
		await with_store(store_name, "readwrite", (store) => store.clear());
	}

	async function count(store_name) {
		const db = await open();
		return request_to_promise(db.transaction(store_name, "readonly").objectStore(store_name).count());
	}

	/**
	 * Atomic read-modify-write inside one IndexedDB readwrite transaction.
	 * `mutator(current)` runs after get; return the next record, null to delete,
	 * or { __abort: true, reason } to abort without writing.
	 */
	function atomic_update(store_name, id, mutator) {
		return open().then(
			(db) =>
				new Promise((resolve, reject) => {
					const tx = db.transaction(store_name, "readwrite");
					const store = tx.objectStore(store_name);
					let outcome = null;
					const getReq = store.get(id);
					getReq.onsuccess = () => {
						try {
							const next = mutator(getReq.result);
							if (next && next.__abort) {
								outcome = next;
								return;
							}
							if (next === null) {
								store.delete(id);
								outcome = { deleted: true, previous: getReq.result };
							} else if (next !== undefined) {
								store.put(next);
								outcome = { record: next };
							} else {
								outcome = { record: getReq.result, unchanged: true };
							}
						} catch (e) {
							try {
								tx.abort();
							} catch (abortErr) {
								/* ignore */
							}
							reject(e);
						}
					};
					getReq.onerror = () => reject(getReq.error);
					tx.oncomplete = () => resolve(outcome);
					tx.onerror = () => reject(tx.error || new Error("IndexedDB atomic_update failed"));
					tx.onabort = () => {
						if (outcome && outcome.__abort) {
							resolve(outcome);
							return;
						}
						reject(tx.error || new Error("IndexedDB atomic_update aborted"));
					};
				})
		);
	}

	return {
		DB_NAME,
		DB_VERSION,
		STORES,
		open,
		get,
		put,
		remove,
		get_all,
		put_many,
		clear,
		count,
		with_store,
		with_stores,
		atomic_update,
		request_to_promise,
	};
})();
