import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index.js";
import schema from "../schema.sql?raw";

const testEnv = Object.assign(Object.create(env), {
	ADMIN_PASSWORD: "testpass1",
	CORS_ORIGINS: "https://portal.example",
});
const schemaStatements = schema.replace(/--.*$/gm, "").split(";").map((statement) => statement.trim()).filter(Boolean);

async function call(path, options = {}) {
	const request = new Request(`https://api.example${path}`, options);
	return worker.fetch(request, testEnv);
}

async function createTicket() {
	const response = await call("/api/tickets", {
		method: "POST",
		headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
		body: JSON.stringify({
			customer_name: "Mara Beispiel",
			title: "Webseite überarbeiten",
			description: "Bitte das Kontaktformular aktualisieren.",
		}),
	});
	return { response, data: await response.json() };
}

async function login() {
	const response = await call("/api/admin/login", {
		method: "POST",
		headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.20" },
		body: JSON.stringify({ password: testEnv.ADMIN_PASSWORD }),
	});
	return response.json();
}

describe("Auftragsportal API", () => {
	beforeEach(async () => {
		for (const statement of schemaStatements) await env.auftragsportal_db.prepare(statement).run();
		for (const table of ["messages", "attachments", "ticket_tokens", "tickets", "admin_sessions", "login_attempts", "public_rate_limits"]) {
			await env.auftragsportal_db.prepare(`DELETE FROM ${table}`).run();
		}
	});

	it("reports health and rejects an unconfigured browser origin", async () => {
		const healthy = await call("/api/health");
		expect(healthy.status).toBe(200);
		expect(await healthy.json()).toEqual({ success: true });

		const blocked = await call("/api/health", { headers: { Origin: "https://attacker.example" } });
		expect(blocked.status).toBe(403);
	});

	it("creates private customer access and keeps internal notes private", async () => {
		const { response, data } = await createTicket();
		expect(response.status).toBe(201);
		expect(data.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

		const customer = await call(`/api/customer/${data.token}`);
		expect(customer.status).toBe(200);
		expect((await customer.json()).ticket.title).toBe("Webseite überarbeiten");
		const customerMessage = await call(`/api/customer/${data.token}/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ message: "Ich ergänze noch ein Detail." }),
		});
		expect(customerMessage.status).toBe(201);

		const session = await login();
		const adminHeaders = { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" };
		const note = await call(`/api/admin/tickets/${data.ticket_id}/messages`, {
			method: "POST",
			headers: adminHeaders,
			body: JSON.stringify({ message: "Nur intern sichtbar", is_internal: true }),
		});
		expect(note.status).toBe(201);

		const customerView = await call(`/api/customer/${data.token}`);
		expect(JSON.stringify(await customerView.json())).not.toContain("Nur intern sichtbar");
		const adminView = await call(`/api/admin/tickets/${data.ticket_id}/messages`, { headers: adminHeaders });
		expect((await adminView.json()).find((message) => message.message === "Nur intern sichtbar").is_internal).toBe(1);

		const revoked = await call(`/api/admin/tickets/${data.ticket_id}/revoke-link`, {
			method: "POST",
			headers: { Authorization: `Bearer ${session.token}` },
		});
		expect(revoked.status).toBe(200);
		expect((await call(`/api/customer/${data.token}`)).status).toBe(403);
	});

	it("allows an admin to delete a ticket and its related records", async () => {
		const { response, data } = await createTicket();
		expect(response.status).toBe(201);
		await call(`/api/customer/${data.token}/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ message: "Bitte löschen." }),
		});

		const session = await login();
		const deleted = await call(`/api/admin/tickets/${data.ticket_id}`, {
			method: "DELETE",
			headers: { Authorization: `Bearer ${session.token}` },
		});
		expect(deleted.status).toBe(200);
		expect((await call(`/api/customer/${data.token}`)).status).toBe(403);
		expect(await env.auftragsportal_db.prepare("SELECT id FROM tickets WHERE id = ?").bind(data.ticket_id).first()).toBeNull();
		expect((await env.auftragsportal_db.prepare("SELECT COUNT(*) AS count FROM messages WHERE ticket_id = ?").bind(data.ticket_id).first()).count).toBe(0);
		expect((await env.auftragsportal_db.prepare("SELECT COUNT(*) AS count FROM ticket_tokens WHERE ticket_id = ?").bind(data.ticket_id).first()).count).toBe(0);
	});

	it("requires an admin session and limits login attempts", async () => {
		expect((await call("/api/admin/tickets")).status).toBe(401);
		for (let attempt = 0; attempt < 10; attempt += 1) {
			await call("/api/admin/login", {
				method: "POST",
				headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.30" },
				body: JSON.stringify({ password: "wrong-password" }),
			});
		}
		const blocked = await call("/api/admin/login", {
			method: "POST",
			headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.30" },
			body: JSON.stringify({ password: testEnv.ADMIN_PASSWORD }),
		});
		expect(blocked.status).toBe(429);
	});

	it("submits orders as JSON and does not provide file upload routes", async () => {
		const { response, data } = await createTicket();
		expect(response.status).toBe(201);

		const customerView = await call(`/api/customer/${data.token}`);
		expect(customerView.status).toBe(200);
		expect(await customerView.json()).not.toHaveProperty("attachments");

		const legacyUpload = new FormData();
		legacyUpload.set("customer_name", "Mara");
		legacyUpload.set("title", "Datei-Upload");
		legacyUpload.append("files", new Blob(["datei"], { type: "text/plain" }), "datei.txt");
		expect((await call("/api/tickets", {
			method: "POST",
			headers: { "CF-Connecting-IP": "198.51.100.40" },
			body: legacyUpload,
		})).status).toBe(400);

		expect((await call(`/api/customer/${data.token}/files`, { method: "POST", body: legacyUpload })).status).toBe(404);
		const session = await login();
		expect((await call(`/api/admin/tickets/${data.ticket_id}/files`, {
			method: "POST",
			headers: { Authorization: `Bearer ${session.token}` },
			body: legacyUpload,
		})).status).toBe(404);
	});

	it("validates order fields", async () => {
		const invalid = await call("/api/tickets", {
			method: "POST",
			headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.50" },
			body: JSON.stringify({ title: "Kein Formular" }),
		});
		expect(invalid.status).toBe(400);

	});
});
