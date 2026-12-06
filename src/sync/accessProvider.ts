import { withinRoomBudget } from "@shared/documentLimits";
import { ObservableV2 } from "lib0/observable";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as Y from "yjs";
import {
	ACCESS_SYNC_MEDIA_TYPE, ACCESS_SYNC_VERSION, MAX_EXCHANGE_BYTES, MAX_UPDATE_BYTES, MAX_WAIT_MS,
	decodeExchangeResponse, encodeExchangeRequest, payloadSha256,
	type ExchangeRequest, type ExchangeResponse, type UploadAck,
} from "@shared/accessExchange";
import { readAccessResponse } from "../auth/accessHttp";
import { isAckTrackedLocalOrigin } from "./ackOrigins";
import { SCHEMA_VERSION } from "./schema";

type Slot = "pull" | "push";
type Status = "connected" | "connecting" | "disconnected";
type Events = {
	status: (event: { status: Status }) => void;
	sync: (synced: boolean) => void;
	receipt: (through: number) => void;
};
type Upload = NonNullable<ExchangeRequest["upload"]>;
type Delta = Extract<ExchangeResponse, { outcome: "delta" }>;
const REQUEST_TIMEOUT_MS = 45_000;
const HIDDEN_POLL_MS = 45_000;

export class AccessSyncError extends Error {
	constructor(readonly code: string) { super(code); }
}

interface ProviderOptions {
	request: (path: string, init: RequestInit) => Promise<Response>;
	exchangePath: string;
	slots: Set<Slot>;
	readRoomIdentity: () => string | null;
	writeRoomIdentity: (identity: string) => void;
	mobile: boolean;
	hasSession: () => boolean;
	showPresence: () => boolean;
	onReceipt: (ack: UploadAck, latestLocalRevision: number) => void;
	onError: (code: string) => void;
}

async function readFrame(response: Response): Promise<Uint8Array> {
	const reader = response.body?.getReader();
	if (!reader) throw new AccessSyncError("invalid_response");
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const result = await reader.read();
			if (result.done) break;
			size += result.value.length;
			if (size > MAX_EXCHANGE_BYTES) {
				await reader.cancel();
				throw new AccessSyncError("payload_too_large");
			}
			chunks.push(result.value);
		}
	} finally {
		reader.releaseLock();
	}
	if (chunks.length === 1 && chunks[0]) return chunks[0];
	const frame = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		frame.set(chunk, offset);
		offset += chunk.length;
	}
	return frame;
}

const WIRE_ERRORS = new Set([
	"access_required", "permission_denied", "yaos_token_rejected", "update_required",
	"resync_required", "room_identity_changed", "unresolved_dependencies", "storage_unavailable",
	"invalid_request", "payload_too_large",
]);

/** The caller passes a profile-bound request function and its own actual request slots. */
export class AccessSyncProvider extends ObservableV2<Events> {
	readonly awareness: Awareness;
	private readonly clientInstanceId = crypto.randomUUID();
	private readonly controllers = new Set<AbortController>();
	private wanted = false;
	private pagePresent = true;
	private ready = false;
	private destroyed = false;
	private blocked = false;
	private generation = 0;
	private status: Status = "disconnected";
	private timer: number | undefined;
	private failures = 0;
	private roomIdentity: string | null = null;
	private epoch: string | null = null;
	private cursor: string | null = null;
	private committedRevision = -1;
	private serverVector: Uint8Array | null = null;
	private maxWait = MAX_WAIT_MS;
	private maxUpdate = MAX_UPDATE_BYTES;
	private localRevision = 0;
	private confirmedRevision = -1;
	private batch: Upload | null = null;
	private acknowledgedBoot = false;
	private nextPull = 0;

	constructor(private readonly doc: Y.Doc, private readonly options: ProviderOptions, private readonly persistence: unknown) {
		super();
		this.awareness = new Awareness(doc);
		this.doc.on("update", this.onUpdate);
		document.addEventListener("visibilitychange", this.onLifecycle);
		window.addEventListener("online", this.onLifecycle);
		window.addEventListener("offline", this.onLifecycle);
		window.addEventListener("pagehide", this.onPageHide);
		window.addEventListener("pageshow", this.onPageShow);
	}

	get synced(): boolean { return this.acknowledgedBoot; }
	get connected(): boolean { return this.status === "connected"; }
	get connecting(): boolean { return this.status === "connecting"; }
	get canSync(): boolean { return this.canRun(); }

	/** Wait for a correlated receipt that includes all edits made before this call. */
	waitForCurrentRevision(timeoutMs: number): Promise<boolean> {
		const target = this.localRevision;
		if (this.confirmedRevision >= target) return Promise.resolve(true);
		if (!this.canRun()) return Promise.resolve(false);
		return new Promise((resolve) => {
			const finish = (confirmed: boolean) => {
				window.clearTimeout(timeout);
				this.off("receipt", onReceipt);
				resolve(confirmed);
			};
			const onReceipt = (through: number) => {
				if (through >= target) finish(true);
			};
			const timeout = window.setTimeout(() => finish(false), timeoutMs);
			this.on("receipt", onReceipt);
		});
	}

	startAfterLocalInitialization(): void {
		if (this.destroyed || this.ready) return;
		try {
			this.roomIdentity = this.options.readRoomIdentity();
		} catch {
			this.options.onError("local_room_identity_unavailable");
			return;
		}
		this.ready = true;
		void this.connect();
	}

	connect(): Promise<void> {
		this.wanted = true;
		this.schedule();
		return Promise.resolve();
	}

	disconnect = (): void => {
		this.wanted = false;
		this.fence();
	};

	override destroy(): void {
		this.destroyed = true;
		this.disconnect();
		this.doc.off("update", this.onUpdate);
		document.removeEventListener("visibilitychange", this.onLifecycle);
		window.removeEventListener("online", this.onLifecycle);
		window.removeEventListener("offline", this.onLifecycle);
		window.removeEventListener("pagehide", this.onPageHide);
		window.removeEventListener("pageshow", this.onPageShow);
		this.awareness.destroy();
		super.destroy();
	}

	private readonly onUpdate = (_bytes: Uint8Array, origin: unknown): void => {
		if (isAckTrackedLocalOrigin(origin, this, this.persistence)) {
			this.localRevision++;
			if (this.acknowledgedBoot) {
				window.clearTimeout(this.timer);
				this.timer = undefined;
			}
			this.schedule();
		}
	};

	private readonly onLifecycle = (): void => {
		this.fence();
		this.schedule();
	};

	private readonly onPageHide = (): void => {
		this.pagePresent = false;
		this.fence();
	};

	private readonly onPageShow = (): void => {
		this.pagePresent = true;
		this.onLifecycle();
	};

	private setStatus(status: Status): void {
		if (this.status === status) return;
		this.status = status;
		this.emit("status", [{ status }]);
	}

	private fence(): void {
		this.generation++;
		window.clearTimeout(this.timer);
		this.timer = undefined;
		for (const controller of this.controllers) controller.abort();
		this.epoch = this.cursor = null;
		this.committedRevision = -1;
		this.serverVector = null;
		this.nextPull = 0;
		if (this.acknowledgedBoot) {
			this.acknowledgedBoot = false;
			this.emit("sync", [false]);
		}
		removeAwarenessStates(this.awareness,
			Array.from(this.awareness.getStates().keys()).filter((id) => id !== this.doc.clientID), this);
		this.setStatus("disconnected");
	}

	private canRun(): boolean {
		return this.wanted && this.ready && this.pagePresent && !this.destroyed && !this.blocked &&
			this.options.hasSession() && navigator.onLine
			&& (!this.options.mobile || !document.hidden);
	}

	private schedule(delay = 0): void {
		if (!this.canRun() || this.timer !== undefined) return;
		this.timer = window.setTimeout(() => {
			this.timer = undefined;
			this.drive();
		}, delay);
	}

	private drive(): void {
		if (!this.canRun()) return;
		if (!this.acknowledgedBoot) {
			if (this.options.slots.size) {
				// A previous lifecycle (including a replaced provider) still has real work.
				if (!this.controllers.size) this.schedule(250);
				return;
			}
			this.setStatus("connecting");
			this.run("pull", (generation, signal) => this.bootstrap(generation, signal));
			return;
		}

		if (this.batch || this.confirmedRevision < this.localRevision) {
			this.run("push", (generation, signal) => this.push(generation, signal));
		}
		const remaining = this.nextPull - Date.now();
		if (remaining <= 0) {
			this.run("pull", async (generation, signal) => {
				const request = this.makeRequest(document.hidden ? 0 : this.maxWait);
				const requestedRevision = this.committedRevision;
				const reply = await this.exchange(request, signal);
				this.requireCurrent(generation, signal);
				this.accept(request, reply, false, requestedRevision);
				this.nextPull = Date.now() + (document.hidden ? HIDDEN_POLL_MS : 0);
			});
		} else {
			this.schedule(remaining);
		}
	}

	private run(slot: Slot, work: (generation: number, signal: AbortSignal) => Promise<void>): void {
		const slots = this.options.slots;
		if (slots.has(slot)) return;
		slots.add(slot);
		const generation = this.generation;
		const controller = new AbortController();
		this.controllers.add(controller);
		const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		void work(generation, controller.signal).catch((error: unknown) => {
			if (this.generation !== generation) return;
			const code = controller.signal.aborted ? "transport_stalled" :
				(error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "server_unavailable");
			this.options.onError(code);
			this.blocked = [
				"update_required", "invalid_profile", "configuration", "room_identity_changed",
				"payload_too_large", "permission_denied", "yaos_token_rejected", "local_room_identity_unavailable",
				"sign_in_required", "access_required", "stale_session",
			].includes(code);
			if (code === "unresolved_dependencies") this.batch = null;
			this.fence();
			this.failures++;
			this.schedule(code === "resync_required" && this.failures === 1 ? 0 :
				Math.min(30_000, 500 * 2 ** Math.min(this.failures, 6)) + Math.random() * 250);
		}).finally(() => {
			window.clearTimeout(timeout);
			this.controllers.delete(controller);
			slots.delete(slot);
			this.schedule();
		});
	}

	private requireCurrent(generation: number, signal: AbortSignal): void {
		if (generation !== this.generation || signal.aborted || !this.canRun()) {
			throw new AccessSyncError("stale_session");
		}
	}

	private async bootstrap(generation: number, signal: AbortSignal): Promise<void> {
		const response = await this.options.request("/api/capabilities", { signal });
		const capabilities: {
			authMode?: string;
			schemaVersion?: number;
			httpSync?: { protocolVersion?: number; maxUpdateBytes?: number; maxWaitMs?: number };
		} | null = await readAccessResponse(response, async (res) => {
			if (!res.ok || !res.headers.get("Content-Type")?.startsWith("application/json")) {
				throw new AccessSyncError(res.status === 404 ? "update_required" : "server_unavailable");
			}
			return await res.json();
		});
		this.requireCurrent(generation, signal);
		const limits = capabilities?.httpSync;
		const maxUpdate = limits?.maxUpdateBytes ?? 0;
		const maxWait = limits?.maxWaitMs ?? 0;
		if (capabilities?.authMode !== "access-plus-yaos" || limits?.protocolVersion !== ACCESS_SYNC_VERSION ||
			capabilities.schemaVersion !== SCHEMA_VERSION || !Number.isSafeInteger(maxUpdate) || maxUpdate < 2 ||
			!Number.isSafeInteger(maxWait) || maxWait < 1) {
			throw new AccessSyncError("update_required");
		}
		this.maxUpdate = Math.min(MAX_UPDATE_BYTES, maxUpdate);
		this.maxWait = Math.min(MAX_WAIT_MS, maxWait);
		const request = this.makeRequest(0);
		const reply = await this.exchange(request, signal);
		this.requireCurrent(generation, signal);
		this.accept(request, reply, true);
		await this.push(generation, signal);
		this.requireCurrent(generation, signal);
		this.failures = 0;
		this.acknowledgedBoot = true;
		this.setStatus("connected");
		this.emit("sync", [true]);
	}

	private async push(generation: number, signal: AbortSignal): Promise<void> {
		if (!this.serverVector) throw new AccessSyncError("resync_required");
		if (!this.batch) {
			const localRevisionThrough = this.localRevision;
			const update = Y.encodeStateAsUpdate(this.doc, this.serverVector);
			if (update.length > this.maxUpdate) throw new AccessSyncError("payload_too_large");
			const hash = await payloadSha256(update);
			this.requireCurrent(generation, signal);
			this.batch = { batchId: crypto.randomUUID(), payloadSha256: hash, localRevisionThrough, update };
		}
		const request = { ...this.makeRequest(0), upload: this.batch };
		const reply = await this.exchange(request, signal);
		this.requireCurrent(generation, signal);
		this.accept(request, reply, false);
	}

	private makeRequest(waitMs: number): ExchangeRequest {
		return {
			protocolVersion: ACCESS_SYNC_VERSION,
			documentSchemaVersion: SCHEMA_VERSION,
			requestId: crypto.randomUUID(),
			clientInstanceId: this.clientInstanceId,
			expectedRoomIdentity: this.roomIdentity,
			cursor: this.cursor,
			clientStateVector: Y.encodeStateVector(this.doc),
			waitMs,
			awarenessUpdate: this.options.showPresence() ? encodeAwarenessUpdate(this.awareness, [this.doc.clientID]) : undefined,
		};
	}

	private async exchange(request: ExchangeRequest, signal: AbortSignal): Promise<ExchangeResponse> {
		const response = await this.options.request(this.options.exchangePath, {
			method: "POST", signal, body: encodeExchangeRequest(request),
			headers: { "Content-Type": ACCESS_SYNC_MEDIA_TYPE, Accept: ACCESS_SYNC_MEDIA_TYPE },
		});
		return await readAccessResponse(response, async (res) => {
			if (!res.ok) {
				if (res.headers.get("Content-Type")?.startsWith("application/json")) {
					const body: { error?: string } | null = await res.json();
					if (body?.error && WIRE_ERRORS.has(body.error)) throw new AccessSyncError(body.error);
				}
				throw new AccessSyncError(res.status === 404 ? "update_required" : "server_unavailable");
			}
			if (res.headers.get("Content-Type") !== ACCESS_SYNC_MEDIA_TYPE) throw new AccessSyncError("invalid_response");
			return decodeExchangeResponse(await readFrame(res));
		});
	}

	private accept(request: ExchangeRequest, reply: ExchangeResponse, bootstrap: boolean, requestedRevision?: number): void {
		if (reply.requestId !== request.requestId) throw new AccessSyncError("invalid_response");
		if (reply.documentSchemaVersion !== SCHEMA_VERSION) throw new AccessSyncError("update_required");
		if (this.roomIdentity && reply.roomIdentity !== this.roomIdentity) {
			throw new AccessSyncError("room_identity_changed");
		}
		if (!bootstrap && this.epoch !== reply.serverEpoch) throw new AccessSyncError("resync_required");
		if (reply.outcome === "no_change") {
			if (bootstrap || request.upload || !request.cursor || reply.committedRevision !== requestedRevision) {
				throw new AccessSyncError("invalid_response");
			}
			// A presence change advances the opaque cursor without a document change.
			// Keep any cursor already adopted from a concurrent push.
			if (this.cursor === request.cursor) this.cursor = reply.cursor;
		} else {
			this.acceptDelta(request, reply);
		}
		if (reply.awarenessUpdate && this.options.showPresence()) {
			applyAwarenessUpdate(this.awareness, reply.awarenessUpdate, this);
		}
	}

	private acceptDelta(request: ExchangeRequest, reply: Delta): void {
		const ack = reply.uploadAck;
		const upload = request.upload;
		if (upload ? (!ack || upload !== this.batch || ack.batchId !== upload.batchId ||
			ack.payloadSha256 !== upload.payloadSha256 || ack.localRevisionThrough !== upload.localRevisionThrough) : ack) {
			throw new AccessSyncError("invalid_response");
		}
		Y.decodeStateVector(reply.serverStateVector);
		const candidate = new Y.Doc();
		try {
			Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.doc));
			Y.applyUpdate(candidate, reply.update);
			if (!withinRoomBudget(candidate)) {
				throw new AccessSyncError("payload_too_large");
			}
		} finally {
			candidate.destroy();
		}
		if (this.roomIdentity === null) {
			try { this.options.writeRoomIdentity(reply.roomIdentity); }
			catch { throw new AccessSyncError("local_room_identity_unavailable"); }
			this.roomIdentity = reply.roomIdentity;
		}
		Y.applyUpdate(this.doc, reply.update, this);
		if (reply.committedRevision >= this.committedRevision) {
			this.serverVector = reply.serverStateVector;
			this.epoch = reply.serverEpoch;
			this.cursor = reply.cursor;
			this.committedRevision = reply.committedRevision;
		}
		if (ack && upload) {
			this.confirmedRevision = upload.localRevisionThrough;
			this.batch = null;
			this.options.onReceipt(ack, this.localRevision);
			this.emit("receipt", [this.confirmedRevision]);
		}
	}
}
