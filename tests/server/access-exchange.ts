import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import * as Y from "yjs";
import { AccessExchangeRoom } from "../../server/src/accessExchangeRoom";
import { AccessPresence, PRESENCE_LEASE_MS } from "../../server/src/accessPresence";
import { PersistenceCoordinator, type DocStore, type DocStoreCoalesceResult } from "../../server/src/persistenceCoordinator";
import {
	ACCESS_SYNC_MEDIA_TYPE, MAX_EXCHANGE_BYTES, decodeExchangeResponse, encodeExchangeRequest, payloadSha256,
	type ExchangeRequest,
} from "../../server/src/shared/accessExchange";
import { SERVER_SCHEMA_VERSION } from "../../server/src/version";
import { INTERNAL_EXCHANGE_LENGTH } from "../../server/src/routes/exchange";
import { suite } from "../harness";

const s = suite("access-exchange");
const identity = "persistent-room";
const emptyVector = new Uint8Array([0]);
let sequence = 0;

class MemoryStore implements DocStore {
	journal: Uint8Array[] = [];
	snapshot: Uint8Array | null = null;
	fail = false;
	appends = 0;
	checkpoints = 0;
	confirmCommit?: () => Promise<void>;

	appendUpdate(update: Uint8Array) {
		this.appends++;
		if (this.fail) throw new Error("append failed");
		this.journal.push(update.slice());
		return this.getJournalStats();
	}
	rewriteCheckpoint(update: Uint8Array) {
		this.checkpoints++;
		if (this.fail) throw new Error("checkpoint failed");
		this.snapshot = update.slice();
		this.journal = [];
	}
	getJournalStats() {
		return { entryCount: this.journal.length, totalBytes: this.journal.reduce((sum, update) => sum + update.length, 0) };
	}
	coalesceJournal(): DocStoreCoalesceResult {
		this.journal = [Y.mergeUpdates(this.journal)];
		return { status: "ok", stats: this.getJournalStats() };
	}
	reopen() {
		const doc = new Y.Doc();
		if (this.snapshot) Y.applyUpdate(doc, this.snapshot);
		for (const update of this.journal) Y.applyUpdate(doc, update);
		return doc;
	}
}

function room(store = new MemoryStore(), doc = store.reopen(), loadIdentity = async () => identity) {
	const persistence = new PersistenceCoordinator(doc, store);
	persistence.setInitialStateVector(Y.encodeStateVector(doc));
	return { doc, store, persistence, exchange: new AccessExchangeRoom(doc, persistence, loadIdentity, () => null) };
}

function call(
	session: AccessExchangeRoom,
	input: Partial<ExchangeRequest> = {},
	signal?: AbortSignal,
	expiresAt = Date.now() + 60_000,
	subject = "access-subject",
) {
	const frame = encodeExchangeRequest({
		protocolVersion: 1, documentSchemaVersion: SERVER_SCHEMA_VERSION, requestId: `test-${sequence++}`,
		clientInstanceId: "device-a", expectedRoomIdentity: identity, cursor: null,
		clientStateVector: emptyVector, waitMs: 0,
		...input,
	});
	return session.fetch(new Request("https://internal/__yaos/access-exchange", {
		method: "POST",
		headers: { "Content-Type": ACCESS_SYNC_MEDIA_TYPE, [INTERNAL_EXCHANGE_LENGTH]: String(frame.byteLength) },
		signal,
		body: frame,
	}), subject, expiresAt);
}

s.test("four waiting devices for one identity leave room for another identity", async () => {
	const { exchange } = room();
	const { cursor } = await read(await call(exchange));
	const abort = new AbortController();
	const polls = Array.from({ length: 4 }, (_, i) =>
		call(exchange, { cursor, waitMs: 1000, clientInstanceId: `device-${i}` }, abort.signal));
	try {
		await delay(10);
		await expectError(await call(exchange, { clientInstanceId: "new-device" }), 503, "storage_unavailable");
		const peer = await read(await call(exchange, { cursor }, undefined, undefined, "another-subject"));
		assert.equal(peer.outcome, "no_change");
	} finally {
		abort.abort();
		await Promise.all(polls);
	}
});

s.test("a large frame keeps its reservation until the durable response is ready", async () => {
	const { exchange, store } = room();
	const ready = gate();
	const release = gate();
	store.confirmCommit = () => {
		ready.open();
		return release.promise;
	};
	const local = new Y.Doc();
	local.getText("large-note").insert(0, "a".repeat(300 * 1024));
	const first = await batch(Y.encodeStateAsUpdate(local), "large");
	const pending = call(exchange, { upload: first, clientStateVector: Y.encodeStateVector(local) });
	try {
		await ready.promise;
		await expectError(await call(exchange, {
			upload: first, clientInstanceId: "other-device",
		}, undefined, undefined, "another-subject"), 503, "storage_unavailable");
	} finally {
		release.open();
	}
	const response = await read(await pending);
	if (response.outcome !== "delta") throw new Error("missing receipt");
	assert.equal(response.uploadAck?.durable, true);
	assert.equal(store.reopen().getText("large-note").length, 300 * 1024);
});

s.test("a second device for the same identity cannot open a parallel upload", async () => {
	const commitStarted = gate();
	const commitAllowed = gate();
	const { exchange, store } = room();
	store.confirmCommit = () => {
		commitStarted.open();
		return commitAllowed.promise;
	};
	const local = new Y.Doc();
	local.getText("note").insert(0, "first edit");
	const upload = await batch(Y.encodeStateAsUpdate(local), "first");
	const pending = call(exchange, { upload });
	try {
		await commitStarted.promise;
		await expectError(await call(exchange, {
			upload, clientInstanceId: "second-device",
		}), 503, "storage_unavailable");
	} finally {
		commitAllowed.open();
	}
	assert.equal((await read(await pending)).outcome, "delta");
});

async function read(response: Response) {
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("Cache-Control"), "no-store");
	assert.equal(response.headers.get("Content-Type"), ACCESS_SYNC_MEDIA_TYPE);
	return decodeExchangeResponse(new Uint8Array(await response.arrayBuffer()));
}

async function batch(update: Uint8Array, batchId: string): Promise<NonNullable<ExchangeRequest["upload"]>> {
	return { batchId, payloadSha256: await payloadSha256(update), localRevisionThrough: 42, update };
}

async function expectError(response: Response, status: number, code: string) {
	assert.equal(response.status, status);
	assert.deepEqual(await response.json(), { error: code });
}

function gate() {
	let open: () => void = () => { throw new Error("gate initializer"); };
	const promise = new Promise<void>((resolve) => { open = resolve; });
	return { promise, open };
}

s.test("empty bootstrap, compatible no-change, and epoch resync all carry the required format", async () => {
	const first = room();
	const initial = await read(await call(first.exchange, { expectedRoomIdentity: null }));
	assert.equal(initial.roomIdentity, identity);
	assert.equal(initial.outcome, "delta");
	if (initial.outcome !== "delta") throw new Error("expected bootstrap delta");
	assert.deepEqual(Y.decodeStateVector(initial.serverStateVector), new Map());
	Y.applyUpdate(new Y.Doc(), initial.update);
	assert.equal((await read(await call(first.exchange, { cursor: initial.cursor }))).outcome, "no_change");
	assert.equal((await read(await call(first.exchange, { cursor: initial.cursor, expectedRoomIdentity: null }))).outcome, "delta");
	const reopened = room(first.store);
	const resync = await read(await call(reopened.exchange, { cursor: initial.cursor }));
	assert.equal(resync.outcome, "delta");
	assert.notEqual(resync.serverEpoch, initial.serverEpoch);
	assert.equal(resync.roomIdentity, initial.roomIdentity);
	assert.equal(first.store.appends, 0);
});

s.test("equal-vector deletions produce correlated receipts, persist across restart and replay idempotently", async () => {
	const local = new Y.Doc();
	local.getText("note").insert(0, "hello");
	const store = new MemoryStore();
	store.snapshot = Y.encodeStateAsUpdate(local);
	const server = room(store);
	const bootstrap = await read(await call(server.exchange, { clientStateVector: Y.encodeStateVector(local) }));
	const previousVector = Y.encodeStateVector(local);
	local.getText("note").delete(0, 5);
	assert.deepEqual(Y.encodeStateVector(local), previousVector);
	const upload = await batch(Y.encodeStateAsUpdate(local, previousVector), "delete");
	const response = await read(await call(server.exchange, { upload, clientStateVector: previousVector, requestId: "delete-request" }));
	assert.equal(response.requestId, "delete-request");
	if (response.outcome !== "delta") throw new Error("missing receipt");
	assert.deepEqual(response.uploadAck, {
		batchId: upload.batchId, payloadSha256: upload.payloadSha256, localRevisionThrough: upload.localRevisionThrough,
		serverEpoch: response.serverEpoch, committedRevision: response.committedRevision, durable: true,
	});
	const peer = new Y.Doc();
	assert.ok(store.snapshot);
	Y.applyUpdate(peer, store.snapshot);
	const delta = await read(await call(server.exchange, { cursor: bootstrap.cursor, clientStateVector: previousVector, clientInstanceId: "peer" }));
	if (delta.outcome !== "delta") throw new Error("delete-only delta missing");
	Y.applyUpdate(peer, delta.update);
	assert.equal(peer.getText("note").toString(), "");
	const restarted = room(store);
	assert.equal(restarted.doc.getText("note").toString(), "");
	const replay = await read(await call(restarted.exchange, { upload, cursor: response.cursor, clientStateVector: previousVector }));
	if (replay.outcome !== "delta") throw new Error("replay receipt missing");
	assert.equal(replay.uploadAck?.payloadSha256, upload.payloadSha256);
	assert.equal(store.appends, 1);
});

s.test("append and checkpoint failures never confirm the batch, but the same raw bytes retry", async () => {
	const { exchange, store, persistence } = room();
	const local = new Y.Doc();
	local.getText("note").insert(0, "pending");
	const upload = await batch(Y.encodeStateAsUpdate(local), "pending");
	store.fail = true;
	await expectError(await call(exchange, { upload }), 503, "storage_unavailable");
	await expectError(await call(exchange, { upload }), 503, "storage_unavailable");
	assert.equal(store.appends, 2);
	assert.ok(store.checkpoints > 0);
	assert.equal(persistence.committedRevision, 0);
	assert.equal(store.reopen().getText("note").toString(), "");
	store.fail = false;
	const retry = await read(await call(exchange, { upload }));
	if (retry.outcome !== "delta") throw new Error("retry receipt missing");
	assert.equal(retry.uploadAck?.batchId, "pending");
	assert.equal(store.reopen().getText("note").toString(), "pending");
});

s.test("unresolved insert/delete dependencies do not mutate the room, while complete bytes and replay do", async () => {
	const { exchange, doc, store } = room();
	const local = new Y.Doc();
	local.getText("note").insert(0, "first");
	const base = Y.encodeStateVector(local);
	local.getText("note").insert(5, "second");
	const unresolved = await batch(Y.encodeStateAsUpdate(local, base), "missing-first");
	await expectError(await call(exchange, { upload: unresolved }), 409, "unresolved_dependencies");
	assert.equal(doc.getText("note").toString(), "");
	assert.equal(doc.store.pendingStructs, null);
	local.getText("note").delete(0, 1);
	const unresolvedDelete = await batch(Y.encodeStateAsUpdate(local, Y.encodeStateVector(local)), "missing-delete-target");
	await expectError(await call(exchange, { upload: unresolvedDelete }), 409, "unresolved_dependencies");
	assert.equal(doc.store.pendingDs, null);
	assert.equal(store.appends, 0);
	const full = await batch(Y.encodeStateAsUpdate(local), "complete");
	await read(await call(exchange, { upload: full }));
	const replay = await read(await call(exchange, { upload: full }));
	assert.ok(replay.outcome === "delta" && replay.uploadAck?.durable);
	assert.equal(store.reopen().getText("note").toString(), "irstsecond");
	assert.equal(store.appends, 1);
	await expectError(await call(exchange, { upload: { ...full, localRevisionThrough: 43 } }), 409, "invalid_request");
});

s.test("pending pull wakes after confirmed storage and cannot return a concurrent failing edit", async () => {
	const { exchange, store, doc, persistence } = room();
	const initial = await read(await call(exchange));
	const pending = call(exchange, { cursor: initial.cursor, waitMs: 10_000 });
	await delay(5);
	await expectError(await call(exchange, { cursor: initial.cursor, waitMs: 10_000 }), 409, "invalid_request");
	const started = gate();
	const committed = gate();
	store.confirmCommit = async () => {
		started.open();
		await committed.promise;
	};
	const firstDevice = new Y.Doc();
	firstDevice.getText("note").insert(0, "A");
	const firstUpdate = await batch(Y.encodeStateAsUpdate(firstDevice), "a");
	const firstPush = call(exchange, { upload: firstUpdate });
	await started.promise;
	assert.equal(persistence.committedRevision, 0);
	doc.getText("note").insert(1, "B");
	store.fail = true;
	committed.open();
	const first = await read(await firstPush);
	if (first.outcome !== "delta") throw new Error("missing first delta");
	const peer = new Y.Doc();
	Y.applyUpdate(peer, first.update);
	assert.equal(peer.getText("note").toString(), "A");
	assert.equal(first.uploadAck?.committedRevision, 1);
	await expectError(await pending, 503, "storage_unavailable");
	assert.equal(persistence.committedRevision, 1);
	assert.equal(store.reopen().getText("note").toString(), "A");
	store.fail = false;
	const catchup = await read(await call(exchange, { cursor: initial.cursor }));
	if (catchup.outcome !== "delta") throw new Error("catch-up delta missing");
	Y.applyUpdate(peer, catchup.update);
	assert.equal(peer.getText("note").toString(), "AB");
});

s.test("waiter registration around a commit, cancellation and deadlines do not occupy the device slot", async () => {
	const { exchange, doc, persistence } = room();
	const initial = await read(await call(exchange));
	const started = performance.now();
	const pull = call(exchange, { cursor: initial.cursor, waitMs: 8_000 });
	doc.getText("note").insert(0, "commit while pull begins");
	assert.equal(await persistence.flushThrough(1), true);
	const after = await read(await pull);
	assert.equal(after.outcome, "delta");
	assert.ok(performance.now() - started < 1_000);

	const controller = new AbortController();
	const cancelled = call(exchange, { cursor: after.cursor, waitMs: 8_000 }, controller.signal);
	await delay(5);
	controller.abort();
	await expectError(await cancelled, 401, "access_required");
	const deadline = call(exchange, { cursor: after.cursor, waitMs: 10 });
	assert.equal((await read(await deadline)).outcome, "no_change");
	const expired = call(exchange, { cursor: after.cursor, waitMs: 8_000 }, undefined, Date.now() + 15);
	await expectError(await expired, 401, "access_required");
});

s.test("resume bootstrap replaces a long poll left running by a disconnected client", async () => {
	const started = gate();
	let lookups = 0;
	const { exchange, doc } = room(undefined, undefined, async () => {
		if (++lookups === 2) started.open();
		return identity;
	});
	try {
		const initial = await read(await call(exchange));
		const oldPoll = call(exchange, { cursor: initial.cursor, waitMs: 10_000 });
		await started.promise;
		const resumed = await read(await call(exchange));
		assert.equal(resumed.outcome, "delta");
		assert.equal(resumed.roomIdentity, initial.roomIdentity);
		await expectError(await oldPoll, 401, "access_required");
		assert.equal((await read(await call(exchange, { cursor: resumed.cursor }))).outcome, "no_change");
	} finally {
		doc.destroy();
	}
});

s.test("invalid frames, bad hashes, room mismatch, incompatible schema, and unreadable state fail closed", async () => {
	const { exchange, store } = room();
	const local = new Y.Doc();
	local.getText("note").insert(0, "not admitted");
	const upload = await batch(Y.encodeStateAsUpdate(local), "invalid");
	await expectError(await call(exchange, { upload, expectedRoomIdentity: "other" }), 409, "room_identity_changed");
	await expectError(await call(exchange, { upload, expectedRoomIdentity: null }), 409, "resync_required");
	await expectError(await call(exchange, { upload, documentSchemaVersion: SERVER_SCHEMA_VERSION + 1 }), 409, "update_required");
	await expectError(await call(exchange, { upload: { ...upload, payloadSha256: "0".repeat(64) } }), 400, "invalid_request");
	await expectError(await call(exchange, { clientStateVector: new Uint8Array([0, 0]) }), 400, "invalid_request");
	await expectError(await exchange.fetch(new Request("https://internal", {
		method: "POST", body: new Uint8Array(MAX_EXCHANGE_BYTES + 1),
	}), "test", Date.now() + 1000), 413, "payload_too_large");
	const unreadable = room(undefined, undefined, async () => { throw new Error("SQL unreadable"); });
	await expectError(await call(unreadable.exchange), 503, "storage_unavailable");
	assert.equal(store.appends, 0);
});

s.test("presence changes wake other devices and expiry retains a removal without persisting a Yjs revision", async () => {
	const { exchange, store } = room();
	const initial = await read(await call(exchange, { clientInstanceId: "peer" }));
	const pending = call(exchange, { clientInstanceId: "peer", cursor: initial.cursor, waitMs: 8_000 });
	// One awareness state (ID=1, clock=1, empty object).
	const announcement = new Uint8Array([1, 1, 1, 2, 123, 125]);
	await read(await call(exchange, { awarenessUpdate: announcement }));
	const observed = await read(await pending);
	assert.equal(observed.outcome, "no_change");
	assert.deepEqual(observed.awarenessUpdate, announcement);
	assert.equal(observed.committedRevision, initial.committedRevision);
	assert.equal(store.appends, 0);
	const presence = new AccessPresence();
	assert.equal(presence.report("writer", announcement, 0), true);
	assert.equal(presence.report("other device", announcement, 0), false);
	presence.expire(PRESENCE_LEASE_MS - 1);
	assert.deepEqual(presence.encode(), announcement);
	presence.expire(PRESENCE_LEASE_MS);
	assert.equal(new TextDecoder().decode(presence.encode()?.subarray(4)), "null");
	presence.expire(PRESENCE_LEASE_MS * 2);
	assert.equal(presence.encode(), undefined);
});

await s.done();
