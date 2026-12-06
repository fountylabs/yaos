import type { SecretStorage } from "obsidian";

export interface AccessSecretStore {
	get(id: string): string | null;
	set(id: string, value: string): void;
	remove(id: string): void;
}

export function obsidianSecretStore(storage: SecretStorage): AccessSecretStore {
	return {
		get: (id) => storage.getSecret(id),
		set: (id, value) => storage.setSecret(id, value),
		// The public API has no delete method. Overwrite the stored value.
		remove: (id) => storage.setSecret(id, ""),
	};
}
