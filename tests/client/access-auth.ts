import assert from "node:assert/strict";
import { AccessAuth } from "../../src/auth/accessAuth";
import { AccessError, accessFetch, installAccessHttp, readAccessResponse } from "../../src/auth/accessHttp";
import { ACCESS_REDIRECT_URI, AccessProvider, type AccessProfile } from "../../src/auth/accessProvider";
import { suite } from "../harness";

const s = suite("access-auth");
const profile: AccessProfile = { resource: "https://sync.example.com", issuer: "https://team.cloudflareaccess.com", vaultId: "vault-one" };
const metadataPath = "/.well-known/cloudflare-access-protected-resource/";
const issuerPath = "/.well-known/oauth-authorization-server";
const authorization = `${profile.issuer}/authorization`;
const tokenEndpoint = `${profile.issuer}/token`;
const revokeEndpoint = `${profile.issuer}/revoke`;
const registration = `${profile.issuer}/register`;
const resourcePath = "/vault/vault-one/sync/exchange";

function json(value: unknown, status = 200, headers?: Record<string, string>): Response {
	return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function tokens(accessToken = "oauth:access", refreshToken: string | undefined = "oauth:grant"): Response {
	return json({ access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: 900, resource: profile.resource });
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { resolve, promise };
}

function fixture(options?: { requireIssuer?: boolean; tokenEndpoint?: string }) {
	const secrets = new Map<string, string>();
	const requests: { url: string; init?: RequestInit }[] = [];
	const api = {
		exchange: async (_form: URLSearchParams) => tokens(),
		lost: 0,
	};
	const callbacks: URL[] = [];
	const provider = new AccessProvider(async (request, init) => {
		const url = String(request);
		requests.push({ url, init });
		if (url === profile.resource + metadataPath) {
			return json({ resource: profile.resource, authorization_servers: [profile.issuer] });
		}
		if (url === profile.issuer + issuerPath) {
			return json({
				issuer: "team.cloudflareaccess.com",
				authorization_endpoint: authorization,
				token_endpoint: options?.tokenEndpoint ?? tokenEndpoint,
				revocation_endpoint: revokeEndpoint,
				registration_endpoint: registration,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				token_endpoint_auth_methods_supported: ["none"],
				authorization_response_iss_parameter_supported: options?.requireIssuer ?? true,
			});
		}
		if (url === registration) {
			return json({ client_id: "device-client", redirect_uris: [ACCESS_REDIRECT_URI], token_endpoint_auth_method: "none" }, 201);
		}
		if (url === tokenEndpoint && init?.body instanceof URLSearchParams) return await api.exchange(init.body);
		if (url === revokeEndpoint) return new Response(null, { status: 204 });
		throw new Error("unexpected provider request");
	});
	const build = (config = profile) => {
		const auth = new AccessAuth({
			secrets: {
				get: (key) => secrets.get(key) ?? null,
				set: (key, value) => {
					assert.match(key, /^[a-z0-9-]{1,64}$/);
					secrets.set(key, value);
				},
				remove: (key) => { secrets.delete(key); },
			},
			provider,
			openBrowser: (url) => { callbacks.push(new URL(url)); },
			onGrantLost: () => { api.lost++; },
		});
		auth.configure(config);
		return auth;
	};
	const auth = build();
	return {
		api, auth, build, requests, secrets,
		get browser() {
			const url = callbacks.at(-1);
			assert(url);
			return url;
		},
		async login() {
			await auth.beginSignIn();
			assert.equal(await auth.completeSignIn({
				state: this.browser.searchParams.get("state") ?? "",
				iss: profile.issuer,
				code: "code-one",
			}), "signed_in");
		},
	};
}

const isAccessError = (code: AccessError["code"]) => (error: unknown) => error instanceof AccessError && error.code === code;

s.test("default OAuth fetch uses a valid Window receiver", async () => {
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async function (this: unknown, request) {
			assert(this === undefined || this === globalThis);
			if (String(request) === profile.resource + metadataPath) {
				return json({ resource: profile.resource, authorization_servers: [profile.issuer] });
			}
			assert.equal(String(request), profile.issuer + issuerPath);
			return json({
				issuer: profile.issuer,
				authorization_endpoint: authorization,
				token_endpoint: tokenEndpoint,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				token_endpoint_auth_methods_supported: ["none"],
			});
		};
		const endpoints = await new AccessProvider().discover(profile, new AbortController().signal);
		assert.equal(endpoints.token, tokenEndpoint);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

s.test("PKCE, resource, exact redirect, issuer and vault are bound to a one-use login", async () => {
	const f = fixture();
	const other = f.build({ ...profile, vaultId: "vault-two" });
	await f.auth.beginSignIn();
	const browser = f.browser;
	assert.equal(browser.origin + browser.pathname, authorization);
	assert.equal(browser.searchParams.get("resource"), profile.resource);
	assert.equal(browser.searchParams.get("redirect_uri"), ACCESS_REDIRECT_URI);
	assert.equal(browser.searchParams.get("code_challenge_method"), "S256");
	const state = browser.searchParams.get("state") ?? "";
	const callback = { state, iss: profile.issuer, code: "bound-code" };
	await assert.rejects(other.completeSignIn(callback), isAccessError("invalid_callback"));
	await assert.rejects(f.auth.completeSignIn({ ...callback, state: "other-state" }), isAccessError("invalid_callback"));
	assert.equal(f.auth.state, "authorizing");
	assert.equal(await f.auth.completeSignIn(callback), "signed_in");
	await assert.rejects(f.auth.completeSignIn(callback), isAccessError("invalid_callback"));
	const form = f.requests.find(({ url }) => url === tokenEndpoint)?.init?.body;
	assert(form instanceof URLSearchParams);
	assert.equal(form.get("resource"), profile.resource);
	assert.equal(form.get("redirect_uri"), ACCESS_REDIRECT_URI);
	const verifier = form.get("code_verifier");
	assert(verifier);
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	assert.equal(Buffer.from(hash).toString("base64url"), browser.searchParams.get("code_challenge"));
	assert.equal(f.requests.find(({ url }) => url === tokenEndpoint)?.init?.redirect, "error");
	assert.equal(JSON.stringify([...f.secrets.values()]).includes("bound-code"), false);
	assert.equal(JSON.stringify([...f.secrets.values()]).includes(verifier), false);
	assert.equal(JSON.stringify([...f.secrets.values()]).includes("oauth:access"), false);
	f.auth.dispose();
	other.dispose();
});

s.test("wrong or missing issuer, credential-shaped params, cancellation and expiry cannot import a grant", async () => {
	const f = fixture();
	const callback = () => ({ state: f.browser.searchParams.get("state") ?? "", code: "code-one" });
	await f.auth.beginSignIn();
	await assert.rejects(f.auth.completeSignIn(callback()), isAccessError("invalid_callback"));
	await f.auth.beginSignIn();
	await assert.rejects(f.auth.completeSignIn({ ...callback(), iss: "https://wrong.example.com" }), isAccessError("invalid_callback"));
	await f.auth.beginSignIn();
	await assert.rejects(f.auth.completeSignIn({
		...callback(), iss: profile.issuer, access_token: "bad",
	}), isAccessError("invalid_callback"));
	await f.auth.beginSignIn();
	assert.equal(await f.auth.completeSignIn({ state: callback().state, iss: profile.issuer, error: "access_denied" }), "cancelled");
	await f.auth.beginSignIn();
	f.auth.cancelSignIn();
	await assert.rejects(f.auth.completeSignIn({ ...callback(), iss: profile.issuer }), isAccessError("invalid_callback"));
	await f.auth.beginSignIn();
	const now = Date.now;
	try {
		Date.now = () => now() + 6 * 60_000;
		await assert.rejects(f.auth.completeSignIn({ ...callback(), iss: profile.issuer }), isAccessError("invalid_callback"));
	} finally {
		Date.now = now;
	}
	assert.equal(f.requests.filter(({ url }) => url === registration).length, 1);
	assert.equal(f.requests.filter(({ url }) => url === tokenEndpoint).length, 0);
	f.auth.dispose();
});

s.test("discovery refuses unpinned endpoints and a configured public client bypasses registration", async () => {
	const untrusted = fixture({ tokenEndpoint: "https://wrong.example.com/token" });
	await assert.rejects(untrusted.auth.beginSignIn(), isAccessError("configuration"));
	assert.equal(untrusted.secrets.size, 0);
	const f = fixture();
	const auth = f.build({ ...profile, clientId: "approved-public-client" });
	await auth.beginSignIn();
	assert.equal(f.browser.searchParams.get("client_id"), "approved-public-client");
	assert.equal(f.requests.filter(({ url }) => url === registration).length, 0);
	auth.dispose();
});

s.test("concurrent expired requests share refresh, and all await replacement persistence", async () => {
	const f = fixture();
	await f.login();
	const resumed = f.build();
	f.auth.dispose();
	const session = resumed.sessionFor(profile.resource);
	const response = deferred<Response>();
	let refreshes = 0;
	f.api.exchange = async (form) => {
		assert.equal(form.get("resource"), profile.resource);
		assert.equal(form.get("grant_type"), "refresh_token");
		assert.equal(form.get("refresh_token"), "oauth:grant");
		refreshes++;
		return await response.promise;
	};
	const waiters = Array.from({ length: 5 }, () => resumed.tokenFor(session.signal));
	response.resolve(tokens("oauth:fresh", "oauth:rotated"));
	assert.deepEqual(await Promise.all(waiters), Array.from({ length: 5 }, () => "oauth:fresh"));
	assert.equal(refreshes, 1);
	assert(JSON.stringify([...f.secrets.values()]).includes("oauth:rotated"));
	f.api.exchange = async (form) => {
		assert.equal(form.get("refresh_token"), "oauth:rotated");
		return json({ access_token: "oauth:replacement", token_type: "Bearer", expires_in: 900 });
	};
	assert.equal(await resumed.tokenFor(session.signal, "oauth:fresh"), "oauth:replacement");
	assert(JSON.stringify([...f.secrets.values()]).includes("oauth:rotated"));
	resumed.dispose();
});

s.test("transient refresh failures retain the grant and invalid_grant disconnects only after clearing it", async () => {
	const f = fixture();
	await f.login();
	const resumed = f.build();
	const session = resumed.sessionFor(profile.resource);
	let attempts = 0;
	f.api.exchange = async () => {
		attempts++;
		return json({ error: "temporarily_unavailable" }, 429, { "Retry-After": "5" });
	};
	await assert.rejects(resumed.tokenFor(session.signal), isAccessError("transient"));
	await assert.rejects(resumed.tokenFor(session.signal), isAccessError("transient"));
	assert.equal(attempts, 1);
	assert(JSON.stringify([...f.secrets.values()]).includes("oauth:grant"));
	const now = Date.now;
	try {
		Date.now = () => now() + 6_000;
		f.api.exchange = async () => json({ error: "invalid_grant" }, 400);
		await assert.rejects(resumed.tokenFor(session.signal), isAccessError("sign_in_required"));
	} finally {
		Date.now = now;
	}
	assert.equal(f.api.lost, 1);
	assert.equal(session.signal.aborted, true);
	assert.equal(resumed.state, "sign_in_required");
	assert(!JSON.stringify([...f.secrets.values()]).includes("oauth:grant"));
	resumed.dispose();
	f.auth.dispose();
});

s.test("late refresh/login cannot overwrite logout, a new grant or a new profile", async () => {
	const f = fixture();
	await f.login();
	const began = deferred<void>();
	const oldResponse = deferred<Response>();
	f.api.exchange = async () => { began.resolve(); return await oldResponse.promise; };
	const session = f.auth.sessionFor(profile.resource);
	const late = assert.rejects(f.auth.tokenFor(session.signal, "oauth:access"), isAccessError("stale_session"));
	await began.promise;
	assert.equal(await f.auth.signOut(), "confirmed");
	const revocation = f.requests.find(({ url }) => url === revokeEndpoint);
	assert(revocation?.init?.body instanceof URLSearchParams);
	assert.equal(revocation.init.body.get("token"), "oauth:grant");
	assert.equal(revocation.init.redirect, "error");
	f.api.exchange = async () => tokens("oauth:next", "oauth:next-grant");
	await f.login();
	oldResponse.resolve(tokens("oauth:late", "oauth:late-grant"));
	await late;
	assert(JSON.stringify([...f.secrets.values()]).includes("oauth:next-grant"));
	assert(!JSON.stringify([...f.secrets.values()]).includes("oauth:late-grant"));

	await f.auth.signOut();
	await f.auth.beginSignIn();
	const codeStarted = deferred<void>();
	const oldCode = deferred<Response>();
	f.api.exchange = async () => { codeStarted.resolve(); return await oldCode.promise; };
	const lateLogin = assert.rejects(f.auth.completeSignIn({
		code: "old-code", state: f.browser.searchParams.get("state") ?? "", iss: profile.issuer,
	}), isAccessError("stale_session"));
	await codeStarted.promise;
	f.auth.configure({ ...profile, vaultId: "other-room" });
	oldCode.resolve(tokens("oauth:late", "oauth:late-grant"));
	await lateLogin;
	assert(!JSON.stringify([...f.secrets.values()]).includes("oauth:late-grant"));
	assert.equal(f.auth.state, "sign_in_required");
	f.auth.dispose();
});

s.test("resource requests pin host/vault/header scope, ignore ambient cookies and only replay a challenged body once", async () => {
	const f = fixture();
	await f.login();
	const originalFetch = globalThis.fetch;
	const unbind = installAccessHttp(f.auth, () => "app-token");
	const calls: RequestInit[] = [];
	const body = new Uint8Array([1, 9, 4]);
	try {
		await assert.rejects(accessFetch("https://redirect.example.com", resourcePath, "app-token"), isAccessError("invalid_profile"));
		await assert.rejects(accessFetch(profile.resource, "//redirect.example.com/vault/vault-one/sync/exchange", "app-token"), isAccessError("invalid_profile"));
		await assert.rejects(accessFetch(profile.resource, "/vault/other-room/sync/exchange", "app-token"), isAccessError("invalid_profile"));
		await assert.rejects(accessFetch(profile.resource, "/vault/vault-one/auth/ticket", "app-token"), isAccessError("invalid_profile"));
		await assert.rejects(accessFetch(profile.resource, resourcePath, "other-token"), isAccessError("yaos_token_rejected"));
		f.api.exchange = async () => tokens("oauth:refreshed", "oauth:rotated");
		globalThis.fetch = async (request, init) => {
			assert.equal(String(request), profile.resource + resourcePath);
			assert(init);
			calls.push(init);
			body.fill(0);
			return calls.length === 1
				? json({ error: "invalid_token" }, 401, { "WWW-Authenticate": 'Bearer realm="OAuth", error="invalid_token"' })
				: json({ receipt: true });
		};
		const result = await accessFetch(profile.resource, resourcePath, "app-token", {
			body, method: "POST", headers: { Authorization: "override", "X-YAOS-Token": "override" },
			credentials: "include", redirect: "follow",
		});
		assert.equal(result.ok, true);
		assert.equal(calls.length, 2);
		for (const init of calls) {
			assert.deepEqual(init.body, new Uint8Array([1, 9, 4]));
			assert.equal(init.credentials, "omit");
			assert.equal(init.redirect, "error");
			assert.equal(new Headers(init.headers).get("X-YAOS-Token"), "app-token");
		}
		assert.equal(new Headers(calls[0]?.headers).get("Authorization"), "Bearer oauth:access");
		assert.equal(new Headers(calls[1]?.headers).get("Authorization"), "Bearer oauth:refreshed");
	} finally {
		globalThis.fetch = originalFetch;
		unbind();
		f.auth.dispose();
	}
});

s.test("a second Access bearer challenge fences the rejected grant and permits a fresh login", async () => {
	const f = fixture();
	await f.login();
	const unbind = installAccessHttp(f.auth, () => "app-token");
	const originalFetch = globalThis.fetch;
	try {
		let calls = 0;
		globalThis.fetch = async () => {
			calls++;
			return json({ error: "invalid_token", resource_metadata: profile.resource + metadataPath }, 401);
		};
		f.api.exchange = async () => tokens("oauth:rejected", "oauth:rotated");
		await assert.rejects(accessFetch(profile.resource, resourcePath, "app-token"), isAccessError("sign_in_required"));
		assert.equal(calls, 2);
		assert.equal(f.api.lost, 1);
		assert.equal(f.auth.state, "sign_in_required");
		assert(!JSON.stringify([...f.secrets.values()]).includes("oauth:rotated"));
		await f.login();
		assert.equal(f.auth.state, "signed_in");
	} finally {
		globalThis.fetch = originalFetch;
		unbind();
		f.auth.dispose();
	}
});

s.test("an expired Worker assertion refreshes once and retries the protected request", async () => {
	const f = fixture();
	await f.login();
	const unbind = installAccessHttp(f.auth, () => "app-token");
	const originalFetch = globalThis.fetch;
	try {
		let calls = 0;
		globalThis.fetch = async (_request, init) => {
			calls++;
			if (calls === 1) return json({ error: "access_required" }, 401);
			assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer oauth:refreshed");
			return json({ ok: true });
		};
		f.api.exchange = async () => tokens("oauth:refreshed", "oauth:rotated");
		const response = await accessFetch(profile.resource, resourcePath, "app-token");
		assert.equal(response.status, 200);
		assert.equal(calls, 2);
		assert.equal(f.auth.state, "signed_in");
	} finally {
		globalThis.fetch = originalFetch;
		unbind();
		f.auth.dispose();
	}
});

s.test("policy, YAOS denial and cross-origin redirects never trigger refresh", async () => {
	const f = fixture();
	await f.login();
	const unbind = installAccessHttp(f.auth, () => "app-token");
	const originalFetch = globalThis.fetch;
	try {
		const scenarios: Array<[Response, AccessError["code"]]> = [
			[json({ error: "permission_denied" }, 403), "permission_denied"],
			[json({ error: "yaos_token_rejected" }, 401), "yaos_token_rejected"],
			[new Response(null, { status: 302, headers: { Location: "https://elsewhere.example.com/" } }), "invalid_response"],
			[new Response("login", { headers: { "Content-Type": "text/html" } }), "invalid_response"],
		];
		let calls = 0;
		for (const [response, code] of scenarios) {
			globalThis.fetch = async (_request, init) => {
				calls++;
				assert.equal(init?.redirect, "error");
				return response;
			};
			await assert.rejects(accessFetch(profile.resource, resourcePath, "app-token"), isAccessError(code));
		}
		assert.equal(calls, scenarios.length);
		assert.equal(f.requests.filter(({ url }) => url === tokenEndpoint).length, 1);
	} finally {
		globalThis.fetch = originalFetch;
		unbind();
		f.auth.dispose();
	}
});

s.test("a late resource response after logout is fenced even if the adapter fulfills the aborted request", async () => {
	const f = fixture();
	await f.login();
	const unbind = installAccessHttp(f.auth, () => "app-token");
	const originalFetch = globalThis.fetch;
	const started = deferred<AbortSignal | undefined | null>();
	const response = deferred<Response>();
	try {
		globalThis.fetch = async (_request, init) => {
			started.resolve(init?.signal);
			return await response.promise;
		};
		const pending = assert.rejects(accessFetch(profile.resource, resourcePath, "app-token"), isAccessError("stale_session"));
		const signal = await started.promise;
		await f.auth.signOut();
		assert.equal(signal?.aborted, true);
		response.resolve(json({ receipt: "old" }));
		await pending;
	} finally {
		globalThis.fetch = originalFetch;
		unbind();
		f.auth.dispose();
	}
});

s.test("without AbortSignal.any, caller cancellation and logout fence body reads until completion", async () => {
	const originalAny = Object.getOwnPropertyDescriptor(AbortSignal, "any");
	const originalFetch = globalThis.fetch;
	const f = fixture();
	await f.login();
	const unbind = installAccessHttp(f.auth, () => "app-token");
	try {
		Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true });
		let requestSignal: AbortSignal | null | undefined;
		globalThis.fetch = async (_request, init) => {
			requestSignal = init?.signal;
			return json({ ok: true });
		};
		const controller = new AbortController();
		const response = await accessFetch(profile.resource, resourcePath, "app-token", { signal: controller.signal });
		await readAccessResponse(response, (res) => res.text());
		controller.abort();
		assert.equal(requestSignal?.aborted, false, "completed reads release their listeners");

		for (const source of ["caller", "logout"]) {
			const caller = new AbortController();
			const pendingResponse = await accessFetch(profile.resource, resourcePath, "app-token", { signal: caller.signal });
			const body = deferred<string>();
			const pendingRead = assert.rejects(readAccessResponse(pendingResponse, () => body.promise), isAccessError("stale_session"));
			if (source === "caller") caller.abort();
			else await f.auth.signOut();
			assert.equal(requestSignal?.aborted, true);
			body.resolve("late");
			await pendingRead;
		}
	} finally {
		if (originalAny) Object.defineProperty(AbortSignal, "any", originalAny);
		else Reflect.deleteProperty(AbortSignal, "any");
		globalThis.fetch = originalFetch;
		unbind();
		f.auth.dispose();
	}
});

await s.done();
