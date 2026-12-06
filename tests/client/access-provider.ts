import * as Y from "yjs";
import { setTimeout as delay } from "node:timers/promises";
import {
	ACCESS_SYNC_MEDIA_TYPE, MAX_UPDATE_BYTES, decodeExchangeRequest, encodeExchangeResponse,
	encodeExchangeRequest, type ExchangeRequest, type UploadAck,
} from "../../server/src/shared/accessExchange";
import { AccessSyncProvider } from "../../src/sync/accessProvider";
import { SCHEMA_VERSION } from "../../src/sync/schema";
import { ServerAckTracker } from "../../src/sync/serverAckTracker";
import { suite } from "../harness";

const s = suite("Access provider");
const page = Object.assign(new EventTarget(), { hidden: false });
Object.defineProperty(globalThis, "document", { value: page });
Object.defineProperty(globalThis, "window", { value: Object.assign(new EventTarget(), { setTimeout, clearTimeout }) });
Object.defineProperty(globalThis, "navigator", { value: { onLine: true } });

async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 6000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("Expected transport state was never reached");
		await delay(5);
	}
}

function capabilities() {
	return Response.json({
		authMode: "access-plus-yaos",
		schemaVersion: SCHEMA_VERSION,
		httpSync: { protocolVersion: 1, maxUpdateBytes: MAX_UPDATE_BYTES, maxWaitMs: 20_000 },
	});
}

function delta(remote: Y.Doc, request: ExchangeRequest, rev: number, epoch = "epoch-A"): Response {
	if (request.upload) Y.applyUpdate(remote, request.upload.update);
	const uploadAck: UploadAck | undefined = request.upload && {
		batchId: request.upload.batchId,
		payloadSha256: request.upload.payloadSha256,
		localRevisionThrough: request.upload.localRevisionThrough,
		committedRevision: rev,
		serverEpoch: epoch,
		durable: true,
	};
	return new Response(encodeExchangeResponse({
		protocolVersion: 1, documentSchemaVersion: SCHEMA_VERSION, requestId: request.requestId,
		roomIdentity: "room-identity", serverEpoch: epoch, cursor: `${epoch}:${rev}`,
		committedRevision: rev, outcome: "delta",
		serverStateVector: Y.encodeStateVector(remote),
		update: Y.encodeStateAsUpdate(remote, request.clientStateVector), uploadAck,
	}), { headers: { "Content-Type": ACCESS_SYNC_MEDIA_TYPE } });
}

function requestFrame(init: RequestInit): ExchangeRequest {
	if (!(init.body instanceof Uint8Array)) throw new Error("Expected a binary body");
	return decodeExchangeRequest(init.body);
}

function hold(signal: AbortSignal | null | undefined): Promise<Response> {
	return new Promise((_, reject) => {
		if (!signal || signal.aborted) reject(new Error("aborted"));
		else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
	});
}

s.test("bootstrap frame matches the published byte vector and rejects trailing data", () => {
	const frame = encodeExchangeRequest({
		protocolVersion: 1, documentSchemaVersion: 3, requestId: "r1", clientInstanceId: "c1",
		expectedRoomIdentity: null, cursor: null, waitMs: 0, clientStateVector: Uint8Array.of(0),
	});
	s.check(Buffer.from(frame.subarray(0, 20)).toString("hex") === "59414f310000008d000000010000000000000000",
		"header agrees with the published v1 bootstrap vector");
	s.check(decodeExchangeRequest(frame).clientStateVector[0] === 0, "the vector section decodes");
	let rejected = false;
	try { decodeExchangeRequest(Buffer.concat([frame, Uint8Array.of(0)])); }
	catch { rejected = true; }
	s.check(rejected, "trailing sections fail length validation");
});

s.test("signed-out startup stays local and a presence-only reply advances the read cursor", async () => {
	const doc = new Y.Doc();
	const remote = new Y.Doc();
	let signedIn = false;
	let requests = 0;
	let newestCursor: string | null = null;
	const provider = new AccessSyncProvider(doc, {
		exchangePath: "/vault/v/sync/exchange", slots: new Set(), mobile: false,
		showPresence: () => true, hasSession: () => signedIn,
		readRoomIdentity: () => "room-identity", writeRoomIdentity: () => undefined,
		onError: (code) => { throw new Error(code); }, onReceipt: () => undefined,
		request: async (path, init) => {
			requests++;
			if (path === "/api/capabilities") return capabilities();
			const req = requestFrame(init);
			if (!req.waitMs) return delta(remote, req, 1);
			if (req.cursor === "epoch-A:1") {
				return new Response(encodeExchangeResponse({
					protocolVersion: 1, documentSchemaVersion: SCHEMA_VERSION, requestId: req.requestId,
					roomIdentity: "room-identity", serverEpoch: "epoch-A", cursor: "epoch-A:1:1",
					committedRevision: 1, outcome: "no_change",
				}), { headers: { "Content-Type": ACCESS_SYNC_MEDIA_TYPE } });
			}
			newestCursor = req.cursor;
			return hold(init.signal);
		},
	}, null);
	try {
		provider.startAfterLocalInitialization();
		doc.getText("note").insert(0, "local edit");
		await delay(20);
		s.check(requests === 0 && !provider.synced, "signed-out local edit makes no requests");
		signedIn = true;
		await provider.connect();
		await until(() => newestCursor === "epoch-A:1:1");
		s.check(provider.synced && remote.getText("note").toString() === "local edit",
			"sign-in uploads local edits and an unchanged document can advance its presence cursor");
	} finally {
		provider.destroy();
		doc.destroy();
		remote.destroy();
	}
});

s.test("an open read does not block uploads; older receipts preserve newer local edits", async () => {
	const doc = new Y.Doc();
	const remote = new Y.Doc();
	const tracker = new ServerAckTracker();
	const slots = new Set<"pull" | "push">();
	let room: string | null = null;
	let uploadCount = 0;
	let releaseFirst: (() => void) | undefined;
	let releaseSecond: (() => void) | undefined;
	const provider = new AccessSyncProvider(doc, {
		exchangePath: "/vault/v/sync/exchange", slots, mobile: false, showPresence: () => false, hasSession: () => true,
		readRoomIdentity: () => room, writeRoomIdentity: (value) => { room = value; },
		onError: () => { throw new Error("Unexpected transport error"); },
		onReceipt: (ack, revision) => tracker.recordBatchReceipt(ack.batchId, ack.localRevisionThrough, revision),
		request: async (path, init) => {
			if (path === "/api/capabilities") return capabilities();
			const req = requestFrame(init);
			if (req.waitMs) return hold(init.signal);
			if (!req.upload) return delta(remote, req, 0);
			const rev = ++uploadCount;
			const response = delta(remote, req, rev);
			if (rev === 2) await new Promise<void>((resolve) => { releaseFirst = resolve; });
			if (rev === 3) await new Promise<void>((resolve) => { releaseSecond = resolve; });
			return response;
		},
	}, null);
	tracker.attach(doc, () => Y.encodeStateVector(doc), provider, null);
	try {
		provider.startAfterLocalInitialization();
		await until(() => provider.synced && slots.has("pull"));
		s.check(room === "room-identity", "first compatible bootstrap stores persistent room identity");
		doc.getText("note").insert(0, "first");
		await until(() => Boolean(releaseFirst));
		s.check(slots.has("pull") && slots.has("push"), "read and write are actually outstanding together");
		doc.getText("note").insert(5, " second");
		let secondDelivered = false;
		const delivery = provider.waitForCurrentRevision(6000).then((value) => { secondDelivered = value; return value; });
		releaseFirst?.();
		await until(() => Boolean(releaseSecond));
		s.check(tracker.hasUnconfirmedCandidate, "first receipt cannot confirm the second edit");
		s.check(!secondDelivered, "the first receipt cannot complete a reset delivery wait for the newer edit");
		releaseSecond?.();
		s.check(await delivery, "the reset delivery wait completes when the requested edit is durable");
		await until(() => tracker.serverAppliedLocalState === true);
		s.check(remote.getText("note").toString() === "first second", "second durable upload contains the newer edit");
	} finally {
		releaseFirst?.();
		releaseSecond?.();
		provider.destroy();
		doc.destroy();
		remote.destroy();
	}
});

s.test("deletion-only upload replays its immutable batch after a lost response", async () => {
	const doc = new Y.Doc();
	const remote = new Y.Doc();
	remote.getText("note").insert(0, "delete this");
	const slots = new Set<"pull" | "push">();
	const postBootUploads: NonNullable<ExchangeRequest["upload"]>[] = [];
	const errors: string[] = [];
	const provider = new AccessSyncProvider(doc, {
		exchangePath: "/vault/v/sync/exchange", slots, mobile: false, showPresence: () => false, hasSession: () => true,
		readRoomIdentity: () => null, writeRoomIdentity: () => undefined,
		onError: (code) => errors.push(code), onReceipt: () => undefined,
		request: async (path, init) => {
			if (path === "/api/capabilities") return capabilities();
			const req = requestFrame(init);
			if (req.waitMs) return hold(init.signal);
			const response = delta(remote, req, 1);
			if (req.upload && doc.getText("note").length === 0) {
				postBootUploads.push(req.upload);
				if (postBootUploads.length === 1) throw new Error("fixture drops response after commit");
			}
			return response;
		},
	}, null);
	try {
		provider.startAfterLocalInitialization();
		await until(() => provider.synced);
		const before = Buffer.from(Y.encodeStateVector(doc)).toString("hex");
		doc.getText("note").delete(0, 11);
		s.check(before === Buffer.from(Y.encodeStateVector(doc)).toString("hex"), "deletion keeps the same vector");
		await until(() => provider.synced && postBootUploads.length === 2);
		const [first, replay] = postBootUploads;
		s.check(first?.batchId === replay?.batchId && first?.payloadSha256 === replay?.payloadSha256 &&
			first?.localRevisionThrough === replay?.localRevisionThrough &&
			Buffer.from(first?.update ?? []).equals(Buffer.from(replay?.update ?? [])),
		"retry preserves batch ID, hash, revision and bytes");
		s.check(remote.getText("note").length === 0 && errors.length === 1, "deletion survives the failed response");
	} finally {
		provider.destroy();
		doc.destroy();
		remote.destroy();
	}
});

s.test("epoch changes fence late uploads and re-bootstrap with the same immutable batch", async () => {
	const doc = new Y.Doc();
	const remote = new Y.Doc();
	const slots = new Set<"pull" | "push">();
	const receipts: UploadAck[] = [];
	const uploads: NonNullable<ExchangeRequest["upload"]>[] = [];
	const errors: string[] = [];
	let pullReply: (() => void) | undefined;
	let pushReply: (() => void) | undefined;
	let epoch = "epoch-A";
	let bootstraps = 0;
	const provider = new AccessSyncProvider(doc, {
		exchangePath: "/vault/v/sync/exchange", slots, mobile: false, showPresence: () => false, hasSession: () => true,
		readRoomIdentity: () => "room-identity", writeRoomIdentity: () => undefined,
		onError: (code) => errors.push(code), onReceipt: (ack) => receipts.push(ack),
		request: async (path, init) => {
			if (path === "/api/capabilities") {
				bootstraps++;
				return capabilities();
			}
			const req = requestFrame(init);
			if (req.waitMs && epoch === "epoch-A") {
				await new Promise<void>((resolve) => { pullReply = resolve; });
				return delta(remote, req, 0, epoch);
			}
			if (req.waitMs) return hold(init.signal);
			if (req.upload && doc.getText("note").length) {
				uploads.push(req.upload);
				if (epoch === "epoch-A") {
					const oldResponse = delta(remote, req, 2, epoch);
					// Simulate a client adapter whose aborted promise has yet to settle.
					await new Promise<void>((resolve) => { pushReply = resolve; });
					return oldResponse;
				}
			}
			return delta(remote, req, 1, epoch);
		},
	}, null);
	try {
		provider.startAfterLocalInitialization();
		await until(() => provider.synced && Boolean(pullReply));
		doc.getText("note").insert(0, "offline-safe");
		await until(() => Boolean(pushReply));
		epoch = "epoch-B";
		pullReply?.();
		await until(() => errors.includes("resync_required"));
		s.check(slots.has("push") && bootstraps === 1 && receipts.length === 1,
			"epoch replacement waits for the real old upload to settle without acknowledging it");
		pushReply?.();
		await until(() => provider.synced && uploads.length === 2);
		s.check(uploads[0]?.batchId === uploads[1]?.batchId && receipts.map((receipt) => receipt.serverEpoch).join() === "epoch-A,epoch-B",
			"the retired response is ignored and only the new epoch acknowledges replay");
	} finally {
		pullReply?.();
		pushReply?.();
		provider.destroy();
		doc.destroy();
		remote.destroy();
	}
});

await s.done();
