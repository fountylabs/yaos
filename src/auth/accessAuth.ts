import { AccessError } from "./accessError";
import {
	ACCESS_REDIRECT_URI, AccessProvider, httpsOrigin, readPinnedEndpoints, record,
	refreshFailure, validCallbackIssuer,
	type AccessProfile, type OAuthTokens, type ProviderEndpoints,
} from "./accessProvider";
import type { AccessSecretStore } from "./secretStore";

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const CALLBACK_KEYS = new Set(["action", "code", "state", "iss", "error", "error_description", "error_uri"]);

export type AccessState = "not_configured" | "sign_in_required" | "authorizing" | "signed_in" | "refreshing";
export type RevocationResult = "confirmed" | "unconfirmed" | "unsupported" | "not_needed";

interface Registration {
	clientId: string;
	endpoints: ProviderEndpoints;
	refreshToken: string | null;
}

interface Session {
	profile: AccessProfile;
	id: string;
	controller: AbortController;
	storageKey: Promise<string>;
}

interface Login {
	session: Session;
	state: string;
	verifier: string;
	registration: Registration;
	expiresAt: number;
	timer: ReturnType<typeof setTimeout>;
}

function base64url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(): string {
	return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

async function digest(value: string): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function storageKey(id: string): Promise<string> {
	const bytes = await digest(id);
	// SecretStorage limits IDs to 64 lowercase alphanumeric or dash characters.
	const hash = Array.from(bytes.subarray(0, 26), (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `yaos-access-${hash}`;
}

interface AccessAuthOptions {
	secrets: AccessSecretStore;
	openBrowser: (url: string) => void;
	provider?: AccessProvider;
	onGrantLost?: () => void;
	onSignInExpired?: () => void;
}

export class AccessAuth {
	private readonly provider: AccessProvider;
	private session: Session | null = null;
	private registration: Registration | null = null;
	private didLoad = false;
	private disposed = false;
	private signingOut = false;
	private authorizing = false;
	private pendingLogin: Login | null = null;
	private access: { token: string; refreshAt: number } | null = null;
	private refreshInFlight: Promise<string> | null = null;
	private nextRefreshAt = 0;
	private refreshFailures = 0;

	constructor(private readonly options: AccessAuthOptions) {
		this.provider = options.provider ?? new AccessProvider();
	}

	get state(): AccessState {
		if (!this.session) return "not_configured";
		if (this.authorizing) return "authorizing";
		if (this.refreshInFlight) return "refreshing";
		return this.registration?.refreshToken ? "signed_in" : "sign_in_required";
	}

	/** Pin a profile before any protected request. Called synchronously when settings change. */
	configure(profile: AccessProfile | null): void {
		let normalized: AccessProfile | null = null;
		if (!this.disposed && profile?.vaultId) {
			try {
				normalized = {
					resource: httpsOrigin(profile.resource),
					issuer: httpsOrigin(profile.issuer),
					vaultId: profile.vaultId,
					clientId: profile.clientId?.trim() || undefined,
				};
			} catch { /* Incomplete settings keep authenticated requests disabled. */ }
		}
		const id = normalized ? JSON.stringify([normalized.resource, normalized.issuer, normalized.vaultId, normalized.clientId, ACCESS_REDIRECT_URI]) : null;
		if ((this.session?.id ?? null) === id) return;
		this.invalidate();
		this.didLoad = false;
		this.registration = null;
		this.session = normalized && id ? { profile: normalized, id, storageKey: storageKey(id), controller: new AbortController() } : null;
	}

	private invalidate(): void {
		this.session?.controller.abort();
		this.clearLogin();
		this.authorizing = false;
		this.signingOut = false;
		this.access = null;
		this.refreshInFlight = null;
		this.nextRefreshAt = 0;
		this.refreshFailures = 0;
	}

	private rotate(session: Session): void {
		this.invalidate();
		this.session = { ...session, controller: new AbortController() };
	}

	dispose(): void {
		this.disposed = true;
		this.configure(null);
	}

	invalidateRequests(): void {
		if (this.session) this.rotate(this.session);
	}

	private requireSession(): Session {
		if (!this.session) throw new AccessError("invalid_profile");
		return this.session;
	}

	sessionFor(resource: string): { profile: AccessProfile; signal: AbortSignal } {
		const session = this.requireSession();
		if (resource !== session.profile.resource) throw new AccessError("invalid_profile");
		return { profile: session.profile, signal: session.controller.signal };
	}

	private ensureCurrent(session: Session): void {
		if (this.session !== session || session.controller.signal.aborted) throw new AccessError("stale_session");
	}

	private async load(session: Session): Promise<void> {
		const key = await session.storageKey;
		this.ensureCurrent(session);
		if (this.didLoad) return;
		try {
			const saved = this.options.secrets.get(key);
			if (saved) {
				const data = record(JSON.parse(saved));
				if (typeof data.clientId !== "string" || !data.clientId ||
					(session.profile.clientId && data.clientId !== session.profile.clientId) ||
					(data.refreshToken !== null && typeof data.refreshToken !== "string")) {
					throw new AccessError("storage");
				}
				this.registration = {
					clientId: data.clientId,
					endpoints: readPinnedEndpoints(data.endpoints, session.profile.issuer),
					refreshToken: data.refreshToken,
				};
			}
			this.didLoad = true;
		} catch {
			throw new AccessError("storage");
		}
	}

	async initialize(): Promise<void> {
		if (this.session) await this.load(this.session);
	}

	private async save(session: Session, registration: Registration): Promise<void> {
		const key = await session.storageKey;
		this.ensureCurrent(session);
		try {
			// SecretStorage is synchronous. No profile transition can interleave
			// with the generation check, credential write and in-memory update.
			this.options.secrets.set(key, JSON.stringify(registration));
		} catch {
			throw new AccessError("storage");
		}
		this.registration = registration;
	}

	private clearLogin(): void {
		if (this.pendingLogin) clearTimeout(this.pendingLogin.timer);
		this.pendingLogin = null;
	}

	cancelSignIn(): void {
		if (this.authorizing) this.rotate(this.requireSession());
	}

	async beginSignIn(): Promise<void> {
		if (this.authorizing || this.signingOut) return;
		const session = this.requireSession();
		this.authorizing = true;
		try {
			await this.load(session);
			if (this.registration?.refreshToken) {
				this.authorizing = false;
				return;
			}
			let registration = this.registration;
			if (!registration) {
				const signal = session.controller.signal;
				const endpoints = await this.provider.discover(session.profile, signal);
				this.ensureCurrent(session);
				const clientId = session.profile.clientId ?? await this.provider.register(session.profile, endpoints, signal);
				registration = { clientId, endpoints, refreshToken: null };
				await this.save(session, registration);
			}

			let verifier: string;
			let challenge: string;
			do {
				verifier = randomToken();
				challenge = base64url(await digest(verifier));
				this.ensureCurrent(session);
			} while (!/^[a-zA-Z0-9]/.test(challenge)); // Cloudflare's Managed OAuth constraint.

			const state = randomToken();
			const url = new URL(registration.endpoints.authorization);
			url.search = new URLSearchParams({
				response_type: "code",
				client_id: registration.clientId,
				redirect_uri: ACCESS_REDIRECT_URI,
				resource: session.profile.resource,
				state,
				code_challenge: challenge,
				code_challenge_method: "S256",
			}).toString();
			this.pendingLogin = {
				session, verifier, state, registration,
				expiresAt: Date.now() + LOGIN_TIMEOUT_MS,
				timer: setTimeout(() => {
					this.cancelSignIn();
					this.options.onSignInExpired?.();
				}, LOGIN_TIMEOUT_MS),
			};
			this.options.openBrowser(url.href);
		} catch (error) {
			if (this.session === session) this.cancelSignIn();
			throw error instanceof AccessError ? error : new AccessError("configuration");
		}
	}

	async completeSignIn(params: Readonly<Record<string, string | undefined>>): Promise<"signed_in" | "cancelled"> {
		const login = this.pendingLogin;
		if (!login || params.state !== login.state) throw new AccessError("invalid_callback");
		this.clearLogin();
		const { session, registration } = login;
		try {
			this.ensureCurrent(session);
			if (Date.now() >= login.expiresAt ||
				Object.keys(params).some((key) => !CALLBACK_KEYS.has(key)) ||
				!validCallbackIssuer(params.iss, session.profile, registration.endpoints) ||
				(Boolean(params.code) === Boolean(params.error))) {
				throw new AccessError("invalid_callback");
			}
			if (params.error === "access_denied") return "cancelled";
			if (!params.code) throw new AccessError("configuration");
			const tokens = await this.provider.tokens(session.profile, registration.endpoints, {
				grant_type: "authorization_code",
				code: params.code,
				client_id: registration.clientId,
				redirect_uri: ACCESS_REDIRECT_URI,
				code_verifier: login.verifier,
			}, session.controller.signal);
			await this.acceptTokens(session, registration, tokens);
			this.ensureCurrent(session);
			return "signed_in";
		} finally {
			if (this.session === session) this.authorizing = false;
		}
	}

	private async acceptTokens(session: Session, registration: Registration, tokens: OAuthTokens): Promise<string> {
		const receivedAt = Date.now();
		const refreshToken = tokens.refreshToken ?? registration.refreshToken;
		this.ensureCurrent(session);
		if (!refreshToken) throw new AccessError("configuration");
		if (tokens.refreshToken !== undefined) {
			await this.save(session, { ...registration, refreshToken });
		}
		this.ensureCurrent(session);
		const ttlMs = tokens.expiresIn * 1000;
		this.access = {
			token: tokens.accessToken,
			refreshAt: receivedAt + ttlMs - Math.min(ttlMs / 2, 55_000 + Math.random() * 10_000),
		};
		this.nextRefreshAt = 0;
		this.refreshFailures = 0;
		return tokens.accessToken;
	}

	async tokenFor(signal: AbortSignal, rejectedToken?: string): Promise<string> {
		const session = this.requireSession();
		if (session.controller.signal !== signal || signal.aborted) throw new AccessError("stale_session");
		if (this.signingOut) throw new AccessError("sign_in_required");
		await this.load(session);
		this.ensureCurrent(session);
		if (this.access && this.access.token !== rejectedToken && Date.now() < this.access.refreshAt) {
			return this.access.token;
		}
		if (!this.registration?.refreshToken) throw new AccessError("sign_in_required");
		if (!this.refreshInFlight) {
			if (Date.now() < this.nextRefreshAt) throw new AccessError("transient");
			const refresh = this.refresh(session, this.registration, this.registration.refreshToken);
			this.refreshInFlight = refresh;
			const clear = () => { if (this.refreshInFlight === refresh) this.refreshInFlight = null; };
			void refresh.then(clear, clear);
		}
		const token = await this.refreshInFlight;
		this.ensureCurrent(session);
		return token;
	}

	async noteAccessRejection(signal: AbortSignal, token: string): Promise<void> {
		const session = this.session;
		if (session?.controller.signal !== signal || this.access?.token !== token || !this.registration) return;
		await this.clearGrant(session, this.registration);
	}

	private async clearGrant(session: Session, registration: Registration): Promise<void> {
		const signedOut = { ...registration, refreshToken: null };
		try {
			await this.save(session, signedOut);
		} finally {
			if (this.session === session) {
				this.registration = signedOut;
				this.rotate(session);
				this.options.onGrantLost?.();
			}
		}
	}

	private async refresh(session: Session, registration: Registration, refreshToken: string): Promise<string> {
		try {
			const tokens = await this.provider.tokens(session.profile, registration.endpoints, {
				grant_type: "refresh_token",
				refresh_token: refreshToken,
				client_id: registration.clientId,
			}, session.controller.signal);
			return await this.acceptTokens(session, registration, tokens);
		} catch (error) {
			this.ensureCurrent(session);
			const failure = refreshFailure(error);
			if (failure.invalidGrant) {
				await this.clearGrant(session, registration);
			} else {
				const delay = Math.min(60_000, 1000 * 2 ** this.refreshFailures);
				this.refreshFailures = Math.min(6, this.refreshFailures + 1);
				this.nextRefreshAt = Math.max(Date.now() + delay, failure.retryAt);
			}
			throw error;
		}
	}

	async signOut(): Promise<RevocationResult> {
		const previous = this.requireSession();
		this.rotate(previous);
		const session = this.requireSession();
		this.signingOut = true;
		let registration: Registration | null;
		try {
			await this.load(session);
			this.ensureCurrent(session);
			registration = this.registration;
			if (!registration) return "not_needed";
			try {
				await this.save(session, { ...registration, refreshToken: null });
			} catch (error) {
				if (this.session === session) this.registration = { ...registration, refreshToken: null };
				throw error;
			}
		} finally {
			if (this.session === session) this.signingOut = false;
		}
		const { refreshToken, endpoints, clientId } = registration;
		if (!refreshToken) return "not_needed";
		if (!endpoints.revocation) return "unsupported";
		try {
			await this.provider.revoke(endpoints.revocation, clientId, refreshToken);
			return "confirmed";
		} catch {
			return "unconfirmed";
		}
	}
}
