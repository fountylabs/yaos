import { Notice } from "obsidian";
import type { VaultSyncSettings } from "../settings";
import { httpsOrigin } from "../auth/accessProvider";

interface SetupLinkControllerDeps {
	getSettings(): VaultSyncSettings;
	updateSettings(
		mutator: (settings: VaultSyncSettings) => void,
		reason?: string,
	): Promise<void>;
}

function isConfigured(settings: VaultSyncSettings): boolean {
	return Boolean(settings.host.trim() || settings.token.trim() || settings.tokenSecretId || settings.accessIssuer.trim());
}

export class SetupLinkController {
	constructor(private readonly deps: SetupLinkControllerDeps) {}

	async handleSetupLink(params: Record<string, string>): Promise<void> {
		if (isConfigured(this.deps.getSettings())) {
			new Notice("Setup links only work in an unconfigured vault. Change the existing connection in YAOS Access settings.", 8000);
			return;
		}
		const rawHost = typeof params.host === "string" ? params.host.trim() : "";
		let host: string;
		try {
			host = httpsOrigin(rawHost);
		} catch {
			new Notice("Setup link needs a canonical HTTPS server origin.");
			return;
		}
		const token = typeof params.token === "string" ? params.token.trim() : "";
		const incomingVaultId = typeof params.vaultId === "string" ? params.vaultId.trim() : "";
		if (!token) {
			new Notice("Setup link is missing the shared YAOS token.");
			return;
		}
		if (!incomingVaultId) {
			new Notice(
				"Setup link is missing the authorized vault ID.",
				8000,
			);
			return;
		}

		try {
			await this.deps.updateSettings((settings) => {
				if (isConfigured(settings)) throw new Error("Setup profile is already configured");
				settings.host = host;
				settings.token = token;
				settings.vaultId = incomingVaultId;
			}, "setup-link");
			new Notice("Setup saved. Review the Access issuer and sign in from YAOS Access settings.", 8000);
		} catch {
			new Notice("Could not save setup details. Open YAOS Access settings to verify the connection.", 8000);
		}
	}

}
