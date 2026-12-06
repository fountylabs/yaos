export type AccessErrorCode =
	| "sign_in_required"
	| "permission_denied"
	| "yaos_token_rejected"
	| "network"
	| "stale_session"
	| "invalid_profile"
	| "invalid_response"
	| "transient"
	| "configuration"
	| "storage"
	| "invalid_callback";

const messages: Record<AccessErrorCode, string> = {
	sign_in_required: "Sign in with Cloudflare Access in settings.",
	permission_denied: "Cloudflare Access or the server refused this request.",
	yaos_token_rejected: "The server refused the YAOS sync token.",
	network: "Could not reach the configured HTTPS endpoint.",
	stale_session: "The request belongs to an inactive Access session.",
	invalid_profile: "Configure an HTTPS sync origin, Access issuer, and vault ID.",
	invalid_response: "The endpoint returned an unexpected response.",
	transient: "Cloudflare Access is temporarily unavailable. Try again shortly.",
	configuration: "The Cloudflare Access OAuth configuration is incompatible.",
	storage: "Obsidian could not update this device’s Access credentials.",
	invalid_callback: "Open the initiating vault and start sign-in again if needed.",
};

export class AccessError extends Error {
	constructor(public readonly code: AccessErrorCode) {
		super(messages[code]);
		this.name = "AccessError";
	}
}
