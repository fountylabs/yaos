/**
 * Markdown conflict-artifact identity.
 *
 * Sibling notes written by ReconciliationController use a distinctive
 * filename. They are local-only safety copies: they must not enter the
 * CRDT or sync. Matching this pattern is the admission gate.
 *
 * Shape:
 *   `<base> (YAOS conflict[- crdt|disk|editor] from <device> <stamp>)[ N].md`
 * Stamp is ISO-8601 with `:` replaced by `-`.
 */
const MARKDOWN_CONFLICT_ARTIFACT_RE =
	/ \(YAOS conflict(?: - (?:crdt|disk|editor))? from .+ \d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\)(?: \d+)?\.md$/u;

export function isMarkdownConflictArtifactPath(path: string): boolean {
	const normalized = path.replace(/\\/g, "/");
	const name = normalized.slice(normalized.lastIndexOf("/") + 1);
	return MARKDOWN_CONFLICT_ARTIFACT_RE.test(name);
}

export function markdownConflictArtifactPath(
	path: string,
	deviceName: string,
	source?: "crdt" | "disk" | "editor",
): string {
	const slash = path.lastIndexOf("/");
	const dir = path.slice(0, slash + 1);
	const name = path.slice(slash + 1);
	const base = name.replace(/\.md$/i, "").slice(0, 100);
	const device = (deviceName.replace(/[\\/:*?"<>|\r\n]/g, "-").trim() || "unknown-device").slice(0, 50);
	const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");
	const sourcePart = source ? ` - ${source}` : "";
	return `${dir}${base} (YAOS conflict${sourcePart} from ${device} ${stamp}).md`;
}
