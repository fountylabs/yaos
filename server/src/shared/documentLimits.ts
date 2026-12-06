import * as Y from "yjs";
import { MAX_VECTOR_BYTES } from "./accessExchange";

export const MAX_ROOM_STATE_BYTES = 24 * 1024 * 1024;
export const MAX_ROOM_PATHS = 20_000;
export const MAX_ROOM_CLIENTS = 8_192;
export const MAX_ROOM_STRUCTS = 100_000;
export const MAX_SNAPSHOT_DOCUMENT_BYTES = 32 * 1024 * 1024;
export const MAX_SNAPSHOT_COMPRESSED_BYTES = MAX_SNAPSHOT_DOCUMENT_BYTES + 64 * 1024;

export class DocumentLimitError extends Error {}

// Yjs v1 update decoder hooks run before each decoded item or delete range
// is allocated. Keep the normal Yjs parser and stop it at our work limits.
class BoundedUpdateDecoder extends Y.UpdateDecoderV1 {
	private clients = 0;
	private structs = 0;
	private deleteClients = 0;
	private deleteRanges = 0;

	override readClient(): number {
		if (++this.clients > MAX_ROOM_CLIENTS) throw new DocumentLimitError("Too many update clients");
		return super.readClient();
	}

	override readInfo(): number {
		if (++this.structs > MAX_ROOM_STRUCTS) throw new DocumentLimitError("Too many update structs");
		return super.readInfo();
	}

	override resetDsCurVal(): void {
		if (++this.deleteClients > MAX_ROOM_CLIENTS) throw new DocumentLimitError("Too many delete clients");
		super.resetDsCurVal();
	}

	override readDsClock(): number {
		if (++this.deleteRanges > MAX_ROOM_STRUCTS) throw new DocumentLimitError("Too many delete ranges");
		return super.readDsClock();
	}
}

export function decodeBoundedUpdate(update: Uint8Array): ReturnType<typeof Y.decodeUpdate> {
	if (update.byteLength > MAX_ROOM_STATE_BYTES) throw new DocumentLimitError("Update exceeds the room byte limit");
	return Y.decodeUpdateV2(update, BoundedUpdateDecoder);
}

export function withinRoomStructureBudget(document: Y.Doc): boolean {
	if (document.store.clients.size > MAX_ROOM_CLIENTS) return false;
	let structs = 0;
	for (const entries of document.store.clients.values()) {
		structs += entries.length;
		if (structs > MAX_ROOM_STRUCTS) return false;
	}
	return true;
}

export function withinRoomBudget(document: Y.Doc): boolean {
	if (!withinRoomStructureBudget(document)) return false;
	const indexEntries = document.getMap("meta").size + document.getMap("pathToId").size
		+ document.getMap("pathToBlob").size + document.getMap("blobTombstones").size;
	return indexEntries <= MAX_ROOM_PATHS &&
		Y.encodeStateVector(document).byteLength <= MAX_VECTOR_BYTES &&
		Y.encodeStateAsUpdate(document).byteLength <= MAX_ROOM_STATE_BYTES;
}
