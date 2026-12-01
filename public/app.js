const API_BASE = (window.PORTAL_CONFIG?.apiBase || location.origin).replace(/\/+$/, "");
const savedCustomerTokensKey = "portal_customer_tokens";
const customerTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const labels = {
	open: "Offen",
	in_progress: "In Bearbeitung",
	waiting: "Rückfrage",
	completed: "Abgeschlossen",
	cancelled: "Storniert",
};
const state = {
	token: sessionStorage.getItem("portal_admin_token") || "",
	tickets: [],
	selected: null,
	filter: "all",
	search: "",
	customerToken: "",
};
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function escapeHtml(value = "") {
	return String(value).replace(/[&<>"']/g, (char) => ({
		"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
	})[char]);
}

function formatDate(value, options = { day: "2-digit", month: "short", year: "numeric" }) {
	if (!value) return "—";
	const date = new Date(`${value.replace(" ", "T")}Z`);
	return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat("de-DE", options).format(date);
}

function statusPill(status) {
	return `<span class="status-pill status-${escapeHtml(status)}">${escapeHtml(labels[status] || status)}</span>`;
}

async function api(path, options = {}) {
	const headers = new Headers(options.headers || {});
	if (state.token) headers.set("Authorization", `Bearer ${state.token}`);
	if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
	const response = await fetch(`${API_BASE}${path}`, { ...options, headers, cache: "no-store" });
	const type = response.headers.get("content-type") || "";
	if (!type.includes("application/json")) {
		if (!response.ok) throw new Error(`Anfrage fehlgeschlagen (${response.status}).`);
		return response;
	}
	const data = await response.json();
	if (!response.ok) {
		if (response.status === 401 && path.startsWith("/api/admin/") && !path.endsWith("/login")) {
			state.token = "";
			sessionStorage.removeItem("portal_admin_token");
			showAdminLogin();
		}
		throw new Error(data.error || "Die Anfrage ist fehlgeschlagen.");
	}
	return data;
}

function notify(message, error = false) {
	const toast = $("#toast");
	toast.textContent = message;
	toast.classList.toggle("error", error);
	toast.classList.add("visible");
	clearTimeout(notify.timeout);
	notify.timeout = setTimeout(() => toast.classList.remove("visible"), 3600);
}

async function copyText(value) {
	try {
		await navigator.clipboard.writeText(value);
		notify("Link wurde in die Zwischenablage kopiert.");
	} catch {
		window.prompt("Kopieren Sie diesen privaten Link:", value);
	}
}

function customerUrl(token) {
	const link = new URL(location.pathname, location.origin);
	link.searchParams.set("access", token);
	return link.toString();
}

function readSavedCustomerTokens() {
	const stored = localStorage.getItem(savedCustomerTokensKey);
	if (stored === null) return [];
	const tokens = JSON.parse(stored);
	if (!Array.isArray(tokens) || tokens.some((token) => typeof token !== "string" || !customerTokenPattern.test(token))) {
		throw new Error("Die gespeicherte Auftragsliste ist ungültig.");
	}
	return [...new Set(tokens)];
}

function rememberCustomerToken(token) {
	try {
		const tokens = readSavedCustomerTokens();
		if (!tokens.includes(token)) localStorage.setItem(savedCustomerTokensKey, JSON.stringify([token, ...tokens]));
	} catch {
		notify("Der Auftragslink konnte nicht dauerhaft in diesem Browser gespeichert werden.", true);
	}
}

async function loadSavedOrders() {
	const list = $("#saved-order-list");
	let tokens;
	try {
		tokens = readSavedCustomerTokens();
	} catch {
		list.innerHTML = `<div class="empty-list">Die gespeicherte Auftragsliste ist nicht verfügbar.</div>`;
		notify("Die gespeicherten Aufträge konnten nicht gelesen werden.", true);
		return;
	}
	if (!tokens.length) {
		list.innerHTML = `<div class="empty-list saved-orders-empty">Noch keine Aufträge gespeichert.<a class="button button-dark" href="#new">Neuer Auftrag <span aria-hidden="true">↗</span></a></div>`;
		return;
	}

	list.innerHTML = `<div class="empty-list">Aufträge werden geladen …</div>`;
	const rows = await Promise.all(tokens.map(async (token, index) => {
		try {
			const { ticket } = await api(`/api/customer/${encodeURIComponent(token)}`);
			return `<article class="saved-order">
				<div class="saved-order-info"><strong>${escapeHtml(ticket.title)}</strong><span>Auftrag #${ticket.id} · ${formatDate(ticket.created_at)}</span></div>
				<div class="saved-order-actions">${statusPill(ticket.status)}<button class="small-button" data-open-saved-order="${index}">Öffnen</button></div>
			</article>`;
		} catch {
			return `<article class="saved-order">
				<div class="saved-order-info"><strong>Auftrag nicht verfügbar</strong><span>Der Auftrag ist aktuell nicht erreichbar.</span></div>
				<button class="small-button" data-open-saved-order="${index}">Erneut versuchen</button>
			</article>`;
		}
	}));
	list.innerHTML = rows.join("");
	$$("[data-open-saved-order]", list).forEach((button) => button.addEventListener("click", () => {
		const token = tokens[Number(button.dataset.openSavedOrder)];
		if (!token) return;
		history.replaceState({}, "", customerUrl(token));
		loadCustomer(token);
	}));
}

function displayView() {
	const view = location.hash.slice(1);
	const customerToken = new URLSearchParams(location.search).get("access");
	const hasDirectAccess = Boolean(customerToken && !view);
	$("#home-view").classList.toggle("hidden", ["new", "status", "admin"].includes(view) || Boolean(customerToken));
	$("#new-view").classList.toggle("hidden", view !== "new");
	$("#status-view").classList.toggle("hidden", view !== "status" && !hasDirectAccess);
	$("#admin-view").classList.toggle("hidden", view !== "admin");
	$$("[data-nav]").forEach((link) => link.classList.toggle("active", link.dataset.nav === view));
	if (view === "admin") {
		if (state.token) loadDashboard();
		else showAdminLogin();
	}
	if (view === "status") {
		$("#customer-view").classList.add("hidden");
		loadSavedOrders();
	} else if (hasDirectAccess) loadCustomer(customerToken);
}

$("#request-form").addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = event.currentTarget;
	const button = $("button[type=submit]", form);
	try {
		button.disabled = true;
		$(".submit-label", button).textContent = "Wird gesendet …";
		const result = await api("/api/tickets", {
			method: "POST",
			body: JSON.stringify(Object.fromEntries(new FormData(form))),
		});
		rememberCustomerToken(result.token);
		const url = customerUrl(result.token);
		history.replaceState({}, "", url);
		await loadCustomer(result.token);
		$("#home-view").classList.add("hidden");
		$("#new-view").classList.add("hidden");
		$("#status-view").classList.remove("hidden");
		window.scrollTo({ top: 0, behavior: "smooth" });
		notify("Gesendet. Der Link bleibt in diesem Browser gespeichert.");
	} catch (error) {
		notify(error.message, true);
	} finally {
		button.disabled = false;
		$(".submit-label", button).textContent = "Absenden";
	}
});

async function loadCustomer(token) {
	state.customerToken = token;
	$("#saved-orders").classList.add("hidden");
	$("#customer-view").classList.remove("hidden");
	$("#customer-view").innerHTML = `<div class="panel customer-ticket">Lädt …</div>`;
	try {
		const data = await api(`/api/customer/${encodeURIComponent(token)}`);
		rememberCustomerToken(token);
		renderCustomer(data);
	} catch (error) {
		$("#customer-view").innerHTML = `<div class="panel customer-ticket"><span class="eyebrow">ZUGANG NICHT MÖGLICH</span><h2 style="margin-top:12px">Dieser Auftrag ist nicht verfügbar.</h2><p>${escapeHtml(error.message)}</p><a class="text-link" href="#status">Zur Auftragsübersicht →</a></div>`;
	}
}

function renderMessages(messages, ownSender, includeInternal = false) {
	const visible = includeInternal ? messages : messages.filter((message) => !message.is_internal);
	if (!visible.length) 	return `<div class="empty-list">Noch keine Nachrichten.</div>`;
	return visible.map((message) => {
		const note = Boolean(message.is_internal);
		const own = message.sender === ownSender;
		const author = note ? "Interne Notiz" : message.sender === "admin" ? "Admin" : "Sie";
		return `<article class="message ${own ? "is-own" : ""} ${note ? "is-note" : ""}"><div class="message-meta"><span>${author}</span><time>${formatDate(message.created_at, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</time></div><div class="message-body">${escapeHtml(message.message)}</div></article>`;
	}).join("");
}

function renderCustomer(data) {
	const { ticket, messages } = data;
	$("#customer-view").innerHTML = `
		<section class="panel customer-ticket">
			<div class="customer-ticket-header"><div><span class="eyebrow">AUFTRAG #${ticket.id} · EINGEREICHT AM ${formatDate(ticket.created_at)}</span><h1>${escapeHtml(ticket.title)}</h1></div>${statusPill(ticket.status)}</div>
			${ticket.description ? `<p>${escapeHtml(ticket.description)}</p>` : ""}
		</section>
		<section class="panel conversation-panel"><div class="panel-title"><h2>Nachrichten</h2></div><div id="customer-messages" class="messages-list">${renderMessages(messages, "customer")}</div><form id="customer-message-form" class="message-form"><label class="sr-only" for="customer-message">Nachricht</label><textarea id="customer-message" maxlength="5000" placeholder="Nachricht …" required></textarea><button class="button button-dark" type="submit">Senden <span aria-hidden="true">→</span></button></form></section>`;
	$("#customer-message-form").addEventListener("submit", async (event) => {
		event.preventDefault();
		const message = $("#customer-message").value.trim();
		if (!message) return;
		try {
			await api(`/api/customer/${encodeURIComponent(state.customerToken)}/messages`, { method: "POST", body: JSON.stringify({ message }) });
			const fresh = await api(`/api/customer/${encodeURIComponent(state.customerToken)}`);
			renderCustomer(fresh);
		} catch (error) {
			notify(error.message, true);
		}
	});
}

$("#login-form").addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = event.currentTarget;
	const button = $("button[type=submit]", form);
	button.disabled = true;
	try {
		const result = await api("/api/admin/login", { method: "POST", body: JSON.stringify({ password: new FormData(form).get("password") }) });
		state.token = result.token;
		sessionStorage.setItem("portal_admin_token", result.token);
		form.reset();
		await loadDashboard();
		notify("Sie sind angemeldet.");
	} catch (error) {
		notify(error.message, true);
	} finally {
		button.disabled = false;
	}
});

function showAdminLogin() {
	$("#admin-login").classList.remove("hidden");
	$("#dashboard").classList.add("hidden");
}

async function loadDashboard() {
	$("#admin-login").classList.add("hidden");
	$("#dashboard").classList.remove("hidden");
	try {
		state.tickets = await api("/api/admin/tickets");
		renderDashboard();
		if (state.selected) await selectTicket(state.selected);
	} catch (error) {
		if (state.token) notify(error.message, true);
	}
}

function renderDashboard() {
	const counts = Object.fromEntries([...Object.keys(labels), "all"].map((key) => [key, key === "all" ? state.tickets.length : state.tickets.filter((ticket) => ticket.status === key).length]));
	$("#stats").innerHTML = `
		<div class="stat-card"><div class="stat-label">Alle Aufträge</div><div class="stat-value">${counts.all}<small>gesamt</small></div></div>
		<div class="stat-card"><div class="stat-label">Offen</div><div class="stat-value">${counts.open}<small>neu eingegangen</small></div></div>
		<div class="stat-card"><div class="stat-label">In Bearbeitung</div><div class="stat-value">${counts.in_progress}<small>aktiv</small></div></div>
		<div class="stat-card"><div class="stat-label">Warten</div><div class="stat-value">${counts.waiting}<small>Rückfragen</small></div></div>`;
	const tickets = state.tickets.filter((ticket) => (state.filter === "all" || ticket.status === state.filter) &&
		`${ticket.title} ${ticket.customer_name} ${ticket.id}`.toLowerCase().includes(state.search.toLowerCase()));
	$("#ticket-list").innerHTML = tickets.length ? tickets.map((ticket) => `
		<div class="ticket-item ${state.selected === ticket.id ? "selected" : ""}" data-ticket="${ticket.id}">
			<div><div class="ticket-item-title">#${ticket.id} &nbsp;${escapeHtml(ticket.title)}</div><div class="ticket-item-sub"><span>${escapeHtml(ticket.customer_name)}</span></div></div>
			<div>${statusPill(ticket.status)}<div class="ticket-item-date">${formatDate(ticket.updated_at, { day: "2-digit", month: "short" })}</div></div>
		</div>`).join("") : `<div class="empty-list">${state.search ? "Nichts gefunden." : "Keine Aufträge."}</div>`;
	$$(".ticket-item").forEach((item) => item.addEventListener("click", () => selectTicket(Number(item.dataset.ticket))));
	$$(".filter-chip").forEach((chip) => {
		chip.classList.toggle("active", chip.dataset.filter === state.filter);
		chip.onclick = () => {
			state.filter = chip.dataset.filter;
			$$(".filter-chip").forEach((entry) => entry.classList.toggle("active", entry === chip));
			renderDashboard();
		};
	});
	if (state.selected && state.tickets.some((ticket) => ticket.id === state.selected)) renderTicketDetail();
	else if (!state.selected) showEmptyDetail();
}

$("#ticket-search").addEventListener("input", (event) => {
	state.search = event.target.value;
	renderDashboard();
});

function showEmptyDetail() {
	$("#ticket-detail").classList.add("empty-detail");
	$("#ticket-detail").innerHTML = `<h3>Auftrag auswählen</h3><p>Hier kannst du ihn bearbeiten oder löschen.</p>`;
}

async function selectTicket(id) {
	state.selected = id;
	renderDashboard();
	$("#ticket-detail").classList.remove("empty-detail");
	$("#ticket-detail").innerHTML = `<div class="empty-list">Auftrag wird geladen …</div>`;
	try {
		const [ticket, messages] = await Promise.all([
			api(`/api/admin/tickets/${id}`),
			api(`/api/admin/tickets/${id}/messages`),
		]);
		if (state.selected !== id) return;
		renderTicketDetail(ticket, messages);
	} catch (error) {
		notify(error.message, true);
	}
}

function renderTicketDetail(ticket = state.tickets.find((item) => item.id === state.selected), messages = []) {
	if (!ticket) return showEmptyDetail();
	const panel = $("#ticket-detail");
	panel.classList.remove("empty-detail");
	panel.innerHTML = `
		<div class="detail-header"><div><span class="eyebrow">AUFTRAG #${ticket.id}</span><h2>${escapeHtml(ticket.title)}</h2><div class="subtle-text">Eingegangen am ${formatDate(ticket.created_at)}</div></div><button id="delete-ticket" class="small-button danger" type="button">Auftrag löschen</button></div>
		<div class="detail-fields">
			<label>Name<input id="edit-name" value="${escapeHtml(ticket.customer_name)}" maxlength="120" /></label>
			<label>Titel<input id="edit-title" value="${escapeHtml(ticket.title)}" maxlength="200" /></label>
			<label>Status<select id="edit-status">${Object.entries(labels).map(([key, label]) => `<option value="${key}" ${ticket.status === key ? "selected" : ""}>${label}</option>`).join("")}</select></label>
			<label class="description-field">Beschreibung<textarea id="edit-description" maxlength="10000" rows="3">${escapeHtml(ticket.description || "")}</textarea></label>
		</div>
		<div class="detail-actions"><button id="save-ticket" class="small-button">Änderungen speichern</button><button id="create-link" class="small-button">↗ Kundenlink erstellen</button><button id="revoke-link" class="small-button danger">Link widerrufen</button></div>
		<div class="detail-section"><div class="detail-section-title">Nachrichten & interne Notizen</div><div id="admin-messages" class="messages-list">${renderMessages(messages, "admin", true)}</div>
			<form id="admin-message-form" class="message-form"><label class="sr-only" for="admin-message">Antwort oder Notiz</label><textarea id="admin-message" maxlength="5000" placeholder="Antwort oder interne Notiz …" required></textarea><select id="message-kind" aria-label="Nachrichtentyp"><option value="reply">Kunde</option><option value="note">Intern</option></select><button class="button button-dark" type="submit">Senden</button></form>
		</div>`;

	$("#save-ticket", panel).onclick = async () => {
		try {
			await api(`/api/admin/tickets/${ticket.id}`, { method: "PATCH", body: JSON.stringify({
				customer_name: $("#edit-name", panel).value,
				title: $("#edit-title", panel).value,
				description: $("#edit-description", panel).value,
				status: $("#edit-status", panel).value,
			}) });
			notify("Auftrag wurde aktualisiert.");
			await refreshTicket(ticket.id);
		} catch (error) { notify(error.message, true); }
	};
	$("#edit-status", panel).onchange = async (event) => {
		try {
			await api(`/api/admin/tickets/${ticket.id}`, { method: "PATCH", body: JSON.stringify({ status: event.target.value }) });
			await refreshTicket(ticket.id);
		} catch (error) { notify(error.message, true); }
	};
	$("#create-link", panel).onclick = async () => {
		try {
			const result = await api(`/api/admin/tickets/${ticket.id}/link`, { method: "POST" });
			await copyText(customerUrl(result.token));
		} catch (error) { notify(error.message, true); }
	};
	$("#revoke-link", panel).onclick = async () => {
		if (!confirm("Alle bestehenden Kundenlinks für diesen Auftrag widerrufen?")) return;
		try {
			const result = await api(`/api/admin/tickets/${ticket.id}/revoke-link`, { method: "POST" });
			notify(`${result.revoked_links} Kundenlink(s) widerrufen.`);
		} catch (error) { notify(error.message, true); }
	};
	$("#delete-ticket", panel).onclick = async () => {
		if (!confirm(`Auftrag #${ticket.id} und alle zugehörigen Daten unwiderruflich löschen?`)) return;
		try {
			await api(`/api/admin/tickets/${ticket.id}`, { method: "DELETE" });
			state.tickets = state.tickets.filter((item) => item.id !== ticket.id);
			state.selected = null;
			renderDashboard();
			notify("Auftrag wurde gelöscht.");
		} catch (error) { notify(error.message, true); }
	};
	$("#admin-message-form", panel).onsubmit = async (event) => {
		event.preventDefault();
		const message = $("#admin-message", panel).value.trim();
		try {
			await api(`/api/admin/tickets/${ticket.id}/messages`, {
				method: "POST",
				body: JSON.stringify({ message, is_internal: $("#message-kind", panel).value === "note" }),
			});
			const messages = await api(`/api/admin/tickets/${ticket.id}/messages`);
			renderTicketDetail(ticket, messages);
			notify("Nachricht wurde gespeichert.");
		} catch (error) { notify(error.message, true); }
	};
}

async function refreshTicket(id) {
	const [ticket, messages] = await Promise.all([
		api(`/api/admin/tickets/${id}`),
		api(`/api/admin/tickets/${id}/messages`),
	]);
	state.tickets = state.tickets.map((item) => item.id === id ? ticket : item);
	renderDashboard();
	renderTicketDetail(ticket, messages);
}

$("#new-ticket-button").addEventListener("click", () => $("#create-dialog").showModal());
$(".dialog-close").addEventListener("click", () => $("#create-dialog").close());
$("#create-dialog").addEventListener("click", (event) => {
	if (event.target === $("#create-dialog")) $("#create-dialog").close();
});
$("#create-ticket-form").addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = event.currentTarget;
	const values = Object.fromEntries(new FormData(form));
	try {
		const result = await api("/api/admin/tickets", { method: "POST", body: JSON.stringify(values) });
		$("#create-dialog").close();
		form.reset();
		state.selected = result.ticket_id;
		await loadDashboard();
		await copyText(customerUrl(result.token));
	} catch (error) { notify(error.message, true); }
});

$("#logout-button").addEventListener("click", async () => {
	try { await api("/api/admin/logout", { method: "POST" }); } catch { /* Local session is always cleared. */ }
	state.token = "";
	state.tickets = [];
	state.selected = null;
	sessionStorage.removeItem("portal_admin_token");
	showAdminLogin();
	notify("Sie wurden abgemeldet.");
});

window.addEventListener("hashchange", displayView);
displayView();
