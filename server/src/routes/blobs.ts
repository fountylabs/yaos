import { mapWithConcurrency } from "../shared/concurrency";
import { MAX_BLOB_UPLOAD_BYTES } from "../contracts";
import { blobKey } from "../snapshot";
import type { Env, JsonResponse } from "./types";
import { BodyLimitError, readBoundedBody, readBoundedJson } from "../shared/boundedBody";
import { fitsR2Budget } from "../r2Budget";

const EXISTS_BATCH_LIMIT = 50;
const R2_HEAD_CONCURRENCY = 4;
const BLOB_BUDGET = { objects: 4000, bytes: 2 * 1024 ** 3 };
export const INTERNAL_BLOB_UPLOAD = "/__yaos/blob-upload";

function isValidHash(hash: string): boolean {
	return /^[0-9a-f]{64}$/.test(hash);
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0")
	).join("");
}

function parseContentLength(value: string | null): { kind: "missing" } | { kind: "invalid" } | { kind: "ok"; value: number } {
	if (value === null) return { kind: "missing" };
	const trimmed = value.trim();
	if (!/^\d+$/.test(trimmed)) return { kind: "invalid" };
	const parsed = Number(trimmed);
	return Number.isSafeInteger(parsed) ? { kind: "ok", value: parsed } : { kind: "invalid" };
}

export async function handleBlobRoute(
	env: Env,
	vaultId: string,
	req: Request,
	rest: string[],
	json: JsonResponse,
): Promise<Response> {
	if (req.method === "POST" && rest[0] === "exists") {
		return await handleBlobExists(env, vaultId, req, json);
	}

	const hash = rest[0];
	if (!hash) {
		return json({ error: "not found" }, 404);
	}

	if (req.method === "PUT" && rest.length === 1) {
		if (!env.YAOS_BUCKET) return json({ error: "attachments_unavailable" }, 503);
		if (!isValidHash(hash)) return json({ error: "invalid hash" }, 400);
		const stub = env.YAOS_CONFIG.get(env.YAOS_CONFIG.idFromName(`blob-budget:${vaultId}`));
		const internalUrl = new URL(INTERNAL_BLOB_UPLOAD, "https://internal");
		internalUrl.searchParams.set("vault", vaultId);
		internalUrl.searchParams.set("hash", hash);
		const headers = new Headers();
		for (const name of ["Content-Length", "Content-Type"]) {
			const value = req.headers.get(name);
			if (value !== null) headers.set(name, value);
		}
		const init: RequestInit & { duplex: "half" } = {
			method: "PUT", headers, body: req.body, signal: req.signal, duplex: "half",
		};
		return await stub.fetch(new Request(internalUrl, init));
	}

	if (req.method === "GET" && rest.length === 1) {
		return await handleBlobDownload(env, vaultId, hash, json);
	}

	return json({ error: "not found" }, 404);
}

async function handleBlobExists(
	env: Env,
	vaultId: string,
	req: Request,
	json: JsonResponse,
): Promise<Response> {
	const bucket = env.YAOS_BUCKET;
	if (!bucket) {
		return json({ error: "attachments_unavailable" }, 503);
	}

	let body: { hashes?: string[] };
	try {
		body = await readBoundedJson(req, 8192) as typeof body;
	} catch (error) {
		if (error instanceof BodyLimitError) return json({ error: "payload_too_large" }, 413);
		return json({ error: "invalid json" }, 400);
	}

	if (!Array.isArray(body?.hashes)) {
		return json({ error: "missing hashes array" }, 400);
	}

	const hashes = body.hashes
		.slice(0, EXISTS_BATCH_LIMIT)
		.filter((hash): hash is string => typeof hash === "string" && isValidHash(hash));

	const present = await mapWithConcurrency(
		hashes,
		R2_HEAD_CONCURRENCY,
		async (hash) => {
			const object = await bucket.head(blobKey(vaultId, hash));
			return object ? hash : null;
		},
	);

	return json({
		present: present.filter((hash): hash is string => hash !== null),
	});
}

export async function handleBlobUpload(
	env: Env,
	vaultId: string,
	hash: string,
	req: Request,
	json: JsonResponse,
): Promise<Response> {
	if (!env.YAOS_BUCKET) {
		return json({ error: "attachments_unavailable" }, 503);
	}

	if (!isValidHash(hash)) {
		return json({ error: "invalid hash: must be 64 hex chars (SHA-256)" }, 400);
	}

	const contentLength = parseContentLength(req.headers.get("Content-Length"));
	if (contentLength.kind === "invalid") {
		return json({ error: "invalid Content-Length" }, 400);
	}
	if (contentLength.kind === "ok" && contentLength.value > MAX_BLOB_UPLOAD_BYTES) {
		return json({
			error: `contentLength exceeds max upload size (${MAX_BLOB_UPLOAD_BYTES} bytes)`,
		}, 413);
	}

	let body: ArrayBuffer;
	try {
		body = await readBoundedBody(req, MAX_BLOB_UPLOAD_BYTES);
	} catch (error) {
		if (error instanceof BodyLimitError) return json({ error: "payload_too_large" }, 413);
		throw error;
	}
	if (!body.byteLength) {
		return json({ error: "missing request body" }, 400);
	}
	const actualHash = await sha256Hex(body);
	if (actualHash !== hash) {
		return json({ error: "hash mismatch" }, 400);
	}

	const key = blobKey(vaultId, hash);
	const existing = await env.YAOS_BUCKET.head(key);
	if (!existing && !await fitsR2Budget(env.YAOS_BUCKET, `v1/${vaultId}/blobs/`, 1, body.byteLength, BLOB_BUDGET)) {
		return json({ error: "blob_quota_exceeded" }, 507);
	}
	if (existing) return new Response(null, { status: 204 });
	await env.YAOS_BUCKET.put(
		key,
		body,
		{
			httpMetadata: {
				contentType: req.headers.get("Content-Type") ?? "application/octet-stream",
			},
		},
	);

	return new Response(null, { status: 204 });
}

async function handleBlobDownload(
	env: Env,
	vaultId: string,
	hash: string,
	json: JsonResponse,
): Promise<Response> {
	if (!env.YAOS_BUCKET) {
		return json({ error: "attachments_unavailable" }, 503);
	}

	if (!isValidHash(hash)) {
		return json({ error: "invalid hash: must be 64 hex chars (SHA-256)" }, 400);
	}

	const object = await env.YAOS_BUCKET.get(blobKey(vaultId, hash));
	if (!object) {
		return json({ error: "not found" }, 404);
	}

	const headers = new Headers({
		"Cache-Control": "no-store",
	});
	if (object.httpMetadata?.contentType) {
		headers.set("Content-Type", object.httpMetadata.contentType);
	} else {
		headers.set("Content-Type", "application/octet-stream");
	}

	return new Response(object.body, { headers });
}
