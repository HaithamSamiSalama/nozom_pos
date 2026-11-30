frappe.provide("nozom_pos.offline");

/**
 * Stage 43 — quote-aware, nesting-aware restricted Jinja expression/tag renderer.
 * Never uses eval / Function / arbitrary JS execution.
 * Fail closed with OFFLINE_PRINT_FORMAT_UNSUPPORTED.
 */
nozom_pos.offline.print_jinja = (() => {
	const UNSUPPORTED = "OFFLINE_PRINT_FORMAT_UNSUPPORTED";

	function unsupported(detail) {
		const err = new Error(detail || "Unsupported Jinja construct for offline printing.");
		err.nozom_code = UNSUPPORTED;
		throw err;
	}

	function get_path(ctx, path) {
		if (!path) return undefined;
		const parts = String(path).trim().split(".");
		let cur = ctx;
		for (const p of parts) {
			if (cur == null) return undefined;
			if (Object.prototype.hasOwnProperty.call(cur, p) || (typeof cur === "object" && p in cur)) {
				cur = cur[p];
			} else {
				return undefined;
			}
		}
		return cur;
	}

	function truthy(v) {
		// Match Jinja/Python: 0, 0.0, "", null, undefined, false, [] are falsy.
		// Non-empty strings (including "0") remain truthy.
		if (Array.isArray(v)) return v.length > 0;
		if (v === 0) return false;
		return Boolean(v);
	}

	function escape_html(v) {
		return frappe.utils.escape_html(v == null ? "" : String(v));
	}

	/** Scan helpers: find split points outside quotes and at paren depth 0. */
	function split_top_level(expr, separators) {
		// separators: array of {re, len} matched as whole tokens at depth 0
		const s = String(expr);
		const parts = [];
		const ops = [];
		let buf = "";
		let depth = 0;
		let q = null;
		let i = 0;
		while (i < s.length) {
			const ch = s[i];
			if (q) {
				if (ch === "\\" && i + 1 < s.length) {
					buf += ch + s[i + 1];
					i += 2;
					continue;
				}
				if (ch === q) q = null;
				buf += ch;
				i += 1;
				continue;
			}
			if (ch === '"' || ch === "'") {
				q = ch;
				buf += ch;
				i += 1;
				continue;
			}
			if (ch === "(") {
				depth += 1;
				buf += ch;
				i += 1;
				continue;
			}
			if (ch === ")") {
				depth -= 1;
				buf += ch;
				i += 1;
				continue;
			}
			if (depth === 0) {
				let matched = null;
				for (const sep of separators) {
					if (s.slice(i, i + sep.len).toLowerCase() === sep.token) {
						// word boundary for alpha seps
						if (sep.word) {
							const before = i === 0 ? " " : s[i - 1];
							const after = s[i + sep.len] || " ";
							if (/[A-Za-z0-9_]/.test(before) || /[A-Za-z0-9_]/.test(after)) {
								continue;
							}
						}
						matched = sep;
						break;
					}
				}
				if (matched) {
					parts.push(buf.trim());
					ops.push(matched.token);
					buf = "";
					i += matched.len;
					continue;
				}
			}
			buf += ch;
			i += 1;
		}
		parts.push(buf.trim());
		return { parts, ops };
	}

	function split_args(raw) {
		const s = String(raw || "");
		const out = [];
		let buf = "";
		let depth = 0;
		let q = null;
		for (let i = 0; i < s.length; i++) {
			const ch = s[i];
			if (q) {
				if (ch === "\\" && i + 1 < s.length) {
					buf += ch + s[i + 1];
					i += 1;
					continue;
				}
				if (ch === q) q = null;
				buf += ch;
				continue;
			}
			if (ch === '"' || ch === "'") {
				q = ch;
				buf += ch;
				continue;
			}
			if (ch === "(") {
				depth += 1;
				buf += ch;
				continue;
			}
			if (ch === ")") {
				depth -= 1;
				buf += ch;
				continue;
			}
			if (ch === "," && depth === 0) {
				out.push(buf.trim());
				buf = "";
				continue;
			}
			buf += ch;
		}
		if (buf.trim()) out.push(buf.trim());
		return out;
	}

	function apply_filter(value, name, args) {
		if (name === "format") {
			const num = args[0];
			const fmt = String(value || "%.2f");
			const m = /%\.(\d+)f/.exec(fmt);
			const prec = m ? parseInt(m[1], 10) : 2;
			const n = Number(num);
			if (!Number.isFinite(n)) return "";
			return n.toFixed(prec);
		}
		if (name === "replace") {
			const from = args[0] == null ? "" : String(args[0]);
			const to = args[1] == null ? "" : String(args[1]);
			return String(value == null ? "" : value).split(from).join(to);
		}
		if (name === "e" || name === "escape") return escape_html(value);
		if (name === "safe") return value == null ? "" : String(value);
		if (name === "string") return value == null ? "" : String(value);
		if (name === "int") return parseInt(value, 10) || 0;
		if (name === "float") return Number(value) || 0;
		unsupported(`Unsupported filter: ${name}`);
	}

	function eval_expr(expr, ctx, helpers) {
		expr = String(expr || "").trim();
		if (!expr) return undefined;
		return parse_or(expr, ctx, helpers);
	}

	function parse_or(expr, ctx, helpers) {
		const { parts, ops } = split_top_level(expr, [{ token: "or", len: 2, word: true }]);
		if (parts.length === 1) return parse_and(parts[0], ctx, helpers);
		// Jinja/Python or: return first truthy value (not boolean)
		let val = parse_and(parts[0], ctx, helpers);
		for (let i = 1; i < parts.length; i++) {
			if (truthy(val)) return val;
			val = parse_and(parts[i], ctx, helpers);
		}
		return val;
	}

	function parse_and(expr, ctx, helpers) {
		const { parts } = split_top_level(expr, [{ token: "and", len: 3, word: true }]);
		if (parts.length === 1) return parse_not(parts[0], ctx, helpers);
		let val = parse_not(parts[0], ctx, helpers);
		for (let i = 1; i < parts.length; i++) {
			if (!truthy(val)) return val;
			val = parse_not(parts[i], ctx, helpers);
		}
		return val;
	}

	function parse_not(expr, ctx, helpers) {
		expr = expr.trim();
		if (/^not\b/.test(expr)) {
			const rest = expr.replace(/^not\s+/, "");
			return !truthy(parse_not(rest, ctx, helpers));
		}
		return parse_compare(expr, ctx, helpers);
	}

	function parse_compare(expr, ctx, helpers) {
		const { parts, ops } = split_top_level(expr, [
			{ token: "==", len: 2, word: false },
			{ token: "!=", len: 2, word: false },
			{ token: "<=", len: 2, word: false },
			{ token: ">=", len: 2, word: false },
			{ token: "<", len: 1, word: false },
			{ token: ">", len: 1, word: false },
		]);
		if (parts.length === 1) return parse_pipe(parts[0], ctx, helpers);
		if (parts.length !== 2) unsupported(`Chained comparison not supported: ${expr}`);
		const left = parse_pipe(parts[0], ctx, helpers);
		const right = parse_pipe(parts[1], ctx, helpers);
		switch (ops[0]) {
			case "==":
				return left == right;
			case "!=":
				return left != right;
			case "<":
				return left < right;
			case ">":
				return left > right;
			case "<=":
				return left <= right;
			case ">=":
				return left >= right;
			default:
				unsupported(`Unknown comparator: ${ops[0]}`);
		}
	}

	function parse_pipe(expr, ctx, helpers) {
		const { parts } = split_top_level(
			expr,
			[{ token: "|", len: 1, word: false }]
		);
		let val = parse_primary(parts[0], ctx, helpers);
		for (let i = 1; i < parts.length; i++) {
			const f = parts[i].trim();
			const m = /^([a-zA-Z_][a-zA-Z0-9_]*)(?:\((.*)\))?$/.exec(f);
			if (!m) unsupported(`Bad filter: ${f}`);
			const args = m[2] != null ? split_args(m[2]).map((a) => eval_expr(a, ctx, helpers)) : [];
			val = apply_filter(val, m[1], args);
		}
		return val;
	}

	function parse_primary(expr, ctx, helpers) {
		expr = String(expr || "").trim();
		if (!expr) return undefined;

		// Parenthesized group
		if (expr.startsWith("(") && expr.endsWith(")")) {
			// Ensure matching outer parens
			let depth = 0;
			let q = null;
			let wraps = true;
			for (let i = 0; i < expr.length; i++) {
				const ch = expr[i];
				if (q) {
					if (ch === q) q = null;
					continue;
				}
				if (ch === '"' || ch === "'") {
					q = ch;
					continue;
				}
				if (ch === "(") depth += 1;
				if (ch === ")") {
					depth -= 1;
					if (depth === 0 && i !== expr.length - 1) {
						wraps = false;
						break;
					}
				}
			}
			if (wraps && depth === 0) {
				return eval_expr(expr.slice(1, -1), ctx, helpers);
			}
		}

		// String literal
		if (
			(expr.startsWith('"') && expr.endsWith('"')) ||
			(expr.startsWith("'") && expr.endsWith("'"))
		) {
			return expr.slice(1, -1);
		}
		// Number
		if (/^-?\d+(\.\d+)?$/.test(expr)) return Number(expr);
		if (expr === "true" || expr === "True") return true;
		if (expr === "false" || expr === "False") return false;
		if (expr === "none" || expr === "None") return null;

		// Method call: obj.path.method(args...)  — balanced from first (
		const method = /^([a-zA-Z_][\w.]*)\.([a-zA-Z_][\w]*)\(([\s\S]*)\)$/.exec(expr);
		if (method && balanced_call(expr)) {
			const obj = get_path(ctx, method[1]);
			const name = method[2];
			const args = split_args(method[3]).map((a) => eval_expr(a, ctx, helpers));
			if (name === "get_formatted" && obj && typeof obj.get_formatted === "function") {
				return obj.get_formatted(args[0], args[1]);
			}
			if (name === "get" && obj && typeof obj.get === "function") {
				return obj.get(args[0], args[1]);
			}
			unsupported(`Unsupported method: ${name}`);
		}

		// Function call: helper(args...) including nested or inside args
		const fn = /^([a-zA-Z_][\w]*)\(([\s\S]*)\)$/.exec(expr);
		if (fn && balanced_call(expr)) {
			const name = fn[1];
			const args = split_args(fn[2]).map((a) => eval_expr(a, ctx, helpers));
			if (helpers && typeof helpers[name] === "function") {
				return helpers[name](...args);
			}
			unsupported(`Unsupported helper: ${name}`);
		}

		// Attribute / variable path
		if (/^[a-zA-Z_][\w.]*$/.test(expr)) {
			return get_path(ctx, expr);
		}

		unsupported(`Unsupported expression: ${expr}`);
	}

	function balanced_call(expr) {
		// First '(' must match the final ')'
		const open = expr.indexOf("(");
		if (open < 0 || !expr.endsWith(")")) return false;
		let depth = 0;
		let q = null;
		for (let i = open; i < expr.length; i++) {
			const ch = expr[i];
			if (q) {
				if (ch === q) q = null;
				continue;
			}
			if (ch === '"' || ch === "'") {
				q = ch;
				continue;
			}
			if (ch === "(") depth += 1;
			if (ch === ")") {
				depth -= 1;
				if (depth === 0) return i === expr.length - 1;
			}
		}
		return false;
	}

	function tokenize(src) {
		const tokens = [];
		const re = /(\{\%[\s\S]*?\%\}|\{\{[\s\S]*?\}\})/g;
		let last = 0;
		let m;
		while ((m = re.exec(src))) {
			if (m.index > last) {
				tokens.push({ type: "text", value: src.slice(last, m.index) });
			}
			const raw = m[0];
			if (raw.startsWith("{{")) {
				tokens.push({ type: "expr", value: raw.slice(2, -2).trim() });
			} else {
				tokens.push({ type: "tag", value: raw.slice(2, -2).trim() });
			}
			last = m.index + raw.length;
		}
		if (last < src.length) tokens.push({ type: "text", value: src.slice(last) });
		return tokens;
	}

	function parse_nodes(tokens) {
		let i = 0;
		function parse_until(stoppers) {
			const nodes = [];
			while (i < tokens.length) {
				const t = tokens[i];
				if (t.type === "tag") {
					const first = t.value.split(/\s+/)[0];
					if (stoppers.includes(first)) return nodes;
					if (first === "if") {
						nodes.push(parse_if());
						continue;
					}
					if (first === "for") {
						nodes.push(parse_for());
						continue;
					}
					if (first === "set") {
						nodes.push(parse_set());
						continue;
					}
					unsupported(`Unsupported tag: ${first}`);
				}
				nodes.push(t);
				i += 1;
			}
			return nodes;
		}

		function parse_if() {
			const node = { type: "if", branches: [] };
			while (i < tokens.length) {
				const t = tokens[i];
				const head = t.value;
				const kind = head.split(/\s+/)[0];
				i += 1;
				if (kind === "if" || kind === "elif") {
					const cond = head.replace(/^(if|elif)\s+/, "");
					const body = parse_until(["elif", "else", "endif"]);
					node.branches.push({ cond, body });
					continue;
				}
				if (kind === "else") {
					const body = parse_until(["endif"]);
					node.branches.push({ cond: null, body });
					continue;
				}
				if (kind === "endif") return node;
				unsupported("Malformed if block");
			}
			unsupported("Unclosed if");
		}

		function parse_for() {
			const head = tokens[i].value;
			i += 1;
			const m = /^for\s+([a-zA-Z_][\w]*)\s+in\s+(.+)$/.exec(head);
			if (!m) unsupported(`Bad for tag: ${head}`);
			const body = parse_until(["endfor"]);
			if (i >= tokens.length || tokens[i].value.split(/\s+/)[0] !== "endfor") {
				unsupported("Unclosed for");
			}
			i += 1;
			return { type: "for", item: m[1], iter: m[2].trim(), body };
		}

		function parse_set() {
			const head = tokens[i].value;
			i += 1;
			const m = /^set\s+([a-zA-Z_][\w]*)\s*=\s*(.+)$/.exec(head);
			if (!m) unsupported(`Bad set tag: ${head}`);
			return { type: "set", name: m[1], expr: m[2].trim() };
		}

		return parse_until([]);
	}

	function render_nodes(nodes, ctx, helpers, out) {
		for (const node of nodes) {
			if (node.type === "text") {
				out.push(node.value);
				continue;
			}
			if (node.type === "expr") {
				const val = eval_expr(node.value, ctx, helpers);
				// Narrow trusted HTML: only internally generated QR markers.
				// No global unescape, no customer/string HTML trust (XSS-safe).
				if (
					val &&
					typeof val === "object" &&
					val.__nozom_trusted_qr === true &&
					typeof val.html === "string"
				) {
					out.push(val.html);
				} else {
					out.push(escape_html(val == null ? "" : val));
				}
				continue;
			}
			if (node.type === "set") {
				ctx[node.name] = eval_expr(node.expr, ctx, helpers);
				continue;
			}
			if (node.type === "if") {
				for (const br of node.branches) {
					if (br.cond == null || truthy(eval_expr(br.cond, ctx, helpers))) {
						render_nodes(br.body, ctx, helpers, out);
						break;
					}
				}
				continue;
			}
			if (node.type === "for") {
				const iterable = eval_expr(node.iter, ctx, helpers) || [];
				const list = Array.isArray(iterable) ? iterable : [];
				for (const item of list) {
					const child = Object.assign(Object.create(ctx), { [node.item]: item });
					render_nodes(node.body, child, helpers, out);
				}
				continue;
			}
			unsupported("Unknown node");
		}
	}

	function render(template, context, helpers) {
		if (template == null) return "";
		const tokens = tokenize(String(template));
		const nodes = parse_nodes(tokens);
		const out = [];
		const ctx = Object.assign(Object.create(null), context || {});
		render_nodes(nodes, ctx, helpers || {}, out);
		return out.join("");
	}

	return {
		render,
		eval_expr,
		UNSUPPORTED,
		unsupported,
		truthy,
		split_args,
		split_top_level,
	};
})();
