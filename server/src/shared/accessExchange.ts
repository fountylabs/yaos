export const ACCESS_SYNC_MEDIA_TYPE = "application/vnd.yaos.access-sync.v1";
export const ACCESS_SYNC_VERSION = 1;
export const MAX_WAIT_MS = 20_000;
export const MAX_UPDATE_BYTES = 32 * 1024 * 1024;
export const MAX_VECTOR_BYTES = 2 * 1024 * 1024;
export const MAX_AWARENESS_BYTES = 16 * 1024;
export const MAX_METADATA_BYTES = 16 * 1024;
const HEADER_BYTES = 20;
const MAGIC = 0x59414f31; // YAO1
export const MAX_EXCHANGE_BYTES =
	HEADER_BYTES + MAX_METADATA_BYTES + MAX_VECTOR_BYTES + MAX_UPDATE_BYTES + MAX_AWARENESS_BYTES;

export interface BatchIdentity {
	batchId: string;
	payloadSha256: string;
	localRevisionThrough: number;
}

export interface ExchangeRequest {
	protocolVersion: 1;
	documentSchemaVersion: number;
	requestId: string;
	clientInstanceId: string;
	expectedRoomIdentity: string | null;
	cursor: string | null;
	clientStateVector: Uint8Array;
	waitMs: number;
	upload?: BatchIdentity & { update: Uint8Array };
	awarenessUpdate?: Uint8Array;
}

export interface UploadAck extends BatchIdentity {
	serverEpoch: string;
	committedRevision: number;
	durable: true;
}

export type ExchangeResponse = {
	protocolVersion: 1;
	documentSchemaVersion: number;
	requestId: string;
	roomIdentity: string;
	serverEpoch: string;
	cursor: string;
	committedRevision: number;
	awarenessUpdate?: Uint8Array;
} & (
	| { outcome: "delta"; serverStateVector: Uint8Array; update: Uint8Array; uploadAck?: UploadAck }
	| { outcome: "no_change" }
);

export class ExchangeFrameError extends Error {
	constructor(readonly code: "invalid_request" | "payload_too_large") {
		super(code);
	}
}

const invalid = (): never => { throw new ExchangeFrameError("invalid_request"); };

function record(input: unknown): Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input)) return invalid();
	return input as Record<string, unknown>;
}

function id(input: unknown): string {
	if (typeof input !== "string" || !/^[a-zA-Z0-9_.:-]{1,180}$/.test(input)) return invalid();
	return input;
}

function integer(input: unknown): number {
	if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0) return invalid();
	return input;
}

function version(input: unknown): 1 {
	if (input !== ACCESS_SYNC_VERSION) return invalid();
	return input;
}

function batch(input: unknown): BatchIdentity {
	const data = record(input);
	if (typeof data.payloadSha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.payloadSha256)) return invalid();
	return {
		batchId: id(data.batchId),
		payloadSha256: data.payloadSha256,
		localRevisionThrough: integer(data.localRevisionThrough),
	};
}

const empty = new Uint8Array();

function checkLengths(metadata: number, vector: number, update: number, awareness: number): void {
	if (metadata > MAX_METADATA_BYTES || vector > MAX_VECTOR_BYTES ||
		update > MAX_UPDATE_BYTES || awareness > MAX_AWARENESS_BYTES) {
		throw new ExchangeFrameError("payload_too_large");
	}
}

function encode(
	metadata: object,
	vector: Uint8Array = empty,
	update: Uint8Array = empty,
	awareness: Uint8Array = empty,
): Uint8Array<ArrayBuffer> {
	const json = new TextEncoder().encode(JSON.stringify(metadata));
	checkLengths(json.length, vector.length, update.length, awareness.length);
	const frame = new Uint8Array(HEADER_BYTES + json.length + vector.length + update.length + awareness.length);
	const header = new DataView(frame.buffer);
	header.setUint32(0, MAGIC);
	let offset = HEADER_BYTES;
	for (const [index, bytes] of [json, vector, update, awareness].entries()) {
		header.setUint32((index + 1) * 4, bytes.length);
		frame.set(bytes, offset);
		offset += bytes.length;
	}
	return frame;
}

function decode(frame: Uint8Array) {
	if (frame.length < HEADER_BYTES) return invalid();
	const header = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	if (header.getUint32(0) !== MAGIC) return invalid();
	const metadataLength = header.getUint32(4);
	const vectorLength = header.getUint32(8);
	const updateLength = header.getUint32(12);
	const awarenessLength = header.getUint32(16);
	checkLengths(metadataLength, vectorLength, updateLength, awarenessLength);
	const vectorStart = HEADER_BYTES + metadataLength;
	const updateStart = vectorStart + vectorLength;
	const awarenessStart = updateStart + updateLength;
	if (awarenessStart + awarenessLength !== frame.length) return invalid();
	let metadata: Record<string, unknown>;
	try {
		const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(frame.subarray(HEADER_BYTES, vectorStart));
		metadata = record(JSON.parse(json));
	} catch {
		return invalid();
	}
	return {
		metadata,
		vector: frame.subarray(vectorStart, updateStart),
		update: frame.subarray(updateStart, awarenessStart),
		awareness: awarenessLength ? frame.subarray(awarenessStart) : undefined,
	};
}

export function encodeExchangeRequest(request: ExchangeRequest): Uint8Array<ArrayBuffer> {
	const { clientStateVector, awarenessUpdate, upload, ...metadata } = request;
	if (!upload) return encode(metadata, clientStateVector, undefined, awarenessUpdate);
	const { update, ...identity } = upload;
	return encode({ ...metadata, upload: identity }, clientStateVector, update, awarenessUpdate);
}

export function decodeExchangeRequest(frame: Uint8Array): ExchangeRequest {
	const { metadata, vector, update, awareness } = decode(frame);
	const waitMs = integer(metadata.waitMs);
	const upload = metadata.upload === undefined ? undefined : batch(metadata.upload);
	if (!vector.length || waitMs > MAX_WAIT_MS || Boolean(upload) !== Boolean(update.length) ||
		(upload && waitMs !== 0)) return invalid();
	return {
		protocolVersion: version(metadata.protocolVersion),
		documentSchemaVersion: integer(metadata.documentSchemaVersion),
		requestId: id(metadata.requestId),
		clientInstanceId: id(metadata.clientInstanceId),
		expectedRoomIdentity: metadata.expectedRoomIdentity === null ? null : id(metadata.expectedRoomIdentity),
		cursor: metadata.cursor === null ? null : id(metadata.cursor),
		clientStateVector: vector,
		upload: upload && { ...upload, update },
		awarenessUpdate: awareness,
		waitMs,
	};
}

export function encodeExchangeResponse(response: ExchangeResponse): Uint8Array<ArrayBuffer> {
	if (response.outcome === "no_change") {
		const { awarenessUpdate, ...metadata } = response;
		return encode(metadata, undefined, undefined, awarenessUpdate);
	}
	const { serverStateVector, update, awarenessUpdate, ...metadata } = response;
	return encode(metadata, serverStateVector, update, awarenessUpdate);
}

export function decodeExchangeResponse(frame: Uint8Array): ExchangeResponse {
	const { metadata, vector, update, awareness } = decode(frame);
	const common = {
		protocolVersion: version(metadata.protocolVersion),
		documentSchemaVersion: integer(metadata.documentSchemaVersion),
		requestId: id(metadata.requestId),
		roomIdentity: id(metadata.roomIdentity),
		serverEpoch: id(metadata.serverEpoch),
		cursor: id(metadata.cursor),
		committedRevision: integer(metadata.committedRevision),
		awarenessUpdate: awareness,
	};
	if (metadata.outcome === "no_change") {
		if (vector.length || update.length || metadata.uploadAck !== undefined) return invalid();
		return { ...common, outcome: "no_change" };
	}
	if (metadata.outcome !== "delta" || !vector.length || !update.length) return invalid();
	let uploadAck: UploadAck | undefined;
	if (metadata.uploadAck !== undefined) {
		const ack = record(metadata.uploadAck);
		if (ack.durable !== true || ack.serverEpoch !== common.serverEpoch ||
			ack.committedRevision !== common.committedRevision) return invalid();
		uploadAck = {
			...batch(ack),
			serverEpoch: common.serverEpoch,
			committedRevision: common.committedRevision,
			durable: true,
		};
	}
	return { ...common, outcome: "delta", serverStateVector: vector, update, uploadAck };
}

export async function payloadSha256(update: Uint8Array): Promise<string> {
	const bytes = update.buffer instanceof ArrayBuffer
		? new Uint8Array(update.buffer, update.byteOffset, update.byteLength) : new Uint8Array(update);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}
