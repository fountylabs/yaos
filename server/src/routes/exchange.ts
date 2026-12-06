import { requestMediaType } from "./access";
import { json } from "./http";
import { ACCESS_SYNC_MEDIA_TYPE, MAX_EXCHANGE_BYTES, MAX_UPDATE_BYTES } from "../shared/accessExchange";
import { MAX_ROOM_STATE_BYTES } from "../shared/documentLimits";
import type { Env } from "./types";

export const INTERNAL_EXCHANGE_PATH = "/__yaos/access-exchange";
export const INTERNAL_EXCHANGE_LENGTH = "X-YAOS-Internal-Content-Length";
export const MAX_REQUEST_FRAME_BYTES = MAX_EXCHANGE_BYTES - MAX_UPDATE_BYTES + MAX_ROOM_STATE_BYTES;

export async function forwardExchange(
	request: Request,
	env: Env,
	vaultId: string,
	identity: { subject: string; expiresAt: number },
): Promise<Response> {
	const mediaType = requestMediaType(request);
	if (mediaType !== ACCESS_SYNC_MEDIA_TYPE) {
		const legacyVersion = /^application\/vnd\.yaos\.access-sync\.v\d+$/.test(mediaType ?? "");
		return legacyVersion ? json({ error: "update_required" }, 409) : json({ error: "invalid_request" }, 415);
	}
	const rawLength = request.headers.get("Content-Length");
	if (rawLength !== null && (!/^\d+$/.test(rawLength) || Number(rawLength) > MAX_REQUEST_FRAME_BYTES)) {
		return json({ error: "payload_too_large" }, 413);
	}
	if (!request.body) return json({ error: "invalid_request" }, 400);
	const stub = env.YAOS_SYNC.get(env.YAOS_SYNC.idFromName(vaultId));
	// Construct the binding request from scratch. No public auth, Cookie, client IDs
	// or caller-supplied internal headers cross this boundary.
	const init: RequestInit & { duplex: "half" } = {
		method: "POST",
		headers: {
			"Content-Type": ACCESS_SYNC_MEDIA_TYPE,
			"X-YAOS-Internal-Access": encodeURIComponent(JSON.stringify([identity.subject, identity.expiresAt, vaultId])),
		},
		body: request.body,
		signal: request.signal,
		duplex: "half",
	};
	const internal = new Request(`https://internal${INTERNAL_EXCHANGE_PATH}`, init);
	if (rawLength !== null) internal.headers.set(INTERNAL_EXCHANGE_LENGTH, rawLength);
	return await stub.fetch(internal);
}
