import { DEFAULT_SETTINGS, readVaultSyncSettings, type VaultSyncSettings } from "../settings/settingsStore";

const LOCAL_STATE_KEYS = [
	"_diskIndex", "_lastDiskIndexPersistedAt", "_blobHashCache", "_blobQueue",
	"_frontmatterQuarantine", "_preservedUnresolved",
] as const;

/** Copy the original room and recovery state without importing its release channel or arbitrary data. */
export function importLegacyYaosSettings(value: unknown): VaultSyncSettings & Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("There is no valid original YAOS configuration in this vault.");
	}
	const source = value as Record<string, unknown>;
	const saved = Object.fromEntries(Object.entries(DEFAULT_SETTINGS).flatMap(([key, fallback]) =>
		typeof source[key] === typeof fallback ? [[key, source[key]]] : []));
	const { settings } = readVaultSyncSettings(saved);
	let origin: URL;
	try { origin = new URL(settings.host); }
	catch { throw new Error("The original profile has no valid sync host."); }
	if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password ||
		origin.pathname !== "/" || origin.search || origin.hash || !settings.token.trim() ||
		!/^[A-Za-z0-9_-]{1,128}$/.test(settings.vaultId)) {
		throw new Error("Import requires a sync origin and the original YAOS token and vault ID.");
	}
	origin.protocol = "https:";
	settings.host = origin.origin;
	settings.accessIssuer = "";
	settings.accessClientId = "";
	settings.updateRepoUrl = "";
	settings.updateRepoBranch = "main";
	settings.qaDebugMode = false;
	const localState = Object.fromEntries(LOCAL_STATE_KEYS.flatMap((key) =>
		Object.hasOwnProperty.call(source, key) ? [[key, source[key]]] : []));
	return { ...settings, ...localState };
}
