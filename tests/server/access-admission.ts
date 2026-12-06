import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import worker from "../../server/src/index";
import { invalidateStoredServerConfigCache } from "../../server/src/routes/auth";
import { INTERNAL_EXCHANGE_PATH } from "../../server/src/routes/exchange";
import type { Env } from "../../server/src/routes/types";
import { ACCESS_SYNC_MEDIA_TYPE, MAX_WAIT_MS } from "../../server/src/shared/accessExchange";
import { MAX_ROOM_STATE_BYTES } from "../../server/src/shared/documentLimits";
import { suite } from "../harness";
import { FakeR2Bucket, makeConfigNamespace, makeEnv, makeTrapNamespace } from "../mocks/workerEnv";

const s = suite("access-admission");
const origin = "https://sync.example.test";
const issuer = "https://integration-test.cloudflareaccess.com";
const audience = "application-audience";
const owner = "owner@example.test";
const shared = "existing-shared-yaos-token";
const exchangePath = "/vault/existing-room/sync/exchange";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...keys.publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256" };
const network = globalThis.fetch;
let jwksCalls = 0;
globalThis.fetch = async (input) => {
	assert.equal(String(input), `${issuer}/cdn-cgi/access/certs`);
	jwksCalls++;
	return Response.json({ keys: [jwk] });
};

function assertion(extra: Record<string, unknown> = {}): string {
	const now = Math.floor(Date.now() / 1000);
	const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-key" })).toString("base64url");
	const body = Buffer.from(JSON.stringify({
		iss: issuer, aud: [audience], sub: "verified-subject", email: owner, iat: now - 1, exp: now + 120, ...extra,
	})).toString("base64url");
	const message = `${header}.${body}`;
	return `${message}.${sign("RSA-SHA256", Buffer.from(message), keys.privateKey).toString("base64url")}`;
}

function fixtures(overrides: Partial<Env> = {}) {
	const config = makeTrapNamespace("Unexpected YAOS_CONFIG call");
	const sync = makeTrapNamespace("Unexpected YAOS_SYNC call");
	const bucket = new FakeR2Bucket();
	const env = makeEnv({
		YAOS_VAULT_IDS: "room,existing-room,test-room",
		YAOS_AUTH_MODE: "access-plus-yaos",
		YAOS_PUBLIC_ORIGIN: origin,
		YAOS_ACCESS_TEAM_DOMAIN: issuer,
		YAOS_ACCESS_AUD: audience,
		YAOS_ACCESS_OWNER_EMAILS: owner,
		YAOS_CORS_ORIGINS: "app://obsidian.md",
		YAOS_CONFIG: config,
		YAOS_SYNC: sync,
		YAOS_BUCKET: bucket,
		...overrides,
	});
	const untouched = () => {
		assert.deepEqual(config.touched, []);
		assert.deepEqual(sync.touched, []);
		assert.deepEqual([...bucket.gets, ...bucket.heads, ...bucket.puts, ...bucket.deletes], []);
		assert.equal(bucket.listCalls, 0);
	};
	return { env, untouched };
}

async function expectError(request: Request, env: Env, status: number, error: string) {
	const response = await worker.fetch(request, env);
	assert.equal(response.status, status);
	assert.equal(response.headers.get("Cache-Control"), "no-store");
	assert.deepEqual(await response.json(), { error });
}

s.test("invalid routes, unconfigured mode and alternate hosts do not read bindings", async () => {
	const { env, untouched } = fixtures();
	for (const path of ["/__yaos/access-exchange", "/vault/room/sync/typo", "/vault/%/sync/exchange", "/vault/a%2Fb/sync/exchange"]) {
		await expectError(new Request(origin + path, { method: "POST" }), env, 404, "not_found");
	}
	await expectError(new Request(origin + exchangePath), env, 404, "not_found");
	await expectError(new Request(origin + "/api/auth/session", { method: "POST" }), env, 404, "not_found");
	for (const alternate of ["https://dev.workers.dev", "https://preview.workers.dev", "http://sync.example.test"]) {
		await expectError(new Request(alternate + exchangePath, { method: "POST" }), env, 403, "permission_denied");
	}
	await expectError(new Request(origin + exchangePath, { method: "POST", headers: { Host: "alternate.example.test" } }),
		env, 403, "permission_denied");
	await expectError(new Request(origin + "/api/capabilities"), { ...env, YAOS_AUTH_MODE: undefined }, 503, "server_misconfigured");
	untouched();
	assert.equal(jwksCalls, 0);
});

s.test("missing, forged, expired, wrong-audience and wrong-issuer assertions fail before bindings", async () => {
	const { env, untouched } = fixtures();
	const valid = assertion();
	const signatureIndex = valid.lastIndexOf(".") + 1;
	const forged = valid.slice(0, signatureIndex) + (valid[signatureIndex] === "a" ? "b" : "a") + valid.slice(signatureIndex + 1);
	for (const jwt of ["", "opaque-oauth-token", forged, assertion({ aud: ["other"] }),
		assertion({ iss: "https://untrusted.example.test" }), assertion({ exp: 1 })]) {
		const headers = new Headers({ Authorization: "Bearer opaque-oauth-token", "X-YAOS-Token": shared });
		if (jwt) headers.set("Cf-Access-Jwt-Assertion", jwt);
		await expectError(new Request(origin + exchangePath, { method: "POST", headers }), env, 401, "access_required");
	}
	assert.equal(jwksCalls, 1, "known JWKS is cached across requests");
	untouched();
});

s.test("valid Access without the YAOS header rejects before vault or bucket, with distinct error", async () => {
	const config = makeConfigNamespace(async () => Response.json({ claimed: true, tokenHash: "stored-token-hash" }));
	const { env, untouched } = fixtures({ YAOS_CONFIG: config });
	const headers = { "Cf-Access-Jwt-Assertion": assertion(), "X-YAOS-Token": "wrong", Authorization: `Bearer ${shared}` };
	await expectError(new Request(origin + "/vault/room/blobs/abc", { headers }), env, 403, "yaos_token_rejected");
	await expectError(new Request(origin + "/api/capabilities", { headers }), env, 403, "yaos_token_rejected");
	assert.equal(config.calls, 1);
	invalidateStoredServerConfigCache();
	untouched();
});

s.test("session summary requires both credentials and reflects no credential values", async () => {
	const { env, untouched } = fixtures({ SYNC_TOKEN: shared });
	const url = origin + "/api/auth/session";
	await expectError(new Request(url), env, 401, "access_required");
	const headers = { "Cf-Access-Jwt-Assertion": assertion(), Authorization: "Bearer opaque" };
	await expectError(new Request(url, { headers }), env, 403, "yaos_token_rejected");
	const response = await worker.fetch(new Request(url, { headers: { ...headers, "X-YAOS-Token": shared } }), env);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("Cache-Control"), "no-store");
	assert.deepEqual(await response.json(), { subject: "verified-subject", owner: true, actions: ["sign_out"] });
	untouched();
});

s.test("Access mode rejects legacy sockets, tickets and non-owner admin actions before bindings", async () => {
	const { env, untouched } = fixtures();
	const headers = { "Cf-Access-Jwt-Assertion": assertion({ email: "member@example.test" }), "X-YAOS-Token": shared };
	await expectError(new Request(origin + "/vault/sync/room", { headers }), env, 409, "update_required");
	await expectError(new Request(origin + "/vault/room/auth/ticket", { method: "POST", headers }), env, 409, "update_required");
	for (const path of ["/claim", "/api/update-metadata", "/vault/room/debug/compact"]) {
		await expectError(new Request(origin + path, { method: "POST", headers }), env, 403, "permission_denied");
	}
	untouched();
});

s.test("cross-site cookie request cannot claim, change update metadata, or compact", async () => {
	const { env, untouched } = fixtures();
	const bearerImitation = { Authorization: "Bearer fake", "Content-Type": "application/json", "X-YAOS-CSRF": "1" };
	for (const path of ["/claim", "/api/update-metadata", "/vault/room/debug/compact"]) {
		const headers = {
			...bearerImitation, "Cf-Access-Jwt-Assertion": assertion(), Cookie: "CF_Authorization=access",
			Origin: "https://unrelated.example.test",
		};
		await expectError(new Request(origin + path, { method: "POST", headers }), env, 403, "permission_denied");
		await expectError(new Request(origin + path, {
			method: "POST", headers: { ...headers, Origin: origin, "Content-Type": "text/plain" },
		}), env, 415, "invalid_request");
	}
	untouched();
});

s.test("same-origin claim and native capability requests reach only their intended handlers", async () => {
	invalidateStoredServerConfigCache();
	const calls: string[] = [];
	const config = makeConfigNamespace(async (request) => {
		const path = new URL(request.url).pathname;
		calls.push(path);
		return path === "/__yaos/claim" ? new Response(null, { status: 204 }) : Response.json({ claimed: false });
	});
	const { env, untouched } = fixtures({ YAOS_CONFIG: config });
	const jwt = assertion();
	const claim = (confirmClaim: boolean) => new Request(origin + "/claim", {
		method: "POST",
		headers: { "Cf-Access-Jwt-Assertion": jwt, Cookie: "CF_Authorization=access", "Content-Type": "application/json",
			"X-YAOS-CSRF": "1", Origin: origin },
		body: JSON.stringify({ token: "a".repeat(32), vaultId: "room", confirmClaim }),
	});
	await expectError(claim(false), env, 400, "claim_confirmation_required");
	assert.deepEqual(calls, ["/__yaos/config"]);
	const browser = await worker.fetch(claim(true), env);
	assert.equal(browser.status, 200);
	const claimed: { obsidianUrl: string } = await browser.json();
	assert.match(claimed.obsidianUrl, /^obsidian:\/\/yaos-access\?/);
	assert.equal(new URL(claimed.obsidianUrl).searchParams.get("vaultId"), "room");
	assert.deepEqual(calls, ["/__yaos/config", "/__yaos/claim", "/__yaos/config"]);
	const headers = { "Cf-Access-Jwt-Assertion": jwt, Authorization: "Bearer opaque", Origin: "app://obsidian.md", "X-YAOS-Token": shared };
	const capability = await worker.fetch(new Request(origin + "/api/capabilities", { headers }), { ...env, SYNC_TOKEN: shared });
	assert.equal(capability.status, 200);
	assert.equal(capability.headers.get("Access-Control-Allow-Origin"), "app://obsidian.md");
	assert.equal(capability.headers.get("Access-Control-Allow-Credentials"), null);
	const caps: { authMode: string; httpSync: unknown; socketTicketAuth: boolean } = await capability.json();
	assert.equal(caps.authMode, "access-plus-yaos");
	assert.deepEqual(caps.httpSync, { protocolVersion: 1, maxUpdateBytes: MAX_ROOM_STATE_BYTES, maxWaitMs: MAX_WAIT_MS });
	assert.equal(caps.socketTicketAuth, false);
	invalidateStoredServerConfigCache();
	untouched();
});

s.test("setup and pairing pages disallow framing, and census is owner-only", async () => {
	const { env, untouched } = fixtures({ SYNC_TOKEN: shared });
	for (const path of ["/", "/mobile-setup"]) {
		const response = await worker.fetch(new Request(origin + path, {
			headers: { "Cf-Access-Jwt-Assertion": assertion(), Cookie: "CF_Authorization=access" },
		}), env);
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("X-Frame-Options"), "DENY");
		assert.equal(response.headers.get("Content-Security-Policy"), "frame-ancestors 'none'");
	}
	await expectError(new Request(origin + "/vault/room/debug/recent?census=1", {
		headers: { "Cf-Access-Jwt-Assertion": assertion({ email: "member@example.test" }), "X-YAOS-Token": shared },
	}), env, 403, "permission_denied");
	untouched();
});

s.test("authenticated exchange routes to the private binding without forwarding untrusted headers", async () => {
	let observed: Request | undefined;
	const vault = makeConfigNamespace(async (request) => {
		observed = request;
		assert.equal(await request.text(), "frame");
		return new Response("private response");
	});
	// @ts-expect-error The fixture covers the shared fetch interface, without VaultSyncServer RPC methods.
	const { env, untouched } = fixtures({ YAOS_SYNC: vault, SYNC_TOKEN: shared });
	const headers = {
		"Cf-Access-Jwt-Assertion": assertion(), "X-YAOS-Token": shared, Authorization: "Bearer opaque",
		"Content-Type": ACCESS_SYNC_MEDIA_TYPE, "X-YAOS-Internal-Access": "forged", "X-PartyKit-Room": "other-room",
	};
	const response = await worker.fetch(new Request(origin + exchangePath, { method: "POST", headers, body: "frame" }), env);
	assert.equal(response.status, 200);
	assert.equal(vault.calls, 1);
	assert.ok(observed);
	assert.equal(new URL(observed.url).pathname, INTERNAL_EXCHANGE_PATH);
	assert.equal(observed.headers.get("Authorization"), null);
	assert.equal(observed.headers.get("Cf-Access-Jwt-Assertion"), null);
	assert.equal(observed.headers.get("X-PartyKit-Room"), null);
	assert.equal(observed.headers.get("X-YAOS-Token"), null);
	const scope: unknown[] = JSON.parse(decodeURIComponent(observed.headers.get("X-YAOS-Internal-Access") ?? ""));
	assert.equal(scope[0], "verified-subject");
	assert.equal(scope[2], "existing-room");
	untouched();
});

try {
	await s.done();
} finally {
	globalThis.fetch = network;
}
