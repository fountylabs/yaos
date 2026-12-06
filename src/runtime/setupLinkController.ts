import { Modal, Notice, type App } from "obsidian";
import type { VaultSyncSettings } from "../settings";
import { httpsOrigin } from "../auth/accessProvider";
import { validRoomId } from "@shared/roomId";

interface SetupConfirmation {
	host: string;
	vaultId: string;
	tokenFingerprint: string;
}

export function confirmSetupLink(app: App, confirmation: SetupConfirmation): Promise<boolean> {
	return new Promise((resolve) => {
		let accepted = false;
		const modal = new Modal(app);
		modal.setTitle("Connect this vault to YAOS Access?");
		const { contentEl } = modal;
		contentEl.createEl("p", { text: "Continue if these details match the connection you intended to open." });
		const details = contentEl.createEl("dl");
		details.createEl("dt", { text: "Server" });
		details.createEl("dd", { text: confirmation.host });
		details.createEl("dt", { text: "Vault ID" });
		details.createEl("dd", { text: confirmation.vaultId });
		details.createEl("dt", { text: "Token fingerprint (first 16 hex digits of SHA-256)" });
		details.createEl("dd", { text: confirmation.tokenFingerprint });
		const buttons = contentEl.createDiv({ cls: "modal-button-container" });
		buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => modal.close());
		buttons.createEl("button", { text: "Save connection", cls: "mod-cta" }).addEventListener("click", () => {
			accepted = true;
			modal.close();
		});
		modal.onClose = () => {
			contentEl.empty();
			resolve(accepted);
		};
		modal.open();
	});
}

interface SetupLinkControllerDeps {
	getSettings(): VaultSyncSettings;
	confirmSetup(confirmation: SetupConfirmation): Promise<boolean>;
	updateSettings(
		mutator: (settings: VaultSyncSettings) => void,
		reason?: string,
	): Promise<void>;
}

function isConfigured(settings: VaultSyncSettings): boolean {
	return Boolean(settings.host.trim() || settings.token.trim() || settings.tokenSecretId || settings.accessIssuer.trim());
}

export class SetupLinkController {
	private confirmationPending = false;

	constructor(private readonly deps: SetupLinkControllerDeps) {}

	async handleSetupLink(params: Record<string, string>): Promise<void> {
		if (this.confirmationPending) return;
		if (isConfigured(this.deps.getSettings())) {
			new Notice("Setup links only work in an unconfigured vault. Change the existing connection in YAOS Access settings.", 8000);
			return;
		}
		const rawHost = typeof params.host === "string" ? params.host.trim() : "";
		let host: string;
		try {
			if (rawHost.length > 512) throw new Error("Server origin is too long");
			host = httpsOrigin(rawHost);
		} catch {
			new Notice("Setup link needs a canonical HTTPS server origin.");
			return;
		}
		const token = typeof params.token === "string" ? params.token.trim() : "";
		const incomingVaultId = typeof params.vaultId === "string" ? params.vaultId.trim() : "";
		if (!token || token.length > 1024 || /\p{Cc}/u.test(token)) {
			new Notice("Setup link needs a valid shared YAOS token.");
			return;
		}
		if (!validRoomId(incomingVaultId)) {
			new Notice(
				"Setup link needs a valid authorized vault ID.",
				8000,
			);
			return;
		}

		this.confirmationPending = true;
		try {
			const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
			const tokenFingerprint = Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
			if (!await this.deps.confirmSetup({ host, vaultId: incomingVaultId, tokenFingerprint })) return;
			await this.deps.updateSettings((settings) => {
				if (isConfigured(settings)) throw new Error("Setup profile is already configured");
				settings.host = host;
				settings.token = token;
				settings.vaultId = incomingVaultId;
			}, "setup-link");
			new Notice("Setup saved. Review the Access issuer and sign in from YAOS Access settings.", 8000);
		} catch {
			new Notice("Could not save setup details. Open YAOS Access settings to verify the connection.", 8000);
		} finally {
			this.confirmationPending = false;
		}
	}
}
