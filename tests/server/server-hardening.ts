import { runSerialized, runSingleFlight } from "../../server/src/asyncConcurrency";
import { MAX_BLOB_UPLOAD_BYTES } from "../../server/src/contracts";
import worker from "../../server/src/index";
import { getCapabilities } from "../../server/src/routes/auth";
import { handleBlobUpload } from "../../server/src/routes/blobs";
import { FakeR2Bucket, makeEnv, makeStoredConfigNamespace } from "../mocks/workerEnv.ts";
import { sleep, suite } from "../harness.ts";

const s = suite("server-hardening");

s.test("blob budget includes existing objects and permits idempotent retries at quota", async () => {
	const bucket = new FakeR2Bucket();
	const bytes = new Uint8Array([1, 2, 3]);
	const hash = await sha256Hex(bytes);
	for (let i = 0; i < 4000; i++) {
		bucket.objects.set(`v1/vault/blobs/${i.toString(16).padStart(64, "0")}`, bytes);
	}
	const upload = () => handleBlobUpload(makeEnv({ YAOS_BUCKET: bucket }), "vault", hash,
		new Request("https://internal/__yaos/blob-upload", { method: "POST", body: bytes }), json);
	s.check((await upload()).status === 507, "a new blob is rejected at the existing object limit");
	bucket.objects.set(`v1/vault/blobs/${hash}`, bytes);
	s.check((await upload()).status === 204, "the same blob can be retried at quota");
	s.check(bucket.puts.length === 0, "neither request writes the bucket");
});

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0")
	).join("");
}

s.section("Test 1: runSingleFlight shares one in-flight cold-start load");
{
	let loadCalls = 0;
	let releaseLoad!: () => void;
	const loadGate = new Promise<void>((resolve) => {
		releaseLoad = resolve;
	});

	const gate = { inFlight: null as Promise<void> | null };
	const loadRoom = () =>
		runSingleFlight(gate, async () => {
			loadCalls++;
			await loadGate;
		});

	const pending = Promise.all([loadRoom(), loadRoom(), loadRoom()]);
	releaseLoad();
	await pending;

	s.check(loadCalls === 1, "concurrent cold-start callers share one load task");
	s.check(gate.inFlight === null, "single-flight gate clears after a successful load");
}

s.section("Test 2: runSingleFlight clears after a failed load so the next call can retry");
{
	let loadCalls = 0;
	let shouldFail = true;
	const gate = { inFlight: null as Promise<void> | null };
	const loadRoom = () =>
		runSingleFlight(gate, async () => {
			loadCalls++;
			if (shouldFail) {
				throw new Error("boom");
			}
		});

	let sawFailure = false;
	try {
		await loadRoom();
	} catch {
		sawFailure = true;
	}

	s.check(sawFailure, "failed single-flight load surfaces the original error");
	s.check(gate.inFlight === null, "single-flight gate clears after a failed load");

	shouldFail = false;
	await loadRoom();
	s.check(loadCalls === 2, "single-flight load can retry after a failure");
	s.check(gate.inFlight === null, "single-flight gate clears after the retry succeeds");
}

s.section("Test 3: runSerialized keeps snapshot maybe logic single-filed under concurrency");
{
	const serialized = { chain: Promise.resolve() };
	let activeRuns = 0;
	let maxActiveRuns = 0;
	let created = false;

	const maybeCreateSnapshot = (triggeredBy: string) =>
		runSerialized(serialized, async () => {
			activeRuns++;
			maxActiveRuns = Math.max(maxActiveRuns, activeRuns);
			try {
				await sleep(5);
				if (created) {
					return {
						status: "noop" as const,
						triggeredBy,
					};
				}
				created = true;
				return {
					status: "created" as const,
					triggeredBy,
				};
			} finally {
				activeRuns--;
			}
		});

	const results = await Promise.all([
		maybeCreateSnapshot("device-a"),
		maybeCreateSnapshot("device-b"),
		maybeCreateSnapshot("device-c"),
		maybeCreateSnapshot("device-d"),
	]);
	const createdResults = results.filter((result) => result.status === "created");
	const noopResults = results.filter((result) => result.status === "noop");

	s.check(maxActiveRuns === 1, "serialized queue never runs snapshot maybe work concurrently");
	s.check(createdResults.length === 1, "serialized snapshot maybe logic produces exactly one created result");
	s.check(noopResults.length === results.length - 1, "remaining serialized snapshot maybe calls become noops");
}

s.section("Test 4: blob uploads reject poisoned content-addressed keys");
{
	let putCalls = 0;
	const bucket = new FakeR2Bucket({ onPut: () => { putCalls++; } });
	const env = makeEnv({ YAOS_BUCKET: bucket });
	const body = new TextEncoder().encode("not the bytes for this hash");
	const wrongHash = "0".repeat(64);
	const res = await handleBlobUpload(
		env,
		"vault",
		wrongHash,
		new Request(`https://example.test/vault/vault/blobs/${wrongHash}`, {
			method: "PUT",
			body,
		}),
		json,
	);
	s.check(res.status === 400, "blob upload with mismatched body hash is rejected");
	s.check(putCalls === 0, "mismatched blob body is not written to R2");
}

s.section("Test 5: blob uploads reject oversized Content-Length before R2 writes");
{
	let putCalls = 0;
	const bucket = new FakeR2Bucket({ onPut: () => { putCalls++; } });
	const env = makeEnv({ YAOS_BUCKET: bucket });
	const body = new TextEncoder().encode("small body");
	const hash = await sha256Hex(body);
	const res = await handleBlobUpload(
		env,
		"vault",
		hash,
		new Request(`https://example.test/vault/vault/blobs/${hash}`, {
			method: "PUT",
			headers: { "Content-Length": String(11 * 1024 * 1024) },
			body,
		}),
		json,
	);
	s.check(res.status === 413, "blob upload with oversized Content-Length is rejected");
	s.check(putCalls === 0, "oversized blob upload is not written to R2");
}

s.section("Test 6: blob uploads accept bytes whose body matches the address");
{
	let putCalls = 0;
	let writtenKey = "";
	const bucket = new FakeR2Bucket({
		onPut: (key) => {
			putCalls++;
			writtenKey = key;
		},
	});
	const env = makeEnv({ YAOS_BUCKET: bucket });
	const body = new TextEncoder().encode("correct content-addressed bytes");
	const hash = await sha256Hex(body);
	const res = await handleBlobUpload(
		env,
		"vault",
		hash,
		new Request(`https://example.test/vault/vault/blobs/${hash}`, {
			method: "PUT",
			body,
		}),
		json,
	);
	s.check(res.status === 204, "blob upload with matching body hash is accepted");
	s.check(putCalls === 1, "matching blob body is written once");
	s.check(writtenKey.endsWith(hash), "matching blob body is written under its hash key");
}

s.section("Test 7: blob uploads reject malformed Content-Length");
{
	let putCalls = 0;
	const bucket = new FakeR2Bucket({ onPut: () => { putCalls++; } });
	const env = makeEnv({ YAOS_BUCKET: bucket });
	const body = new TextEncoder().encode("small body");
	const hash = await sha256Hex(body);
	const res = await handleBlobUpload(
		env,
		"vault",
		hash,
		new Request(`https://example.test/vault/vault/blobs/${hash}`, {
			method: "PUT",
			headers: { "Content-Length": "not-a-number" },
			body,
		}),
		json,
	);
	s.check(res.status === 400, "blob upload with malformed Content-Length is rejected");
	s.check(putCalls === 0, "malformed Content-Length upload is not written to R2");
}

s.section("Test 7b: blob uploads reject oversized body when Content-Length header is absent (bounded stream)");
{
	let putCalls = 0;
	const bucket = new FakeR2Bucket({ onPut: () => { putCalls++; } });
	const env = makeEnv({ YAOS_BUCKET: bucket });
	// Body exceeds MAX_BLOB_UPLOAD_BYTES by one byte.  All bytes are zero so
	// construction is fast; the exact content does not matter because the test
	// fails at the size check, never reaching the hash-integrity check.
	const oversizedBody = new Uint8Array(MAX_BLOB_UPLOAD_BYTES + 1);
	// "aaa...a" (64 chars) is a syntactically valid hex hash for the URL;
	// it will not be validated for content-address correctness because the
	// handler returns early on the size check.
	const placeholderHash = "a".repeat(64);
	const res = await handleBlobUpload(
		env,
		"vault",
		placeholderHash,
		new Request(`https://example.test/vault/vault/blobs/${placeholderHash}`, {
			method: "PUT",
			// The Node Request constructor leaves Content-Length unset here.
			body: oversizedBody,
		}),
		json,
	);
	s.check(res.status === 413, "blob upload without Content-Length but oversized body is rejected 413");
	s.check(putCalls === 0, "oversized blob body without Content-Length is not written to R2");
}

s.section("Test 8: public capabilities do not expose private update metadata");
{
	const env = makeEnv({ YAOS_BUCKET: new FakeR2Bucket() });
	const auth = { mode: "claim", claimed: true, tokenHash: "hash" } as const;
	const config = {
		claimed: true,
		tokenHash: "hash",
		updateProvider: "github" as const,
		updateRepoUrl: "https://github.com/private/fork",
		updateRepoBranch: "secret-branch",
	};
	const publicCaps = getCapabilities(auth, env, config);
	s.check(publicCaps.maxBlobUploadBytes === MAX_BLOB_UPLOAD_BYTES, "capabilities expose the server blob upload cap");
	s.check(publicCaps.updateProvider === null, "public capabilities hide update provider");
	s.check(publicCaps.updateRepoUrl === null, "public capabilities hide update repo URL");
	s.check(publicCaps.updateRepoBranch === null, "public capabilities hide update repo branch");

	const privateCaps = getCapabilities(auth, env, config, { includePrivateUpdateMetadata: true });
	s.check(privateCaps.updateProvider === "github", "authenticated capabilities include update provider");
	s.check(privateCaps.updateRepoUrl === null, "authenticated capabilities omit update repo URL");
	s.check(privateCaps.updateRepoBranch === null, "authenticated capabilities omit update repo branch");
}

s.section("Test 9: /api/capabilities route splits public and authenticated metadata");
{
	const token = "correct-token";
	const env = makeEnv({
		SYNC_TOKEN: token,
		YAOS_BUCKET: new FakeR2Bucket(),
		YAOS_CONFIG: makeStoredConfigNamespace({
			claimed: true,
			tokenHash: "unused-env-token-mode",
			updateProvider: "github",
			updateRepoUrl: "https://github.com/private/fork",
			updateRepoBranch: "secret-branch",
		}),
	});

	const publicRes = await worker.fetch(new Request("https://example.test/api/capabilities"), env);
	const publicCaps = await publicRes.json() as Record<string, unknown>;
	s.check(publicRes.status === 200, "public capabilities route returns 200");
	s.check(publicCaps.updateProvider === null, "public capabilities route hides update provider");
	s.check(publicCaps.updateRepoUrl === null, "public capabilities route hides update repo URL");
	s.check(publicCaps.updateRepoBranch === null, "public capabilities route hides update repo branch");

	const wrongTokenRes = await worker.fetch(new Request("https://example.test/api/capabilities", {
		headers: { Authorization: "Bearer wrong-token" },
	}), env);
	const wrongTokenCaps = await wrongTokenRes.json() as Record<string, unknown>;
	s.check(wrongTokenRes.status === 200, "wrong-token capabilities route returns public 200");
	s.check(wrongTokenCaps.updateRepoUrl === null, "wrong-token capabilities route still hides update repo URL");

	const privateRes = await worker.fetch(new Request("https://example.test/api/capabilities", {
		headers: { Authorization: `Bearer ${token}` },
	}), env);
	const privateCaps = await privateRes.json() as Record<string, unknown>;
	s.check(privateRes.status === 200, "authenticated capabilities route returns 200");
	s.check(privateCaps.updateProvider === "github", "authenticated capabilities route includes update provider");
	s.check(privateCaps.updateRepoUrl === null, "authenticated capabilities route omits update repo URL");
	s.check(privateCaps.updateRepoBranch === null, "authenticated capabilities route omits update repo branch");
	s.check(privateCaps.maxBlobUploadBytes === MAX_BLOB_UPLOAD_BYTES, "capabilities route exposes max blob upload bytes");
}
await s.done();
