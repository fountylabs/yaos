import { joinAbortSignals } from "../utils/abort";
import type { AccessAuth } from "./accessAuth";
import { AccessError } from "./accessError";
import { httpsOrigin, record } from "./accessProvider";

export { AccessError, type AccessErrorCode } from "./accessError";

const API_PATHS = new Set(["/api/capabilities", "/api/auth/session", "/api/update-metadata"]);
const VAULT_RESOURCES = new Set(["sync", "blobs", "snapshots", "debug"]);

type Binding = { auth: AccessAuth; getYaosToken: () => string };
let binding: Binding | undefined;
const responseScopes = new WeakMap<Response, { ensureCurrent: () => void; release: () => void }>();

export function installAccessHttp(auth: AccessAuth, getYaosToken: () => string): () => void {
	const installed = binding = { auth, getYaosToken };
	return () => {
		if (binding === installed) binding = undefined;
	};
}

/** Keep cancellation and profile fencing active until the reader finishes. */
export async function readAccessResponse<T>(response: Response, read: (response: Response) => Promise<T> | T): Promise<T> {
	const scope = responseScopes.get(response);
	try {
		return await read(response);
	} finally {
		scope?.release();
		responseScopes.delete(response);
		scope?.ensureCurrent();
	}
}

function replayBody(body: BodyInit | null | undefined, headers: Headers): BodyInit | Promise<Blob> | null | undefined {
	if (body instanceof ReadableStream) throw new AccessError("invalid_profile");
	if (body instanceof ArrayBuffer) return body.slice(0);
	if (ArrayBuffer.isView(body)) {
		return new Uint8Array(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
	}
	if (body instanceof URLSearchParams) return new URLSearchParams(body);
	if (body instanceof FormData) {
		const encoded = new Response(body);
		const contentType = encoded.headers.get("content-type");
		if (contentType && !headers.has("content-type")) headers.set("content-type", contentType);
		return encoded.blob();
	}
	return body;
}

function resourceUrl(origin: string, path: string, vaultId: string): URL {
	if (!path.startsWith("/") || path.startsWith("//") || /[\\\s#]/.test(path)) {
		throw new AccessError("invalid_profile");
	}
	const url = new URL(path, origin);
	if (url.origin !== origin) throw new AccessError("invalid_profile");
	if (API_PATHS.has(url.pathname)) return url;
	const [, prefix, room, resource] = url.pathname.split("/");
	if (prefix !== "vault" || room !== encodeURIComponent(vaultId) ||
		!resource || !VAULT_RESOURCES.has(resource) || (resource === "sync" && url.pathname !== `/vault/${room}/sync/exchange`)) {
		throw new AccessError("invalid_profile");
	}
	return url;
}

async function denial(response: Response, origin: string): Promise<"refresh" | "permission_denied" | "yaos_token_rejected"> {
	if (response.headers.get("content-type")?.includes("application/json")) {
		let data: Record<string, unknown> = {};
		try {
			data = record(await response.json());
		} catch { /* A non-Worker denial can still carry the Access bearer challenge. */ }
		const code = data.error;
		if (code === "yaos_token_rejected" || code === "permission_denied") return code;
		if (response.status === 401 && code === "access_required") return "refresh";
		if (response.status === 401 && code === "invalid_token" &&
			data.resource_metadata === `${origin}/.well-known/cloudflare-access-protected-resource/`) return "refresh";
	}
	const challenge = response.headers.get("www-authenticate") ?? "";
	if (response.status === 401 && /^Bearer\s/i.test(challenge) &&
		/(?:^|[\s,])error\s*=\s*(?:"invalid_token"|invalid_token)(?:\s|,|$)/i.test(challenge)) {
		return "refresh";
	}
	return "permission_denied";
}

/** Sends replayable HTTP requests to the current vault and exact Access resource. */
export async function accessFetch(host: string, path: string, yaosToken: string, init: RequestInit = {}): Promise<Response> {
	const installed = binding;
	if (!installed) throw new AccessError("sign_in_required");
	const origin = httpsOrigin(host);
	const session = installed.auth.sessionFor(origin);
	const url = resourceUrl(origin, path, session.profile.vaultId);
	const originalHeaders = new Headers(init.headers);
	const scope = joinAbortSignals(session.signal, init.signal);
	const { signal } = scope;
	const ensureCurrent = () => {
		if (signal.aborted || installed !== binding) throw new AccessError("stale_session");
		if (!yaosToken || yaosToken !== installed.getYaosToken()) throw new AccessError("yaos_token_rejected");
	};
	const send = async (token: string, body: BodyInit | null | undefined) => {

		ensureCurrent();
		const headers = new Headers(originalHeaders);
		try {
			headers.set("Authorization", `Bearer ${token}`);
			headers.set("X-YAOS-Token", yaosToken);
		} catch {
			throw new AccessError("invalid_profile");
		}
		// Ignore any ambient compatibility flags from a caller.
		let response: Response;
		try {
			response = await fetch(url, {
				...init,
				body,
				headers,
				signal,
				mode: "cors",
				credentials: "omit",
				redirect: "error",
				cache: "no-store",
				referrerPolicy: "no-referrer",
			});
		} catch {
			ensureCurrent();
			throw new AccessError("network");
		}
		ensureCurrent();
		if (response.type === "opaqueredirect" || response.redirected ||
			(response.url && response.url !== url.href) || (response.status >= 300 && response.status < 400)) {
			throw new AccessError("invalid_response");
		}
		if (response.ok && response.headers.get("content-type")?.includes("text/html")) {
			throw new AccessError("invalid_response");
		}
		return response;
	};

	try {
		ensureCurrent();
		const body = await replayBody(init.body, originalHeaders);
		ensureCurrent();
		let token = await installed.auth.tokenFor(session.signal);
		let response = await send(token, body);
		if (response.status === 401 || response.status === 403) {
			let reason = await denial(response, origin);
			ensureCurrent();
			if (reason !== "refresh") throw new AccessError(reason);
			token = await installed.auth.tokenFor(session.signal, token);
			response = await send(token, body);
			if (response.status === 401 || response.status === 403) {
				reason = await denial(response, origin);
				ensureCurrent();
				if (reason === "refresh") await installed.auth.noteAccessRejection(session.signal, token);
				throw new AccessError(reason === "refresh" ? "sign_in_required" : reason);
			}
		}
		responseScopes.set(response, { ensureCurrent, release: scope.release });
		return response;
	} catch (error) {
		scope.release();
		throw error;
	}
}
