/** Paths that are always excluded, regardless of user settings. */
function normalizePrefix(path: string): string {
	return path
		.replace(/\\/g, "/")
		.replace(/\/{2,}/g, "/")
		.replace(/^\.\//, "")
		.replace(/^\/+/, "");
}

function alwaysExcludedPrefixes(configDir: string): string[] {
	const normalizedConfigDir = normalizePrefix(configDir).replace(/\/$/, "");
	return [
		`${normalizedConfigDir}/`,
		".trash/",
	];
}

/**
 * Check if a vault-relative path should be excluded from sync.
 * Always excludes the current config directory and .trash/, plus any
 * user-configured prefixes.
 *
 * @param path - Vault-relative path (e.g. "templates/daily.md")
 * @param patterns - Parsed exclude prefixes (e.g. ["templates/", ".trash/"])
 * @param configDir - Obsidian config directory name
 * @returns true if the path matches any exclude pattern
 */
export function isExcluded(path: string, patterns: string[], configDir: string): boolean {
	const normalizedPath = normalizePrefix(path);
	for (const prefix of alwaysExcludedPrefixes(configDir)) {
		if (normalizedPath.startsWith(prefix)) return true;
	}
	for (const prefix of patterns) {
		if (normalizedPath.startsWith(normalizePrefix(prefix))) return true;
	}
	return false;
}

/** Check untrusted paths before any vault API or platform normalization. */
export function isRemotePathAllowed(path: string, patterns: string[], configDir = ".obsidian"): boolean {
	if (typeof path !== "string" || path.length > 1024 || /[\\:*?"<>|\p{Cc}]/u.test(path)) return false;
	const segments = path.split("/");
	if (segments.some((part) => !part || part.length > 255 || /[. ]$/.test(part) ||
		/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) return false;
	// Case-insensitive and decomposing filesystems can alias otherwise distinct names.
	const fold = (value: string) => value.normalize("NFC").toLowerCase();
	const folded = fold(path);
	const config = fold(configDir || ".obsidian");
	return !isExcluded(folded, patterns.map(fold), config)
		&& !isExcluded(folded, [], ".obsidian");
}

/**
 * Parse the comma-separated excludePatterns setting into a list of
 * trimmed, non-empty prefixes.
 */
export function parseExcludePatterns(raw: string): string[] {
	return raw
		.split(",")
		.map((p) => p.trim())
		.filter((p) => p.length > 0);
}
