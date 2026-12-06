import * as decoding from "lib0/decoding";
import * as Y from "yjs";
import { AccessPresence } from "./accessPresence";
import type { PersistenceCoordinator } from "./persistenceCoordinator";
import { json } from "./routes/http";
import {
	ACCESS_SYNC_MEDIA_TYPE,
	ACCESS_SYNC_VERSION,
	ExchangeFrameError,
	MAX_UPDATE_BYTES,
	MAX_VECTOR_BYTES,
	decodeExchangeRequest,
	encodeExchangeResponse,
	payloadSha256,
	type ExchangeRequest,
	type ExchangeResponse,
} from "./shared/accessExchange";
import { SERVER_SCHEMA_VERSION } from "./version";
import { BodyLimitError, readBoundedBody } from "./shared/boundedBody";
import { decodeBoundedUpdate, DocumentLimitError, MAX_ROOM_CLIENTS, withinRoomBudget } from "./shared/documentLimits";
import { INTERNAL_EXCHANGE_LENGTH, MAX_REQUEST_FRAME_BYTES } from "./routes/exchange";

const MAX_DEVICE_SLOTS = 32;
const MAX_READS_PER_SUBJECT = 4;
const MAX_WRITES_PER_SUBJECT = 1;
const MAX_RECENT_BATCHES = 256;
const MAX_SMALL_FRAME_BYTES = 256 * 1024;

interface ExchangeSlot {
	subject: string;
	controller: AbortController;
	longPoll: boolean;
}

function frameError(error: ExchangeFrameError): Response {
	return json({ error: error.code }, error.code === "payload_too_large" ? 413 : 400);
}

function validateStateVector(vector: Uint8Array): void {
	const decoder = decoding.createDecoder(vector);
	const count = decoding.readVarUint(decoder);
	if (count > MAX_ROOM_CLIENTS) throw new ExchangeFrameError("payload_too_large");
	const clients = new Set<number>();
	for (let index = 0; index < count; index++) {
		const client = decoding.readVarUint(decoder);
		const clock = decoding.readVarUint(decoder);
		if (!Number.isSafeInteger(client) || !Number.isSafeInteger(clock) || clients.has(client)) {
			throw new ExchangeFrameError("invalid_request");
		}
		clients.add(client);
	}
	if (decoding.hasContent(decoder)) throw new ExchangeFrameError("invalid_request");
}

/** Reject updates with clock gaps, absent insertion references or unknown delete ranges. */
function hasDependencies(document: Y.Doc, decoded: ReturnType<typeof Y.decodeUpdate>): boolean {
	const available = new Map<number, number>();
	const current = (client: number) => Y.getState(document.store, client);
	const through = (client: number) => available.get(client) ?? current(client);
	for (const struct of decoded.structs) {
		if (struct instanceof Y.Skip) continue;
		const { client, clock } = struct.id;
		if (clock > through(client)) return false;
		available.set(client, Math.max(through(client), clock + struct.length));
	}
	for (const struct of decoded.structs) {
		if (!(struct instanceof Y.Item) || struct.id.clock + struct.length <= current(struct.id.client)) continue;
		const refs = [struct.origin, struct.rightOrigin, struct.parent instanceof Y.ID ? struct.parent : null];
		if (refs.some((ref) => ref && through(ref.client) <= ref.clock)) return false;
	}
	for (const [client, ranges] of decoded.ds.clients) {
		if (ranges.some(({ clock, len }) => through(client) < clock + len)) return false;
	}
	return true;
}

export class AccessExchangeRoom {
	private readonly epoch: string;
	private readonly presence = new AccessPresence();
	private readonly waiters = new Set<() => void>();
	private readonly reads = new Map<string, ExchangeSlot>();
	private readonly writes = new Map<string, ExchangeSlot>();
	private readonly recentBatches = new Map<string, string>();
	private readonly smallFrames = { active: 0, limit: 8, bytes: MAX_SMALL_FRAME_BYTES };
	private readonly largeFrames = { active: 0, limit: 1, bytes: MAX_REQUEST_FRAME_BYTES };
	private readonly subjectFrames = new Map<string, number>();
	private pendingResponseBytes = 0;

	constructor(
		private readonly document: Y.Doc,
		private readonly persistence: PersistenceCoordinator,
		private readonly loadIdentity: () => Promise<string>,
		private readonly getSchemaVersion: () => number | null,
	) {
		this.epoch = persistence.health.generationEpoch;
		persistence.onCommit = () => this.wake();
	}

	async fetch(request: Request, subject: string, expiresAt: number): Promise<Response> {
		// Small polls and edits get their own reader capacity. Always enforce its
		// smaller byte cap on the stream, regardless of the declared size.
		const length = request.headers.get(INTERNAL_EXCHANGE_LENGTH);
		const frames = length !== null && Number(length) <= MAX_SMALL_FRAME_BYTES
			? this.smallFrames : this.largeFrames;
		const subjectFrames = this.subjectFrames.get(subject) ?? 0;
		if (frames.active >= frames.limit || subjectFrames >= MAX_READS_PER_SUBJECT) {
			void request.body?.cancel().catch(() => {});
			return json({ error: "storage_unavailable" }, 503);
		}
		frames.active++;
		this.subjectFrames.set(subject, subjectFrames + 1);
		let reserved = true;
		const release = () => {
			if (!reserved) return;
			reserved = false;
			frames.active--;
			const active = this.subjectFrames.get(subject);
			if (active === 1) this.subjectFrames.delete(subject);
			else if (active !== undefined) this.subjectFrames.set(subject, active - 1);
		};
		try {
			let input: ExchangeRequest;
			const deadline = AbortSignal.timeout(Math.max(1, Math.min(30_000, expiresAt - Date.now())));
			try {
				const signal = AbortSignal.any([request.signal, deadline]);
				const frame = new Uint8Array(await readBoundedBody(request, frames.bytes, signal));
				input = decodeExchangeRequest(frame);
				if (!input.upload && frame.byteLength > MAX_SMALL_FRAME_BYTES) {
					throw new ExchangeFrameError("payload_too_large");
				}
				validateStateVector(input.clientStateVector);
			} catch (error) {
				if (error instanceof BodyLimitError) return frameError(new ExchangeFrameError("payload_too_large"));
				return frameError(error instanceof ExchangeFrameError ? error : new ExchangeFrameError("invalid_request"));
			}
			if (input.documentSchemaVersion !== SERVER_SCHEMA_VERSION) return json({ error: "update_required" }, 409);
			return await this.runExchange(input, request.signal, subject, expiresAt, release);
		} finally {
			release();
		}
	}

	private async runExchange(
		input: ExchangeRequest, requestSignal: AbortSignal, subject: string, expiresAt: number, releaseFrame: () => void,
	): Promise<Response> {
		const device = JSON.stringify([subject, input.clientInstanceId]);
		const slots = input.upload ? this.writes : this.reads;
		const previous = slots.get(device);
		if (previous) {
			// A zero-wait bootstrap can replace a stale poll for this device.
			if (!previous.longPoll || input.cursor !== null || input.waitMs !== 0) {
				return json({ error: "invalid_request" }, 409);
			}
			previous.controller.abort();
		} else {
			const subjectLimit = input.upload ? MAX_WRITES_PER_SUBJECT : MAX_READS_PER_SUBJECT;
			let active = 0;
			for (const slot of slots.values()) if (slot.subject === subject) active++;
			if (active >= subjectLimit || slots.size >= MAX_DEVICE_SLOTS) {
				return json({ error: "storage_unavailable" }, 503);
			}
		}
		const slot = {
			subject,
			controller: new AbortController(),
			longPoll: !input.upload && input.cursor !== null && input.waitMs > 0,
		};
		slots.set(device, slot);
		try {
			// Only upload frames need to remain reserved while they are applied.
			if (!input.upload) releaseFrame();
			const signal = AbortSignal.any([requestSignal, slot.controller.signal]);
			return await this.exchange(input, device, expiresAt, signal);
		} catch (error) {
			if (error instanceof ExchangeFrameError) return frameError(error);
			console.warn("[yaos-sync:exchange] could not serve a durable exchange");
			return json({ error: "storage_unavailable" }, 503);
		} finally {
			if (slots.get(device) === slot) slots.delete(device);
		}
	}

	private async exchange(input: ExchangeRequest, device: string, expiresAt: number, signal: AbortSignal): Promise<Response> {
		const { upload } = input;
		if (upload && await payloadSha256(upload.update) !== upload.payloadSha256) {
			return json({ error: "invalid_request" }, 400);
		}
		const roomIdentity = await this.loadIdentity();
		if (input.expectedRoomIdentity !== null && input.expectedRoomIdentity !== roomIdentity) {
			return json({ error: "room_identity_changed" }, 409);
		}
		if (upload && input.expectedRoomIdentity === null) return json({ error: "resync_required" }, 409);
		const roomSchema = this.getSchemaVersion();
		if (roomSchema !== null && roomSchema !== SERVER_SCHEMA_VERSION) return json({ error: "update_required" }, 409);
		if (Date.now() >= expiresAt || signal.aborted) return json({ error: "access_required" }, 401);

		const presenceBeforeReport = this.presence.revision;
		this.presence.expire(Date.now());
		if (input.awarenessUpdate && !this.presence.report(device, input.awarenessUpdate, Date.now())) {
			return json({ error: "invalid_request" }, 400);
		}
		if (this.presence.revision !== presenceBeforeReport) this.wake();

		let uploadDelta: { serverStateVector: Uint8Array; update: Uint8Array } | undefined;
		if (upload) {
			const batchKey = JSON.stringify([device, upload.batchId]);
			const batchValue = JSON.stringify([upload.payloadSha256, upload.localRevisionThrough]);
			const recent = this.recentBatches.get(batchKey);
			if (recent && recent !== batchValue) return json({ error: "invalid_request" }, 409);
			const { store } = this.document;
			if (store.pendingStructs || store.pendingDs) return json({ error: "storage_unavailable" }, 503);
			const candidate = new Y.Doc();
			try {
				if (!hasDependencies(this.document, decodeBoundedUpdate(upload.update))) {
					return json({ error: "unresolved_dependencies" }, 409);
				}
				Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.document));
				Y.applyUpdate(candidate, upload.update);
				if (candidate.store.pendingStructs || candidate.store.pendingDs) {
					return json({ error: "unresolved_dependencies" }, 409);
				}
				if (!withinRoomBudget(candidate)) {
					return json({ error: "payload_too_large" }, 413);
				}
				const serverStateVector = Y.encodeStateVector(candidate);
				const update = Y.encodeStateAsUpdate(candidate, input.clientStateVector);
				if (serverStateVector.byteLength > MAX_VECTOR_BYTES || update.byteLength > MAX_UPDATE_BYTES) {
					throw new DocumentLimitError("Exchange delta exceeds the protocol limit");
				}
				uploadDelta = { serverStateVector, update };
				Y.applyUpdate(this.document, upload.update, this);
			} catch (error) {
				if (error instanceof DocumentLimitError) return frameError(new ExchangeFrameError("payload_too_large"));
				return json({ error: "invalid_request" }, 400);
			} finally {
				candidate.destroy();
			}
			this.recentBatches.delete(batchKey);
			this.recentBatches.set(batchKey, batchValue);
			if (this.recentBatches.size > MAX_RECENT_BATCHES) {
				const oldest = this.recentBatches.keys().next().value;
				if (oldest !== undefined) this.recentBatches.delete(oldest);
			}
		}

		const cursor = input.expectedRoomIdentity === null ? null : this.parseCursor(input.cursor);
		const deadline = Math.min(expiresAt, Date.now() + input.waitMs);
		while (!upload && cursor && cursor.revision === this.persistence.committedRevision &&
			cursor.presence === this.presence.revision && Date.now() < deadline && !signal.aborted) {
			const wakeAt = Math.min(deadline, this.presence.nextExpiry());
			await this.wait(wakeAt, signal);
			const beforeExpiry = this.presence.revision;
			this.presence.expire(Date.now());
			if (this.presence.revision !== beforeExpiry) this.wake();
		}
		if (Date.now() >= expiresAt || signal.aborted) return json({ error: "access_required" }, 401);
		const common = {
			protocolVersion: ACCESS_SYNC_VERSION,
			documentSchemaVersion: SERVER_SCHEMA_VERSION,
			requestId: input.requestId,
			roomIdentity,
			serverEpoch: this.epoch,
			awarenessUpdate: this.presence.encode(device),
		} as const;
		const noChange = !upload && cursor?.revision === this.persistence.committedRevision;
		const committedRevision = noChange ? this.persistence.committedRevision : this.persistence.appliedRevision;
		const responseCursor = `${this.epoch}:${committedRevision}:${this.presence.revision}`;
		const metadata = { ...common, committedRevision, cursor: responseCursor };
		let response: ExchangeResponse;
		if (noChange) {
			response = { ...metadata, outcome: "no_change" };
		} else {
			if (this.document.store.pendingStructs || this.document.store.pendingDs) {
				return json({ error: "storage_unavailable" }, 503);
			}
			// Freeze the exact response at the applied revision before any await.
			// Later changes require their own successful storage barrier.
			response = {
				...metadata,
				outcome: "delta",
				...(uploadDelta ?? {
					serverStateVector: Y.encodeStateVector(this.document),
					update: Y.encodeStateAsUpdate(this.document, input.clientStateVector),
				}),
				uploadAck: upload && {
					batchId: upload.batchId,
					payloadSha256: upload.payloadSha256,
					localRevisionThrough: upload.localRevisionThrough,
					serverEpoch: this.epoch,
					committedRevision,
					durable: true,
				},
			};
		}
		const encoded = encodeExchangeResponse(response);
		if (!noChange) {
			if (this.pendingResponseBytes + encoded.byteLength > MAX_REQUEST_FRAME_BYTES) {
				return json({ error: "storage_unavailable" }, 503);
			}
			this.pendingResponseBytes += encoded.byteLength;
			try {
				if (!await this.persistence.flushThrough(committedRevision)) {
					return json({ error: "storage_unavailable" }, 503);
				}
			} finally {
				this.pendingResponseBytes -= encoded.byteLength;
			}
		}
		if (Date.now() >= expiresAt || signal.aborted) return json({ error: "access_required" }, 401);
		return new Response(encoded, {
			headers: { "Content-Type": ACCESS_SYNC_MEDIA_TYPE, "Cache-Control": "no-store" },
		});
	}

	private parseCursor(cursor: string | null): { revision: number; presence: number } | null {
		if (!cursor) return null;
		const [epoch, revisionPart, presencePart, extra] = cursor.split(":");
		if (epoch !== this.epoch || !revisionPart || !presencePart || extra !== undefined ||
			!/^(0|[1-9]\d*)$/.test(revisionPart) || !/^(0|[1-9]\d*)$/.test(presencePart)) return null;
		const revision = Number(revisionPart);
		const presence = Number(presencePart);
		return revision <= this.persistence.committedRevision && presence <= this.presence.revision
			? { revision, presence }
			: null;
	}

	private wake(): void {
		for (const waiter of this.waiters) waiter();
	}

	private wait(deadline: number, signal: AbortSignal): Promise<void> {
		// The caller checks the cursor and this registers synchronously, without
		// an intervening await. A commit therefore cannot miss this waiter.
		return new Promise((resolve) => {
			const finish = () => {
				globalThis.clearTimeout(timer);
				signal.removeEventListener("abort", finish);
				this.waiters.delete(finish);
				resolve();
			};
			const timer = globalThis.setTimeout(finish, Math.max(0, deadline - Date.now()));
			this.waiters.add(finish);
			signal.addEventListener("abort", finish, { once: true });
			if (signal.aborted) finish();
		});
	}
}
