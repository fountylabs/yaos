import { createRemoteJWKSet, jwtVerify } from "jose";
import { json } from "./http";
import type { Env } from "./types";

export const ACCESS_AUTH_MODE = "access-plus-yaos";
export const LEGACY_AUTH_MODE = "legacy-yaos";

let cachedJwks: { issuer: string; keys: ReturnType<typeof createRemoteJWKSet> } | undefined;

function parseHttpsOrigin(value: string | undefined): URL | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		return url.protocol === "https:" && url.origin === value ? url : null;
	} catch {
		return null;
	}
}

export async function admitAccess(
	request: Request,
	url: URL,
	env: Env,
): Promise<{ owner: boolean; subject: string; expiresAt: number } | Response> {
	const origin = parseHttpsOrigin(env.YAOS_PUBLIC_ORIGIN);
	const team = parseHttpsOrigin(env.YAOS_ACCESS_TEAM_DOMAIN);
	const audience = env.YAOS_ACCESS_AUD?.trim();
	if (env.YAOS_AUTH_MODE !== ACCESS_AUTH_MODE || !origin || !team || team.port ||
		!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team.hostname) || !audience) {
		return json({ error: "server_misconfigured" }, 503);
	}
	const host = request.headers.get("Host");
	if (url.origin !== origin.origin || (host !== null && host !== origin.host)) {
		return json({ error: "permission_denied" }, 403);
	}

	const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
	if (!assertion || assertion.length > 16_384) return json({ error: "access_required" }, 401);

	if (cachedJwks?.issuer !== team.origin) {
		cachedJwks = {
			issuer: team.origin,
			keys: createRemoteJWKSet(new URL("/cdn-cgi/access/certs", team.origin)),
		};
	}
	try {
		const { payload } = await jwtVerify(assertion, cachedJwks.keys, {
			issuer: team.origin,
			audience,
			algorithms: ["RS256"],
			requiredClaims: ["exp", "iat", "sub"],
		});
		if (!payload.sub || typeof payload.exp !== "number" || typeof payload.iat !== "number" ||
			payload.iat > Date.now() / 1_000 || payload.iat >= payload.exp) {
			return json({ error: "access_required" }, 401);
		}
		const identityEmail = typeof payload.email === "string" ? payload.email.toLowerCase() : null;
		const owner = identityEmail !== null && (env.YAOS_ACCESS_OWNER_EMAILS ?? "")
			.split(",")
			.some((email) => email.trim().toLowerCase() === identityEmail);
		return { owner, subject: payload.sub, expiresAt: payload.exp * 1_000 };
	} catch {
		return json({ error: "access_required" }, 401);
	}
}

export function requestMediaType(request: Request): string | undefined {
	return request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
}

export function isNativeBearer(request: Request): boolean {
	return !request.headers.has("Cookie") && /^Bearer\s+\S+$/i.test(request.headers.get("Authorization") ?? "");
}

export function verifyOwnerMutation(request: Request, canonicalOrigin: string, jsonBody: boolean): Response | null {
	const native = isNativeBearer(request);
	if (!native && (request.headers.get("Origin") !== canonicalOrigin ||
		request.headers.get("X-YAOS-CSRF") !== "1")) {
		return json({ error: "permission_denied" }, 403);
	}
	if ((jsonBody || !native) && requestMediaType(request) !== "application/json") {
		return json({ error: "invalid_request" }, 415);
	}
	return null;
}
