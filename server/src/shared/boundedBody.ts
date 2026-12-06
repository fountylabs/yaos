export class BodyLimitError extends Error {}

export async function readBoundedBody(message: Request | Response, limit: number): Promise<ArrayBuffer> {
	const length = message.headers.get("content-length");
	if (length !== null && /^\d+$/.test(length) && Number(length) > limit) {
		void message.body?.cancel().catch(() => {});
		throw new BodyLimitError("Body exceeds the byte limit");
	}
	const reader = message.body?.getReader();
	if (!reader) return new ArrayBuffer(0);
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			// Fetch bodies deliver bytes. The Worker ReadableStream type defaults to any.
			const chunk = await reader.read() as ReadableStreamReadResult<Uint8Array>;
			if (chunk.done) break;
			total += chunk.value.byteLength;
			if (total > limit) {
				void reader.cancel().catch(() => {});
				throw new BodyLimitError("Body exceeds the byte limit");
			}
			if (chunk.value.byteLength) chunks.push(chunk.value);
		}
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes.buffer;
}

export async function readBoundedJson(request: Request, limit: number): Promise<unknown> {
	return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readBoundedBody(request, limit))) as unknown;
}
