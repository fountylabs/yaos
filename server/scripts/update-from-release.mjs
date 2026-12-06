import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { join, resolve } from "node:path";

const updateOwnedPaths = ["package.json", "package-lock.json", "scripts", "tsconfig.json", "src"];
const auxiliaryPaths = ["yaos-server-manifest.json", "wrangler.toml", "wrangler.staging.example.toml", "access-app.example.json"];
const maxArchiveBytes = 32 * 1024 * 1024;
const repoRoot = resolve(".");
const input = process.env.YAOS_RELEASE_FILE?.trim();
const expectedDigest = process.env.YAOS_RELEASE_SHA256?.trim();
if (!input || !expectedDigest || !/^[a-f0-9]{64}$/i.test(expectedDigest)) {
	throw new Error("Set YAOS_RELEASE_FILE to a local archive and YAOS_RELEASE_SHA256 to its independently verified SHA-256 digest.");
}
const inputStats = statSync(input);
if (!inputStats.isFile() || inputStats.size > maxArchiveBytes) throw new Error("Invalid release archive file.");
const tempDir = mkdtempSync(join(repoRoot, ".yaos-update-"));
const zipPath = join(tempDir, "yaos-server.zip");
const extractDir = join(tempDir, "extract");
const backupDir = join(tempDir, "backup");

function collectTomlArrayBindingValues(source, sectionName, keyName) {
	const values = new Set();
	const escapedSection = sectionName.replaceAll(".", "\\.");
	const blockRegex = new RegExp(`\\[\\[${escapedSection}\\]\\]([\\s\\S]*?)(?=\\n\\[\\[|\\n\\[|$)`, "g");
	let blockMatch;
	while ((blockMatch = blockRegex.exec(source)) !== null) {
		const block = blockMatch[1];
		const keyRegex = new RegExp(`^\\s*${keyName}\\s*=\\s*"([^"]+)"`, "m");
		const keyMatch = block.match(keyRegex);
		if (keyMatch?.[1]) {
			values.add(keyMatch[1].trim());
		}
	}
	return values;
}

function collectTomlVarsKeys(source) {
	const keys = new Set();
	const lines = source.split(/\r?\n/);
	const start = lines.findIndex((line) => line.trim() === "[vars]");
	if (start < 0) return keys;
	for (let i = start + 1; i < lines.length; i++) {
		const line = lines[i];
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		if (trimmed.startsWith("[")) break;
		const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=/);
		if (match?.[1]) {
			keys.add(match[1].trim());
		}
	}
	return keys;
}

function missingItems(requiredSet, existingSet) {
	const missing = [];
	for (const value of requiredSet) {
		if (!existingSet.has(value)) {
			missing.push(value);
		}
	}
	return missing.sort();
}

function collectWranglerDriftWarnings(localWranglerPath, upstreamWranglerPath) {
	if (!existsSync(localWranglerPath) || !existsSync(upstreamWranglerPath)) {
		return [];
	}

	const localSource = readFileSync(localWranglerPath, "utf8");
	const upstreamSource = readFileSync(upstreamWranglerPath, "utf8");
	const checks = [
		{ label: "Durable Object bindings", section: "durable_objects.bindings", key: "name" },
		{ label: "R2 bindings", section: "r2_buckets", key: "binding" },
		{ label: "KV bindings", section: "kv_namespaces", key: "binding" },
		{ label: "D1 bindings", section: "d1_databases", key: "binding" },
		{ label: "Service bindings", section: "services", key: "binding" },
		{ label: "Queue producer bindings", section: "queues.producers", key: "binding" },
		{ label: "Queue consumer names", section: "queues.consumers", key: "queue" },
	];

	const warnings = [];
	for (const check of checks) {
		const upstreamValues = collectTomlArrayBindingValues(upstreamSource, check.section, check.key);
		if (upstreamValues.size === 0) continue;
		const localValues = collectTomlArrayBindingValues(localSource, check.section, check.key);
		const missing = missingItems(upstreamValues, localValues);
		if (missing.length > 0) {
			warnings.push(`${check.label} missing locally: ${missing.join(", ")}`);
		}
	}

	const upstreamVars = collectTomlVarsKeys(upstreamSource);
	if (upstreamVars.size > 0) {
		const localVars = collectTomlVarsKeys(localSource);
		const missingVars = missingItems(upstreamVars, localVars);
		if (missingVars.length > 0) {
			warnings.push(`vars keys missing locally: ${missingVars.join(", ")}`);
		}
	}

	return warnings;
}

// Validate the full ZIP directory before reading entries or creating files.
const extractVerifiedZip = String.raw`
import re, stat, sys, zipfile
archive, dest = sys.argv[1:3]
allowed = set(sys.argv[3:])
trees = {"scripts", "src"}
with zipfile.ZipFile(archive) as bundle:
    entries = bundle.infolist()
    if len(entries) > 4096 or sum(entry.file_size for entry in entries) > 64 * 1024 * 1024:
        raise ValueError("Release archive is too large")
    seen = set()
    for entry in entries:
        name = entry.orig_filename.removesuffix("/")
        parts = name.split("/")
        kind = stat.S_IFMT(entry.external_attr >> 16)
        if (parts[0] not in allowed or (len(parts) > 1 and parts[0] not in trees)
            or name.casefold() in seen or any(not re.fullmatch(r"[a-zA-Z0-9._-]+", part) or part in {".", ".."} or part.endswith(".") for part in parts)
            or kind not in (0, stat.S_IFDIR if entry.is_dir() else stat.S_IFREG)
            or (entry.is_dir() and parts[0] not in trees)):
            raise ValueError("Release archive contains an unsupported entry")
        seen.add(name.casefold())
    bundle.extractall(dest, entries)
`;

function assertRegularTree(path) {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) return;
	if (info.isFile()) return;
	if (!info.isDirectory()) throw new Error(`Unsupported file type in update path: ${path}`);
	for (const child of readdirSync(path)) assertRegularTree(join(path, child));
}

let retainBackup = false;
try {
	copyFileSync(input, zipPath);
	if (statSync(zipPath).size > maxArchiveBytes) throw new Error("Release archive is too large");
	const digest = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
	if (digest !== expectedDigest.toLowerCase()) throw new Error("Release archive SHA-256 mismatch");
	execFileSync("python3", ["-c", extractVerifiedZip, zipPath, extractDir, ...updateOwnedPaths, ...auxiliaryPaths], {
		stdio: "inherit",
	});
	const manifest = JSON.parse(readFileSync(join(extractDir, "yaos-server-manifest.json"), "utf8"));
	if (!Array.isArray(manifest.updateOwnedPaths) || manifest.updateOwnedPaths.length !== updateOwnedPaths.length
		|| !updateOwnedPaths.every((path) => manifest.updateOwnedPaths.includes(path))) {
		throw new Error("Release manifest does not match the approved update paths.");
	}

	for (const path of updateOwnedPaths) {
		const source = lstatSync(join(extractDir, path));
		if ((path === "scripts" || path === "src") ? !source.isDirectory() : !source.isFile()) {
			throw new Error(`Unexpected release entry type: ${path}`);
		}
		assertRegularTree(join(repoRoot, path));
	}

	for (const warning of collectWranglerDriftWarnings(join(repoRoot, "wrangler.toml"), join(extractDir, "wrangler.toml"))) {
		console.warn(`Wrangler configuration requires review: ${warning}`);
	}

	mkdirSync(backupDir);
	const moved = [];
	const installed = [];
	try {
		for (const path of updateOwnedPaths) {
			const destination = join(repoRoot, path);
			if (existsSync(destination)) {
				renameSync(destination, join(backupDir, path));
				moved.push(path);
			}
			renameSync(join(extractDir, path), destination);
			installed.push(path);
		}
	} catch (error) {
		retainBackup = true;
		for (const path of installed) renameSync(join(repoRoot, path), join(extractDir, path));
		for (const path of moved) renameSync(join(backupDir, path), join(repoRoot, path));
		retainBackup = false;
		throw error;
	}
	console.log(`Applied verified YAOS server archive ${digest}. Review the diff before committing.`);
} finally {
	if (!retainBackup) rmSync(tempDir, { recursive: true, force: true });
	else console.error(`Recovery files retained in ${backupDir}`);
}
