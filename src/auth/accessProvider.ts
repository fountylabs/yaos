import { AccessError } from "./accessError";

export const ACCESS_CALLBACK_ACTION = "yaos-access-callback";
export const ACCESS_REDIRECT_URI = `obsidian://${ACCESS_CALLBACK_ACTION}`;

export interface AccessProfile {
	resource: string;
	issuer: string;
	vaultId: string;
	clientId?: string;
}

export interface ProviderEndpoints {
	authorization: string;
	token: string;
	revocation: string | null;
	registration: string | null;
	requireIssuer: boolean;
}

export interface OAuthTokens {
	accessToken: string;
	expiresIn: number;
	refreshToken?: string;
}

export function httpsOrigin(value: string): string {
	try {
		const url = new URL(value);
		if (url.protocol === "https:" && /^https:\/\//i.test(value) &&
			!url.username && !url.password && url.pathname === "/" &&
			!url.search && !url.hash && !/[?#\\\s]/.test(value)) {
			return url.origin;
		}
	} catch { /* Normalize to a credential-free error. */ }
	throw new AccessError("invalid_profile");
}

function issuerMatches(value: unknown, issuer: string): boolean {
	// Cloudflare documents a bare team hostname in its metadata example.
	return value === issuer || value === new URL(issuer).host;
}

export function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function includes(value: unknown, expected: string): boolean {
	return Array.isArray(value) && value.includes(expected);
}

function providerEndpoint(value: unknown, issuer: string): string {
	if (typeof value === "string") {
		try {
			const url = new URL(value);
			if (url.origin === issuer && url.protocol === "https:" &&
				!url.username && !url.password && !/[?#\\\s]/.test(value)) {
				return url.href;
			}
		} catch { /* Reject malformed and unpinned endpoints. */ }
	}
	throw new AccessError("configuration");
}

export function readPinnedEndpoints(value: unknown, issuer: string): ProviderEndpoints {
	const data = record(value);
	return {
		authorization: providerEndpoint(data.authorization, issuer),
		token: providerEndpoint(data.token, issuer),
		revocation: data.revocation === null ? null : providerEndpoint(data.revocation, issuer),
		registration: data.registration === null ? null : providerEndpoint(data.registration, issuer),
		requireIssuer: data.requireIssuer === true,
	};
}

export function validCallbackIssuer(value: string | undefined, profile: AccessProfile, pinned: ProviderEndpoints): boolean {
	return value === undefined ? !pinned.requireIssuer : issuerMatches(value, profile.issuer);
}

class OAuthRequestError extends AccessError {
	constructor(
		public readonly invalidGrant: boolean,
		public readonly retryAt: number,
		transient: boolean,
	) {
		super(invalidGrant ? "sign_in_required" : transient ? "transient" : "configuration");
	}
}

export function refreshFailure(error: unknown): { invalidGrant: boolean; retryAt: number } {
	return error instanceof OAuthRequestError ? error : { invalidGrant: false, retryAt: 0 };
}

function retryAfter(response: Response): number {
	const value = response.headers.get("Retry-After");
	if (!value) return 0;
	const seconds = Number(value);
	const time = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : Date.parse(value);
	return Number.isFinite(time) ? time : 0;
}

export class AccessProvider {
	constructor(private readonly http: typeof fetch = (input, init) => fetch(input, init)) {}

	private async json(url: string, signal: AbortSignal, body?: string | URLSearchParams, revoking = false): Promise<Record<string, unknown>> {
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
		const timer = setTimeout(abort, 30_000);
		try {
			let response: Response;
			try {
				response = await this.http(url, {
					method: body === undefined ? "GET" : "POST",
					headers: typeof body === "string" ? { "Content-Type": "application/json" } : undefined,
					body,
					signal: controller.signal,
					credentials: "omit",
					redirect: "error",
					cache: "no-store",
					referrerPolicy: "no-referrer",
				});
			} catch {
				throw new AccessError(signal.aborted ? "stale_session" : "network");
			}
			if (response.redirected || (response.url && response.url !== url)) {
				throw new AccessError("invalid_response");
			}
			if (revoking && response.ok) return {};
			let data: Record<string, unknown> = {};
			try {
				data = record(await response.json());
			} catch {
				if (response.ok) throw new AccessError("invalid_response");
			}
			if (!response.ok) {
				throw new OAuthRequestError(
					response.status === 400 && data.error === "invalid_grant",
					retryAfter(response),
					response.status === 429 || response.status >= 500,
				);
			}
			return data;
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
		}
	}

	async discover(profile: AccessProfile, signal: AbortSignal): Promise<ProviderEndpoints> {
		// Use Cloudflare's documented resource metadata URL at the configured
		// resource. An HTTP challenge cannot redirect discovery to another host.
		const resource = await this.json(`${profile.resource}/.well-known/cloudflare-access-protected-resource/`, signal);
		if ((resource.resource !== profile.resource && resource.resource !== `${profile.resource}/`) ||
			!includes(resource.authorization_servers, profile.issuer)) {
			throw new AccessError("configuration");
		}
		const metadata = await this.json(`${profile.issuer}/.well-known/oauth-authorization-server`, signal);
		if (!issuerMatches(metadata.issuer, profile.issuer) ||
			!includes(metadata.response_types_supported, "code") ||
			!includes(metadata.grant_types_supported, "authorization_code") ||
			!includes(metadata.grant_types_supported, "refresh_token") ||
			!includes(metadata.token_endpoint_auth_methods_supported, "none") ||
			!includes(metadata.code_challenge_methods_supported, "S256") ||
			(metadata.response_modes_supported !== undefined &&
				!includes(metadata.response_modes_supported, "query"))) {
			throw new AccessError("configuration");
		}
		return readPinnedEndpoints({
			authorization: metadata.authorization_endpoint,
			token: metadata.token_endpoint,
			revocation: metadata.revocation_endpoint ?? null,
			registration: metadata.registration_endpoint ?? null,
			requireIssuer: metadata.authorization_response_iss_parameter_supported,
		}, profile.issuer);
	}

	async register(profile: AccessProfile, endpoints: ProviderEndpoints, signal: AbortSignal): Promise<string> {
		if (!endpoints.registration) throw new AccessError("configuration");
		const data = await this.json(endpoints.registration, signal, JSON.stringify({
			client_name: "YAOS Access for Obsidian",
			redirect_uris: [ACCESS_REDIRECT_URI],
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			resource: profile.resource,
		}));
		if (typeof data.client_id !== "string" || !data.client_id ||
			data.client_secret !== undefined || data.token_endpoint_auth_method !== "none" ||
			!Array.isArray(data.redirect_uris) || data.redirect_uris.length !== 1 ||
			data.redirect_uris[0] !== ACCESS_REDIRECT_URI) {
			throw new AccessError("configuration");
		}
		return data.client_id;
	}

	async tokens(profile: AccessProfile, endpoints: ProviderEndpoints, values: Record<string, string>, signal: AbortSignal): Promise<OAuthTokens> {
		const data = await this.json(endpoints.token, signal, new URLSearchParams({ ...values, resource: profile.resource }));
		if (typeof data.access_token !== "string" || !data.access_token ||
			typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer" ||
			typeof data.expires_in !== "number" || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 ||
			(data.resource !== undefined && data.resource !== profile.resource && data.resource !== `${profile.resource}/`) ||
			(data.refresh_token !== undefined && (typeof data.refresh_token !== "string" || !data.refresh_token))) {
			throw new AccessError("invalid_response");
		}
		return {
			accessToken: data.access_token,
			expiresIn: data.expires_in,
			refreshToken: data.refresh_token,
		};
	}

	async revoke(endpoint: string, clientId: string, token: string): Promise<void> {
		await this.json(endpoint, new AbortController().signal, new URLSearchParams({
			client_id: clientId,
			token,
			token_type_hint: "refresh_token",
		}), true);
	}
}
