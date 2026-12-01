const statuses = new Set(["open", "in_progress", "waiting", "completed", "cancelled"]);

function json(data, status = 200, headers = {}) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
	});
}

function randomToken() {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

async function sha256(value) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readJson(request, limit = 64 * 1024) {
	const length = Number(request.headers.get("Content-Length") || 0);
	if (length > limit || !request.body) return null;
	try {
		const reader = request.body.getReader();
		const chunks = [];
		let total = 0;
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > limit) {
				await reader.cancel();
				return null;
			}
			chunks.push(value);
		}
		const body = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			body.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return JSON.parse(new TextDecoder().decode(body));
	} catch {
		return null;
	}
}

function constantTimeEqual(left, right) {
	const length = Math.max(left.length, right.length);
	let difference = left.length ^ right.length;
	for (let index = 0; index < length; index += 1) {
		difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
	}
	return difference === 0;
}

async function authorizeAdmin(request, env) {
	const bearer = request.headers.get("Authorization") || "";
	const match = bearer.match(/^Bearer ([A-Za-z0-9_-]{43})$/);
	if (!match) return false;
	const session = await env.auftragsportal_db
		.prepare("SELECT id FROM admin_sessions WHERE token_hash = ? AND expires_at > datetime('now')")
		.bind(await sha256(match[1]))
		.first();
	return Boolean(session);
}

async function rateLimit(db, key, maxAttempts, windowMinutes) {
	await db.prepare("DELETE FROM public_rate_limits WHERE window_started <= datetime('now', '-1 day')").run();
	const olderThan = `-${windowMinutes} minutes`;
	const result = await db
		.prepare(
			`INSERT INTO public_rate_limits (key_hash, attempts, window_started)
			VALUES (?, 1, datetime('now'))
			ON CONFLICT(key_hash) DO UPDATE SET
				attempts = CASE WHEN window_started <= datetime('now', ?) THEN 1 ELSE attempts + 1 END,
				window_started = CASE WHEN window_started <= datetime('now', ?) THEN datetime('now') ELSE window_started END
			RETURNING attempts`,
		)
		.bind(key, olderThan, olderThan)
		.first();
	return result.attempts > maxAttempts;
}

async function issueTicket(env, fields) {
	const { title, description, customer_name } = fields;
	const inserted = await env.auftragsportal_db
		.prepare(
			"INSERT INTO tickets (title, description, customer_name) VALUES (?, ?, ?) RETURNING id",
		)
		.bind(title, description, customer_name)
		.first();
	const id = inserted.id;
	const token = randomToken();
	try {
		await env.auftragsportal_db
			.prepare("INSERT INTO ticket_tokens (ticket_id, token_hash) VALUES (?, ?)")
			.bind(id, await sha256(token))
			.run();
		return { id, token };
	} catch (error) {
		await env.auftragsportal_db.prepare("DELETE FROM tickets WHERE id = ?").bind(id).run();
		throw error;
	}
}

async function handleCustomer(request, env, match) {
	const tokenHash = await sha256(match[1]);
	const access = await env.auftragsportal_db
		.prepare("SELECT ticket_id FROM ticket_tokens WHERE token_hash = ? AND revoked_at IS NULL")
		.bind(tokenHash)
		.first();
	if (!access) return json({ error: "Ungültiger oder widerrufener Zugangslink." }, 403);

	const ticketId = access.ticket_id;

	if (match[2] && request.method === "POST") {
		const data = await readJson(request);
		const message = typeof data?.message === "string" ? data.message.trim() : "";
		if (!message || message.length > 5000) return json({ error: "Nachricht muss 1 bis 5000 Zeichen enthalten." }, 400);
		if (await rateLimit(env.auftragsportal_db, await sha256(`message:${tokenHash}`), 20, 15)) {
			return json({ error: "Zu viele Nachrichten. Bitte versuchen Sie es später erneut." }, 429);
		}
		const [result] = await env.auftragsportal_db.batch([
			env.auftragsportal_db.prepare("INSERT INTO messages (ticket_id, sender, message) VALUES (?, 'customer', ?)").bind(ticketId, message),
			env.auftragsportal_db.prepare("UPDATE tickets SET updated_at = datetime('now') WHERE id = ?").bind(ticketId),
		]);
		return json({ success: true, message_id: result.meta.last_row_id }, 201);
	}

	if (request.method !== "GET") return json({ error: "Methode nicht erlaubt." }, 405);
	const ticket = await env.auftragsportal_db
		.prepare("SELECT id, title, description, status, created_at, updated_at FROM tickets WHERE id = ?")
		.bind(ticketId)
		.first();
	if (!ticket) return json({ error: "Auftrag nicht gefunden." }, 404);
	const messages = await env.auftragsportal_db
		.prepare(
			"SELECT id, sender, message, created_at FROM messages WHERE ticket_id = ? AND is_internal = 0 ORDER BY created_at, id",
		)
		.bind(ticketId)
		.all();
	return json({ success: true, ticket, messages: messages.results });
}

async function handleAdmin(request, env, path) {
	const db = env.auftragsportal_db;
	if (path === "/api/admin/login" && request.method === "POST") {
		if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 8) {
			return json({ error: "Admin-Passwort ist auf dem Server nicht sicher konfiguriert." }, 503);
		}
		await db.prepare("DELETE FROM admin_sessions WHERE expires_at <= datetime('now')").run();
		await db.prepare("DELETE FROM login_attempts WHERE window_started <= datetime('now', '-1 day')").run();
		const ip = request.headers.get("CF-Connecting-IP") || "unknown";
		const ipHash = await sha256(ip);
		const attempt = await db
			.prepare(
				`INSERT INTO login_attempts (ip_hash, attempts, window_started)
				VALUES (?, 1, datetime('now'))
				ON CONFLICT(ip_hash) DO UPDATE SET
					attempts = CASE WHEN window_started <= datetime('now', '-15 minutes') THEN 1 ELSE attempts + 1 END,
					window_started = CASE WHEN window_started <= datetime('now', '-15 minutes') THEN datetime('now') ELSE window_started END
				RETURNING attempts`,
			)
			.bind(ipHash)
			.first();
		if (attempt.attempts > 10) return json({ error: "Zu viele Anmeldeversuche. Bitte später erneut versuchen." }, 429);

		const data = await readJson(request);
		const password = typeof data?.password === "string" ? data.password : "";
		if (!constantTimeEqual(await sha256(password), await sha256(env.ADMIN_PASSWORD))) {
			return json({ error: "Anmeldung fehlgeschlagen." }, 401);
		}
		await db.prepare("DELETE FROM login_attempts WHERE ip_hash = ?").bind(ipHash).run();
		const token = randomToken();
		await db
			.prepare("INSERT INTO admin_sessions (token_hash, expires_at) VALUES (?, datetime('now', '+12 hours'))")
			.bind(await sha256(token))
			.run();
		return json({ success: true, token, expires_in: 43200 });
	}

	if (path === "/api/admin/logout" && request.method === "POST") {
		const token = (request.headers.get("Authorization") || "").match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
		if (token) await db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").bind(await sha256(token)).run();
		return json({ success: true });
	}

	if (!(await authorizeAdmin(request, env))) return json({ error: "Admin-Anmeldung erforderlich." }, 401);

	if (path === "/api/admin/tickets" && request.method === "GET") {
		const result = await db.prepare("SELECT * FROM tickets ORDER BY updated_at DESC, id DESC").all();
		return json(result.results);
	}

	const messageMatch = path.match(/^\/api\/admin\/tickets\/(\d+)\/messages$/);
	if (messageMatch) {
		const id = Number(messageMatch[1]);
		if (request.method === "GET") {
			const result = await db
				.prepare("SELECT id, sender, message, is_internal, created_at FROM messages WHERE ticket_id = ? ORDER BY created_at, id")
				.bind(id)
				.all();
			return json(result.results);
		}
		if (request.method === "POST") {
			const data = await readJson(request);
			const message = typeof data?.message === "string" ? data.message.trim() : "";
			if (!message || message.length > 5000) return json({ error: "Nachricht muss 1 bis 5000 Zeichen enthalten." }, 400);
			const ticket = await db.prepare("SELECT id FROM tickets WHERE id = ?").bind(id).first();
			if (!ticket) return json({ error: "Auftrag nicht gefunden." }, 404);
			const internal = data.is_internal === true ? 1 : 0;
			const [result] = await db.batch([
				db.prepare("INSERT INTO messages (ticket_id, sender, message, is_internal) VALUES (?, 'admin', ?, ?)").bind(id, message, internal),
				db.prepare("UPDATE tickets SET updated_at = datetime('now') WHERE id = ?").bind(id),
			]);
			return result.meta.changes
				? json({ success: true, message_id: result.meta.last_row_id }, 201)
				: json({ error: "Auftrag nicht gefunden." }, 404);
		}
	}

	const linkMatch = path.match(/^\/api\/admin\/tickets\/(\d+)\/(link|revoke-link)$/);
	if (linkMatch && request.method === "POST") {
		const id = Number(linkMatch[1]);
		const ticket = await db.prepare("SELECT id FROM tickets WHERE id = ?").bind(id).first();
		if (!ticket) return json({ error: "Auftrag nicht gefunden." }, 404);
		if (linkMatch[2] === "revoke-link") {
			const result = await db
				.prepare("UPDATE ticket_tokens SET revoked_at = datetime('now') WHERE ticket_id = ? AND revoked_at IS NULL")
				.bind(id)
				.run();
			return json({ success: true, revoked_links: result.meta.changes });
		}
		const token = randomToken();
		await db.batch([
			db.prepare("UPDATE ticket_tokens SET revoked_at = datetime('now') WHERE ticket_id = ? AND revoked_at IS NULL").bind(id),
			db.prepare("INSERT INTO ticket_tokens (ticket_id, token_hash) VALUES (?, ?)").bind(id, await sha256(token)),
		]);
		return json({ success: true, token });
	}

	const ticketMatch = path.match(/^\/api\/admin\/tickets(?:\/(\d+))?$/);
	if (ticketMatch) {
		const id = ticketMatch[1] ? Number(ticketMatch[1]) : null;
		if (request.method === "POST" && !id) {
			const data = await readJson(request);
			const fields = validateTicketFields(data);
			if (fields.error) return json({ error: fields.error }, 400);
			const ticket = await issueTicket(env, fields.value);
			return json({ success: true, ticket_id: ticket.id, token: ticket.token }, 201);
		}
		if (!id) return json({ error: "Methode nicht erlaubt." }, 405);
		if (request.method === "GET") {
			const ticket = await db.prepare("SELECT * FROM tickets WHERE id = ?").bind(id).first();
			return ticket ? json(ticket) : json({ error: "Auftrag nicht gefunden." }, 404);
		}
		if (request.method === "PATCH") {
			const data = await readJson(request);
			if (!data || typeof data !== "object" || Array.isArray(data)) return json({ error: "Ungültige Anfrage." }, 400);
			const allowed = ["title", "description", "customer_name", "status"];
			const entries = Object.entries(data).filter(([key]) => allowed.includes(key));
			if (!entries.length || entries.some(([key, value]) => typeof value !== "string")) {
				return json({ error: "Keine gültigen Änderungen." }, 400);
			}
			for (const [key, value] of entries) {
				if ((key === "title" && (!value.trim() || value.length > 200)) ||
					(key === "customer_name" && (!value.trim() || value.length > 120)) ||
					(key === "description" && value.length > 10000) ||
					(key === "status" && !statuses.has(value))) return json({ error: "Ungültige Feldwerte." }, 400);
			}
			const result = await db
				.prepare(`UPDATE tickets SET ${entries.map(([key]) => `${key} = ?`).join(", ")}, updated_at = datetime('now') WHERE id = ?`)
				.bind(...entries.map(([, value]) => value.trim()), id)
				.run();
			return result.meta.changes ? json({ success: true }) : json({ error: "Auftrag nicht gefunden." }, 404);
		}
		if (request.method === "DELETE") {
			await db.prepare("DELETE FROM ticket_tokens WHERE ticket_id = ?").bind(id).run();
			const result = await db.prepare("DELETE FROM tickets WHERE id = ?").bind(id).run();
			if (!result.meta.changes) return json({ error: "Auftrag nicht gefunden." }, 404);
			return json({ success: true });
		}
	}
	return json({ error: "Route nicht gefunden." }, 404);
}

function validateTicketFields(data) {
	if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "Ungültige Anfrage." };
	const fields = {
		title: typeof data.title === "string" ? data.title.trim() : "",
		description: typeof data.description === "string" ? data.description.trim() : "",
		customer_name: typeof data.customer_name === "string" ? data.customer_name.trim() : "",
	};
	if (!fields.title || fields.title.length > 200 || !fields.customer_name || fields.customer_name.length > 120 ||
		fields.description.length > 10000) {
		return { error: "Bitte prüfen Sie Name und Titel." };
	}
	return { value: fields };
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const configuredOrigins = (env.CORS_ORIGINS || "").split(",").map((origin) => origin.trim()).filter(Boolean);
		const requestOrigin = request.headers.get("Origin");
		const allowedOrigin = requestOrigin && (requestOrigin === url.origin || configuredOrigins.includes(requestOrigin));
		const cors = allowedOrigin
			? {
					"Access-Control-Allow-Origin": requestOrigin,
					"Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
					"Access-Control-Allow-Headers": "Content-Type, Authorization",
					"Access-Control-Expose-Headers": "Content-Disposition",
					Vary: "Origin",
				}
			: {};
		const secureHeaders = {
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			...cors,
		};
		if (requestOrigin && !allowedOrigin) return json({ error: "Origin nicht erlaubt." }, 403, secureHeaders);
		if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: secureHeaders });

		try {
			if (url.pathname === "/api/health" && request.method === "GET") return json({ success: true }, 200, secureHeaders);
			const customerMatch = url.pathname.match(/^\/api\/customer\/([A-Za-z0-9_-]{43})(\/messages)?$/);
			if (customerMatch) return await handleCustomer(request, env, customerMatch).then((response) => addHeaders(response, secureHeaders));
			if (url.pathname.startsWith("/api/admin/")) {
				return await handleAdmin(request, env, url.pathname).then((response) => addHeaders(response, secureHeaders));
			}

			if (url.pathname === "/api/tickets" && request.method === "POST") {
				const sourceIp = request.headers.get("CF-Connecting-IP") || "unknown";
				if (await rateLimit(env.auftragsportal_db, await sha256(`submission:${sourceIp}`), 8, 15)) {
					return json({ error: "Zu viele Anfragen. Bitte versuchen Sie es später erneut." }, 429, secureHeaders);
				}
				if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
					return json({ error: "Bitte senden Sie die Auftragsdaten als JSON." }, 400, secureHeaders);
				}
				const data = await readJson(request);
				const fields = validateTicketFields(data);
				if (fields.error) return json({ error: fields.error }, 400, secureHeaders);
				const ticket = await issueTicket(env, fields.value);
				return json({ success: true, ticket_id: ticket.id, token: ticket.token }, 201, secureHeaders);
			}
			if (url.pathname.startsWith("/api/")) return json({ error: "Route nicht gefunden." }, 404, secureHeaders);
			return addHeaders(await env.ASSETS.fetch(request), secureHeaders);
		} catch (error) {
			const safePath = url.pathname.replace(/^\/api\/customer\/[A-Za-z0-9_-]{43}/, "/api/customer/[redacted]");
			console.error("Request failed", { path: safePath, method: request.method, error: String(error) });
			return json({ error: "Interner Serverfehler." }, 500, secureHeaders);
		}
	},
};

function addHeaders(response, headers) {
	const combined = new Headers(response.headers);
	for (const [key, value] of Object.entries(headers)) combined.set(key, value);
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers: combined });
}
