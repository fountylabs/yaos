import type { VaultSyncServer } from "../server";
import type { StoredServerConfig } from "../config";

export interface Env {
	SYNC_TOKEN?: string;
	YAOS_AUTH_MODE?: string;
	YAOS_PUBLIC_ORIGIN?: string;
	YAOS_ACCESS_TEAM_DOMAIN?: string;
	YAOS_ACCESS_AUD?: string;
	YAOS_ACCESS_OWNER_EMAILS?: string;
	YAOS_CORS_ORIGINS?: string;
	/** Comma-separated existing room IDs. Required for Access sync. */
	YAOS_VAULT_IDS?: string;
	YAOS_CANONICAL_REPO?: string;
	YAOS_SYNC: DurableObjectNamespace<VaultSyncServer>;
	YAOS_CONFIG: DurableObjectNamespace;
	YAOS_BUCKET?: R2Bucket;
	/**
	 * Set to any non-empty string to reject WebSocket connections that use
	 * an Authorization header instead of a short-lived ticket.
	 * Query-string bearer credentials are always rejected.
	 */
	YAOS_DISABLE_LEGACY_WS_TOKEN?: string;
	/** Separate random 32-byte (hex) secret for the legacy-only ticket signer. */
	YAOS_TICKET_SIGNING_KEY?: string;
	/**
	 * Override the ticket TTL (milliseconds) for testing.
	 * When set, the ticket endpoint issues tickets with this TTL instead of
	 * the default 5-minute production value.  Never set this in production.
	 * Used by the local wrangler dev integration harness to make the proactive
	 * refresh timer fire in seconds rather than minutes.
	 */
	YAOS_TICKET_TTL_MS?: string;
	/**
	 * Set to any non-empty string to expose the mutating admin routes
	 * (POST /__yaos/compact). Unset, they answer 404 — the route is invisible
	 * rather than merely forbidden. Read as a plain truthiness check, so any
	 * non-empty value enables it.
	 */
	YAOS_ENABLE_ADMIN_ROUTES?: string;
}

export type JsonResponse = (body: unknown, status?: number) => Response;

export type AuthState =
	| { mode: "env"; claimed: true; envToken: string }
	| { mode: "claim"; claimed: true; tokenHash: string; config?: StoredServerConfig }
	| { mode: "unclaimed"; claimed: false; config?: StoredServerConfig };

/**
 * Narrower variant returned by getAuthStateCached().  Claim/unclaimed modes
 * always carry the full StoredServerConfig (required, not optional) because
 * the cached path fetches it once and attaches it to the state.  This avoids
 * the "optional config" footgun where callers can't tell whether config is
 * present without checking.
 *
 * AuthStateCached is assignable to AuthState — all existing handlers that
 * accept AuthState continue to work when called with AuthStateCached values.
 */
export type AuthStateCached =
	| { mode: "env"; claimed: true; envToken: string }
	| { mode: "claim"; claimed: true; tokenHash: string; config: StoredServerConfig }
	| { mode: "unclaimed"; claimed: false; config: StoredServerConfig };

export type FatalAuthCode = "unauthorized" | "server_misconfigured" | "unclaimed" | "update_required";

export type UpdateProvider = "github" | "gitlab" | "unknown";
