import * as Y from "yjs";

export const MAX_ROOM_STATE_BYTES = 24 * 1024 * 1024;
export const MAX_ROOM_PATHS = 20_000;
export const MAX_SNAPSHOT_DOCUMENT_BYTES = 32 * 1024 * 1024;
export const MAX_SNAPSHOT_COMPRESSED_BYTES = MAX_SNAPSHOT_DOCUMENT_BYTES + 64 * 1024;

export function withinRoomBudget(document: Y.Doc): boolean {
	const indexEntries = document.getMap("meta").size + document.getMap("pathToId").size
		+ document.getMap("pathToBlob").size + document.getMap("blobTombstones").size;
	return indexEntries <= MAX_ROOM_PATHS && Y.encodeStateAsUpdate(document).byteLength <= MAX_ROOM_STATE_BYTES;
}
