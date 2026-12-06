import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "fflate";
import { createJiti } from "jiti";
import * as Y from "yjs";
import { exportJWK, generateKeyPair, SignJWT } from "../../server/node_modules/jose";
import {
	decodeExchangeResponse, encodeExchangeRequest, ACCESS_SYNC_MEDIA_TYPE,
	type UploadAck,
} from "../../server/src/shared/accessExchange";
import { SCHEMA_VERSION } from "../../src/sync/schema";
import { readField } from "../mocks/readField";

const jiti = createJiti(import.meta.url, { alias: { "@shared": resolve("server/src/shared") } });
const { AccessSyncProvider } = await jiti.import<typeof import("../../src/sync/accessProvider")>("../../src/sync/accessProvider");

const port = 18987;
const host = `http://127.0.0.1:${port}`;
const canonicalOrigin = "https://staging-sync.example.com";
const issuer = "https://yaos-local-fixture.cloudflareaccess.com";
const aud = "local-wrangler-audience";
const webviewOrigin = "app://obsidian.md";
const vaultPath = "/vault/local-access-check";
const exchangePath = vaultPath + "/sync/exchange";
const token = randomBytes(32).toString("hex");

const page = Object.assign(new EventTarget(), { hidden: false });
Object.defineProperty(globalThis, "document", { value: page });
Object.defineProperty(globalThis, "window", { value: Object.assign(new EventTarget(), { setTimeout, clearTimeout }) });
Object.defineProperty(globalThis, "navigator", { value: { onLine: true } });

const temp = await mkdtemp(join(tmpdir(), "yaos-access-wrangler-"));
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwks = { keys: [{ ...await exportJWK(publicKey), kid: "local-fixture", alg: "RS256" }] };
const envFile = join(temp, "fixture.env");
await writeFile(envFile, `SYNC_TOKEN=${token}\nYAOS_TEST_JWKS='${JSON.stringify(jwks)}'\n`, { mode: 0o600 });

async function assertion(subject: string, audience = aud): Promise<string> {
	return await new SignJWT({ email: subject + "@example.com" })
		.setProtectedHeader({ alg: "RS256", kid: "local-fixture" })
		.setSubject(subject).setIssuer(issuer).setAudience(audience)
		.setIssuedAt().setExpirationTime("15m").sign(privateKey);
}

function request(path: string, claim?: string, init?: RequestInit, yaosToken = token): Promise<Response> {
	const headers = new Headers(init?.headers);
	if (claim) {
		headers.set("Authorization", "Bearer local-fixture");
		headers.set("Cf-Access-Jwt-Assertion", claim);
		headers.set("X-YAOS-Token", yaosToken);
	}
	return fetch(host + path, { ...init, headers, redirect: "error" });
}

async function waitFor(check: () => boolean | Promise<boolean>, reason: string): Promise<void> {
	const deadline = Date.now() + 15_000;
	while (!(await check())) {
		assert(Date.now() < deadline, reason);
		await delay(30);
	}
}

async function startWorker() {
	const child = spawn(process.execPath, [
		resolve("server/node_modules/wrangler/bin/wrangler.js"), "dev", "tests/fixtures/access-wrangler-worker.ts",
		"--config", "server/wrangler.staging.example.toml", "--local", "--ip", "127.0.0.1",
		"--port", String(port), "--inspector-port", "0", "--log-level", "warn",
		"--persist-to", join(temp, "state"), "--env-file", envFile,
		"--var", `YAOS_PUBLIC_ORIGIN:${canonicalOrigin}`, "--var", `YAOS_ACCESS_TEAM_DOMAIN:${issuer}`,
		"--var", `YAOS_ACCESS_AUD:${aud}`, "--var", `YAOS_CORS_ORIGINS:${webviewOrigin}`,
		"--var", "YAOS_VAULT_IDS:local-access-check",
	], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
	const stop = async () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const closed = once(child, "exit");
		child.kill();
		await closed;
	};
	try {
		await waitFor(async () => {
			assert.equal(child.exitCode, null, "Wrangler exited before it was ready");
			try {
				await request("/api/capabilities", undefined, { signal: AbortSignal.timeout(500) });
				return true;
			} catch { return false; }
		}, "Wrangler did not start");
		return stop;
	} catch (err) {
		await stop();
		throw err;
	}
}

function createClient(claim: string, mobile: boolean) {
	const doc = new Y.Doc();
	let room: string | null = null;
	let latestReceipt: UploadAck | undefined;
	const errors: string[] = [];
	const slots = new Set<"pull" | "push">();
	const provider = new AccessSyncProvider(doc, {
		exchangePath, slots, mobile, showPresence: () => false, hasSession: () => true,
		readRoomIdentity: () => room, writeRoomIdentity: (value) => { room = value; },
		onReceipt: (ack) => { latestReceipt = ack; },
		onError: (code) => { errors.push(code); },
		request: (path, init) => request(path, claim, init),
	}, null);
	provider.startAfterLocalInitialization();
	return {
		doc, provider, slots, errors,
		get room() { return room; },
		get receipt() { return latestReceipt; },
		close() { provider.destroy(); doc.destroy(); },
	};
}

async function jsonPost(path: string, claim: string, data: unknown): Promise<Response> {
	return await request(path, claim, {
		method: "POST", body: JSON.stringify(data), headers: { "Content-Type": "application/json" },
	});
}

let stopWorker: (() => Promise<void>) | undefined;
const clients: Array<ReturnType<typeof createClient>> = [];
try {
	stopWorker = await startWorker();
	const owner = await assertion("owner");
	const member = await assertion("member");
	assert.equal((await request("/api/capabilities")).status, 401);
	assert.equal((await request("/api/capabilities", await assertion("owner", "unrelated-app"))).status, 401);
	assert.equal((await request("/api/capabilities", owner, {}, "wrong-token")).status, 403);
	const capabilities = await request("/api/capabilities", member, { headers: { Origin: webviewOrigin } });
	assert.equal(capabilities.status, 200);
	assert.equal(capabilities.headers.get("Access-Control-Allow-Origin"), webviewOrigin);
	assert.equal(readField(await capabilities.json(), "authMode"), "access-plus-yaos");
	const session = await request("/api/auth/session", owner);
	assert.deepEqual(await session.json(), { subject: "owner", owner: true, actions: ["sign_out"] });
	const unlistedRoom = await request("/vault/unlisted-vault/snapshots", member);
	assert.equal(unlistedRoom.status, 403);
	assert.deepEqual(await unlistedRoom.json(), { error: "room_not_allowed" });
	const preflight = await request(exchangePath, undefined, { method: "OPTIONS", headers: {
		Origin: webviewOrigin, "Access-Control-Request-Method": "POST",
		"Access-Control-Request-Headers": "authorization,x-yaos-token,content-type",
	} });
	assert.equal(preflight.status, 401, "Unauthenticated preflight is handled by the Access edge in deployment");
	assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), webviewOrigin);
	console.log("PASS Worker admission, separate YAOS credential, session summary and Worker CORS");

	const desktop = createClient(owner, false);
	const mobile = createClient(member, true);
	clients.push(desktop, mobile);
	await waitFor(() => desktop.provider.synced && mobile.provider.synced && mobile.slots.has("pull"), "two clients did not bootstrap");
	const note = desktop.doc.getText("plain-test-note");
	note.insert(0, "a durable change");
	assert(await desktop.provider.waitForCurrentRevision(8000), "edit did not receive a durable receipt");
	await waitFor(() => mobile.doc.getText("plain-test-note").toString() === "a durable change", "peer did not receive edit");
	const originalEpoch = desktop.receipt?.serverEpoch;
	const originalRoom = desktop.room;
	assert(originalEpoch && originalRoom);
	const vector = Y.encodeStateVector(desktop.doc);
	note.delete(2, 8);
	assert.deepEqual(Y.encodeStateVector(desktop.doc), vector);
	assert(await desktop.provider.waitForCurrentRevision(8000),
		`deletion did not receive a durable receipt (provider errors: ${desktop.errors.join(", ")})`);
	await waitFor(() => mobile.doc.getText("plain-test-note").toString() === "a change", "peer did not receive deletion");
	assert.deepEqual([...desktop.errors, ...mobile.errors], []);
	console.log("PASS two real HTTP providers exchanged an edit and an equal-vector deletion with durable receipts");
	const censusPath = vaultPath + "/debug/recent?census=1";
	assert.equal((await request(censusPath, member)).status, 403);
	const ownerCensus = await request(censusPath, owner);
	assert.equal(ownerCensus.status, 200);
	const census = readField(await ownerCensus.json(), "crdtFootprint");
	assert(census && typeof census === "object");

	page.hidden = true;
	page.dispatchEvent(new Event("visibilitychange"));
	await waitFor(() => mobile.slots.size === 0, "hidden mobile client retained requests");
	const mobileNote = mobile.doc.getText("mobile-offline-note");
	mobileNote.insert(0, "made while suspended");
	assert.equal(await mobile.provider.waitForCurrentRevision(8000), false);
	assert.equal(desktop.doc.getText("mobile-offline-note").toString(), "");
	page.hidden = false;
	page.dispatchEvent(new Event("visibilitychange"));
	assert(await mobile.provider.waitForCurrentRevision(8000),
		`resumed mobile client did not deliver its edit (provider errors: ${mobile.errors.join(", ")})`);
	await waitFor(() => desktop.doc.getText("mobile-offline-note").toString() === "made while suspended", "peer did not receive the resumed edit");
	console.log("PASS simulated mobile backgrounding stopped requests and resume delivered the retained edit");
	const cachedCensus = await request(censusPath, owner);
	assert.equal(cachedCensus.status, 200);
	assert.deepEqual(readField(await cachedCensus.json(), "crdtFootprint"), census);
	console.log("PASS owner census is cached across edits and unavailable to members");

	const blob = Buffer.from("local Wrangler attachment\n");
	const hash = createHash("sha256").update(blob).digest("hex");
	assert.equal((await request(`${vaultPath}/blobs/${hash}`)).status, 401);
	assert.equal((await request(`${vaultPath}/blobs/${hash}`, member, {
		method: "PUT", body: blob, headers: { "Content-Type": "application/octet-stream" },
	})).status, 204);
	const storedBlob = await request(`${vaultPath}/blobs/${hash}`, owner);
	assert.equal(storedBlob.status, 200);
	assert.deepEqual(Buffer.from(await storedBlob.arrayBuffer()), blob);
	desktop.doc.transact(() => {
		desktop.doc.getMap("sys").set("schemaVersion", SCHEMA_VERSION);
		const meta = new Y.Map();
		meta.set("path", "Snapshot fixture.md");
		desktop.doc.getMap("meta").set("snapshot-fixture", meta);
	});
	assert(await desktop.provider.waitForCurrentRevision(8000), "snapshot metadata did not reach the Worker");
	const snapshot = await jsonPost(vaultPath + "/snapshots", owner, { device: "wrangler-fixture" });
	assert.equal(snapshot.status, 200);
	const snapshotResult = await snapshot.json();
	const snapshotId = readField(snapshotResult, "snapshotId");
	assert.equal(readField(snapshotResult, "status"), "created");
	assert.equal(typeof snapshotId, "string");
	const snapshots = await request(vaultPath + "/snapshots", member);
	assert.equal(snapshots.status, 200);
	const snapshotIndexes = readField(await snapshots.json(), "snapshots");
	assert(Array.isArray(snapshotIndexes));
	assert.equal(readField(snapshotIndexes[0], "markdownFileCount"), 1);
	assert.equal(readField(snapshotIndexes[0], "referencedBlobHashes"), undefined);
	assert.equal((await jsonPost(vaultPath + "/snapshots", owner, {})).status, 429);
	console.log("PASS authenticated attachment upload/download and snapshot creation against local R2");

	for (const client of clients.splice(0)) client.close();
	await stopWorker();
	stopWorker = await startWorker();

	const read = await request(exchangePath, member, {
		method: "POST", headers: { "Content-Type": ACCESS_SYNC_MEDIA_TYPE, Accept: ACCESS_SYNC_MEDIA_TYPE },
		body: new Uint8Array(encodeExchangeRequest({
			protocolVersion: 1, documentSchemaVersion: SCHEMA_VERSION, requestId: "post-restart",
			clientInstanceId: "test-reopened", expectedRoomIdentity: originalRoom, cursor: null,
			waitMs: 0, clientStateVector: Uint8Array.of(0),
		})),
	});
	assert.equal(read.status, 200);
	const reply = decodeExchangeResponse(new Uint8Array(await read.arrayBuffer()));
	assert.equal(reply.roomIdentity, originalRoom);
	assert.notEqual(reply.serverEpoch, originalEpoch);
	const restored = new Y.Doc();
	try {
		assert(reply.outcome === "delta");
		Y.applyUpdate(restored, reply.update);
		assert.equal(restored.getText("plain-test-note").toString(), "a change");
		assert.equal(restored.getText("mobile-offline-note").toString(), "made while suspended");
	} finally { restored.destroy(); }
	const snapshotBytes = await request(`${vaultPath}/snapshots/${snapshotId}`, member);
	assert.equal(snapshotBytes.status, 200);
	assert.equal((await jsonPost(vaultPath + "/snapshots", owner, {})).status, 429);
	const snapshotDoc = new Y.Doc();
	try {
		Y.applyUpdate(snapshotDoc, gunzipSync(new Uint8Array(await snapshotBytes.arrayBuffer())));
		assert.equal(snapshotDoc.getText("plain-test-note").toString(), "a change");
	} finally { snapshotDoc.destroy(); }
	console.log("PASS a new Worker epoch retained the committed deletion, room identity and downloadable snapshot");
} finally {
	for (const client of clients) client.close();
	await stopWorker?.();
	await rm(temp, { recursive: true, force: true });
}
