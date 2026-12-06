import { scopedHttp } from "../utils/http";

export interface ServerCapabilities {
	claimed: boolean;
	authMode: "env" | "claim" | "unclaimed" | "access-plus-yaos";
	applicationAuthMode?: "env" | "claim" | "unclaimed";
	httpSync?: { protocolVersion: number; maxUpdateBytes: number; maxWaitMs: number };
	attachments: boolean;
	snapshots: boolean;
	maxBlobUploadBytes?: number;
	/** Server supports short-lived WebSocket connection tickets (Release N+). */
	socketTicketAuth?: boolean;
	serverVersion: string;
	minPluginVersion: string | null;
	recommendedPluginVersion: string | null;
	schemaVersion: number | null;
	updateProvider: "github" | "gitlab" | "unknown" | null;
	updateRepoUrl: string | null;
	updateRepoBranch?: string | null;
}

export async function fetchServerCapabilities(host: string, token = ""): Promise<ServerCapabilities> {
	return await scopedHttp(host, "/api/capabilities", token, {}, async (response) => {
		if (!response.ok) throw new Error(`capabilities request failed (${response.status})`);
		return await response.json() as ServerCapabilities;
	});
}
